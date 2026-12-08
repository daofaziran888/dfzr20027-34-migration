import { chromium } from 'playwright'
import fs from 'node:fs'
const LIBPATH = fs.readFileSync('/workspace/.verify/libpath.txt', 'utf8').trim()
const browser = await chromium.launch({
  executablePath: '/home/node/.cache/ms-playwright/chromium-1140/chrome-linux/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'], env: { ...process.env, LD_LIBRARY_PATH: LIBPATH }, headless: true,
})
const ctx = await browser.newContext()
const page = await ctx.newPage()
page.on('console', m => console.log('[console]', m.type(), m.text().slice(0, 500)))
page.on('pageerror', e => console.log('[pageerror]', e.message))
await page.goto('http://127.0.0.1:5173/warehouse', { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(300)
const out = await page.evaluate(async () => {
  const core = await import('http://127.0.0.1:5173/desk/core.js?z=' + Date.now())
  const report = { OBS: core.OBS_STORE, SOURCE: core.SOURCE_STORE, VER: core.NOTEBOOK_SCHEMA_VERSION }
  await new Promise((res) => { const d = indexedDB.deleteDatabase('field-notebook-v1'); d.onsuccess = d.onblocked = d.onerror = () => res() })
  const result = await new Promise((resolve) => {
    const q = indexedDB.open('field-notebook-v1', 2)
    q.onupgradeneeded = () => {
      const db = q.result
      report.oldVersion = q.oldVersion
      try {
        report.containsBefore = db.objectStoreNames.contains(core.OBS_STORE)
        const os = db.createObjectStore(core.OBS_STORE, { keyPath: 'id' })
        report.obsCreated = !!os
        const ss = db.createObjectStore(core.SOURCE_STORE, { keyPath: 'sourceKey' })
        ss.createIndex('originalId', 'originalId')
        report.sourceCreated = true
      } catch (e) { report.upgradeError = e.message + ' | ' + e.stack?.slice(0, 300) }
    }
    q.onsuccess = () => {
      report.storesAfter = [...q.result.objectStoreNames]
      q.result.close()
      resolve(report)
    }
    q.onerror = () => resolve({ ...report, openError: String(q.error) })
  })
  return result
})
console.log('RESULT', JSON.stringify(out, null, 2))
await browser.close()
