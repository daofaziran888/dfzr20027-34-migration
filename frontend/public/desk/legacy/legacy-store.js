/**
 * 旧版入口（v1 原窗口）专用存储层。
 *
 * 行为与最初的 main.js 一致：打开 field-notebook-v1 的 observations 仓读写；
 * 但做了两处面向「新版已部署 / 已回退」的兼容：
 *  1. 若数据库已被新版升级到版本 2，显式请求版本 1 会得到 VersionError，
 *     此时改为不带版本号打开当前版本——v2 仍保留同一个 observations 仓与全部原件；
 *  2. 监听 versionchange：新版发起 v1->v2 升级时主动关闭连接，让迁移不被旧窗口阻塞，
 *     下一次读写自动重连。
 * 因此无论回退到旧入口还是新版已接管，两条 P05 原件都可查、可继续提交。
 */
const DB_NAME = "field-notebook-v1";
const STORE = "observations";

let dbPromise = null;

function openRequest(idb, version) {
  return new Promise((resolve, reject) => {
    const request =
      version === undefined ? idb.open(DB_NAME) : idb.open(DB_NAME, version);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("旧版数据库打开失败"));
  });
}

async function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = (async () => {
    const idb = globalThis.indexedDB;
    if (!idb) throw new Error("此浏览器不支持 IndexedDB");
    let db;
    try {
      db = await openRequest(idb, 1);
    } catch (err) {
      if (err?.name === "VersionError" || /version/i.test(err?.message ?? "")) {
        // 新版已把数据库升到版本 2：以当前版本打开，observations 仓保持不变。
        db = await openRequest(idb);
      } else {
        throw err;
      }
    }
    db.onversionchange = () => {
      try {
        db.close();
      } catch {}
      dbPromise = null;
    };
    return db;
  })();
  // 打开失败时允许下次重试。
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

function reqPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("旧版存储请求失败"));
  });
}

export async function listObservations() {
  const db = await openDb();
  const rows = await reqPromise(db.transaction(STORE).objectStore(STORE).getAll());
  return rows.sort((a, b) => String(b.created ?? "").localeCompare(String(a.created ?? "")));
}

export async function putObservation(row) {
  const db = await openDb();
  await reqPromise(
    db.transaction(STORE, "readwrite").objectStore(STORE).put(row),
  );
  return row;
}

/** 供界面显示当前数据库版本（验收可核对仍是同一个库）。 */
export async function databaseVersion() {
  const db = await openDb();
  return db.version;
}
