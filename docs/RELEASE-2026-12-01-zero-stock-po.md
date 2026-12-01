# ตรวจนับยอด 0 และเอกสารใบสั่งซื้อ — 1 ธันวาคม 2569

ผล NO-GO ด้านล่างเป็นบันทึกรอบ implementation เดิม ผลประเมิน release ล่าสุดตามเกณฑ์ Owner อยู่ใน [Final Preflight](RELEASE-PREFLIGHT-2026-12-01.md)

สถานะสำหรับการนำขึ้น Production: **NO-GO — BLOCKERS REMAINING**

พัฒนาครบทั้ง 4 งานใน branch `feat/zero-count-po-exports-20261201` แต่ยังไม่ merge, push, apply migration หรือ deploy ทั้ง Production และ Preview ไม่มีการเขียนข้อมูลทดสอบลง Production

## 1. ผลงานและหลักฐาน

| งาน | สถานะการพัฒนา | หลักฐาน |
|---|---|---|
| 1 — ตรวจนับยอด 0 | ทำแล้วและทดสอบบนเครื่อง | [ภาพตรวจนับและผลเบราว์เซอร์](evidence/2026-12-01/stock-count/README.md), `tests/db/zero-stock-count.test.ts`, `tests/e2e/zero-stock-count.spec.ts` |
| 2 — ขยายหน้าใบสั่งซื้อ | ทำแล้ว | [Desktop และ Mobile](evidence/2026-12-01/purchase-orders/README.md) ตรวจ 1920/1440/1366/768/390/430 px |
| 3 — PDF และลายเซ็น | ทำแล้ว | [PDF จริง 21 รายการ มีลายเซ็น](evidence/2026-12-01/purchase-orders/po-21-signed.pdf), [ไม่มีลายเซ็น](evidence/2026-12-01/purchase-orders/po-21-unsigned.pdf), [ผลตรวจหลายหน้า](evidence/2026-12-01/purchase-orders/pdf-checks.txt) |
| 4 — Export Excel | ทำแล้ว | [XLSX ที่ดาวน์โหลดจริง](evidence/2026-12-01/purchase-orders/ใบสั่งซื้อ-PO-2569-0004.xlsx), `tests/inventory/purchase-order-workbook.test.ts`, `tests/e2e/purchase-orders.spec.ts` |

ข้อมูลในภาพ PDF และ Excel เป็นข้อมูลทดสอบสมมติ ไม่มีข้อมูลผู้ป่วยหรือลายเซ็นของบุคลากรจริง

## 2. ตรวจสอบฐานก่อนเริ่มแก้ไข

- Working tree เดิมสะอาด อยู่ที่ `codex/phase1-inventory` / `ceb6ff4` ซึ่งเก่ากว่า `main` จึงสร้าง branch ใหม่จาก `origin/main` ที่ `ce8737f69763ba7f7143bf64bb68ffe1b6c89b9e` โดยไม่เขียนทับ branch เดิม
- GitHub Production deployment `8100790611` สถานะ success ใช้ SHA เดียวกัน วันที่ 27 พฤศจิกายน 2569; ตรวจผ่าน GitHub เนื่องจากบัญชี Vercel connector ที่เชื่อมอยู่ไม่พบโครงการนี้
- PR ที่เปิดอยู่ก่อนเริ่มงาน: #1 `chore: finalize app icon and pwa branding` จาก branch `main` ไม่ได้แก้ไขหรือ merge
- อ่าน AGENTS.md, README, เอกสารแผน/การปล่อยรุ่นเดิม และคู่มือ Next.js ใน `node_modules/next/dist/docs/` ใช้ UX UI Pro Max และ Impeccable ตามคำขอ
- ตรวจ Production แบบ read-only: CHE มี active products 104, positive LOT/location balances 84, zero products 30; IMM มี 73, 69, 10 ตามลำดับ
- เนื้อหา function `ci_create_stock_count_round`, `ci_finalize_stock_count_round`, `ci_save_purchase_order` ที่ใช้งานจริงตรงกับ base `main` ทุกบรรทัดเมื่อปรับ CRLF/LF ให้ตรงกัน

## 3. สาเหตุและสิ่งที่เปลี่ยน

### ตรวจนับคลัง

ฟังก์ชันรุ่นใหม่ที่หน้าเว็บเรียกจริงคือ `ci_create_stock_count_round` ซึ่งยังกรอง `balance > 0` เช่นเดียวกับ entry point เดิม ไม่ใช่เพียงปัญหาซ่อนข้อมูลบนหน้าเว็บ

- คง `ci_stock_count_lines` สำหรับยอดบวกตาม LOT/ตำแหน่ง และเพิ่ม `ci_stock_count_product_checks` แยกต่างหากสำหรับ active product ที่ไม่มียอดบวก รวมผลิตภัณฑ์ที่ไม่เคยมี balance
- ไม่ลดข้อบังคับ LOT/location เดิม ไม่สร้าง LOT สมมติ และไม่เพิ่มรายการเข้า draft/approved rounds เดิมย้อนหลัง
- ขอบเขต all/group/products ใช้ product master; location scope ใช้ default location ที่ active และสัมพันธ์กับ warehouse ถูกต้อง รวมชั้นในตู้ ไม่กระจาย product เดียวไปทุกตำแหน่ง
- ยอดบวกของ product ที่ปิดใช้งานยังตรวจได้และมีข้อความให้ตรวจสอบความผิดปกติ ส่วน inactive product ยอด 0 ไม่เพิ่มเข้ารอบใหม่
- การตรวจว่าไม่มีของบันทึกเป็น 0 ได้ทันที การพบของต้องระบุ LOT/expiry/location/quantity รองรับหลาย LOT ตรวจยอดรวมและ LOT เดิมก่อนบันทึก
- ก่อนอนุมัติ เก็บเฉพาะ evidence ในรอบตรวจนับ ยังไม่สร้าง LOT ใหม่หรือ movement; เมื่อจบรอบจึง resolve LOT ที่แท้จริงภายใต้ product locks และใช้ `add_movement` เดิม
- ตรวจ movement count ของทั้ง product ภายใน scope เพื่อจับ receipt ของ LOT ใหม่ระหว่างนับ เปิดเฉพาะรายการขัดแย้งให้ตรวจใหม่ และไม่ปรับยอดรายการใดในครั้งนั้น
- เมื่อยอดรวมเท่าเดิมแต่ LOT/ตำแหน่งต่างกัน สรุปและ progress ยังนับว่าเป็นรายการที่จะปรับยอด
- การอนุมัติซ้ำไม่สร้าง adjustment ซ้ำ; legacy approval ไม่สามารถอนุมัติแยกสมาชิกจนรอบที่มี product checks ค้างอยู่คนละสถานะได้
- การสร้างรอบซ้อนด้วยคนละ client key ถูก serialize ตาม warehouse ก่อนตรวจ open rounds
- หน้าเดิมยังค้นหา ตรวจแล้ว/แก้ไข ซ่อนรายการ บันทึก ตรวจบางส่วน และกลับมาตรวจต่อได้ ใช้ revision ของผล finalize เพื่อไม่แสดงข้อมูลเก่าหลัง recount ซ้ำ

### หน้าใบสั่งซื้อและ PDF

- เอา max-width ออกเฉพาะ layout ของโมดูล PO ไม่แก้ sidebar หรือ layout ของโมดูลอื่น
- ตาราง desktop คง column เดิมและ font size เดิม เลขที่ วันที่ badge และปุ่มไม่ตัดบรรทัด; ชื่อยาวอ่านได้เต็มและใช้ card บนจอแคบ
- ทำซ้ำปัญหาจาก PDF จริงก่อนแก้: print layout แบบ grid ร่วมกับ wrapper overflow/surface fragmentation ทำให้ข้อความหลังตารางซ้อนกับตารางที่แบ่งหน้า
- print ของ PO ใช้ normal flow, wrapper ไม่ clip, table header ซ้ำ, summary/footer อยู่หลังตาราง มีระยะ 14px และย้ายทั้งส่วนลงนามไปหน้าถัดไปเมื่อพื้นที่ไม่พอ
- ไม่เปลี่ยน font กลางหรือ renderer ของ PDF อื่น

### ลายเซ็น

- ใช้ระบบ `ci_user_signatures` เดิม ไม่เพิ่ม upload workflow
- เก็บ `signer_name_snapshot` และ `signature_png_snapshot` พร้อม `confirmed_by`/`confirmed_at` ที่มีอยู่แล้ว ใน transaction ยืนยันเดียวกัน เลือกข้อมูลจาก `auth.uid()` เท่านั้น
- สิทธิ์เดิมอนุญาตให้ผู้สร้าง draft ยืนยัน draft ของตนเองเท่านั้น คงสิทธิ์นี้ไว้ ไม่เพิ่มสิทธิ์ให้คนอื่นเซ็นแทน
- การยืนยันในแอปรุ่นใหม่ส่ง intent ใช้ลายเซ็นที่บันทึกไว้หลังแสดงคำแจ้งใน confirmation dialog เดิม แอปรุ่นเก่าที่ไม่ส่ง intent ต้องไม่แนบ PNG โดยเงียบ ๆ ระหว่างช่วง rollout
- ชื่อ/PNG/ผู้ยืนยัน/เวลายืนยันที่บันทึกแล้วแก้ไม่ได้จากการเปลี่ยนหรือลบลายเซ็นในบัญชี; ผู้เปิดเอกสารและผู้แทนขายไม่เป็นแหล่งเลือกลายเซ็น
- เอกสารเดิมไม่ backfill ลายเซ็น ไม่มีลายเซ็นก็สั่งซื้อและพิมพ์เส้นประได้ตามเดิม

### Excel

- Endpoint `GET /api/purchase-orders/[id]/excel` ใช้ session client และ `loadOrder` เดียวกับหน้าเอกสาร ไม่ใช้ service role เพื่อหลีกเลี่ยง RLS
- สร้าง XLSX จริงด้วย ExcelJS จาก saved snapshot เท่านั้น ชื่อ sheet `ใบสั่งซื้อ` และชื่อไฟล์ใช้เลข PO จริง
- แสดงเฉพาะยอดสั่งซื้อ >0 ตามลำดับที่บันทึกไว้ ใช้ helper เดียวกับ PDF ข้อมูลไม่เปลี่ยนตาม stock/ROP/product/template ปัจจุบัน
- 7 columns ตามคำขอ ตัวเลขเป็น number จริง ROP null แสดงยังไม่กำหนด หน่วยแยก column ข้อความไม่กลายเป็นสูตร
- ขนาดบรรจุและชื่อ wrap ได้ freeze headers, repeat print titles, print area และ highlight column ยอดสั่งซื้อทั้ง header/data ด้วย `#FFF4CC` ตัวหนา
- มี loading/error state ป้องกันกดซ้ำ ดาวน์โหลดในหน้าเดิม ไม่ฝังลายเซ็นใน workbook และไม่พิมพ์ controls ลง PDF

## 4. ไฟล์และฐานข้อมูล

เพิ่ม:

- `supabase/migrations/20261201100000_ci_zero_stock_product_checks.sql`
- `supabase/migrations/20261201110000_ci_po_signature_snapshot.sql`
- `src/components/count-found-lots.tsx`
- `src/lib/purchase-order-workbook.ts`
- `src/app/api/purchase-orders/[id]/excel/route.ts`
- `tests/db/zero-stock-count.test.ts`
- `tests/inventory/purchase-order-workbook.test.ts`
- `tests/e2e/zero-stock-count.spec.ts`, `tests/e2e/purchase-orders.spec.ts`
- แผนใน `docs/superpowers/plans/` และหลักฐานใน `docs/evidence/2026-12-01/`

แก้ไข:

- count pages, `stock-counts` action, `stock-count`/`stock-count-data`, create form/checklist, และ messages
- PO layout, document/editor/history, data/types/helpers, action ยืนยัน และ signature settings copy
- CSS เฉพาะ PO; unit/count และ seller/signature DB tests
- `.gitignore`, eslint และ tsconfig เพื่อกัน `.local-qa/` ซึ่งเก็บ runtime/credentials ทดสอบบนเครื่อง ไม่เข้าระบบ build/lint/Git
- `next-env.d.ts` เปลี่ยนโดย Next.js build ตาม generated types

ฐานข้อมูล:

- เพิ่ม RLS read policy เฉพาะ warehouse บน `ci_stock_count_product_checks`; authenticated อ่านได้แต่เขียนตรงไม่ได้
- `ci_stock_count_locations` คืนเฉพาะ identity ตำแหน่ง/warehouse ที่อ่านได้และ active; junction table เดิมยังไม่มี direct grants
- ทุก RPC ใหม่มี public SECURITY INVOKER wrapper และ private implementation ที่กำหนด search_path ว่าง/revoke anon
- update create/finalize/progress และ legacy guard เฉพาะที่เกี่ยวข้อง; ไม่เขียน ledger หรือ balance ย้อนหลัง
- ไม่ขยาย RLS ของ PO หรือตารางลายเซ็น เพิ่ม trigger จับ snapshot และ wrapper สำหรับ intent ยืนยันเท่านั้น

## 5. ผลทดสอบ

| Test | ผล | รายละเอียด |
|---|---|---|
| Typecheck | PASS | `npm run typecheck` |
| Lint | PASS | 0 errors; 3 warnings เดิมใน dashboard ที่ไม่ได้แก้ไข |
| Unit | PASS | 271/271 |
| Database ทั้งชุด | FAIL — baseline เดิม | 137/160 ผ่าน, 23 failures; unchanged base 124/147 ผ่าน, 23 failures กลุ่มเดียวกัน ไม่มี failure ใหม่ |
| DB ที่เกี่ยวข้อง | PASS | zero checks, upgrade, rollback, RLS, partial/recount, sibling guard, unique-key creation; count rounds เดิม/unified/PO signature และ seller |
| Concurrency ที่เพิ่ม/เกี่ยวข้อง | PASS | double finalize, concurrent unique creation keys, PO confirmation/idempotency; gate เดิมเรื่อง over-issue ล้มจาก LOT fixture หมดอายุเหมือน base |
| Build | PASS | `npm run build` Next.js 16.3.6 |
| Browser ที่เกี่ยวข้อง | PASS | Playwright 2/2 บนฐานข้อมูลใหม่ที่มี migration สุดท้าย: login, count/receipts/recounts, PO/seller, unauthorized export; [ผลรันร่วม](evidence/2026-12-01/browser-results.txt) และ [ยืนยันผ่าน dialog จริงเทียบ old payload](evidence/2026-12-01/signature-consent-results.txt) |
| PDF Visual QA | PASS | 1/10/20/21/22/30/50 รายการ, long names/packing, signed/unsigned, multi-page, ตรวจ PDF จริงและภาพ render |
| Excel Verification | PASS | ExcelJS อ่านไฟล์จริง ตรวจ data types/format/null/zero exclusion/formula-looking text/snapshot stability/permissions |
| Mobile emulation | PASS | Chromium 390/430 และ PO export บน WebKit iPhone 13 / Chromium Pixel 7 |
| Full storage-dependent browser regression | NOT RUN | native local runtime ไม่มี Supabase Storage; ไม่ใช้ Production ทดแทน |
| โทรศัพท์ iOS จริง / Microsoft Excel GUI | NOT RUN | ไม่มีการทดสอบบนอุปกรณ์หรือโปรแกรมจริง |

ฐานข้อมูลทดสอบทุกชุดเป็น disposable database บน loopback ของ PostgreSQL 17.11 เท่านั้น มี pgcrypto; ไม่แตะ installed service/data cluster เดิม สำหรับ Auth บน Windows ใช้ upstream v2.199.0 โดยตัด Unix socket option SO_REUSEPORT เฉพาะ runtime ทดสอบ ไม่เปลี่ยน auth handlers ตัว PostgREST เป็น 16.6

[บันทึก build/unit/lint/database และรายการ failure เทียบ base](evidence/2026-12-01/verification/database-comparison.json) อยู่ในโฟลเดอร์ verification เดียวกัน ไม่มี failure ใหม่และไม่มีการลบ test เดิม

คำสั่งที่ทำซ้ำได้เมื่อมี runtime ทดสอบบนเครื่อง:

```powershell
npm run typecheck
npm run lint
npm run test:unit
$env:CI_TEST_DATABASE_URL = 'postgresql://postgres@127.0.0.1:55442/postgres'
npm run test:db
npm run build
# ตั้งค่า local Supabase/App และบัญชีทดสอบก่อนเรียก Playwright
npx playwright test tests/e2e/zero-stock-count.spec.ts tests/e2e/purchase-orders.spec.ts
```

## 6. Release blockers และขั้นตอนหลัง Owner อนุญาต

1. Full DB gate ยังมี 23 baseline failures: receipt reversal capacity, expired-LOT fixtures/FEFO/over-issue, environment/location prerequisites, Morning Talk/security catalogs, ROP และ vendor policy assertions ต้องแยกแก้หรือประเมิน/ยอมรับโดย Owner ก่อน release ไม่ลบ ลด assertion หรือ skip test เพื่อให้ผ่าน
2. Production migration ledger ไม่ตรงกับชื่อ/version ใน repository หลายรายการตั้งแต่ 15 ตุลาคม และไม่มี 3 migration entries ของ 26 พฤศจิกายน ทั้งที่ function bodies และ schema ที่เกี่ยวข้องใช้งานอยู่จริง ล่าสุดใน ledger คือ `20261127025824_ci_po_seller_confirmation` ขณะที่ repo ใช้ `20261127095000_ci_po_seller_confirmation.sql` **ห้ามใช้ blind `supabase db push`** ต้อง reconcile schema/ledger/history และตรวจ diff/dry-run หลังได้รับอนุญาตก่อน
3. Full browser regression ที่ต้องใช้ Storage และการทดสอบอุปกรณ์จริงยังไม่รัน ระบุข้อจำกัดนี้ไว้ ไม่อ้างว่าผ่าน

Production preflight (read-only ก่อนอนุญาตเขียน):

- ตรวจ project ref ต้องเป็น `nivlnbaveanoawfbrmzz` และ Production deployment SHA/branch ยังตรงกับ release base หรือ rebase/retest หากมีงานใหม่
- ตรวจ migration ledger ทุก version เทียบ repository พร้อม definition ของ count/PO RPCs; ตรวจ prerequisite columns ของ count v2, shared locations, PO/seller, และ signatures
- ตรวจ absence ของ product-check table และ PO snapshot columns ก่อน apply; หากมีแล้วให้ตรวจ definition/history ไม่รันซ้ำ
- สำรอง schema public/ci_private และข้อมูลที่เกี่ยวข้อง เก็บ hash และมีแผน restore ก่อน mutation
- หลัง Owner อนุญาตและ reconcile แล้ว Apply `20261201100000` ตามด้วย `20261201110000` ผ่าน transaction จากนั้น deploy app commit ที่ review แล้ว ไม่ deploy preview
- ช่วง DB/app handoff ควรเลี่ยงเริ่มรอบนับใหม่จน app รุ่นใหม่ขึ้นครบ; old drafts/approved rounds ไม่เปลี่ยน และ old-app PO confirmation ที่ไม่ส่ง intent ไม่แนบ PNG

Post-deployment smoke: เปิดรอบเดิมแบบอ่านอย่างเดียว, สร้างรอบจริงครั้งถัดไปตรวจ coverage/ยอด 0, เปิด PO เก่า unsigned, PO จริงครั้งถัดไปตรวจผู้ลงนามและ PNG, เปิด PDF ด้วย Admin/ผู้แทนขายและ Export Excel; ห้ามสร้างข้อมูลปลอมบน Production เพื่อพิสูจน์ผล

Rollback: ย้อน app เป็น base `ce8737f` และคง additive schema/evidence ไว้ ห้าม drop evidence/ลายเซ็นหรือ reverse ledger เพื่อ rollback UI เก็บรอบที่สร้างด้วย logic ใหม่ไว้ ไม่ใช้ UI เก่าปิดรอบเหล่านี้ หากต้องคืน count RPCs ให้ทำ forward hotfix ที่รักษาข้อมูลใหม่ภายใต้การอนุมัติของ Owner

## 7. Git และข้อสรุป

- Branch: `feat/zero-count-po-exports-20261201`
- Base commit: `ce8737f69763ba7f7143bf64bb68ffe1b6c89b9e`
- Final commit: ดู SHA ที่รายงานพร้อมส่งงาน และ `git log -1` ของ branch นี้ (เอกสารรวมอยู่ใน commit เดียวกัน จึงไม่ฝัง hash ของตนเอง)
- ไม่มี push/merge/deploy และไม่มี Production migration applied
- ไม่มีการเปลี่ยนระบบรับเข้า เบิก โอน FEFO invoice/ledger/vendor-evaluation นอกขอบเขตนี้

**NO-GO — BLOCKERS REMAINING:** โค้ดและหลักฐานพร้อมให้ Owner ตรวจ แต่ยังไม่ผ่านเงื่อนไขปล่อย Production ตามข้อ 6
