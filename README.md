# 防汛装备检查记录助手

检查员在现场记录防汛装备存储状态、缺损情况与调用记录，支持离线数据恢复。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 装备仓库 | `warehouse` | 仓库 | 仓库名称、所在地址、负责人 |
| 沙袋登记 | `sandbag` | 沙袋 | 仓库编号、规格、总数 |
| 水泵管理 | `pump` | 水泵 | 设备编号、型号、功率 |
| 救生衣管理 | `lifejacket` | 救生衣 | 仓库编号、规格型号、现有数量 |
| 发电机组 | `generator` | 发电机组 | 设备编号、功率、存放位置 |
| 照明设备 | `light` | 照明设备 | 设备编号、类型、存放位置 |
| 帐篷物资 | `tent` | 帐篷 | 仓库编号、帐篷类型、现有数量 |
| 检查点位 | `point` | 检查点 | 点位编号、点位名称、所属河段 |
| 巡检记录 | `patrol` | 巡检日志 | 点位编号、检查日期、检查员 |
| 缺损登记 | `damage` | 缺损记录 | 装备类型、缺损数量、缺损原因 |
| 装备调用 | `apply` | 调用申请 | 调用装备、调用数量、调用目的 |
| 归还登记 | `giveback` | 归还记录 | 调用编号、归还数量、损耗数量 |
| 气象预警 | `warn` | 预警信息 | 预警类型、预警等级、发布时间 |
| 演练记录 | `drill` | 演练记录 | 演练日期、演练地点、参与人员 |
| 应急通讯 | `contact` | 通讯录 | 姓名、单位、职务 |
| 车辆管理 | `vehicle` | 应急车辆 | 车牌号、车辆类型、载重 |
| 医疗装备 | `medicine` | 医疗装备 | 装备名称、规格、现有数量 |
| 值班安排 | `duty` | 值班表 | 值班日期、班次、值班人员 |
| 离线草稿 | `draft` | 草稿记录 | 点位编号、创建时间、数据内容 |
| 导出报告 | `export` | 巡检报告 | 报告名称、报告周期、生成日期 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `flood-control-patrol:entries` 这一项，或调用 `resetModule(模块)`。

## 工作台使用

移动入口 /desk/index.html。使用 HTTPS 或 localhost 首次在线打开。草稿存于 localStorage，确认的日志存于 IndexedDB。支持定位、离线重开及 JSON 导出，数据按设备及站点保留。

### 移动工作台 field-notebook v1 → v2 迁移与巡检核验

`public/desk/` 是无构建步骤的原生 ES 模块工作台（Vite 仅原样发布 `public/`）：

- `/desk/index.html`：**新版 v2 工作台**。首次打开把 `field-notebook-v1` 数据库从版本 1 升级到版本 2：
  - 升级只新增 `sources`（来源材料索引）、`verifications`（核验回执）、`patrol-tasks`（可办巡检）、`meta`（迁移检查点）四个仓，**原样保留 `observations` 仓与每条旧观察**；
  - 旧观察的原 `id`、`created`（原始时间）、`point`（坐标）在迁移、合并、回执全程只读，绝不以当前时间/坐标覆盖；
  - 迁移按条写检查点，中断后重开自动续跑，管线与领取均幂等；全新设备只建空结构，**不播种任何示例数据**。
- `/desk/legacy/index.html`（另有 `/desk/v1.html`、`/desk/old.html` 等跳转别名）：**保留的旧版入口**，仍是原来的现场记录/导出界面与 `field-notebook-draft` 草稿键；存储层对数据库版本兼容（v1 显式打开失败时以当前版本打开，v2 下仍读同一个 `observations` 仓），并在新版升级时主动 `versionchange` 让位。回退到旧入口后，两条 P05 之类的原件仍可查、可导出、可继续提交。
- 跨窗口占用通过 `localStorage` 心跳（`presence.js`）探测：旧版窗口开着时，新版会明确提示录入人「仍可继续提交」及接续方式；旧窗口也会提示新版已接手。

巡检核验规则（核心纯逻辑在 `public/desk/core.js`，存储/事务在 `store.js`）：

- 只有同时具备**原 ID、可解析的原始时间、坐标、点位**的观察才允许领取核验；不完整的 P06 类草稿不会被清除，仍在原表单/草稿键中继续填写，补全提交后以原草稿 ID 成为可核验来源。
- 来源键统一为 `v1-obs:<原ID>`，无论材料来自旧库迁移、旧版导出 JSON 导入还是旧窗口；领取在单个 IndexedDB 读写事务内按来源键去重，**同一来源用原 ID 双次/重复领取只返回同一张回执，只生成一条 `patrol-tasks` 可办巡检**。
- 每张回执含回执号、受理状态「已受理」、原始时间与坐标；受理结果通过 `patrol-todo.js` 幂等回写到 Vue 巡检模块共用的 `localStorage` 键 `flood-control-patrol:entries` 的 `patrol` 数组（按 `来源键/来源ID` upsert，保留既有示例与其它模块行），在 `/patrol` 巡检记录中可见待办。启动与重复领取时会对账补写，中断重开不会丢关联、不会重复派单。
- 旧版导出的 `field-notebook.json`（数组或 `{observations}` 包裹）可通过「导入旧版导出原件」或 `window.FieldNotebook.importJson()` 进入同一核验链路。

页面暴露稳定的自动化接口 `window.FieldNotebook`（别名 `window.fieldNotebook`）：`migrate(opts)`、`status()`、`claim(idOrRow)`、`importJson()`、`reconcile()`、`getDraft()/setDraft()`、`presenceOthers()`；旧入口暴露 `window.FieldNotebookV1.records()/dbVersion()/exportJson()`。

桌面/CI 验证：`cd frontend && npx vitest run`（含 `tests/desk-core.test.ts` 的迁移/幂等规则）；`npm run build` 会通过 `vue-tsc` 并把 `public/desk` 原样拷到 `dist/desk`。
