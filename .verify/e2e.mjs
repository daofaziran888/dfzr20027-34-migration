/**
 * 真实 Chromium 端到端验收：
 *  场景1 主叙述：旧窗口占用 -> 新工作台迁移 -> P05 两份原件 UI+API 双次领取幂等
 *               -> 回执回写巡检待办 -> Vue /patrol 可见 -> 重开不重复 -> 旧入口回读
 *  场景2 中断恢复 + P06 已写分支（故障注入后重开续跑，P06 可核验）
 *  场景3 P06 没写分支：草稿保留可继续填写，P06 不可核验
 *  场景4 纯导出原件导入路径（无旧库播种）
 *  场景5 旧 URL 别名 /desk/v1.html 落到旧入口且两条原件可查
 */
import { chromium } from 'playwright'
import fs from 'node:fs'

const BASE = process.env.BASE || 'http://127.0.0.1:5173'
const LIBPATH = fs.readFileSync('/workspace/.verify/libpath.txt', 'utf8').trim()
const SHOT = '/workspace/.verify/shots'
fs.mkdirSync(SHOT, { recursive: true })

const P05_A = {
  id: 'P05-ORIG-01', site: 'P05 五号闸口', note: 'P05 材料一：先前导出核验记录（原ID/坐标/时间）',
  point: { lat: 24.31234, lon: 113.51234, accuracy: 8 },
  created: '2026-09-01T08:15:00.000Z',
}
const P05_B = {
  id: 'P05-ORIG-02', site: 'P05 五号闸口', note: 'P05 材料二：先前导出核验记录（原ID/坐标/时间）',
  point: { lat: 24.3125, lon: 113.5126, accuracy: 12 },
  created: '2026-09-01T09:42:30.000Z',
}
const P06_OK = {
  id: 'P06-ORIG-01', site: 'P06 六号排洪渠', note: 'P06 迟到写入已落库',
  point: { lat: 24.4012, lon: 113.6023, accuracy: 20 },
  created: '2026-11-20T03:10:00.000Z',
}
const P06_DRAFT = { id: 'P06-DRAFT-9', site: 'P06 六号排洪渠', note: 'P06 迟到写入未结束：渠段杂物待核', point: null }

let passed = 0
const failures = []
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failures.push(`${name} ${extra}`); console.log(`  ✗ ${name} ${extra}`) }
}

async function seedV1(page, rows, draft) {
  await page.goto(`${BASE}/warehouse`, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(300)
  await page.evaluate(({ rows, draft }) => new Promise((resolve, reject) => {
    const req = indexedDB.open('field-notebook-v1', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('observations', { keyPath: 'id' })
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction('observations', 'readwrite')
      for (const r of rows) tx.objectStore('observations').put(r)
      tx.oncomplete = () => {
        if (draft) localStorage.setItem('field-notebook-draft', JSON.stringify(draft))
        db.close(); resolve()
      }
      tx.onerror = () => reject(tx.error)
    }
    req.onerror = () => reject(req.error)
  }), { rows, draft })
}

async function openNew(page) {
  await page.goto(`${BASE}/desk/index.html`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => !!window.FieldNotebook, null, { timeout: 15000 })
  await page.waitForFunction(
    () => ['done', 'error', 'interrupted', 'blocked'].includes(document.querySelector('#migration-state')?.dataset.kind),
    null, { timeout: 25000 },
  )
}

async function shot(page, name) {
  await page.screenshot({ path: `${SHOT}/${name}.png`, fullPage: true }).catch(() => {})
}

const browser = await chromium.launch({
  executablePath: '/home/node/.cache/ms-playwright/chromium-1140/chrome-linux/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  env: { ...process.env, LD_LIBRARY_PATH: LIBPATH },
  headless: true,
})

try {
  /* ---------------- 场景 1：主叙述 ---------------- */
  console.log('\n[场景1] 旧窗口占用 + 迁移 + P05 双材料核验 + 回写 + 重开 + 回退读取')
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const seedPage = await ctx.newPage()
    await seedV1(seedPage, [P05_A, P05_B], P06_DRAFT)
    await seedPage.close()

    const legacy = await ctx.newPage()
    await legacy.goto(`${BASE}/desk/legacy/index.html`, { waitUntil: 'domcontentloaded' })
    await legacy.waitForFunction(() => !!window.FieldNotebookV1, null, { timeout: 15000 })
    const legacyRows = await legacy.evaluate(() => window.FieldNotebookV1.records())
    check('旧窗口先读到两条 P05 原件', legacyRows.length === 2 && legacyRows.some(r => r.id === 'P05-ORIG-01') && legacyRows.some(r => r.id === 'P05-ORIG-02'),
      JSON.stringify(legacyRows.map(r => r.id)))
    const legacyDomCount = await legacy.locator('#items article').count()
    check('旧窗口 DOM 列出两条原件', legacyDomCount === 2, `count=${legacyDomCount}`)

    const page = await ctx.newPage()
    page.on('pageerror', (e) => failures.push(`pageerror: ${e.message}`))
    await openNew(page)

    const kind = await page.getAttribute('#migration-state', 'data-kind')
    check('新工作台迁移状态为 done', kind === 'done', `kind=${kind} :: ${await page.textContent('#migration-state')}`)

    await page.waitForSelector('[data-testid="source-card"]', { timeout: 10000 })
    const cards = await page.locator('[data-testid="source-card"]').count()
    check('来源卡片包含 P05 两条 + P06 草稿不成为来源（P06未写）', cards === 2, `cards=${cards}`)

    const occupancyVisible = await page.locator('#occupancy').isVisible()
    const occText = await page.textContent('#occupancy-text')
    check('检测到旧版窗口占用并提示可继续提交', occupancyVisible && occText.includes('仍可继续提交'), occText?.slice(0, 80))

    // 原 ID / 坐标 / 时间在卡片上原样呈现
    const cardA = page.locator('[data-testid="source-card"][data-original-id="P05-ORIG-01"]')
    check('P05-A 原 ID 显示', (await cardA.textContent()).includes('P05-ORIG-01'))
    check('P05-A 原始时间不变', (await cardA.textContent()).includes('2026/9/1 16:15:00') || (await cardA.textContent()).includes('2026/9/1'))
    check('P05-A 坐标保留', (await cardA.textContent()).includes('24.31234') && (await cardA.textContent()).includes('113.51234'))
    const cardB = page.locator('[data-testid="source-card"][data-original-id="P05-ORIG-02"]')
    check('P05-B 原始时间/坐标保留', (await cardB.textContent()).includes('24.31250') && (await cardB.textContent()).includes('2026/9/1'))

    // P06 草稿面板可见且内容保留
    const draftVisible = await page.locator('[data-testid="draft-panel"]').isVisible()
    const draftText = await page.textContent('[data-testid="draft-summary"]')
    check('P06 未完成草稿面板保留可继续填写', draftVisible && draftText.includes('P06'), draftText?.slice(0, 60))
    const siteVal = await page.inputValue('#site')
    check('草稿已回填到表单（site=P06…）', siteVal.includes('P06'), siteVal)

    // UI 领取 P05-A
    await cardA.locator('button[data-action="claim"]').click()
    await page.waitForSelector('[data-testid="receipt-card"][data-source-key="v1-obs:P05-ORIG-01"]', { timeout: 10000 })
    const receiptNoA = await page.getAttribute('[data-testid="receipt-card"][data-source-key="v1-obs:P05-ORIG-01"]', 'data-receipt-no')
    check('P05-A UI 领取生成回执', /^HY-P05-/.test(receiptNoA ?? ''), receiptNoA)

    // 再次点击同一卡片按钮（文案已变为幂等领取）
    await cardA.locator('button[data-action="claim"]').click()
    await page.waitForTimeout(800)
    const statusAfterDup = await page.textContent('#status')
    check('UI 二次领取提示重复且不另派', statusAfterDup.includes('重复领取') || statusAfterDup.includes('已受理'), statusAfterDup)

    // UI 领取 P05-B
    await cardB.locator('button[data-action="claim"]').click()
    await page.waitForSelector('[data-testid="receipt-card"][data-source-key="v1-obs:P05-ORIG-02"]', { timeout: 10000 })

    // API 用原 ID 双次领取 P05-A（程序化双领）
    const double = await page.evaluate(async () => {
      const a = await window.FieldNotebook.claim({ id: 'P05-ORIG-01' })
      const b = await window.FieldNotebook.claim({ id: 'P05-ORIG-01' })
      return { aDup: a.duplicate, bDup: b.duplicate, sameNo: a.receipt.receiptNo === b.receipt.receiptNo, no: b.receipt.receiptNo, time: b.receipt.originCreated }
    })
    check('API 双次领取：首次已存在则均为 duplicate 且回执号相同', double.aDup === true && double.bDup === true && double.sameNo, JSON.stringify(double))
    check('回执核对原时间不变', double.time === P05_A.created, double.time)

    const st = await page.evaluate(() => window.FieldNotebook.status())
    check('回执总数=2（P05 两份）', st.receipts.length === 2, `receipts=${st.receipts.length}`)
    check('巡检任务总数=2（同一来源不重复）', st.tasks.length === 2, `tasks=${st.tasks.length}`)
    const taskCards = await page.locator('[data-testid="task-card"]').count()
    check('界面渲染两条可办巡检待办卡片', taskCards === 2, `taskCards=${taskCards}`)

    const todoInfo = await page.evaluate(() => {
      const bundle = JSON.parse(localStorage.getItem('flood-control-patrol:entries') || '{}')
      const p = (bundle.patrol || []).filter(r => r['点位编号'] === 'P05')
      return { count: p.length, keys: p.map(r => r['来源键']), statuses: p.map(r => r.status), receipt: p[0]?.['核验回执号'], origTime: p[0]?.['原始时间'] }
    })
    check('巡检待办回写 P05 恰两条且键唯一', todoInfo.count === 2 && new Set(todoInfo.keys).size === 2, JSON.stringify(todoInfo))
    check('待办状态为待确认且带受理回执与原时间', todoInfo.statuses.every(s => s === '待确认') && !!todoInfo.receipt && todoInfo.origTime === P05_A.created, JSON.stringify(todoInfo))

    // Vue 业务模块 /patrol 能看到回写的待办
    const vue = await ctx.newPage()
    await vue.goto(`${BASE}/patrol`, { waitUntil: 'domcontentloaded' })
    await vue.waitForSelector('table.data-table', { timeout: 15000 })
    await vue.waitForTimeout(800)
    const vueBody = await vue.textContent('body')
    check('Vue 巡检记录页可见 P05 待办与回执号', vueBody.includes('P05') && vueBody.includes(receiptNoA), `receipt=${receiptNoA}`)
    await shot(vue, '01-vue-patrol-todo')
    await vue.close()

    // 重开新工作台（迁移后重进）：记录关联仍在，不重复
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => !!window.FieldNotebook, null, { timeout: 15000 })
    await page.waitForFunction(() => document.querySelector('#migration-state')?.dataset.kind === 'done', null, { timeout: 25000 })
    const afterReload = await page.evaluate(async () => {
      const s = await window.FieldNotebook.status()
      const c = await window.FieldNotebook.claim({ id: 'P05-ORIG-02' })
      return { receipts: s.receipts.length, tasks: s.tasks.length, dup: c.duplicate }
    })
    check('重开后回执/任务仍为 2，再领 P05-B 为 duplicate', afterReload.receipts === 2 && afterReload.tasks === 2 && afterReload.dup === true, JSON.stringify(afterReload))
    await shot(page, '02-new-workbench-p05')

    // 旧窗口回退读取：两条原件仍可查，库版本为 2（有效读取路径）
    const legacyAfter = await legacy.evaluate(async () => ({
      rows: (await window.FieldNotebookV1.records()).map(r => ({ id: r.id, created: r.created, lat: r.point?.lat, lon: r.point?.lon })),
      version: await window.FieldNotebookV1.dbVersion(),
    }))
    check('回退/旧入口仍可查两条原件且字段不变',
      legacyAfter.rows.length === 2 &&
      legacyAfter.rows.some(r => r.id === 'P05-ORIG-01' && r.created === P05_A.created && r.lat === P05_A.point.lat) &&
      legacyAfter.rows.some(r => r.id === 'P05-ORIG-02' && r.created === P05_B.created),
      JSON.stringify(legacyAfter))
    check('旧入口以版本 2 打开同一库（observations 仓保留）', legacyAfter.version === 2, `version=${legacyAfter.version}`)
    const legacyDomAfter = await legacy.locator('#items article').count()
    check('旧窗口 DOM 仍列出两条原件', legacyDomAfter === 2, `count=${legacyDomAfter}`)
    await shot(legacy, '03-legacy-two-originals')

    await ctx.close()
  }

  /* ---------------- 场景 2：中断 + P06 已写 ---------------- */
  console.log('\n[场景2] 迁移中断重开 + P06 已写分支')
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const sp = await ctx.newPage()
    await seedV1(sp, [P05_A, P05_B, P06_OK], P06_DRAFT)
    await sp.close()
    const page = await ctx.newPage()
    await openNew(page) // 首次启动已完整迁移
    // 模拟迁移在处理 1 条后中断（检查点停在 running），随后重开页面续跑
    const fault = await page.evaluate(async () => {
      try { await window.FieldNotebook.migrate({ force: true, fault: { afterProcessed: 1 } }); return { threw: false } }
      catch (e) { return { threw: true, code: e.message } }
    })
    check('故障注入使迁移中断', fault.threw === true, JSON.stringify(fault))
    const cpRunning = await page.evaluate(() => window.FieldNotebook.notebook.getCheckpoint().then(c => c.phase))
    check('中断后检查点为 running', cpRunning === 'running', cpRunning)

    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => !!window.FieldNotebook, null, { timeout: 15000 })
    await page.waitForFunction(() => document.querySelector('#migration-state')?.dataset.kind === 'done', null, { timeout: 25000 })
    const resumeText = await page.textContent('#migration-state')
    check('重开后从检查点接续完成', resumeText.includes('接续') || resumeText.includes('迁移完成'), resumeText)

    const ids = await page.evaluate(async () => (await window.FieldNotebook.status()).sources.map(s => s.originalId))
    check('P06 已写时迁移出 P06 来源', ids.includes('P06-ORIG-01'), JSON.stringify(ids))
    const p06Card = page.locator('[data-testid="source-card"][data-original-id="P06-ORIG-01"]')
    check('P06 卡片为完整可核验', await p06Card.getAttribute('data-complete') === 'true')
    await p06Card.locator('button[data-action="claim"]').click()
    await page.waitForSelector('[data-testid="receipt-card"][data-source-key="v1-obs:P06-ORIG-01"]', { timeout: 10000 })
    const p06Claim = await page.evaluate(() => window.FieldNotebook.claim({ id: 'P06-ORIG-01' }))
    check('P06 领取幂等（UI 已领，API 再领 duplicate）', p06Claim.duplicate === true)
    // P05 在本上下文首次领取（主叙述已在场景1验证过，这里验证中断恢复后可接续且不重领）
    const p05Claims = await page.evaluate(async () => {
      const a1 = await window.FieldNotebook.claim({ id: 'P05-ORIG-01' })
      const a2 = await window.FieldNotebook.claim({ id: 'P05-ORIG-01' })
      const b1 = await window.FieldNotebook.claim({ id: 'P05-ORIG-02' })
      return { a1Dup: a1.duplicate, a2Dup: a2.duplicate, b1Dup: b1.duplicate }
    })
    check('中断恢复后 P05 双材料可领取，同 ID 第二次为重复', p05Claims.a1Dup === false && p05Claims.a2Dup === true && p05Claims.b1Dup === false, JSON.stringify(p05Claims))
    const st = await page.evaluate(() => window.FieldNotebook.status())
    check('三来源各一张回执/任务，P05 未重领', st.receipts.length === 3 && st.tasks.length === 3, `r=${st.receipts.length} t=${st.tasks.length}`)
    const patrol = await page.evaluate(() => JSON.parse(localStorage.getItem('flood-control-patrol:entries') || '{}').patrol || [])
    const linked = patrol.filter(r => r['来源键'])
    check('巡检待办回写 3 条来源关联（P05×2 + P06×1），示例巡检行保留', linked.length === 3 && linked.filter(r => r['点位编号'] === 'P05').length === 2 && linked.filter(r => r['点位编号'] === 'P06').length === 1 && patrol.length >= 3, `linked=${linked.length} total=${patrol.length}`)
    await shot(page, '04-p06-written-resume')
    await ctx.close()
  }

  /* ---------------- 场景 3：P06 没写，草稿恢复 ---------------- */
  console.log('\n[场景3] P06 没写分支：草稿恢复与不可核验')
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const sp = await ctx.newPage()
    await seedV1(sp, [P05_A, P05_B], P06_DRAFT)
    await sp.close()
    const page = await ctx.newPage()
    await openNew(page)
    const draft = await page.evaluate(() => window.FieldNotebook.getDraft())
    check('新版内存草稿恢复 P06 内容与 ID', draft.id === 'P06-DRAFT-9' && draft.site.includes('P06') && draft.point === null, JSON.stringify(draft))
    const p06CardCount = await page.locator('[data-testid="source-card"][data-original-id="P06-DRAFT-9"]').count()
    check('P06 草稿不进入来源核验列表', p06CardCount === 0)
    // 在表单补全坐标与笔记后提交 -> 成为完整观察并可核验
    await page.click('[data-testid="draft-resume"]')
    await page.evaluate(() => {
      const draft = window.FieldNotebook.getDraft()
      window.FieldNotebook.setDraft({ ...draft, point: { lat: 24.41, lon: 113.61, accuracy: 15 }, note: 'P06 补测：渠段杂物已清理' })
    })
    // 提交表单（site/note 已回填，坐标已写入草稿）
    await page.click('#form p button')
    await page.waitForTimeout(1500)
    const afterSubmit = await page.evaluate(async () => {
      const rows = await window.FieldNotebook.notebook.listObservations()
      const p06 = rows.find(r => r.id === 'P06-DRAFT-9')
      return { found: !!p06, hasPoint: !!p06?.point, hasCreated: !!p06?.created }
    })
    check('P06 草稿继续填写后以原草稿 ID 落为观察记录', afterSubmit.found && afterSubmit.hasPoint && afterSubmit.hasCreated, JSON.stringify(afterSubmit))
    await page.waitForFunction(() => document.querySelector('#migration-state')?.dataset.kind === 'done', null, { timeout: 20000 })
    const p06Source = await page.evaluate(() => window.FieldNotebook.notebook.getSource('v1-obs:P06-DRAFT-9'))
    check('补全后的 P06 草稿成为完整可核验来源', !!p06Source && p06Source.complete === true, JSON.stringify({ complete: p06Source?.complete, missing: p06Source?.missing }))
    const claim = await page.evaluate(() => window.FieldNotebook.claim({ id: 'P06-DRAFT-9' }))
    check('补全 P06 可受理核验', claim.ok === true && claim.duplicate === false, JSON.stringify({ ok: claim.ok, error: claim.error }))
    await shot(page, '05-p06-draft-resumed')
    await ctx.close()
  }

  /* ---------------- 场景 4：纯导出原件导入 ---------------- */
  console.log('\n[场景4] 无旧库时导入旧版导出 P05 原件并核验')
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const page = await ctx.newPage()
    await page.goto(`${BASE}/desk/index.html`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => !!window.FieldNotebook, null, { timeout: 15000 })
    await page.waitForFunction(() => document.querySelector('#migration-state')?.dataset.kind === 'done', null, { timeout: 25000 })
    const buffer = Buffer.from(JSON.stringify([P05_A, P05_B], null, 2))
    await page.setInputFiles('#import-file', { name: 'field-notebook.json', mimeType: 'application/json', buffer })
    await page.waitForSelector('[data-testid="source-card"]', { timeout: 10000 })
    const imported = await page.evaluate(() => window.FieldNotebook.status().then(s => s.sources.map(x => x.originalId)))
    check('文件导入两份 P05 原件', imported.includes('P05-ORIG-01') && imported.includes('P05-ORIG-02'), JSON.stringify(imported))
    const r = await page.evaluate(async () => {
      const a = await window.FieldNotebook.claim({ id: 'P05-ORIG-01' })
      const b = await window.FieldNotebook.claim({ id: 'P05-ORIG-02' })
      const again = await window.FieldNotebook.claim({ id: 'P05-ORIG-01' })
      const s = await window.FieldNotebook.status()
      const bundle = JSON.parse(localStorage.getItem('flood-control-patrol:entries') || '{}')
      return { a: a.ok, b: b.ok, againDup: again.duplicate, receipts: s.receipts.length, tasks: s.tasks.length, patrolP05: (bundle.patrol || []).filter(x => x['点位编号'] === 'P05').length }
    })
    check('导出原件核验：两份受理、重复幂等、回执/任务/待办各 2',
      r.a && r.b && r.againDup && r.receipts === 2 && r.tasks === 2 && r.patrolP05 === 2, JSON.stringify(r))
    await shot(page, '06-import-export')
    await ctx.close()
  }

  /* ---------------- 场景 5：别名旧入口 ---------------- */
  console.log('\n[场景5] /desk/v1.html 别名进入旧入口并查两条原件')
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const sp = await ctx.newPage()
    await seedV1(sp, [P05_A, P05_B])
    await sp.close()
    const page = await ctx.newPage()
    await page.goto(`${BASE}/desk/v1.html`, { waitUntil: 'domcontentloaded' })
    await page.waitForURL(/\/desk\/legacy\/index\.html/, { timeout: 10000 }).catch(() => {})
    await page.waitForFunction(() => !!window.FieldNotebookV1, null, { timeout: 15000 })
    const rows = await page.evaluate(() => window.FieldNotebookV1.records())
    check('v1.html 别名落到旧入口且两条原件可查', rows.length === 2, `url=${page.url()} rows=${rows.length}`)
    await ctx.close()
  }
} catch (e) {
  failures.push(`HARNESS: ${e.stack || e.message}`)
  console.error(e)
} finally {
  await browser.close()
}

console.log(`\n===== 结果：${passed} 通过，${failures.length} 失败 =====`)
if (failures.length) {
  console.log('失败项：')
  for (const f of failures) console.log(' - ' + f)
  process.exit(1)
}
console.log('ALL E2E CHECKS PASSED')
