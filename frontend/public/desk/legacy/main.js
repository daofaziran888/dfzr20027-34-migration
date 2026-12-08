import { $, list, action, notify } from "./client.js";
import { listObservations, putObservation as storeObservation, databaseVersion } from "./legacy-store.js";
import { startPresence } from "./presence.js";
import { formatCoordinates } from "./core.js";

// 与最初版本一致的草稿键：新版工作台共用同一份未完成草稿。
const draftKey = "field-notebook-draft";
let draft = { id: crypto.randomUUID(), point: null };
try {
  Object.assign(draft, JSON.parse(localStorage.getItem(draftKey) || "{}"));
} catch {
  notify("未能恢复上次草稿", true);
}
$("site").value = draft.site || "";
$("note").value = draft.note || "";
$("location").textContent = formatCoordinates(draft.point);

function saveDraft() {
  draft.site = $("site").value;
  draft.note = $("note").value;
  try {
    localStorage.setItem(draftKey, JSON.stringify(draft));
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
}
$("form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);

action($("locate"), "click", async () => {
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const activeDraft = draft;
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  if (activeDraft !== draft) return;
  draft.point = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  };
  $("location").textContent = formatCoordinates(draft.point);
  saveDraft();
  notify("定位已加入草稿");
});

async function refresh() {
  const rows = await listObservations();
  list(
    rows,
    (el, row) => {
      const title = document.createElement("strong"),
        text = document.createElement("p"),
        meta = document.createElement("small");
      title.textContent = row.site;
      text.textContent = row.note;
      meta.textContent = `${new Date(row.created).toLocaleString()} · ${formatCoordinates(row.point)} · ID ${row.id}`;
      el.append(title, text, meta);
    },
    "本机尚无观察记录。",
  );
  return rows;
}

action($("form"), "submit", async () => {
  saveDraft();
  if (!draft.site.trim() || !draft.note.trim())
    throw new Error("请填写点位和笔记");
  await storeObservation({ ...draft, created: new Date().toISOString() });
  draft = { id: crypto.randomUUID(), point: null };
  $("form").reset();
  $("location").textContent = formatCoordinates(null);
  saveDraft();
  await refresh();
  notify("已保存在这台设备（旧版入口）");
});

action($("export"), "click", async () => {
  const rows = await listObservations();
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(rows, null, 2)], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "field-notebook.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

/* 旧窗口在场心跳：让新版知道旧入口仍占用，也让录入人看到接续状态。 */
const bannerText = $("legacy-banner-text");
const presence = startPresence({
  role: "legacy",
  onChange: renderPresence,
});
function renderPresence(others) {
  const v2 = others.filter((o) => o.role === "v2" || /\/desk\/index/.test(o.url || ""));
  if (v2.length) {
    bannerText.textContent =
      "新版工作台已在另一窗口接手迁移与核验；本旧窗口仍可查看、导出和提交版本 1 记录，数据同源，不会被迁移清除。";
  } else {
    bannerText.textContent =
      "你正在使用旧版窗口；本窗口仍可查看、导出和提交版本 1 记录（field-notebook-v1）。";
  }
}
renderPresence(presence.listOthers());

refresh()
  .then(async (rows) => {
    // 暴露最小自动化接口：验收可直接读取两条原件与数据库版本。
    window.FieldNotebookV1 = {
      version: 1,
      async records() {
        return listObservations();
      },
      async dbVersion() {
        return databaseVersion();
      },
      exportJson() {
        return JSON.stringify(rows, null, 2);
      },
      presenceOthers: () => presence.listOthers(),
    };
    try {
      const v = await databaseVersion();
      document
        .querySelector("#legacy-banner")
        ?.setAttribute("data-db-version", String(v));
    } catch {}
  })
  .catch((e) => notify(e.message, true));

if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
