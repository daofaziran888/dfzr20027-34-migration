/**
 * field-notebook 本地存储层：
 *  - 数据库仍叫 field-notebook-v1，版本 1 -> 2（onupgradeneeded 只新增仓，不动 observations）；
 *  - v1 的 observations 仓与原件行原样保留，旧入口可继续读写；
 *  - 迁移管线带检查点、可中断恢复、全程幂等；
 *  - 巡检核验领取在单个 readwrite 事务内按 sourceKey 去重，重复领取返回同一张回执。
 */
import {
  NOTEBOOK_DB_NAME,
  NOTEBOOK_SCHEMA_VERSION,
  OBS_STORE,
  SOURCE_STORE,
  RECEIPT_STORE,
  TASK_STORE,
  META_STORE,
  DRAFT_STORAGE_KEY,
  ORIGIN_V1_DB,
  MIGRATION_RUNNING,
  MIGRATION_DONE,
  initialCheckpoint,
  normalizeObservation,
  mergeSource,
  decideClaim,
  buildPatrolTodoRow,
  defaultUid,
  defaultNow,
  summarizeSources,
} from './core.js'
import { writePatrolTodo } from './patrol-todo.js'

export class NotebookBlockedError extends Error {
  constructor(message = '旧版窗口正占用数据库，迁移升级等待其关闭') {
    super(message)
    this.name = 'NotebookBlockedError'
    this.code = 'DB_BLOCKED'
  }
}

export class ClaimError extends Error {
  constructor(message, code = 'CLAIM_FAILED') {
    super(message)
    this.name = 'ClaimError'
    this.code = code
  }
}

function requestPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('IndexedDB 请求失败'))
  })
}

export function createNotebookStore(idb, deps = {}) {
  const now = deps.now ?? defaultNow
  const uid = deps.uid ?? defaultUid
  const storage = deps.storage ?? (typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined)
  let dbPromise = null
  let blockedHandlers = []

  /** v1->v2 升级：保留 observations，新增来源/回执/待办/元数据仓。 */
  function upgrade(db, oldVersion) {
    if (oldVersion < 1 && !db.objectStoreNames.contains(OBS_STORE)) {
      db.createObjectStore(OBS_STORE, { keyPath: 'id' })
    }
    if (!db.objectStoreNames.contains(SOURCE_STORE)) {
      const store = db.createObjectStore(SOURCE_STORE, { keyPath: 'sourceKey' })
      store.createIndex('originalId', 'originalId', { unique: false })
      store.createIndex('pointCode', 'pointCode', { unique: false })
      store.createIndex('complete', 'complete', { unique: false })
    }
    if (!db.objectStoreNames.contains(RECEIPT_STORE)) {
      const store = db.createObjectStore(RECEIPT_STORE, { keyPath: 'sourceKey' })
      store.createIndex('originalId', 'originalId', { unique: false })
      store.createIndex('receiptNo', 'receiptNo', { unique: true })
    }
    if (!db.objectStoreNames.contains(TASK_STORE)) {
      const store = db.createObjectStore(TASK_STORE, { keyPath: 'taskKey' })
      store.createIndex('sourceKey', 'sourceKey', { unique: true })
      store.createIndex('state', 'state', { unique: false })
    }
    if (!db.objectStoreNames.contains(META_STORE)) {
      db.createObjectStore(META_STORE, { keyPath: 'key' })
    }
  }

  function open({ onBlocked } = {}) {
    if (onBlocked) blockedHandlers.push(onBlocked)
    if (dbPromise) return dbPromise
    dbPromise = new Promise((resolve, reject) => {
      if (!idb) {
        reject(new Error('当前环境不支持 IndexedDB'))
        return
      }
      const request = idb.open(NOTEBOOK_DB_NAME, NOTEBOOK_SCHEMA_VERSION)
      request.onupgradeneeded = (event) => upgrade(request.result, event.oldVersion)
      request.onsuccess = () => {
        const db = request.result
        // 其它标签页（含保留的旧入口）发起升级时，本连接主动让位。
        db.onversionchange = () => {
          try {
            db.close()
          } catch {}
          dbPromise = null
        }
        resolve(db)
      }
      request.onblocked = () => {
        for (const handler of blockedHandlers.splice(0)) {
          try {
            handler(new NotebookBlockedError())
          } catch {}
        }
      }
      request.onerror = () => {
        dbPromise = null
        reject(request.error || new Error('打开 field-notebook 数据库失败'))
      }
    })
    return dbPromise
  }

  async function close() {
    const db = await dbPromise.catch(() => null)
    if (db) db.close()
    dbPromise = null
  }

  async function tx(storeNames, mode, worker) {
    const db = await open()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeNames, mode)
      let result
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = () => reject(transaction.error || new Error('事务已中止'))
      transaction.onerror = () => reject(transaction.error || new Error('事务失败'))
      const stores = Object.fromEntries(
        (Array.isArray(storeNames) ? storeNames : [storeNames]).map((name) => [
          name,
          transaction.objectStore(name),
        ]),
      )
      Promise.resolve()
        .then(() => worker({ transaction, stores, req: requestPromise }))
        .then((value) => {
          result = value
        })
        .catch((err) => {
          try {
            transaction.abort()
          } catch {}
          reject(err)
        })
    })
  }

  async function getAll(storeName) {
    const db = await open()
    return requestPromise(db.transaction(storeName).objectStore(storeName).getAll())
  }

  async function getOne(storeName, key) {
    const db = await open()
    return requestPromise(db.transaction(storeName).objectStore(storeName).get(key))
  }

  async function putOne(storeName, value) {
    const db = await open()
    await requestPromise(db.transaction(storeName, 'readwrite').objectStore(storeName).put(value))
  }

  // ---- v1 observations（原件仓） -------------------------------------------------

  async function listObservations() {
    const rows = await getAll(OBS_STORE)
    return rows.sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')))
  }

  async function getObservation(id) {
    return getOne(OBS_STORE, String(id))
  }

  /** 新版表单 / 旧窗口接续的新观察仍写入同一个 observations 仓，旧入口可见。 */
  async function putObservation(row) {
    await putOne(OBS_STORE, row)
    return row
  }

  // ---- sources -------------------------------------------------------------------

  async function listSources() {
    const rows = await getAll(SOURCE_STORE)
    return rows.sort((a, b) => String(b.migratedAt ?? '').localeCompare(String(a.migratedAt ?? '')))
  }

  async function getSource(sourceKey) {
    if (!sourceKey) return null
    return getOne(SOURCE_STORE, sourceKey)
  }

  async function upsertSource(source) {
    const existing = await getSource(source.sourceKey)
    const merged = mergeSource(existing, source, now)
    await putOne(SOURCE_STORE, merged)
    return merged
  }

  /** 导入旧版导出原件（数组），按原 ID 收敛到同一来源键。 */
  async function importSources(sources) {
    const merged = []
    for (const source of sources) merged.push(await upsertSource(source))
    return { imported: merged.length, sources: merged, summary: summarizeSources(merged) }
  }

  // ---- migration checkpoint ------------------------------------------------------

  async function getCheckpoint() {
    return (await getOne(META_STORE, 'v1-to-v2')) ?? initialCheckpoint()
  }

  async function saveCheckpoint(checkpoint) {
    await putOne(META_STORE, checkpoint)
    return checkpoint
  }

  /**
   * 可中断、可重入的 v1 -> v2 迁移。
   * @param {object} opts
   * @param {(p:{done:number,total:number,key:string})=>void} [opts.onProgress]
   * @param {{afterProcessed?:number}} [opts.fault] 测试用：处理 N 条后模拟中断
   */
  async function runMigration(opts = {}) {
    const onProgress = opts.onProgress ?? (() => {})
    const faultAfter = opts.fault?.afterProcessed ?? null
    await open({ onBlocked: opts.onBlocked })

    let cp = await getCheckpoint()
    const resumed = cp.phase === MIGRATION_RUNNING
    cp = { ...initialCheckpoint(), ...cp, phase: MIGRATION_RUNNING, updatedAt: now() }
    cp.startedAt = cp.startedAt ?? now()
    cp.error = null
    await saveCheckpoint(cp)

    const rows = await listObservations()
    cp.total = rows.length
    const processed = new Set(cp.processedKeys ?? [])
    let completeCount = 0
    let incompleteCount = 0
    let processedThisRun = 0

    for (const row of rows) {
      const source = normalizeObservation(row, { origin: ORIGIN_V1_DB, now })
      await upsertSource(source)
      processed.add(source.sourceKey)
      if (source.complete) completeCount += 1
      else incompleteCount += 1
      processedThisRun += 1
      cp.processedKeys = [...processed]
      cp.completeCount = completeCount
      cp.incompleteCount = incompleteCount
      cp.updatedAt = now()
      // 每条都落检查点：中断后重开可从检查点恢复，且 upsert 本身幂等。
      await saveCheckpoint(cp)
      onProgress({ done: processedThisRun, total: rows.length, key: source.sourceKey })
      if (faultAfter !== null && processedThisRun >= faultAfter) {
        const err = new Error('迁移在处理过程中被中断（模拟）')
        err.code = 'MIGRATION_INTERRUPTED'
        throw err
      }
    }

    // 草稿不清除、不搬迁语义：仍保留在旧键，同时在 meta 里留一份备份快照。
    if (storage && typeof storage.getItem === 'function') {
      try {
        const draftRaw = storage.getItem(DRAFT_STORAGE_KEY)
        if (draftRaw) {
          await putOne(META_STORE, {
            key: 'draft-backup',
            storageKey: DRAFT_STORAGE_KEY,
            draft: JSON.parse(draftRaw),
            savedAt: now(),
          })
        }
      } catch {}
    }

    cp.phase = MIGRATION_DONE
    cp.finishedAt = now()
    cp.updatedAt = cp.finishedAt
    cp.error = null
    await saveCheckpoint(cp)

    const sources = await listSources()
    return {
      resumed,
      total: rows.length,
      checkpoint: cp,
      summary: summarizeSources(sources),
    }
  }

  // ---- receipts / tasks ----------------------------------------------------------

  async function listReceipts() {
    return getAll(RECEIPT_STORE)
  }

  async function listTasks() {
    return getAll(TASK_STORE)
  }

  async function getReceipt(sourceKey) {
    return getOne(RECEIPT_STORE, sourceKey)
  }

  /**
   * 领取（核验）一条来源。同一 sourceKey 已受理时返回原回执与 duplicate=true，
   * 不会新建回执、任务或巡检待办。
   */
  async function claim(input, options = {}) {
    const operator = options.operator ?? '巡检员'
    const source = await resolveSource(input)

    // 单事务内「读回执 -> 判定 -> 写回执+任务」，串行化同来源的并发领取。
    const outcome = await tx([RECEIPT_STORE, TASK_STORE], 'readwrite', async ({ stores, req }) => {
      const existing = (await req(stores[RECEIPT_STORE].get(source.sourceKey))) ?? null
      const decision = decideClaim({ source, existingReceipt: existing, now, uid, operator })
      if (!decision.ok) return decision
      if (!decision.duplicate) {
        await req(stores[RECEIPT_STORE].put(decision.receipt))
        await req(stores[TASK_STORE].put(decision.task))
      } else {
        const taskExists = await req(stores[TASK_STORE].get(decision.receipt.patrolTaskKey))
        if (!taskExists) {
          await req(
            stores[TASK_STORE].put({
              taskKey: decision.receipt.patrolTaskKey,
              sourceKey: decision.receipt.sourceKey,
              originalId: decision.receipt.originalId,
              pointCode: decision.receipt.pointCode,
              title: `巡检核验待办 · ${decision.receipt.pointCode}`,
              state: 'open',
              status: '待巡检',
              receiptNo: decision.receipt.receiptNo,
              originalCreated: decision.receipt.originCreated,
              point: decision.receipt.point,
              site: decision.receipt.site,
              createdAt: decision.receipt.claimedAt,
              updatedAt: now(),
            }),
          )
        }
      }
      return decision
    })

    if (!outcome.ok) return outcome

    // 回执受理状态回写共享巡检待办（幂等；中断后重放也只会关联同一条）。
    const todoRow = buildPatrolTodoRow({ source, receipt: outcome.receipt })
    const todo = writePatrolTodo(todoRow, storage)
    return { ...outcome, todo }
  }

  /** 中断恢复后对账：为每张已有回执补回巡检待办关联，不重复派单。 */
  async function reconcileTodos() {
    const receipts = await listReceipts()
    const results = []
    for (const receipt of receipts) {
      const source = (await getSource(receipt.sourceKey)) ?? {
        sourceKey: receipt.sourceKey,
        originalId: receipt.originalId,
        pointCode: receipt.pointCode,
        site: receipt.site,
        note: receipt.note,
        point: receipt.point,
        originCreated: receipt.originCreated,
        origin: receipt.origin,
        channels: receipt.channels ?? [receipt.origin],
        complete: true,
      }
      const todo = writePatrolTodo(buildPatrolTodoRow({ source, receipt }), storage)
      results.push({ sourceKey: receipt.sourceKey, receiptNo: receipt.receiptNo, todo })
    }
    return { reconciled: results.length, results }
  }

  /** 把任意领取入参解析成已登记的来源材料；必要时从 v1 原件或载荷补登。 */
  async function resolveSource(input) {
    if (typeof input === 'string') input = { id: input }
    if (!input || typeof input !== 'object') {
      throw new ClaimError('领取核验需要观察材料')
    }
    if (input.sourceKey) {
      const registered = await getSource(input.sourceKey)
      if (registered) return registered
    }
    const id = input.originalId ?? input.id
    if (id !== undefined && id !== null && String(id).trim()) {
      const key = `v1-obs:${String(id).trim()}`
      const byKey = await getSource(key)
      if (byKey) return byKey
      const obs = await getObservation(String(id).trim())
      if (obs) {
        const normalized = normalizeObservation(obs, { origin: ORIGIN_V1_DB, now })
        return upsertSource(normalized)
      }
      if (input.site || input.point || input.created || input.originCreated) {
        const normalized = normalizeObservation(input, {
          origin: input.__origin ?? 'field-notebook-v1:export',
          now,
        })
        if (normalized.sourceKey) return upsertSource(normalized)
      }
      throw new ClaimError(`找不到原 ID 为 ${String(id)} 的观察材料，无法核验`)
    }
    if (input.site || input.point || input.created || input.originCreated) {
      const normalized = normalizeObservation(input, {
        origin: input.__origin ?? 'field-notebook-v1:export',
        now,
      })
      if (!normalized.sourceKey) throw new ClaimError('观察缺少原 ID，无法按来源核验')
      return upsertSource(normalized)
    }
    throw new ClaimError('领取核验需要提供原 ID 或完整观察原件')
  }

  return {
    open,
    close,
    listObservations,
    getObservation,
    putObservation,
    listSources,
    getSource,
    upsertSource,
    importSources,
    getCheckpoint,
    saveCheckpoint,
    runMigration,
    listReceipts,
    getReceipt,
    listTasks,
    claim,
    reconcileTodos,
    resolveSource,
  }
}

/** 浏览器单例：按需使用全局 indexedDB / localStorage。 */
export const notebook = createNotebookStore(
  typeof globalThis !== 'undefined' ? globalThis.indexedDB : undefined,
)
