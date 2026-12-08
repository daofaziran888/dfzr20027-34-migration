/**
 * field-notebook v1 -> v2 迁移与巡检核验的纯业务内核。
 *
 * 本模块不依赖 DOM / IndexedDB / localStorage，所有时间与 ID 都可注入，
 * 便于在浏览器、Node（fake-indexeddb）与自动化测试中复用同一套规则。
 *
 * 不变量：
 *  - 旧版已确认观察的 originalId / originCreated / point 只从原件读取，迁移与核验绝不改写；
 *  - 同一来源（field-notebook-v1 中同一条原始观察 ID）无论从旧库、导出原件还是旧窗口进入，
 *    sourceKey 都相同，巡检核验与巡检待办只生成一次；
 *  - 只有「原 ID + 原始时间 + 坐标 + 点位」齐全的观察才允许进入核验。
 */

export const NOTEBOOK_DB_NAME = 'field-notebook-v1'
/** 业务上的第 2 版结构；IndexedDB 数据库沿用原名并把版本从 1 升到 2。 */
export const NOTEBOOK_SCHEMA_VERSION = 2

export const OBS_STORE = 'observations' // v1 既有对象仓，keyPath=id，迁移时原样保留
export const SOURCE_STORE = 'sources' // v2：迁移后的来源材料索引
export const RECEIPT_STORE = 'verifications' // v2：巡检核验回执（每来源一条）
export const TASK_STORE = 'patrol-tasks' // v2：可办巡检待办（每来源一条）
export const META_STORE = 'meta' // v2：迁移检查点等元数据

export const DRAFT_STORAGE_KEY = 'field-notebook-draft' // 与 v1 旧入口共用的草稿键
export const TODO_STORAGE_KEY = 'flood-control-patrol:entries' // Vue 巡检模块共用的本地数据键
export const PRESENCE_STORAGE_KEY = 'field-notebook:presence' // 旧/新窗口占用心跳

export const ORIGIN_V1_DB = 'field-notebook-v1@1'
export const ORIGIN_V1_EXPORT = 'field-notebook-v1:export'
export const ORIGIN_V1_LEGACY_WINDOW = 'field-notebook-v1:legacy-window'
export const ORIGIN_CURRENT_V2 = 'field-notebook-v2:current'

export const RECEIPT_ACCEPTED = '已受理'
export const RECEIPT_PENDING = '待受理'
export const TASK_STATE_OPEN = 'open' // 可办巡检
export const TASK_STATE_DONE = 'done'

export const MIGRATION_PENDING = 'pending'
export const MIGRATION_RUNNING = 'running'
export const MIGRATION_DONE = 'done'
export const MIGRATION_BLOCKED = 'blocked'

/** 生成 ID：优先用平台 UUID，测试环境可注入 uid。 */
export function defaultUid() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID()
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function defaultNow() {
  return new Date().toISOString()
}

/** 来源键：同一条 v1 原始观察在任何入口都映射到同一个键。 */
export function sourceKeyFor(originalId) {
  return `v1-obs:${String(originalId ?? '').trim()}`
}

export function isUsableTime(value) {
  if (typeof value !== 'string' || !value.trim()) return false
  const t = Date.parse(value)
  return Number.isFinite(t)
}

/** 从多种可能的字段名里提取坐标，返回规范化坐标或 null。 */
export function coordinatesOf(row = {}) {
  const p = row.point ?? row.coords ?? row.coordinate ?? row.location ?? null
  let lat
  let lon
  let accuracy
  if (p && typeof p === 'object') {
    lat = Number(p.lat ?? p.latitude ?? p.y)
    lon = Number(p.lon ?? p.lng ?? p.longitude ?? p.lng2 ?? p.x)
    accuracy = Number(p.accuracy ?? p.acc)
  } else {
    // 兼容把经纬度放在记录顶层的导出/种子形态。
    lat = Number(row.lat ?? row.latitude ?? row.latitude)
    lon = Number(row.lon ?? row.lng ?? row.longitude ?? row.lng2)
    accuracy = Number(row.accuracy ?? row.acc)
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null
  return {
    lat,
    lon,
    accuracy: Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null,
  }
}

/**
 * 点位编号：优先显式字段；否则从 site/标题/笔记里识别 P05、P06 这类编号；
 * 都没有时退回点位名称（截断）。
 */
export function pointCodeOf(row = {}) {
  const explicit =
    row.pointCode ?? row.code ?? row.点位编号 ?? row.pointNo ?? row.stationCode
  if (explicit !== undefined && explicit !== null && String(explicit).trim()) {
    return String(explicit).trim()
  }
  const haystack = [row.site, row.pointName, row.title, row.name, row.note, row.content]
    .filter((v) => typeof v === 'string')
    .join(' ')
  const match = haystack.match(/[Pp]\s*0*([0-9]{1,3})\b/)
  if (match) return `P${match[1].padStart(2, '0')}`
  const site = String(row.site ?? row.pointName ?? '').trim()
  return site ? site.slice(0, 40) : '未命名点位'
}

/**
 * 把任意入口拿到的一条观察规范化为「来源材料」。
 * 关键身份字段只做读取与原样保留，不做任何当前时间覆盖。
 */
export function normalizeObservation(raw = {}, options = {}) {
  const now = options.now ?? defaultNow
  const origin = options.origin ?? raw.__origin ?? ORIGIN_V1_DB
  const originalId = String(
    raw.id ?? raw.originalId ?? raw.obsId ?? raw.recordId ?? '',
  ).trim()
  const site = String(raw.site ?? raw.pointName ?? raw['点位名称'] ?? '').trim()
  const note = String(raw.note ?? raw.content ?? raw.笔记 ?? raw.观察笔记 ?? '')
  const point = coordinatesOf(raw)
  const originCreated =
    raw.created ?? raw.originCreated ?? raw.createdAt ?? raw.time ?? raw['检查时间'] ?? raw.timestamp ?? null
  const normalized = {
    sourceKey: originalId ? sourceKeyFor(originalId) : null,
    originalId: originalId || null,
    site,
    note,
    point,
    // 原始时间字符串原样保留（包括旧库导出时的时区写法）。
    originCreated: originCreated ? String(originCreated) : null,
    pointCode: pointCodeOf({ ...raw, site }),
    origin,
    channels: [origin],
    migratedAt: now(),
    // 保留原件快照，便于回执与审计；不参与身份判定。
    snapshot: JSON.parse(JSON.stringify(raw ?? {})),
  }
  const assessment = assessCompleteness(normalized)
  return { ...normalized, complete: assessment.complete, missing: assessment.missing }
}

/** 核验准入：原 ID、原始时间（可解析）、坐标、点位名称缺一不可。 */
export function assessCompleteness(source = {}) {
  const missing = []
  if (!source.originalId) missing.push('原ID')
  if (!source.originCreated || !isUsableTime(source.originCreated)) missing.push('原始时间')
  if (!source.point) missing.push('坐标')
  if (!source.site && !source.pointCode) missing.push('点位')
  return { complete: missing.length === 0, missing }
}

/** 合并同一来源的多个进入通道（旧库 / 导出 / 旧窗口），身份字段以已存原件为准。 */
export function mergeSource(existing, incoming, now = defaultNow) {
  if (!existing) return incoming
  const channels = [...new Set([...(existing.channels ?? []), ...(incoming.channels ?? [])])]
  // 身份三要素：已有值时绝不被后到的载荷改写（防止用新时间/新坐标覆盖原件）。
  return {
    ...incoming,
    sourceKey: existing.sourceKey,
    originalId: existing.originalId,
    originCreated: existing.originCreated ?? incoming.originCreated,
    point: existing.point ?? incoming.point,
    site: existing.site || incoming.site,
    pointCode: existing.pointCode || incoming.pointCode,
    note: existing.note || incoming.note,
    channels,
    firstMigratedAt: existing.firstMigratedAt ?? existing.migratedAt ?? now(),
    migratedAt: now(),
    complete: (existing.complete ?? incoming.complete) && (incoming.complete ?? existing.complete),
    missing: existing.missing?.length ? existing.missing : incoming.missing,
    snapshot: existing.snapshot ?? incoming.snapshot,
  }
}

/** 解析旧版「导出日志」产生的 JSON：数组 / {observations|rows|items} / 单条均可。 */
export function parseExportBundle(input) {
  let data = input
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input)
    } catch (err) {
      throw new Error(`导出文件不是有效的 JSON：${err.message}`)
    }
  }
  let rows = []
  if (Array.isArray(data)) rows = data
  else if (data && Array.isArray(data.observations)) rows = data.observations
  else if (data && Array.isArray(data.rows)) rows = data.rows
  else if (data && Array.isArray(data.items)) rows = data.items
  else if (data && typeof data === 'object' && (data.id || data.originalId)) rows = [data]
  else throw new Error('导出文件中没有可识别的观察原件（应为 field-notebook 导出的 JSON 数组）')
  if (rows.length === 0) throw new Error('导出文件里没有观察记录')
  return rows.map((row) => normalizeObservation(row, { origin: ORIGIN_V1_EXPORT }))
}

function compactDate(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '00000000'
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`
}

/** 生成一次性回执号；重复领取时复用已存回执，不会走到这里。 */
export function buildReceiptNo(source, uid = defaultUid, now = defaultNow) {
  const suffix = String(uid()).replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toUpperCase()
  return `HY-${source.pointCode.replace(/[^a-zA-Z0-9-]/g, '') || 'SRC'}-${compactDate(now())}-${suffix}`
}

/**
 * 纯决策：给定来源材料与已存在回执，决定是「重复领取」还是「首次受理」。
 * 返回的对象描述回执、巡检待办与要回写到 Vue 巡检模块的行。
 */
export function decideClaim({ source, existingReceipt = null, now = defaultNow, uid = defaultUid, operator = '巡检员' }) {
  if (!source || !source.sourceKey) {
    return { ok: false, error: '缺少来源标识，无法领取巡检核验' }
  }
  if (existingReceipt) {
    return { ok: true, duplicate: true, receipt: existingReceipt, source }
  }
  const assessment = assessCompleteness(source)
  if (!assessment.complete) {
    return {
      ok: false,
      code: 'INCOMPLETE_SOURCE',
      error: `观察「${source.pointCode}」尚不完整（缺：${assessment.missing.join('、')}），不能进入巡检核验；不完整草稿仍可继续填写，补全后再受理`,
      missing: assessment.missing,
      source,
    }
  }
  const claimedAt = now()
  const receiptNo = buildReceiptNo(source, uid, now)
  const receipt = {
    receiptNo,
    sourceKey: source.sourceKey,
    originalId: source.originalId,
    pointCode: source.pointCode,
    site: source.site,
    note: source.note,
    point: source.point,
    // 关键：回执里的时间永远是旧观察的原始时间。
    originCreated: source.originCreated,
    origin: source.origin,
    channels: source.channels ?? [source.origin],
    acceptance: RECEIPT_ACCEPTED,
    status: RECEIPT_ACCEPTED,
    claimedAt,
    operator,
    patrolTaskKey: `patrol:${source.sourceKey}`,
  }
  const task = {
    taskKey: `patrol:${source.sourceKey}`,
    sourceKey: source.sourceKey,
    originalId: source.originalId,
    pointCode: source.pointCode,
    title: `巡检核验待办 · ${source.pointCode}`,
    state: TASK_STATE_OPEN,
    status: '待巡检',
    receiptNo,
    originalCreated: source.originCreated,
    point: source.point,
    site: source.site,
    createdAt: claimedAt,
    updatedAt: claimedAt,
  }
  const todoRow = buildPatrolTodoRow({ source, receipt })
  return { ok: true, duplicate: false, receipt, task, todoRow, source }
}

/** 构造回写到共享 `flood-control-patrol:entries` 的 patrol 行（ID 由写入层分配）。 */
export function buildPatrolTodoRow({ source, receipt }) {
  const originDate = source.originCreated && isUsableTime(source.originCreated)
    ? source.originCreated.slice(0, 10)
    : new Date().toISOString().slice(0, 10)
  const coord = source.point
    ? `${source.point.lat.toFixed(5)},${source.point.lon.toFixed(5)}`
    : ''
  return {
    status: '待确认',
    pending: true,
    abnormal: false,
    点位编号: source.pointCode,
    检查日期: originDate,
    检查员: '移动工作台迁移核验',
    装备状态: `迁移核验已受理：${source.pointCode} 原件 ${source.originalId}`,
    缺损登记: '',
    现场照片: '',
    备注:
      `核验回执 ${receipt.receiptNo}；原始时间 ${source.originCreated}；坐标 ${coord || '无'}；` +
      `来源 ${source.origin}；同一来源不重复派巡检。`,
    // 关联与回执字段（EntryRow 允许任意字符串/数字/布尔字段）。
    来源系统: NOTEBOOK_DB_NAME,
    来源入口: source.origin,
    来源键: source.sourceKey,
    来源ID: source.originalId,
    原始时间: source.originCreated,
    原始坐标: coord,
    核验回执号: receipt.receiptNo,
    核验受理状态: RECEIPT_ACCEPTED,
    核验时间: receipt.claimedAt,
    关联巡检任务: receipt.patrolTaskKey,
  }
}

/**
 * 在 Vue 巡检模块的 patrol 数组里按来源键幂等 upsert。
 * 已存在同来源行时保留其数字 id，只刷新回执受理信息，绝不新增第二条。
 */
export function upsertPatrolTodo(patrolRows = [], row) {
  const sameSource = (r) =>
    (row['来源键'] && String(r['来源键'] ?? '') === String(row['来源键'])) ||
    (String(r['来源系统'] ?? '') === NOTEBOOK_DB_NAME &&
      String(r['来源ID'] ?? '') === String(row['来源ID']) &&
      Boolean(row['来源ID']))
  const index = patrolRows.findIndex(sameSource)
  if (index >= 0) {
    const existing = patrolRows[index]
    const merged = { ...existing, ...row, id: existing.id }
    const rows = [...patrolRows]
    rows[index] = merged
    return { rows, existed: true, row: merged }
  }
  const id = Math.max(0, ...patrolRows.map((r) => Number(r.id) || 0)) + 1
  const withId = { ...row, id }
  return { rows: [...patrolRows, withId], existed: false, row: withId }
}

/** 迁移检查点初始值。 */
export function initialCheckpoint() {
  return {
    key: 'v1-to-v2',
    phase: MIGRATION_PENDING,
    schemaVersion: NOTEBOOK_SCHEMA_VERSION,
    startedAt: null,
    finishedAt: null,
    updatedAt: null,
    total: 0,
    processedKeys: [],
    completeCount: 0,
    incompleteCount: 0,
    error: null,
  }
}

/** 汇总来源材料，供界面展示迁移结果。 */
export function summarizeSources(sources = []) {
  return {
    total: sources.length,
    complete: sources.filter((s) => s.complete).length,
    incomplete: sources.filter((s) => !s.complete).length,
    byPoint: sources.reduce((acc, s) => {
      const key = s.pointCode || '未知'
      acc[key] = (acc[key] ?? 0) + 1
      return acc
    }, {}),
  }
}

/** 给界面/测试用的坐标格式化（与旧版保持一致的风格）。 */
export function formatCoordinates(point) {
  if (!point) return '尚未定位'
  const accuracy =
    point.accuracy === null || point.accuracy === undefined
      ? ''
      : `（±${Math.round(point.accuracy)} 米）`
  return `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}${accuracy}`
}

export function formatTime(value) {
  if (!value) return '时间缺失'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return String(value)
  return d.toLocaleString('zh-CN', { hour12: false })
}
