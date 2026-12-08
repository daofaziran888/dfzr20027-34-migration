/**
 * 补充验收：旧窗口真实「导出日志」下载 -> 新工作台导入该导出原件 -> 核验；
 * 以及离线重开后回执与原件仍在（SW 缓存 + IndexedDB）。
 */
import { chromium } from 'playwright'
import fs from 'node:fs'
import path from 'node:path'

const BASE = process.env.BASE || 'http://127.0.0.1:5173'
const LIBPATH = fs.readFileSync('/workspace/.verify/libpath.txt', 'utf8').trim()
const DL_DIR = '/workspace/.verify/downloads'
fs.mkdirSync(DL_DIR, { recursive: true })

const P05_A = { id: 'P05-EXP-01', site: 'P05 五号闸口', note: '导出链材料一', point: { lat: 24.31, lon: 113.51, accuracy: 8 }, created: '2026-09-02T01:02:03.000Z' }
const P05_B = { id: 'P05-EXP-02', site: 'P05 五号闸口', note: '导出链材料二', point: { lat: 24.32, lon: 113.52, accuracy: 11 }, created: '2026-09-02T02:03:04.000Z' }

let pass = 0, fail = 0
const check = (n, c, x = '') => { if (c) { pass++; console.log('  ✓', n) } else { fail++; console.log('  ✗', n, x) } }

const browser = await chromium.launch({
  executablePath: '/home/node/.cache/ms-playwright/chromium-1140/chrome-linux/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'], env: { ...process.env, LD_LIBRARY_PATH: LIBPATH }, headless: true,
})
try {
  // A 上下文：播种并从旧窗口真实导出
  const ctxA = await browser.newContext({ acceptDownloads: true, viewport: { width: 390, height: 844 } })
  const seed = await ctxA.newPage()
  await seed.goto(`${BASE}/warehouse`, { waitUntil: 'domcontentloaded' })
  await seed.waitForTimeout(300)
  await seed.evaluate((rows) => new Promise((resolve, reject) => {
    const req = indexedDB.open('field-notebook-v1', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('observations', { keyPath: 'id' })
    req.onsuccess = () => {
      const db = req.result; const tx = db.transaction('observations', 'readwrite')
      rows.forEach(r => tx.objectStore('observations').put(r))
      tx.oncomplete = () => { db.close(); resolve() }; tx.onerror = () => reject(tx.error)
    }
    req.onerror = () => reject(req.error)
  }), [P05_A, P05_B])
  await seed.close()

  const legacy = await ctxA.newPage()
  await legacy.goto(`${BASE}/desk/legacy/index.html`, { waitUntil: 'domcontentloaded' })
  await legacy.waitForFunction(() => !!window.FieldNotebookV1)
  const [download] = await Promise.all([
    legacy.waitForEvent('download', { timeout: 15000 }),
    legacy.click('#export'),
  ])
  const file = path.join(DL_DIR, 'field-notebook.json')
  await download.saveAs(file)
  const exported = JSON.parse(fs.readFileSync(file, 'utf8'))
  check('旧窗口导出为 JSON 数组且含两条 P05 原 ID/坐标/时间',
    Array.isArray(exported) && exported.length === 2 &&
    exported.some(r => r.id === 'P05-EXP-01' && r.created === P05_A.created && r.point.lat === P05_A.point.lat) &&
    exported.some(r => r.id === 'P05-EXP-02'), JSON.stringify(exported?.map?.(r => r.id)))
  await ctxA.close()

  // B 上下文：全新设备，仅拿到导出文件，导入新版并核验
  const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await ctxB.newPage()
  await page.goto(`${BASE}/desk/index.html`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => !!window.FieldNotebook)
  await page.waitForFunction(() => document.querySelector('#migration-state')?.dataset.kind === 'done')
  await page.setInputFiles('#import-file', { name: 'field-notebook.json', mimeType: 'application/json', buffer: fs.readFileSync(file) })
  await page.waitForSelector('[data-testid="source-card"][data-original-id="P05-EXP-01"]')
  const result = await page.evaluate(async () => {
    const a = await window.FieldNotebook.claim({ id: 'P05-EXP-01' })
    const b = await window.FieldNotebook.claim({ id: 'P05-EXP-02' })
    const dup = await window.FieldNotebook.claim({ id: 'P05-EXP-01' })
    const s = await window.FieldNotebook.status()
    return { a: a.ok, b: b.ok, dup: dup.duplicate, receipts: s.receipts.length, tasks: s.tasks.length, time: a.receipt.originCreated }
  })
  check('导入真实导出文件后两份 P05 可核验且双领幂等',
    result.a && result.b && result.dup && result.receipts === 2 && result.tasks === 2 && result.time === P05_A.created,
    JSON.stringify(result))

  // 等待 SW 接管后离线重开
  await page.waitForFunction(async () => {
    const reg = await navigator.serviceWorker.getRegistration()
    return !!reg && !!navigator.serviceWorker.controller
  }, null, { timeout: 15000 }).catch(() => {})
  await ctxB.setOffline(true)
  let offlineOk = true, offlineErr = ''
  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 })
    await page.waitForFunction(() => !!window.FieldNotebook, { timeout: 15000 })
    const st = await page.evaluate(() => window.FieldNotebook.status())
    check('离线重开后回执仍为 2、原件仍可列', st.receipts.length === 2 && st.observations.length === 0 && st.sources.length === 2,
      `r=${st.receipts.length} src=${st.sources.length} obs=${st.observations.length}`)
    const cards = await page.locator('[data-testid="receipt-card"]').count()
    check('离线界面渲染两张回执卡', cards === 2, `cards=${cards}`)
  } catch (e) { offlineOk = false; offlineErr = e.message }
  check('离线重开页面本身可加载（SW 缓存）', offlineOk, offlineErr)
  await ctxB.setOffline(false)
  await ctxB.close()
} finally {
  await browser.close()
}
console.log(`\n导出链/离线：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)
