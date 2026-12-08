/**
 * 把迁移核验回执的受理状态回写到 Vue 工作台共用的巡检待办
 * （localStorage 键 flood-control-patrol:entries 下的 patrol 数组）。
 *
 * 与 src/data/local-store.ts 使用同一个键与同一种结构：
 *   { <moduleKey>: EntryRow[] }
 * 这里只做按「来源键」的幂等 upsert，保留其它模块与既有巡检行。
 */
import { TODO_STORAGE_KEY, upsertPatrolTodo } from './core.js'

function resolveStorage(storage) {
  if (storage !== undefined) return storage
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) return globalThis.localStorage
  return null
}

export function readTodoBundle(storage = resolveStorage()) {
  if (!storage) return {}
  const raw = storage.getItem(TODO_STORAGE_KEY)
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    // 键被其它程序写坏时不覆盖，返回空壳；写入时会保留无法解析的原文风险由调用方处理。
    return {}
  }
}

export function readPatrolRows(storage = resolveStorage()) {
  const bundle = readTodoBundle(storage)
  return Array.isArray(bundle.patrol) ? bundle.patrol : []
}

/**
 * 写入一条巡检待办（幂等）。
 * @returns {{ok:boolean, existed:boolean, row?:object, error?:string}}
 */
export function writePatrolTodo(todoRow, storage = resolveStorage()) {
  if (!storage) {
    return { ok: false, error: '本机 localStorage 不可用，巡检待办未能回写' }
  }
  let bundle = {}
  let raw = null
  try {
    raw = storage.getItem(TODO_STORAGE_KEY)
    bundle = raw ? JSON.parse(raw) : {}
    if (!bundle || typeof bundle !== 'object') bundle = {}
  } catch {
    return { ok: false, error: '巡检待办数据无法解析，已跳过回写（回执仍保存在核验库）' }
  }
  const current = Array.isArray(bundle.patrol) ? bundle.patrol : []
  const result = upsertPatrolTodo(current, todoRow)
  bundle.patrol = result.rows
  try {
    storage.setItem(TODO_STORAGE_KEY, JSON.stringify(bundle))
  } catch (err) {
    return { ok: false, error: `巡检待办回写失败：${err?.message ?? '存储空间不足'}` }
  }
  return { ok: true, existed: result.existed, row: result.row }
}

/** 查询某来源在巡检待办里的关联行（用于「旧 P05 材料可查对应核验」）。 */
export function findPatrolTodoBySource(sourceKey, originalId, storage = resolveStorage()) {
  const rows = readPatrolRows(storage)
  return (
    rows.find((r) => String(r['来源键'] ?? '') === String(sourceKey)) ||
    rows.find(
      (r) =>
        String(r['来源系统'] ?? '') === 'field-notebook-v1' &&
        String(r['来源ID'] ?? '') === String(originalId),
    ) ||
    null
  )
}
