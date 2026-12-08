import { $, notify, action, list } from "./client.js";
import {
  DRAFT_STORAGE_KEY,
  ORIGIN_V1_EXPORT,
  formatCoordinates,
  formatTime,
  parseExportBundle,
} from "./core.js";
import { notebook } from "./store.js";
import { startPresence } from "./presence.js";
import { findPatrolTodoBySource } from "./patrol-todo.js";

/* ------------------------------------------------------------------ */
/* 草稿：与 v1 旧入口共用 localStorage 键，迁移不清除、不替换           */
/* ------------------------------------------------------------------ */
let draft = { id: crypto.randomUUID(), point: null };
try {
  Object.assign(draft, JSON.parse(localStorage.getItem(DRAFT_STORAGE_KEY) || "{}"));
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
    localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
  renderDraftPanel();
}

$("form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);

action($("locate"), "click", async () => {
  if (!navigator.geolocation) throw new Error("此设备无法定位，可以手工填写点位");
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

action($("form"), "submit", async () => {
  saveDraft();
  if (!draft.site.trim() || !draft.note.trim())
    throw new Error("请填写点位和笔记");
  // 与 v1 完全相同的行形状：保留草稿 id 作为观察原 ID，created 为提交时刻。
  await notebook.putObservation({ ...draft, created: new Date().toISOString() });
  draft = { id: crypto.randomUUID(), point: null };
  $("form").reset();
  $("location").textContent = formatCoordinates(null);
  saveDraft();
  await syncAfterChange();
  notify("已保存在这台设备，并已纳入 v2 来源索引");
});

action($("export"), "click", async () => {
  // 导出格式与旧版一致：field-notebook JSON 数组（含原 ID、坐标、时间）。
  const rows = await notebook.listObservations();
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(rows, null, 2)], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "field-notebook.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  notify(`已导出 ${rows.length} 条本机观察（旧版原件格式）`);
});

/* ------------------------------------------------------------------ */
/* 迁移状态面板                                                        */
/* ------------------------------------------------------------------ */
const migrationState = $("migration-state");
const migrationDetail = $("migration-detail");
const occupancyBox = $("occupancy");
const occupancyText = $("occupancy-text");

const ORIGIN_LABELS = {
  "field-notebook-v1@1": "旧库 v1",
  "field-notebook-v1:export": "旧版导出原件",
  "field-notebook-v1:legacy-window": "旧窗口",
  "field-notebook-v2:current": "新版录入",
};

function setMigrationState(text, kind = "") {
  migrationState.textContent = text;
  migrationState.dataset.kind = kind;
}

let migrationRunning = false;
async function runMigrationWithUi(options = {}) {
  if (migrationRunning && !options.force) return;
  migrationRunning = true;
  setMigrationState("正在把 field-notebook-v1 数据库版本 1 迁移到版本 2…", "running");
  try {
    const result = await notebook.runMigration({
      ...options,
      onBlocked: () => {
        setMigrationState(
          "旧版窗口正占用数据库，版本升级等待其关闭（可在旧窗口继续核对 P05，或关闭旧窗口后自动继续）…",
          "blocked",
        );
      },
      onProgress: ({ done, total, key }) => {
        setMigrationState(`迁移中：已接续 ${done}/${total} 条旧观察…`, "running");
        migrationDetail.textContent = `当前来源：${key}`;
      },
    });
    const s = result.summary;
    setMigrationState(
      result.resumed
        ? `迁移已从中断处接续完成：共 ${s.total} 条旧观察（完整可核验 ${s.complete}，待补全 ${s.incomplete}）。`
        : `迁移完成：共 ${s.total} 条旧观察（完整可核验 ${s.complete}，待补全 ${s.incomplete}）。v1 原件的 ID、坐标、时间均未改动。`,
      "done",
    );
    migrationDetail.textContent =
      `点位分布：${Object.entries(s.byPoint).map(([k, v]) => `${k}×${v}`).join("，") || "无"}`;
    return result;
  } catch (err) {
    if (err?.code === "MIGRATION_INTERRUPTED") {
      setMigrationState("迁移中断：检查点已保存，重新进入或点「继续/重新迁移」即可接续，不会重复发核验。", "interrupted");
    } else if (err?.code === "DB_BLOCKED" || err?.name === "NotebookBlockedError") {
      setMigrationState("旧版窗口占用中：请在旧窗口完成核对后关闭它，再点「继续/重新迁移」。期间旧版记录仍可在旧入口查看。", "blocked");
    } else {
      setMigrationState(`迁移未完成：${err?.message ?? err}。可点「继续/重新迁移」重试，已迁移数据幂等。`, "error");
    }
    migrationDetail.textContent = "创建版本 2 结构不等于业务完成；只有原件完成迁移并领取核验后才生成巡检待办。";
    throw err;
  } finally {
    migrationRunning = false;
  }
}

$("migrate-run").addEventListener("click", () => {
  runMigrationWithUi({ force: true })
    .then(() => refreshVerify())
    .catch(() => {});
});

/* ------------------------------------------------------------------ */
/* 旧窗口占用提示                                                      */
/* ------------------------------------------------------------------ */
let presence = null;
function renderOccupancy(others) {
  const legacy = others.filter(
    (o) => o.role === "legacy" || /legacy|v1|old/i.test(o.url || ""),
  );
  if (!legacy.length) {
    occupancyBox.hidden = true;
    occupancyBox.classList.remove("occupied");
    return;
  }
  occupancyBox.hidden = false;
  occupancyBox.classList.add("occupied");
  const urls = [...new Set(legacy.map((o) => o.url || "旧版入口"))].join("、");
  occupancyText.textContent =
    `检测到旧版窗口仍打开（${urls}）。录入人仍可继续提交：新版写入同一 observations 原件仓，迁移只新增版本 2 索引与核验记录，不会清除 v1 观察；` +
    "可先在旧窗口核对 P05 两份材料，新版按原 ID 接续，不会另派一次巡检。";
}

/* ------------------------------------------------------------------ */
/* 来源材料 / 回执 / 待办渲染                                          */
/* ------------------------------------------------------------------ */
const sourceList = $("source-list");
const receiptList = $("receipt-list");
const taskList = $("task-list");
const items = $("items");

function makeArticle(className, testid) {
  const article = document.createElement("article");
  article.className = className;
  article.dataset.testid = testid;
  return article;
}

function badge(text, kind = "") {
  const span = document.createElement("span");
  span.className = `badge ${kind}`;
  span.textContent = text;
  return span;
}

function renderSources(sources, receipts) {
  sourceList.replaceChildren();
  if (!sources.length) {
    const empty = document.createElement("p");
    empty.className = "empty-hint";
    empty.textContent = "暂无可迁移的来源材料。可在下方填写现场观察，或导入旧版导出的 field-notebook.json。";
    sourceList.append(empty);
    return;
  }
  const sorted = [...sources].sort((a, b) =>
    String(a.pointCode).localeCompare(String(b.pointCode), "zh-CN") ||
    String(a.originCreated ?? "").localeCompare(String(b.originCreated ?? "")),
  );
  for (const s of sorted) {
    const card = makeArticle("source-card", "source-card");
    card.dataset.sourceKey = s.sourceKey ?? "";
    card.dataset.originalId = s.originalId ?? "";
    card.dataset.pointCode = s.pointCode ?? "";
    card.dataset.complete = String(Boolean(s.complete));

    const head = document.createElement("div");
    head.className = "card-head";
    const title = document.createElement("strong");
    title.className = "source-title";
    title.textContent = `${s.pointCode} · ${s.site || "未命名点位"}`;
    head.append(title, badge(s.complete ? "完整可核验" : `待补全：${s.missing.join("/")}`, s.complete ? "ok" : "warn"));
    card.append(head);

    const idLine = document.createElement("p");
    idLine.className = "meta-line";
    idLine.append(document.createTextNode("原 ID："));
    const idCode = document.createElement("code");
    idCode.dataset.testid = "original-id";
    idCode.textContent = s.originalId || "（缺失）";
    idLine.append(idCode);
    card.append(idLine);

    const timeLine = document.createElement("p");
    timeLine.className = "meta-line";
    timeLine.dataset.testid = "original-time";
    timeLine.textContent = `原始时间：${formatTime(s.originCreated)}（迁移保持不变）`;
    card.append(timeLine);

    const coordLine = document.createElement("p");
    coordLine.className = "meta-line";
    coordLine.dataset.testid = "coordinates";
    coordLine.textContent = `坐标：${formatCoordinates(s.point)}`;
    card.append(coordLine);

    if (s.note) {
      const note = document.createElement("p");
      note.className = "source-note";
      note.textContent = s.note;
      card.append(note);
    }

    const channelLine = document.createElement("p");
    channelLine.className = "meta-line channels";
    channelLine.textContent = `来源：${(s.channels ?? [s.origin]).map((c) => ORIGIN_LABELS[c] ?? c).join("、")}`;
    card.append(channelLine);

    const receipt = receipts.get(s.sourceKey);
    const actions = document.createElement("div");
    actions.className = "card-actions";
    if (!s.complete) {
      const hint = document.createElement("small");
      hint.className = "warn-text";
      hint.textContent = "不完整观察不能进入核验；草稿仍可在下方表单继续填写，迁移不会清除。";
      actions.append(hint);
    } else {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "claim-btn";
      btn.dataset.action = "claim";
      btn.dataset.testid = "claim-button";
      btn.dataset.originalId = s.originalId;
      btn.textContent = receipt ? "再次领取核验（同一来源幂等）" : "请求巡检核验";
      if (receipt) btn.classList.add("claimed");
      actions.append(btn);
    }
    if (receipt) {
      const link = document.createElement("a");
      link.className = "receipt-link";
      link.href = "/patrol";
      link.dataset.testid = "receipt-link";
      link.textContent = `回执 ${receipt.receiptNo} · ${receipt.acceptance}（查看巡检待办）`;
      actions.append(document.createTextNode(" "), link);
    }
    card.append(actions);
    sourceList.append(card);
  }
}

function renderReceipts(receipts, tasks) {
  receiptList.replaceChildren();
  if (!receipts.length) {
    const empty = document.createElement("p");
    empty.className = "empty-hint";
    empty.textContent = "还没有核验回执。对完整来源点击「请求巡检核验」后，受理状态会回写到巡检待办。";
    receiptList.append(empty);
    return;
  }
  for (const r of [...receipts].sort((a, b) => String(b.claimedAt).localeCompare(String(a.claimedAt)))) {
    const card = makeArticle("receipt-card", "receipt-card");
    card.dataset.sourceKey = r.sourceKey;
    card.dataset.receiptNo = r.receiptNo;
    card.dataset.status = r.acceptance;
    const task = tasks.get(r.patrolTaskKey);
    const todo = findPatrolTodoBySource(r.sourceKey, r.originalId);

    const head = document.createElement("div");
    head.className = "card-head";
    const no = document.createElement("strong");
    no.textContent = `核验回执 ${r.receiptNo}`;
    head.append(no, badge(r.acceptance, "ok"));
    card.append(head);

    const lines = [
      [`来源点位`, `${r.pointCode} · 原 ID ${r.originalId}`],
      [`原始时间`, `${formatTime(r.originCreated)}（与旧库一致）`],
      [`原始坐标`, formatCoordinates(r.point)],
      [`巡检待办`, task ? `${task.status} · ${task.title}` : "待办记录缺失（重开后自动关联）"],
      [`待办回写`, todo ? `已写入巡检记录 #${todo.id}（${todo.status}）` : "等待回写"],
      [`受理时间`, formatTime(r.claimedAt)],
    ];
    for (const [label, value] of lines) {
      const p = document.createElement("p");
      p.className = "meta-line";
      const k = document.createElement("span");
      k.className = "line-label";
      k.textContent = `${label}：`;
      p.append(k, document.createTextNode(value));
      card.append(p);
    }
    const link = document.createElement("a");
    link.href = "/patrol";
    link.dataset.testid = "open-patrol-todo";
    link.textContent = "前往业务模块 · 巡检记录核对";
    card.append(link);
    receiptList.append(card);
  }
}

function renderTasks(tasks, receipts) {
  taskList.replaceChildren();
  if (!tasks.length) {
    const empty = document.createElement("p");
    empty.className = "empty-hint";
    empty.textContent = "暂无巡检待办；对完整来源领取核验后，每个来源只会生成一条可办巡检。";
    taskList.append(empty);
    return;
  }
  for (const t of [...tasks].sort((a, b) => String(a.pointCode).localeCompare(String(b.pointCode), "zh-CN"))) {
    const card = makeArticle("task-card", "task-card");
    card.dataset.taskKey = t.taskKey;
    card.dataset.sourceKey = t.sourceKey;
    card.dataset.originalId = t.originalId ?? "";
    card.dataset.state = t.state;
    const receipt = receipts.get(t.sourceKey);

    const head = document.createElement("div");
    head.className = "card-head";
    const title = document.createElement("strong");
    title.textContent = t.title || `巡检待办 · ${t.pointCode}`;
    head.append(title, badge(t.status || "待巡检", "ok"));
    card.append(head);

    const lines = [
      [`来源原 ID`, t.originalId],
      [`点位`, t.pointCode],
      [`原始时间`, formatTime(t.originalCreated)],
      [`关联回执`, t.receiptNo || receipt?.receiptNo || "—"],
      [`受理状态`, receipt?.acceptance || "已受理"],
    ];
    for (const [label, value] of lines) {
      const p = document.createElement("p");
      p.className = "meta-line";
      const k = document.createElement("span");
      k.className = "line-label";
      k.textContent = `${label}：`;
      p.append(k, document.createTextNode(String(value ?? "—")));
      card.append(p);
    }
    const link = document.createElement("a");
    link.href = "/patrol";
    link.dataset.testid = "task-todo-link";
    link.textContent = "在巡检记录中办理";
    card.append(link);
    taskList.append(card);
  }
}

function renderObservations(rows) {
  list(
    rows,
    (el, row) => {
      const title = document.createElement("strong");
      const text = document.createElement("p");
      const meta = document.createElement("small");
      title.textContent = row.site;
      text.textContent = row.note;
      meta.textContent = `${new Date(row.created).toLocaleString()} · ${formatCoordinates(row.point)} · ID ${row.id}`;
      el.append(title, text, meta);
    },
    "本机尚无观察记录。",
  );
}

function renderDraftPanel() {
  const panel = $("draft-panel");
  const hasDraft = Boolean(draft.site?.trim() || draft.note?.trim() || draft.point);
  panel.hidden = !hasDraft;
  if (hasDraft) {
    $("draft-summary").textContent =
      `发现未完成草稿（ID ${draft.id}）：${draft.site?.trim() || "未填点位"}${
        draft.note?.trim() ? ` — ${draft.note.trim().slice(0, 40)}` : ""
      }${draft.point ? ` · ${formatCoordinates(draft.point)}` : " · 未定位"}。草稿已保留，可继续填写，迁移不会清除。`;
  }
}

$("draft-resume").addEventListener("click", () => {
  $("site").focus();
  $("site").scrollIntoView({ behavior: "smooth", block: "center" });
  notify("已载入未完成草稿，可直接继续填写");
});

async function refreshVerify() {
  const [sources, receipts, tasks, observations] = await Promise.all([
    notebook.listSources().catch(() => []),
    notebook.listReceipts().catch(() => []),
    notebook.listTasks().catch(() => []),
    notebook.listObservations().catch(() => []),
  ]);
  const receiptMap = new Map(receipts.map((r) => [r.sourceKey, r]));
  const taskMap = new Map(tasks.map((t) => [t.taskKey, t]));
  renderSources(sources, receiptMap);
  renderTasks(tasks, receiptMap);
  renderReceipts(receipts, taskMap);
  renderObservations(observations);
  return { sources, receipts, tasks, observations };
}

async function syncAfterChange() {
  try {
    await runMigrationWithUi({ force: true });
  } catch {
    /* 状态面板已提示 */
  }
  await refreshVerify();
}

/* 事件委托：动态卡片上的领取按钮 */
sourceList.addEventListener("click", async (event) => {
  const btn = event.target.closest('button[data-action="claim"]');
  if (!btn) return;
  const card = btn.closest(".source-card");
  const originalId = card?.dataset.originalId || btn.dataset.originalId;
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = "核验受理中…";
  try {
    const result = await notebook.claim({ id: originalId });
    if (!result.ok) {
      notify(result.error, true);
    } else if (result.duplicate) {
      notify(
        `同一来源 ${originalId} 已受理（回执 ${result.receipt.receiptNo}），本次为重复领取，未重复生成巡检`,
        false,
      );
    } else {
      const writeback = result.todo?.ok ? "巡检待办已回写" : "回执已保存（待办回写稍后对账）";
      notify(`来源 ${originalId} 巡检核验已受理，回执 ${result.receipt.receiptNo}；${writeback}`);
    }
  } catch (err) {
    notify(err?.message ?? "核验领取失败", true);
  } finally {
    await refreshVerify();
    // 若 refresh 因异常未重建，至少恢复按钮文案。
    const still = sourceList.querySelector(`button[data-original-id="${CSS.escape(originalId)}"]`);
    if (still && still.disabled) {
      still.disabled = false;
      still.textContent = oldText;
    }
  }
});

/* 导入旧版导出原件 */
const importFile = $("import-file");
$("import-export").addEventListener("click", () => importFile.click());
importFile.addEventListener("change", async () => {
  const file = importFile.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const sources = parseExportBundle(text);
    const result = await notebook.importSources(sources);
    await refreshVerify();
    notify(
      `已导入 ${result.imported} 份旧版导出原件（完整 ${result.summary.complete}，待补全 ${result.summary.incomplete}），可按原 ID 领取核验`,
    );
  } catch (err) {
    notify(err?.message ?? "导入失败", true);
  } finally {
    importFile.value = "";
  }
});

/* ------------------------------------------------------------------ */
/* 启动 + 可编程接口（自动化验收/测试驱动）                            */
/* ------------------------------------------------------------------ */
async function boot() {
  presence = startPresence({ role: "v2", onChange: renderOccupancy });
  renderOccupancy(presence.listOthers());
  renderDraftPanel();

  try {
    await refreshVerify();
  } catch (err) {
    notify(`读取本机工作台失败：${err?.message ?? err}`, true);
  }

  try {
    const result = await runMigrationWithUi();
    await notebook.reconcileTodos().catch(() => {});
    await refreshVerify();
    renderDraftPanel();
  } catch {
    await refreshVerify().catch(() => {});
  }

  if ("serviceWorker" in navigator)
    navigator.serviceWorker
      .register("./sw.js")
      .catch(() => notify("离线启动未就绪，请联网重开一次", true));
}

/**
 * 稳定的自动化接口：验收脚本可直接驱动与断言，不必依赖点击时序。
 * 所有方法都走与界面相同的核心规则与存储层。
 */
window.FieldNotebook = {
  version: 2,
  dbName: "field-notebook-v1",
  schemaVersion: 2,
  notebook,
  async migrate(options) {
    return runMigrationWithUi(options);
  },
  async status() {
    const [checkpoint, sources, receipts, tasks, observations] = await Promise.all([
      notebook.getCheckpoint(),
      notebook.listSources(),
      notebook.listReceipts(),
      notebook.listTasks(),
      notebook.listObservations(),
    ]);
    return { checkpoint, sources, receipts, tasks, observations };
  },
  async claim(payload, options) {
    const result = await notebook.claim(payload, options);
    await refreshVerify().catch(() => {});
    return result;
  },
  async importJson(input, origin = ORIGIN_V1_EXPORT) {
    const sources = parseExportBundle(typeof input === "string" ? input : JSON.stringify(input));
    for (const s of sources) s.origin = origin;
    const result = await notebook.importSources(sources);
    await refreshVerify().catch(() => {});
    return result;
  },
  async reconcile() {
    return notebook.reconcileTodos();
  },
  getDraft() {
    return JSON.parse(JSON.stringify(draft));
  },
  setDraft(patch) {
    Object.assign(draft, patch);
    $("site").value = draft.site || "";
    $("note").value = draft.note || "";
    $("location").textContent = formatCoordinates(draft.point);
    saveDraft();
    return this.getDraft();
  },
  presenceOthers() {
    return presence ? presence.listOthers() : [];
  },
  render: refreshVerify,
};
// 兼容不同验收脚本可能使用的全局命名。
window.fieldNotebook = window.FieldNotebook;

boot().catch((err) => notify(err?.message ?? "工作台启动失败", true));
