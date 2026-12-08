/**
 * 存储层场景测试（单场景进程，保证 fake-indexeddb 干净）。
 * 用法：node itest.mjs A|B|C
 */
import assert from 'node:assert/strict'
import { indexedDB } from 'fake-indexeddb'
import { createNotebookStore } from '/workspace/frontend/public/desk/store.js'
import { listObservations as legacyList, databaseVersion as legacyVersion } from '/workspace/frontend/public/desk/legacy/legacy-store.js'

globalThis.indexedDB = indexedDB

class MemoryStorage {
  constructor() { this.m = new Map() }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null }
  setItem(k, v) { this.m.set(k, String(v)) }
  removeItem(k) { this.m.delete(k) }
  clear() { this.m.clear() }
}

const P05_A = {
  id: 'P05-ORIG-01', site: 'P05 五号闸口', note: 'P05 材料一：先前导出核验原件',
  point: { lat: 24.31234, lon: 113.51234, accuracy: 8 },
  created: '2026-09-01T08:15:00.000Z',
}
const P05_B = {
  id: 'P05-ORIG-02', site: 'P05 五号闸口', note: 'P05 材料二：先前导出核验原件',
  point: { lat: 24.3125, lon: 113.5126, accuracy: 12 },
  created: '2026-09-01T09:42:30.000Z',
}
const P06_WRITTEN = {
  id: 'P06-ORIG-01', site: 'P06 六号排洪渠', note: 'P06 迟到写入最终落库',
  point: { lat: 24.4, lon: 113.6, accuracy: 20 },
  created: '2026-11-20T03:10:00.000Z',
}
const P06_DRAFT = { id: 'P06-DRAFT-9', site: 'P06 六号排洪渠', note: 'P06 迟到写入未结束', point: null }

function openV1Seed(rows) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('field-notebook-v1', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('observations', { keyPath: 'id' })
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction('observations', 'readwrite')
      for (const r of rows) tx.objectStore('observations').put(r)
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
    req.onerror = () => reject(req.error)
  })
}

function makeStore(storage) {
  return createNotebookStore(indexedDB, {
    storage,
    now: () => '2026-12-08T08:00:00.000Z',
    uid: () => 'u' + Math.random().toString(36).slice(2, 8),
  })
}

async function branchA() {
  // P06 没写 + 迁移在第 1 条后中断；P05 双材料先于 P06（排序按插入？listObservations 按 created 倒序）
  const storage = new MemoryStorage(); globalThis.localStorage = storage
  storage.setItem('field-notebook-draft', JSON.stringify(P06_DRAFT))
  await openV1Seed([P05_A, P05_B])

  const store1 = makeStore(storage)
  await assert.rejects(() => store1.runMigration({ fault: { afterProcessed: 1 } }), /中断/)
  await store1.close()

  const store2 = makeStore(storage)
  const mig = await store2.runMigration()
  assert.equal(mig.checkpoint.phase, 'done')
  assert.equal(mig.resumed, true)

  const sources = await store2.listSources()
  const byId = Object.fromEntries(sources.map((s) => [s.originalId, s]))
  assert.deepEqual(byId['P05-ORIG-01'].originCreated, P05_A.created)
  assert.deepEqual(byId['P05-ORIG-01'].point, P05_A.point)
  assert.deepEqual(byId['P05-ORIG-02'].originCreated, P05_B.created)

  const c1 = await store2.claim({ id: 'P05-ORIG-01' })
  assert.equal(c1.ok, true); assert.equal(c1.duplicate, false)
  const c2 = await store2.claim({ id: 'P05-ORIG-01' })
  assert.equal(c2.ok, true); assert.equal(c2.duplicate, true)
  assert.equal(c2.receipt.receiptNo, c1.receipt.receiptNo)
  const c3 = await store2.claim({ id: 'P05-ORIG-02' })
  assert.equal(c3.ok, true); assert.equal(c3.duplicate, false)

  const receipts = await store2.listReceipts()
  const tasks = await store2.listTasks()
  assert.equal(receipts.length, 2)
  assert.equal(tasks.length, 2)

  const patrol = JSON.parse(storage.getItem('flood-control-patrol:entries')).patrol
  const p05Todos = patrol.filter((r) => r['点位编号'] === 'P05')
  assert.equal(p05Todos.length, 2)
  assert.equal(new Set(p05Todos.map((r) => r['来源键'])).size, 2)
  const todoA = p05Todos.find((r) => r['来源ID'] === 'P05-ORIG-01')
  assert.equal(todoA['核验受理状态'], '已受理')
  assert.equal(todoA['原始时间'], P05_A.created)
  assert.equal(todoA.status, '待确认')

  const rec = await store2.reconcileTodos()
  assert.equal(rec.reconciled, 2)
  const patrolAfter = JSON.parse(storage.getItem('flood-control-patrol:entries')).patrol
  assert.equal(patrolAfter.filter((r) => r['点位编号'] === 'P05').length, 2)

  // P06 没写：草稿仍在；只传草稿 ID 无法领取
  assert.ok(!byId['P06-ORIG-01'])
  assert.equal(JSON.parse(storage.getItem('field-notebook-draft')).id, 'P06-DRAFT-9')
  await assert.rejects(() => store2.claim({ id: 'P06-DRAFT-9' }), /找不到原 ID/)

  // 旧入口在 v2 库上读取两条原件
  const legacyRows = await legacyList()
  const ids = legacyRows.map((r) => r.id)
  assert.ok(ids.includes('P05-ORIG-01'))
  assert.ok(ids.includes('P05-ORIG-02'))
  assert.equal(await legacyVersion(), 2)
  await store2.close()
  console.log('A PASS: P06未写/中断恢复/P05双领幂等/旧入口可读v2库')
}

async function branchB() {
  // P06 已写（完整）+ 迁移在第 2 条后中断
  const storage = new MemoryStorage(); globalThis.localStorage = storage
  storage.setItem('field-notebook-draft', JSON.stringify(P06_DRAFT))
  await openV1Seed([P05_A, P05_B, P06_WRITTEN])

  const store1 = makeStore(storage)
  await assert.rejects(() => store1.runMigration({ fault: { afterProcessed: 2 } }), /中断/)
  await store1.close()

  const store2 = makeStore(storage)
  const mig = await store2.runMigration()
  assert.equal(mig.resumed, true)
  const byId = Object.fromEntries((await store2.listSources()).map((s) => [s.originalId, s]))
  assert.ok(byId['P06-ORIG-01'].complete)

  for (const id of ['P05-ORIG-01', 'P05-ORIG-02', 'P06-ORIG-01']) {
    const c = await store2.claim({ id })
    assert.equal(c.ok, true, id + ' 应受理')
  }
  // P05 不重领：再领一次 P05-A
  const dup = await store2.claim({ id: 'P05-ORIG-01' })
  assert.equal(dup.duplicate, true)
  assert.equal((await store2.listReceipts()).length, 3)
  assert.equal((await store2.listTasks()).length, 3)
  const patrol = JSON.parse(storage.getItem('flood-control-patrol:entries')).patrol
  assert.equal(patrol.length, 3)
  assert.equal(patrol.filter((r) => r['点位编号'] === 'P06').length, 1)

  const legacyRows = await legacyList()
  assert.equal(legacyRows.length, 3)
  await store2.close()
  console.log('B PASS: P06已写可提供记录并核验；P05不重领；旧入口三条原件可查')
}

async function branchC() {
  // 无中断：导入旧版导出 JSON（含 P05 两条）后领取，模拟「用已导出原件请求核验」
  const storage = new MemoryStorage(); globalThis.localStorage = storage
  await openV1Seed([P05_A, P05_B])
  const store = makeStore(storage)
  await store.runMigration()

  // 清空 sources 之外不影响：直接用导出载荷领取（同一原 ID 收敛）
  const c = await store.claim(P05_A)
  assert.equal(c.ok, true)
  // 用导出数组走 importSources，再领取第二条
  const { parseExportBundle } = await import('/workspace/frontend/public/desk/core.js')
  const imported = await store.importSources(parseExportBundle(JSON.stringify([P05_A, P05_B])))
  assert.equal(imported.imported, 2)
  const c2 = await store.claim({ id: 'P05-ORIG-02' })
  assert.equal(c2.ok, true)
  // 再次用「导出原件完整载荷」领取 A，仍幂等
  const c3 = await store.claim(P05_A)
  assert.equal(c3.duplicate, true)
  assert.equal((await store.listReceipts()).length, 2)
  await store.close()
  console.log('C PASS: 旧版导出原件请求核验，跨通道同一来源只生成一次')
}

const which = process.argv[2]
if (which === 'A') await branchA()
else if (which === 'B') await branchB()
else if (which === 'C') await branchC()
else { console.error('usage: node itest.mjs A|B|C'); process.exit(2) }
