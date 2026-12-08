import { chromium } from 'playwright'
import fs from 'node:fs'
const LIBPATH = fs.readFileSync('/workspace/.verify/libpath.txt', 'utf8').trim()
const browser = await chromium.launch({
  executablePath: '/home/node/.cache/ms-playwright/chromium-1140/chrome-linux/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  env: { ...process.env, LD_LIBRARY_PATH: LIBPATH }, headless: true,
})
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
const page = await ctx.newPage()
page.on('console', m => console.log('[console]', m.type(), m.text().slice(0, 300)))
page.on('pageerror', e => console.log('[pageerror]', e.message))
page.on('requestfailed', r => console.log('[reqfail]', r.url(), r.failure()?.errorText))
await page.goto('http://127.0.0.1:5173/desk/index.html', { waitUntil: 'domcontentloaded' })
for (let i = 0; i < 20; i++) {
  await page.waitForTimeout(1500)
  const info = await page.evaluate(async () => {
    const state = document.querySelector('#migration-state')?.textContent
    const kind = document.querySelector('#migration-state')?.dataset.kind
    let cp = null
    try { cp = await window.FieldNotebook?.notebook?.getCheckpoint?.() } catch (e) { cp = 'ERR:' + e.message }
    return { hasFN: !!window.FieldNotebook, kind, state, cp }
  }).catch(e => ({ evalErr: e.message }))
  console.log(`t=${(i+1)*1.5}s`, JSON.stringify(info).slice(0, 600))
  if (info.kind === 'done' || info.kind === 'error') break
}
await page.screenshot({ path: '/workspace/.verify/shots/debug4.png', fullPage: true })
await browser.close()
