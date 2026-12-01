import { randomUUID } from 'node:crypto';
import { expect as playwrightExpect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';

const expect = playwrightExpect.configure({ timeout: 15_000 });

function checked<T>({ data, error }: { data: T; error: { message: string } | null }) {
  if (error) throw new Error(error.message);
  return data;
}

test('zero-stock product checks persist and a supervisor reconciles found LOTs', async ({ page, baseURL }, testInfo) => {
  test.setTimeout(120_000);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const password = process.env.CI_E2E_PASSWORD;
  const isLoopback = (address: string) => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(address).hostname);
  if (!url || !key || !serviceKey || !password || !baseURL || !isLoopback(url) || !isLoopback(baseURL)) {
    throw new Error('Disposable local Supabase and app are required');
  }

  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const service = createClient(url, serviceKey, options);
  const admin = createClient(url, key, options);
  const adminId = process.env.CI_COUNT_E2E_ADMIN ?? 'e2eadmin';
  const email = (id: string) => `ephis.${id}@chem-immuno.internal`;
  const signedIn = await admin.auth.signInWithPassword({ email: email(adminId), password });
  if (signedIn.error && !process.env.CI_COUNT_E2E_ADMIN) {
    expect((await service.auth.admin.createUser({ email: email(adminId), password, email_confirm: true })).error).toBeNull();
    checked(await service.rpc('ci_bootstrap_first_admin', { p_ephis_id: adminId, p_display_name: 'Synthetic E2E Admin' }));
    expect((await admin.auth.signInWithPassword({ email: email(adminId), password })).error).toBeNull();
  } else {
    expect(signedIn.error).toBeNull();
  }
  const prefix = 'countqa' + randomUUID().slice(0, 8);
  const supervisorId = prefix + 's';
  expect((await service.auth.admin.createUser({ email: email(supervisorId), password, email_confirm: true })).error).toBeNull();
  checked(await admin.rpc('ci_provision_user', {
    p_ephis_id: supervisorId, p_display_name: 'Synthetic Count Supervisor',
    p_role: 'supervisor', p_warehouse_ids: [1], p_active: true,
  }));

  const zeroName = `Zero stock ${prefix}`;
  const foundName = `Found LOTs ${prefix}`;
  const receivingName = `Concurrent receipts ${prefix}`;
  const product = async (name: string, suffix: string) => checked(await admin.rpc('ci_create_product', {
    p_data: {
      warehouse_id: 1, product_type: 'reagent', source_name: name,
      current_ref: prefix + suffix, manufacturer_barcode: prefix + suffix,
    },
  }));
  const zeroProduct = await product(zeroName, 'z');
  const foundProduct = await product(foundName, 'f');
  const receivingProduct = await product(receivingName, 'r');
  const location = checked(await admin.rpc('ci_create_location', {
    p_warehouse_id: 1, p_code: prefix, p_name: 'Synthetic Count Shelf',
  }));
  async function getBalances(id: string) {
    const rows = checked(await service.from('ci_stock_balances').select('balance').eq('product_id', id));
    if (!rows) throw new Error('Stock balances were unavailable');
    return rows.map(row => Number(row.balance)).sort((a, b) => a - b);
  }
  const vendor = checked(await admin.rpc('ci_create_vendor', {
    p_data: { vendorCode: prefix, name: 'Synthetic Count Vendor ' + prefix },
  }));

  async function receiveLot(index: number) {
    const invoice = checked(await admin.rpc('ci_create_invoice', { p_data: {
      vendor_id: vendor, invoice_number: prefix + index, invoice_date: new Date().toISOString().slice(0, 10),
      lines: [{ product_id: receivingProduct, quantity: index }],
    } }));
    const line = checked(await service.from('ci_invoice_lines').select('id').eq('invoice_id', invoice).single());
    if (!line) throw new Error('Invoice line was unavailable');
    checked(await admin.rpc('ci_confirm_receipt_assessed', {
      p_invoice_id: invoice, p_idempotency_key: randomUUID(),
      p_lines: [{ invoice_line_id: line.id, quantity: index, lot_number: `${prefix}-receipt-${index}`, expiry_date: '2099-01-01', location_id: location }],
      p_assessment: {
        correct_product: true, correct_quantity: true, packaging_ok: true, temperature_required: false,
        temperature_ok: null, shelf_life_ok: null, documentation_complete: true, has_complaint: false,
        delivery_discrepancy: false, reason_codes: [], other_reason_detail: null, notes: null,
      },
    }));
  }

  async function login(browserPage: Page, id: string) {
    await browserPage.getByRole('textbox', { name: 'Ephis ID' }).fill(id);
    await browserPage.locator('input[name="password"]').fill(password!);
    await browserPage.getByRole('button', { name: /เข้าสู่ระบบ/ }).click();
  }

  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (response.status() >= 500 && new URL(response.url()).origin === new URL(baseURL).origin) {
      errors.push(`${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/counts');
  await expect(page).toHaveURL(/\/login\?next=%2Fcounts/);
  await login(page, adminId);
  await expect(page).toHaveURL(/\/counts$/);
  await page.getByRole('radio', { name: /เลือกน้ำยาเอง/ }).check();
  await page.getByRole('checkbox', { name: new RegExp(zeroName) }).check();
  await page.getByRole('checkbox', { name: new RegExp(foundName) }).check();
  await page.getByRole('checkbox', { name: new RegExp(receivingName) }).check();
  await page.getByRole('button', { name: 'สร้างรอบตรวจนับ', exact: true }).click();
  const parallel = page.getByRole('button', { name: 'สร้างรอบใหม่', exact: true });
  await expect(parallel.or(page.getByRole('tab', { name: /^ยังไม่ได้ตรวจ/ }))).toBeVisible();
  if (await parallel.isVisible()) await parallel.click();
  await expect(page).toHaveURL(/\/counts\/[a-f0-9-]{36}$/);
  const roundUrl = page.url();

  const zero = page.getByRole('article').filter({ hasText: zeroName });
  const found = page.getByRole('article').filter({ hasText: foundName });
  const receiving = page.getByRole('article').filter({ hasText: receivingName });
  const pending = page.getByRole('tab', { name: /^ยังไม่ได้ตรวจ/ });
  const counted = page.getByRole('tab', { name: /^ตรวจแล้ว/ });
  await expect(zero).toBeVisible();
  await expect(found).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('count-zero-mobile.png'), fullPage: true });
  async function confirmZero() {
    await zero.getByLabel('ยอดตรวจนับจริง').fill('0');
    await zero.getByRole('button', { name: 'ตรวจแล้ว', exact: true }).click();
    await expect(zero).toHaveCount(0);
  }
  await confirmZero();
  await counted.click();
  await expect(zero).toBeVisible();
  await zero.getByRole('button', { name: 'แก้ไข', exact: true }).click();
  await expect(zero).toHaveCount(0);
  await pending.click();
  await confirmZero();
  await receiving.getByLabel('ยอดตรวจนับจริง').fill('0');
  await receiving.getByRole('button', { name: 'ตรวจแล้ว', exact: true }).click();
  await expect(receiving).toHaveCount(0);

  await found.getByLabel('ยอดตรวจนับจริง').fill('3');
  await found.getByRole('button', { name: 'ตรวจแล้ว', exact: true }).click();
  await expect(found.getByText(/กรอก LOT/)).toBeVisible();
  const lot = found.getByRole('region', { name: 'LOT ที่ตรวจพบ' });
  await lot.getByRole('button', { name: 'เพิ่ม LOT ที่พบ' }).click();
  for (const [index, quantity] of ['1', '2'].entries()) {
    await lot.getByLabel('LOT Number').nth(index).fill(`${prefix}-lot-${index}`);
    await lot.getByLabel('วันหมดอายุ').nth(index).fill('2099-01-01');
    await lot.getByLabel('ตำแหน่งจัดเก็บ').nth(index).selectOption(location);
    await lot.getByLabel('จำนวน LOT นี้').nth(index).fill(quantity);
  }
  await page.screenshot({ path: testInfo.outputPath('count-found-mobile.png'), fullPage: true });
  await found.getByRole('button', { name: 'ตรวจแล้ว', exact: true }).click();
  await expect(found).toHaveCount(0);
  expect(await getBalances(foundProduct)).toEqual([]);
  await page.reload();
  await expect(zero).toHaveCount(0);
  await counted.click();
  await expect(zero).toBeVisible();
  await expect(found).toBeVisible();

  await page.getByRole('button', { name: 'ออกจากระบบ' }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto(roundUrl);
  await login(page, supervisorId);
  await expect(page).toHaveURL(roundUrl);
  async function finalize() {
    await page.getByRole('button', { name: 'สรุปผล' }).click();
    await page.getByRole('button', { name: 'จบรอบและปรับยอดที่ตรวจแล้ว' }).click();
  }
  for (const index of [1, 2]) {
    await receiveLot(index);
    await finalize();
    await expect(page).toHaveURL(/result=recount/);
    await expect(receiving.getByText(/ยอดในระบบเปลี่ยน · ตรวจใหม่/)).toBeVisible();
    if (index === 1) {
      await page.screenshot({ path: testInfo.outputPath('count-recount-mobile.png'), fullPage: true });
    }
    expect(await getBalances(foundProduct)).toEqual([]);
    expect(await getBalances(receivingProduct)).toEqual(index === 1 ? [1] : [1, 2]);
    await receiving.getByLabel('ยอดตรวจนับจริง').fill(index === 1 ? '1' : '3');
    const receiptLots = receiving.getByRole('region', { name: 'LOT ที่ตรวจพบ' });
    if (index === 2 && await receiptLots.getByLabel('LOT Number').count() === 1) {
      await receiptLots.getByRole('button', { name: 'เพิ่ม LOT ที่พบ' }).click();
    }
    for (let lotIndex = 0; lotIndex < index; lotIndex++) {
      await receiptLots.getByLabel('LOT Number').nth(lotIndex).fill(`${prefix}-receipt-${lotIndex + 1}`);
      await receiptLots.getByLabel('วันหมดอายุ').nth(lotIndex).fill('2099-01-01');
      await receiptLots.getByLabel('ตำแหน่งจัดเก็บ').nth(lotIndex).selectOption(location);
      await receiptLots.getByLabel('จำนวน LOT นี้').nth(lotIndex).fill(String(lotIndex + 1));
    }
    await receiving.getByRole('button', { name: 'ตรวจแล้ว', exact: true }).click();
    await expect(receiving).toHaveCount(0);
  }
  await finalize();
  await expect(page).toHaveURL(/result=approved/);
  await expect.poll(() => getBalances(foundProduct)).toEqual([1, 2]);
  expect(await getBalances(zeroProduct)).toEqual([]);
  expect(await getBalances(receivingProduct)).toEqual([1, 2]);
  await page.reload();
  await expect(zero).toBeVisible();
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.screenshot({ path: testInfo.outputPath('count-finalized-desktop.png'), fullPage: true });
  expect(errors).toEqual([]);
});
