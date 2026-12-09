import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';

type Order = { id: string; po_number: string };

function checked<T>({ data, error }: { data: T; error: { message: string } | null }) {
  if (error) throw new Error(error.message);
  return data;
}

test('saved purchase orders render and export across identities and screen sizes', async ({ browser, page, request }, testInfo) => {
  test.setTimeout(180_000);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const password = process.env.CI_E2E_PASSWORD;
  if (!url || !key || !serviceKey || !password || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
    throw new Error('Disposable local Supabase required');
  }
  if (testInfo.project.use.baseURL && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(testInfo.project.use.baseURL).hostname)) {
    throw new Error('Disposable local app required');
  }
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const adminId = process.env.CI_PO_E2E_ADMIN ?? 'e2eadmin';
  const email = (id: string) => `ephis.${id}@chem-immuno.internal`;
  const loginClient = async (id: string) => {
    const client = createClient(url, key, options);
    expect((await client.auth.signInWithPassword({ email: email(id), password })).error).toBeNull();
    return client;
  };
  const admin = await loginClient(adminId);
  const service = createClient(url, serviceKey, options);
  const prefix = 'poqa' + randomUUID().slice(0, 8);
  const signer = prefix + 'a';
  const seller = prefix + 'b';
  const outsider = prefix + 'c';
  const adminViewer = prefix + 'd';
  const signerName = 'นายทดสอบ ชื่อและนามสกุลสำหรับตรวจสอบใบสั่งซื้อ';
  for (const [id, display, role, warehouses] of [
    [signer, signerName, 'staff', [1]],
    [seller, 'ผู้แทนทดสอบ', 'viewer', [1]],
    [outsider, 'ผู้อ่านนอกคลัง', 'viewer', [2]],
    [adminViewer, 'ผู้ดูแลระบบทดสอบ', 'admin', [1, 2]],
  ] as const) {
    expect((await service.auth.admin.createUser({ email: email(id), password, email_confirm: true })).error).toBeNull();
    checked(await admin.rpc('ci_provision_user', { p_ephis_id: id, p_display_name: display, p_role: role, p_warehouse_ids: warehouses, p_active: true }));
  }
  checked(await admin.rpc('ci_set_po_confirmation_permission', { p_ephis_id: seller, p_enabled: true }));
  const buyer = await loginClient(signer);
  const sellerClient = await loginClient(seller);
  async function signature(width: number, height: number) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 100 100" preserveAspectRatio="none"><path d="M7,70 Q16,10 28,76 T50,48 T65,57 T92,32" fill="none" stroke="#15344C" stroke-width="3"/></svg>`;
    return 'data:image/png;base64,' + (await sharp(Buffer.from(svg)).png().toBuffer()).toString('base64');
  }
  const horizontal = await signature(440, 130);
  const vertical = await signature(100, 310);
  checked(await sellerClient.rpc('ci_save_my_signature', { p_png: vertical }));

  const longName = 'น้ำยาตรวจวิเคราะห์เคมีคลินิกสำหรับงานเทคนิคการแพทย์ พร้อมข้อมูลชื่อเต็มยาวหลายบรรทัดและรายละเอียดที่ต้องพิมพ์ทั้งหมด';
  const packing = '500 tests x 4\nบรรจุแยก 4 แพ็ก\nLOT พร้อมเอกสารรับรอง';
  const products: string[] = [];
  for (let index = 0; index <= 50; index++) {
    products.push(checked(await admin.rpc('ci_create_product', { p_data: {
      warehouse_id: 1, product_type: 'reagent', source_name: `PO QA ${index}`,
      display_name: index % 4 === 0 ? longName : 'น้ำยาทดสอบ CHEMISTRY CALIBRATOR',
      packing_size_raw: index % 3 === 0 ? packing : '500 tests',
      current_ref: `${prefix}-ref-${index}`, manufacturer_barcode: `${prefix}-barcode-${index}`,
    } })));
  }
  const templateName = `รายการสั่งซื้อน้ำยาประจำเดือนสำหรับงานเคมีคลินิกและภูมิคุ้มกันวิทยา ${prefix}`;
  const template = checked(await admin.rpc('ci_save_purchase_order_template', { p_data: { name: templateName, product_ids: products } }));
  const order = async (count: number, png: string | null, confirm = true) => {
    if (png) checked(await buyer.rpc('ci_save_my_signature', { p_png: png }));
    else checked(await buyer.rpc('ci_clear_my_signature'));
    return checked(await buyer.rpc('ci_save_purchase_order', { p_data: {
      client_key: randomUUID(), template_id: template, confirm, use_saved_signature: confirm,
      lines: products.slice(0, count + 1).map((id, index) => ({ product_id: id, order_quantity: index ? 24 : 0 })),
    } })) as Order;
  };
  async function login(tab: Page, ephis: string) {
    await tab.goto('/login');
    await tab.getByRole('textbox', { name: 'Ephis ID' }).fill(ephis);
    await tab.getByRole('textbox', { name: 'รหัสผ่าน' }).fill(password!);
    await tab.getByRole('button', { name: 'เข้าสู่ระบบ' }).click();
    await expect(tab).toHaveURL(/\/$/);
  }
  await login(page, adminViewer);
  // 51 real catalog fixtures detect truncation in both PO and shared picker.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/purchase-orders');
  const poSearch = page.getByLabel('ค้นหาน้ำยาเพื่อเพิ่ม', { exact: true });
  await poSearch.fill('CHE');
  const results = page.getByRole('list', { name: 'ผลการค้นหา' });
  const visibleOptions = results.getByRole('button');
  const totalMatches = await visibleOptions.count();
  expect(totalMatches).toBeGreaterThan(50);
  const last = visibleOptions.last();
  const lastCode = (await last.locator('span.tabular-nums').innerText()).trim();
  await last.click();
  await expect(visibleOptions).toHaveCount(totalMatches - 1);
  await expect(results.getByText(lastCode, { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'นำ '+lastCode+' ออก', exact: true }).filter({visible:true}).click();
  await expect(visibleOptions).toHaveCount(totalMatches);
  await expect(results.getByText(lastCode, { exact: true })).toHaveCount(1);
  await page.goto('/issue');
  await page.getByRole('combobox', { name: /เลือกน้ำยา/ }).fill('CHE');
  const issueOptions = page.getByRole('listbox', { name: 'ผลค้นหาน้ำยา' }).getByRole('option');
  expect(await issueOptions.count()).toBeGreaterThan(50);
  await issueOptions.last().click();
  await expect(page).toHaveURL(/product=/);
  const cases = [
    [1, horizontal], [10, vertical], [20, null], [21, horizontal],
    [21, null], [22, null], [30, vertical], [50, horizontal],
  ] as const;
  let signed!: Order;
  for (const [count, png] of cases) {
    const saved = await order(count, png);
    if (count === 21 && png) signed = saved;
    await page.goto(`/purchase-orders/${saved.id}`);
    const image = page.getByRole('img', { name: 'ลายเซ็นผู้สั่งซื้อ' });
    await expect(image).toHaveCount(png ? 1 : 0);
    if (png) {
      await expect(image).toHaveAttribute('src', png);
      expect(await image.evaluate(async (img: HTMLImageElement) => {
        await img.decode();
        const { width, height } = img.getBoundingClientRect();
        return width <= 168 && height <= 68 && Math.abs(width / height - img.naturalWidth / img.naturalHeight) < 0.01;
      })).toBe(true);
    }
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('.po-print-table tbody tr:visible')).toHaveCount(count);
    await expect(page.getByRole('button', { name: 'Export Excel' })).toBeHidden();
    await expect(page.getByText(`รวม ${count} รายการ · หน่วยนับตามทะเบียนน้ำยา`)).toBeVisible();
    const geometry = await page.locator('.po-document').evaluate(document => {
      const table = document.querySelector('table')!.getBoundingClientRect();
      const summary = document.querySelector('.po-summary')!.getBoundingClientRect();
      const signature = document.querySelector('.po-signature')!.getBoundingClientRect();
      return [summary.top - table.bottom, signature.top - summary.bottom];
    });
    expect(geometry[0]).toBeGreaterThanOrEqual(12);
    expect(geometry[1]).toBeGreaterThanOrEqual(0);
    await page.evaluate(() => document.fonts.ready);
    const pdf = await page.pdf({ path: testInfo.outputPath(count === 21 && !png ? 'po-21-unsigned.pdf' : `po-${count}.pdf`), preferCSSPageSize: true, printBackground: true });
    const pages = (await PDFDocument.load(pdf)).getPages();
    expect(pages.length).toBeGreaterThan(0);
    if (count === 1) expect(pages.length).toBe(1);
    if (count >= 21) expect(pages.length).toBeGreaterThan(1);
    for (const printed of pages) {
      expect(Math.abs(printed.getWidth() - 595)).toBeLessThan(2);
      expect(Math.abs(printed.getHeight() - 842)).toBeLessThan(2);
    }
    await page.emulateMedia({ media: 'screen' });
  }

  checked(await buyer.rpc('ci_clear_my_signature'));
  const orderPath = `/purchase-orders/${signed.id}`;
  const exportPath = `/api${orderPath}/excel`;
  const draft = await order(1, null, false);
  expect((await request.get(exportPath)).status()).toBe(401);
  expect((await page.request.get(`/api/purchase-orders/${draft.id}/excel`)).status()).toBe(404);
  const original = await page.request.get(exportPath);
  expect(original.status()).toBe(200);
  expect(original.headers()['cache-control']).toBe('private, no-store');
  expect(original.headers()['content-disposition']).toContain(encodeURIComponent(`ใบสั่งซื้อ-${signed.po_number}.xlsx`));
  checked(await admin.rpc('ci_update_product', { p_id: products[1], p_data: { display_name: 'Changed after order', packing_size_raw: 'Changed after order', active: false } }));
  checked(await admin.rpc('ci_save_reorder_settings', { p_product_id: products[1], p_data: { mode: 'manual', manual_rop_packs: 123.75, order_pack_quantity: 1 } }));

  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(orderPath);
  await expect(page.getByRole('img', { name: 'ลายเซ็นผู้สั่งซื้อ' })).toHaveAttribute('src', horizontal);
  const button = page.getByRole('button', { name: 'Export Excel' });
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: testInfo.outputPath('po-export-mobile.png') });
  const downloadEvent = page.waitForEvent('download');
  await button.click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe(`ใบสั่งซื้อ-${signed.po_number}.xlsx`);
  const file = testInfo.outputPath(download.suggestedFilename());
  await download.saveAs(file);
  const before = new ExcelJS.Workbook();
  const after = new ExcelJS.Workbook();
  await before.xlsx.load(Uint8Array.from(await original.body()).buffer);
  await after.xlsx.load(Uint8Array.from(await readFile(file)).buffer);
  const sheet = after.getWorksheet('ใบสั่งซื้อ')!;
  expect(sheet.getSheetValues()).toEqual(before.getWorksheet('ใบสั่งซื้อ')!.getSheetValues());
  expect(sheet.getRow(10).values).toEqual([undefined, 1, expect.stringContaining('น้ำยาทดสอบ'), 0, 0, 'ยังไม่กำหนด', 24, 'แพ็ก']);
  expect(sheet.rowCount).toBe(30);
  expect(sheet.getImages()).toHaveLength(0);

  await page.goto('/purchase-orders/history');
  await page.getByRole('searchbox', { name: 'ค้นหาใบสั่งซื้อ' }).fill(signed.po_number);
  for (const width of [1920, 1440, 1366, 768, 390, 430]) {
    await page.setViewportSize({ width, height: 900 });
    const number = page.getByText(signed.po_number, { exact: true }).filter({ visible: true });
    await expect(number).toBeVisible();
    expect(await number.evaluate(node => getComputedStyle(node).whiteSpace)).toBe('nowrap');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`po-history-${width}.png`) });
  }
  await page.getByRole('button', { name: 'รอยืนยัน', exact: true }).click();
  await expect(page.getByText(signed.po_number, { exact: true }).filter({ visible: true })).toBeVisible();
  const sellerPage = await browser.newPage({ baseURL: testInfo.project.use.baseURL });
  const outsiderPage = await browser.newPage({ baseURL: testInfo.project.use.baseURL });
  try {
    await login(sellerPage, seller);
    await sellerPage.goto(orderPath);
    await expect(sellerPage.getByRole('img', { name: 'ลายเซ็นผู้สั่งซื้อ' })).toHaveAttribute('src', horizontal);
    await expect(sellerPage.getByRole('img', { name: 'ลายเซ็นผู้แทนขาย' })).toHaveCount(0);
    await sellerPage.getByRole('button', { name: 'ยืนยันใบสั่งซื้อ', exact: true }).click();
    await expect(sellerPage.getByRole('img', { name: 'ลายเซ็นผู้แทนขาย' })).toHaveAttribute('src', vertical);
    await sellerPage.reload();
    await expect(sellerPage.getByRole('img', { name: 'ลายเซ็นผู้แทนขาย' })).toHaveAttribute('src', vertical);
    await expect(sellerPage.locator('.po-footer .po-signature').last()).toContainText('ผู้แทนทดสอบ');
    await sellerPage.emulateMedia({ media: 'print' });
    expect(await sellerPage.locator('.po-footer .po-signature').evaluateAll(nodes => nodes[1].getBoundingClientRect().top > nodes[0].getBoundingClientRect().bottom)).toBe(true);
    await sellerPage.emulateMedia({ media: 'screen' });
    expect((await sellerPage.request.get(exportPath)).status()).toBe(200);
    await login(outsiderPage, outsider);
    expect((await outsiderPage.request.get(exportPath)).status()).toBe(404);
  } finally {
    await sellerPage.close();
    await outsiderPage.close();
  }
});
