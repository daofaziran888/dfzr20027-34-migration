import { chromium } from 'playwright'
import fs from 'node:fs'
const LIBPATH = fs.readFileSync('/workspace/.verify/libpath.txt', 'utf8').trim()
const browser = await chromium.launch({
  executablePath: '/home/node/.cache/ms-playwright/chromium-1140/chrome-linux/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'], env: { ...process.env, LD_LIBRARY_PATH: LIBPATH }, headless: true,
})
const ctx = await browser.newContext()
const page = await ctx.newPage()
page.on('console', m => { if (m.type() === 'error') console.log('[console.error]', m.text().slice(0, 400)) })
await page.goto('http://127.0.0.1:5173/desk/index.html', { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(4000)
const probe = await page.evaluate(() => new Promise((resolve) => {
  const req = indexedDB.open('field-notebook-v1')
  req.onsuccess = () => {
    const db = req.result
    resolve({ version: db.version, stores: [...db.objectStoreNames] })
    db.close()
  }
  req.onerror = () => resolve({ error: String(req.error) })
}))
console.log('PROBE', JSON.stringify(probe))
// 再看一次全新库升级路径：删除库后用 store 的 open 逻辑
await page.evaluate(() => new Promise((resolve) => {
  const del = indexedDB.deleteDatabase('field-notebook-v1')
  del.onsuccess = () => resolve('deleted')
  del.onerror = () => resolve('del err ' + del.error)
  del.onblocked = () => resolve('del blocked')
}))
const probe2 = await page.evaluate(() => new Promise((resolve) => {
  const req = indexedDB.open('field-notebook-v1', 2)
  req.onupgradeneeded = () => {
    const db = req.result
    db.createObjectStore('observations', { keyPath: 'id' })
    db.createObjectStore('sources', { keyPath: 'sourceKey' })
  }
  req.onsuccess = () => resolve({ version: req.result.version, stores: [...req.result.objectStoreNames] })
  req.onerror = () => resolve({ error: String(req.error) })
}))
console.log('PROBE2 manual v2 upgrade', JSON.stringify(probe2))
await browser.close()
