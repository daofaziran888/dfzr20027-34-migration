/**
 * 旧版窗口占用探测：同源的旧入口 / 新工作台标签页通过 localStorage 心跳互相可见。
 *
 * 用途：新工作台切换存储时，若旧版窗口仍开着，录入人能立刻看到
 * 「旧窗口占用中、能否继续提交」的明确提示；旧窗口也能看到新版是否已接手。
 * 心跳过期的条目会被自动清理，不依赖 Web Locks（兼容性更好，且测试可直接构造）。
 */
import { PRESENCE_STORAGE_KEY } from './core.js'

const HEARTBEAT_MS = 1500
const STALE_MS = 5000

export function createTabId(uid) {
  if (uid) return uid()
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function readMap(storage) {
  try {
    const raw = storage.getItem(PRESENCE_STORAGE_KEY)
    const map = raw ? JSON.parse(raw) : {}
    return map && typeof map === 'object' ? map : {}
  } catch {
    return {}
  }
}

function writeMap(storage, map) {
  try {
    storage.setItem(PRESENCE_STORAGE_KEY, JSON.stringify(map))
    return true
  } catch {
    return false
  }
}

function prune(map, now) {
  for (const [id, entry] of Object.entries(map)) {
    if (!entry || now - Number(entry.at ?? 0) > STALE_MS) delete map[id]
  }
  return map
}

/**
 * 启动当前窗口的在场心跳。
 * @param {object} opts
 * @param {'legacy'|'v2'} opts.role 当前窗口角色
 * @param {Storage} [opts.storage]
 * @param {(others: Array) => void} [opts.onChange] 其它窗口变化回调
 */
export function startPresence({ role, storage = globalThis.localStorage, onChange } = {}) {
  const tabId = createTabId()
  const now = () => Date.now()
  const entry = {
    tabId,
    role,
    url: typeof location !== 'undefined' ? location.pathname : '',
    at: now(),
  }

  function beat() {
    const map = prune(readMap(storage), now())
    map[tabId] = { ...entry, at: now() }
    writeMap(storage, map)
  }

  function listOthers() {
    const map = prune(readMap(storage), now())
    return Object.values(map).filter((e) => e.tabId !== tabId)
  }

  function broadcast() {
    onChange?.(listOthers())
  }

  function leave() {
    const map = prune(readMap(storage), now())
    delete map[tabId]
    writeMap(storage, map)
  }

  function onStorage(event) {
    if (event.key === PRESENCE_STORAGE_KEY) broadcast()
  }

  beat()
  const timer = globalThis.setInterval(beat, HEARTBEAT_MS)
  globalThis.addEventListener?.('storage', onStorage)
  globalThis.addEventListener?.('pagehide', leave)
  globalThis.addEventListener?.('beforeunload', leave)
  // 页面进入后台时心跳会被节流，回到前台立即补一次。
  document?.addEventListener?.('visibilitychange', () => {
    if (document.visibilityState === 'visible') beat()
  })

  return {
    tabId,
    beat,
    leave() {
      globalThis.clearInterval(timer)
      globalThis.removeEventListener?.('storage', onStorage)
      globalThis.removeEventListener?.('pagehide', leave)
      globalThis.removeEventListener?.('beforeunload', leave)
      leave()
    },
    listOthers,
  }
}

/** 同步读取当前其它在场窗口（测试与首次渲染用）。 */
export function readPresence(storage = globalThis.localStorage) {
  return Object.values(prune(readMap(storage), Date.now()))
}
