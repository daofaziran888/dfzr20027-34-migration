import { chromium } from 'playwright'
import fs from 'node:fs'
const LIBPATH = fs.readFileSync('/workspace/.verify/libpath.txt', 'utf8').trim()
const browser = await chromium.launch({
  executablePath: '/home/node/.cache/ms-playwright/chromium-1140/chrome-linux/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'], env: { ...process.env, LD_LIBRARY_PATH: LIBPATH }, headless: true,
})
const ctx = await browser.newContext()
const page = await ctx.newPage()
page.on('console', m => console.log('[console]', m.type(), m.text().slice(0, 300)))
page.on('pageerror', e => console.log('[pageerror]', e.message))
await page.goto('http://127.0.0.1:5173/warehouse', { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(500)
const out = await page.evaluate(async () => {
  const log = []
  await new Promise((res) => { const d = indexedDB.deleteDatabase('field-notebook-v1'); d.onsuccess = d.onblocked = d.onerror = () => res() })
  // 直接监听一次裸 open v2 的 upgradeneeded oldVersion
  const bare = await new Promise((resolve) => {
    const q = indexedDB.open('field-notebook-v1', 2)
    q.onupgradeneeded = () => resolve({ oldVersion: q.oldVersion, newVersion: q.newVersion, storesAtUpgrade: [...q.result.objectStoreNames] })
    q.onsuccess = () => { const r = { oldVersion: q.oldVersion, storesAfter: [...q.result.objectStoreNames] }; q.result.close(); resolve(r) }
    q.onerror = () => resolve({ err: String(q.error) })
  })
  log.push(['bare-open', bare])
  await new Promise((res) => { const d = indexedDB.deleteDatabase('field-notebook-v1'); d.onsuccess = d.onblocked = d.onerror = () => res() })
  const mod = await import('http://127.0.0.1:5173/desk/store.js?probe=' + Date.now())
  let migErr = null, mig = null
  try { mig = await mod.notebook.runMigration() } catch (e) { migErr = e.message }
  const schema = await new Promise((resolve) => {
    const q = indexedDB.open('field-notebook-v1')
    q.onsuccess = () => { resolve({ version: q.result.version, stores: [...q.result.objectStoreNames] }); q.result.close() }
    q.onerror = () => resolve({ err: String(q.error) })
  })
  return { log, migErr, migSummary: mig?.summary, schema }
})
console.log('RESULT', JSON.stringify(out, null, 2))
await browser.close()
