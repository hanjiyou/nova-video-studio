# ToAPIs H3 视频接入与图片/视频独立默认供应商实施记录

> 日期：2026-12-29
> 基线：`dev` 分支基线 `c8f52f6`（`origin`：`hanjiyou/nova-video-studio`）
> **[H3 初版源码离线验收通过](ToAPIs-H3与Playwright源码离线验收.md)**。2026-12-30 新增四款模型的定向离线验收结论见 §18。下文保留各阶段记录。新增模型的真实渠道、打包及安装升级尚未验证，未提交或发布。
> 对应计划：[ToAPIs 视频接入与默认供应商开发计划](../ToAPIs视频接入与默认供应商开发计划.md)

## 1. 实施范围（A–F）

本轮严格按计划 A–F 及完成标准实施，保留既有 OpenSosen 图片与视频行为，未改动既有无关工作区文件（如 `desktop/credential-vault.cjs`、构建临时目录治理、交付脚本与 Windows 发布文档）。

### A. 多连接、ToAPIs 预设与独立默认用途连接
- **SQLite v15 兼容迁移**（`backend/storage/migrations.js`）：追加迁移 v15 `toapis-and-purpose-defaults`，保留 v1–v14 历史 SQL 与 checksum；新增 `connection_removals`（软移除表，不破坏既有 5 列 `connections` 兼容结构）、`connection_purpose_defaults`（图片/视频独立默认连接与型号及 CAS `revision`）、`drafts/group_drafts.source_connection_id`、`tasks.client_business_id`（唯一索引 + 不可变触发器）与 `tasks.billing_json`。
- **ToAPIs 国内预设与连接服务**（`backend/connections/service.js`、`backend/connections/http.js`、`backend/connections/capabilities.js`）：
  - 新增 `provider='toapis'` 国内预设，强制精确地址 `https://api.toapis.cn/v1`，拒绝任意自定义路径/域名，不进入 OpenSosen `cn/com` 线路映射，不调用 OpenSosen `/api/pricing`。
  - 模型检查只读调用 `GET /v1/models?type=video`，校验 `success !== false` 与条目结构，空数组与失败严格区分；修改服务地址或供应商要求重新输入凭据，防旧 Key 跨服务泄漏。
  - `purposeDefaults()` 在未显式拆分时兼容旧 v14 单默认连接（ToAPIs 仅作用于视频槽）；一旦通过 `savePurposeDefaults()` 显式保存（含显式清空任一用途），后续不再静默回退到另一用途或旧默认。
  - `savePurposeDefaults()` 原子验证图/视频双边连接与可见、已接入、未隐藏型号并采用 `expectedRevision` CAS 保护；任一侧非法整次拒绝。
  - `remove()` 采用软移除，活动任务数 > 0 时默认返回 `409 CONNECTION_HAS_ACTIVE_TASKS` 并在显式确认后移除；保留历史连接版本、凭据与任务/作品关联。
  - `GET /api/nova/connections`、`GET /api/nova/connections/current` 保持向后兼容并补充 `connections` 与 `purposeDefaults`，新增 `GET /api/nova/connections/defaults`。
- **桌面窄 IPC**（`desktop/ipc.cjs`、`desktop/preload.cjs`）：新增 `nova:save-purpose-defaults` 与 `nova:remove-connection`，沿用主窗口/主 frame 校验与字段白名单，不暴露明文 Key 或任意路径。

### B. 共享版本化 ToAPIs H3 规则、模式与人民币定点估算
- **共享规则配置**（`backend/connections/toapis-h3-rules.json`、`backend/connections/video-rules.js`、`backend/connections/model-catalog.js`、`backend/storage/application-limits.json`、`backend/storage/application-limits.js`）：
  - 独立版本化配置 `version: "toapis-h3-20261229-v1"`、`pricingVersion: "toapis-h3-cny-20261229-v1"`，覆盖 `MiniMax-H3`、`MiniMax-H3-Lite`、`MiniMax-H3-Highspeed`。
  - 精确保留上游分辨率大小写映射：`MiniMax-H3` 发送 `"768p"` / `"2K"`，`MiniMax-H3-Lite` 与 `MiniMax-H3-Highspeed` 发送 `"480P"` / `"768P"`。
  - 明确四模式：`video.text`（文生视频）、`video.single_reference`（单图首帧，不传 `aspect_ratio`）、`video.first_last_frame`（首尾帧 2 张，`first_frame` + `last_frame`，不传 `aspect_ratio`）、`video.multi_reference`（多图参考 1–9 张，全部 `reference_image`，明确区分于首尾帧）。
  - 整数毫元定点计算人民币估算（4–15 秒、默认 5 秒，7–9 张超额参考图按模型单价累加），无浮点精度误差。
  - 分类仅认可显式 `openai-video` 端点与精确 H3 规则，不凭通用 `openai` 标签开放未配置型号（如 `MiniMax-H3-Max-Turbo` 保持 `submissionEnabled=false`）。
  - 保留 `MAX_VIDEO_REFERENCE_ASSETS = 7`（OpenSosen），新增 `MAX_TOAPIS_VIDEO_REFERENCE_ASSETS = 9` 与 `maxVideoReferenceAssets(provider)`。

### C. 服务端可信适配器选择与防绕过
- `backend/tasks/workbench-input.js`、`backend/storage/workbench-library.js`、`backend/server.js`：移除新视频任务对 `plugin:opensosen-video` 的硬绑定，由服务端根据可信 `auth` 与不可变 `capability` 决定 `toapis-video@1.0.0` 或既有适配器；拒绝前端伪造 `adapterId`/`baseUrl`/未知字段，并拒绝通过旧 `/api/nova/plugin-tasks` 绕过 ToAPIs 规则。

### D. 本地图片约束预检、有序上传、单次派发与只读业务 ID 核对
- **本地图片约束**（`backend/tasks/image-constraints.js`、`backend/storage/store.js`）：纯 JS 解析 PNG IHDR 与 JPEG SOF 宽高，提交前零外呼校验 PNG/JPEG、≤ 30,000,000 字节、宽高 256–5760px、精确整数比 `0.4–2.5`（含 `5*w >= 2*h && 2*w <= 5*h`）。
- **ToAPIs 视频驱动**（`backend/tasks/toapis-video-adapter.js`）：
  - `preflight` 零网络校验规则与全部参考图约束；
  - `uploadReferences` 按序上传 `POST /v1/uploads/images`，仅在内存保存严格校验后的 `https:` URL（拒绝 `http:`、重定向、含凭据回显或 `success:false`），绝不落盘或写入诊断；
  - `submit` 单次 `POST /v1/videos/generations`，附 `client_business_id: "nova-<taskId>"`、精确 `wireResolution`、`image_with_roles` 与可选 `aspect_ratio`/`seed`；
  - `poll` `GET /v1/videos/generations/{id}` 解析 `queued/in_progress/completed/failed`、脱敏 `billing`/`usage`，返回 `authScope: 'none'` 结果源（跨域及重定向下载零转发 API Key）。
- **生命周期与恢复**（`backend/tasks/service.js`、`backend/tasks/lifecycle-contract.js`、`backend/storage/diagnostics.js`）：
  - 新增 `reference_upload` 执行阶段，先于 `dispatch_started_at` 与 `client_business_id` 落盘；上传阶段失败、取消、非法返回地址或重启崩溃均保持 `remoteOutcome='not_dispatched'`，不发生成 POST；
  - 提交返回不明进入 `submission_unknown` 时保留 `clientBusinessId`，新增显式只读 `POST /api/nova/tasks/:id/reconcile-business-id` 仅执行 `GET /v1/videos/generations/{client_business_id}` 并核对 `client_business_id` 与 `model`，绝不重发生成；
  - 过期结果链接仅通过原任务 GET 刷新，不重新生成。

### E. 设置、生成页、草稿隔离与任务详情前端
- **类型与客户端**：`frontend/src/types/nova-desktop.d.ts`、`frontend/src/lib/connection-client.ts`、`frontend/src/lib/reference-policy.ts`、`frontend/src/lib/workbench-model-catalog.ts`、`frontend/src/lib/workbench-client.ts`、`frontend/src/lib/workbench-task-client.ts`、`frontend/src/lib/workbench-generation.ts`、`frontend/src/hooks/useWorkbenchDrafts.ts`、`frontend/src/hooks/useWorkbenchTasks.ts`。
- **界面组件**：
  - `ConnectionForm.tsx`：新增 ToAPIs 国内预设（只读目标 `https://api.toapis.cn/v1/models?type=video`，不展示 OpenSosen 线路控件）。
  - `PurposeDefaultSettings.tsx`（新增）与 `WorkbenchSettings.tsx`：管理已保存连接列表（新增/编辑/清除凭据/带活动任务与默认影响警告的二次确认软移除）、原子保存图片与视频独立默认连接及型号、按选中连接管理模型显示名单。
  - `WorkbenchShell.tsx`、`DraftEditor.tsx`、`WorkbenchLibrary.tsx`、`globals.css`：图片与视频生成页分别绑定对应用途默认连接，不增加选商步骤、仅显示当前服务来源与“去设置”；ToAPIs 动态提供 4 模式页签（含首尾帧两槽与互换、多图 1–9 张），OpenSosen 保持 3 模式（1–7 张）；H3 控件展示实时人民币定点估算、第三方上传披露、不兼容参数原值保留与拦截提示（如 `2K` / `adaptive` 切 Lite）；跨服务草稿显示来源不匹配横幅及显式保留/迁移按钮；作品库/结果带入视频草稿显式提示服务与用途变化。
  - `WorkbenchResults.tsx`：`TaskDetails` 展示 `clientBusinessId`、脱敏 `billing`（状态/积分/费用/用量）并在 `submission_unknown` 时提供“按原业务 ID 核对”只读按钮。

## 2. 本次修改与新增文件清单

### 后端与桌面（修改 19 / 新增 5）
- 修改：`backend/connections/capabilities.js`、`backend/connections/http.js`、`backend/connections/model-catalog.js`、`backend/connections/service.js`、`backend/connections/video-rules.js`、`backend/server.js`、`backend/storage/application-limits.js`、`backend/storage/application-limits.json`、`backend/storage/diagnostics.js`、`backend/storage/http.js`、`backend/storage/migrations.js`、`backend/storage/store.js`、`backend/storage/workbench-library.js`、`backend/tasks/lifecycle-contract.js`、`backend/tasks/service.js`、`backend/tasks/video-policy.js`、`backend/tasks/workbench-input.js`、`backend/test/support/desktop-http-runtime.cjs`、`desktop/ipc.cjs`、`desktop/preload.cjs`
- 新增：`backend/connections/toapis-h3-rules.json`、`backend/tasks/image-constraints.js`、`backend/tasks/toapis-video-adapter.js`、`backend/test/toapis-connections-defaults.test.js`、`backend/test/toapis-h3-pipeline.test.js`

### 前端（修改 15 / 新增 2）
- 修改：`frontend/src/app/globals.css`、`frontend/src/components/workbench/ConnectionForm.tsx`、`frontend/src/components/workbench/DraftEditor.tsx`、`frontend/src/components/workbench/WorkbenchLibrary.tsx`、`frontend/src/components/workbench/WorkbenchResults.tsx`、`frontend/src/components/workbench/WorkbenchSettings.tsx`、`frontend/src/components/workbench/WorkbenchShell.tsx`、`frontend/src/components/workbench/__tests__/openchatcut-navigation.test.tsx`、`frontend/src/hooks/useWorkbenchDrafts.ts`、`frontend/src/hooks/useWorkbenchTasks.ts`、`frontend/src/lib/connection-client.ts`、`frontend/src/lib/reference-policy.ts`、`frontend/src/lib/workbench-client.ts`、`frontend/src/lib/workbench-generation.ts`、`frontend/src/lib/workbench-model-catalog.ts`、`frontend/src/lib/workbench-task-client.ts`、`frontend/src/types/nova-desktop.d.ts`
- 新增：`frontend/src/components/workbench/PurposeDefaultSettings.tsx`、`frontend/src/components/workbench/__tests__/toapis-h3-workbench.test.tsx`

### 文档（修改 4 / 新增 1）
- 修改：`docs/connections-v1.md`、`docs/tasks-v1.md`、`docs/contracts/workbench-v1.md`、`docs/Nova-Studio落地任务清单.md`
- 新增：`docs/implementation/ToAPIs-H3视频接入与默认供应商实施记录.md`

## 3. 实际验证记录（仅离线/loopback 与假凭据）

验证环境：Windows 10/11 x64 本机工作区 `E:\Learn\AI\nova-image-studio`，全部使用合成 PNG/MP4、临时 SQLite 库、假凭据与 `127.0.0.1` loopback 模拟服务，未访问任何真实线上接口。

| 范围 | 实际执行命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 新增后端 ToAPIs 单元测试与端到端 loopback 链路 | `cd backend; node --test test/toapis-connections-defaults.test.js test/toapis-h3-pipeline.test.js` | **7/7 通过**（0 失败，0 跳过） | 覆盖预设、独立默认 CAS、v14→v15、软移除、窄 IPC、4 模式、双图参考≠首尾帧、9 图上传、CDN 重定向零 Key、billing/脱敏、上传失败/取消/非法 URL/崩溃 0 POST、`submission_unknown` 业务 ID 核对 1 POST、过期链接 GET 刷新与 OpenSosen 并存 |
| 后端 21 个相关回归测试集（含上述 2 个新增集） | `cd backend; node --test test/workbench-connections.test.js test/workbench-connections-http.test.js test/model-catalog.test.js test/model-catalog-http.test.js test/model-display-settings.test.js test/video-config-profiles.test.js test/video-protocol-inheritance.test.js test/video-json-image-string.test.js test/video-json-reference-images.test.js test/workbench-b1-adapters.test.js test/workbench-b1-http.test.js test/workbench-b5-diagnostics.test.js test/workbench-storage.test.js test/workbench-storage-http.test.js test/workbench-tasks.test.js test/workbench-tasks-http.test.js test/workbench-downloads.test.js test/workbench-routes.test.js test/desktop-boundary.test.js test/toapis-connections-defaults.test.js test/toapis-h3-pipeline.test.js` | **280/280 通过**（0 失败，0 跳过） | 回归阶段发现并修复 `finishLocal` 对上传阶段取消/传统 `processing` 行的 `remoteOutcome` 判定，以及 `connection_removals` 独立表兼容旧 5 列 `connections` 写入 |
| 后端既有历史基线失败套件（未改动） | `workbench-b3.test.js`、`workbench-b4.test.js`、`workbench-downloads-http.test.js`、`capability-upgrade.test.js` | 既有失败保留（未宣称全量通过） | `workbench-b3` 因既有 `createEditorCloseGuard` 缺失失败；`workbench-b4`/`workbench-downloads-http` 仍使用旧 `grok-imagine-video-1.5-6s` `size:'1280x720'` 与旧删除断言；`capability-upgrade` 仍断言 23 条能力且未响应 `/api/pricing` |
| 前端完整 TypeScript 检查 | `cd frontend; npx tsc --noEmit --incremental false` | **通过**（0 错误） | 全项目类型检查通过 |
| 前端客户端单测 | `cd frontend; npx vitest run src/lib/__tests__/connection-client.test.ts src/lib/__tests__/workbench-task-client.test.ts` | **17/17 通过**（2/2 文件） | 通过 |
| 新增前端 ToAPIs H3 与双供应商工作台测试 | `cd frontend; npx vitest run src/components/workbench/__tests__/toapis-h3-workbench.test.tsx` | **5/5 通过** | 覆盖 ToAPIs 预设表单、原子默认保存与移除确认、示例 1/2 计价与边界（2K→Lite、adaptive→Lite、8/9 图、横图首帧、首尾帧互换、草稿来源不匹配）、`TaskDetails` billing 与业务 ID 核对 |
| 前端全部 30 个工作台测试文件 | `cd frontend; npx vitest run --maxWorkers=2 src/components/workbench/__tests__/` | **330/331 通过**（29/30 文件通过；1 项超时） | `multi-reference.test.tsx` 第 4 项在默认 5000ms 下耗时约 5.6–6.5s 超时；随后单独执行 `npx vitest run --testTimeout=15000 src/components/workbench/__tests__/multi-reference.test.tsx` **4/4 通过**（5598ms） |
| 后端修改文件 ESLint | `cd backend; npx eslint ...`（18 个修改/新增源码文件） | 0 新增错误（6 处均为既有旧代码报错） | `diagnostics.js:37`、`store.js:12`、`service.js:632/640/724`、`video-rules.js:122` 均为既有代码 |
| 前端修改文件 ESLint | `cd frontend; npx eslint ...`（16 个修改/新增文件） | 14 错误 / 3 警告 | 多数为既有 React 19 compiler 规则报错；本次新增 `PurposeDefaultSettings.tsx` 及 `WorkbenchSettings.tsx`/`WorkbenchShell.tsx` 各含 1–2 处 `react-hooks/set-state-in-effect` 或 `react-hooks/refs` 提示，留待后续清理或在审核中评估 |
| 空白与补丁格式检查 | `git diff --check` | **通过**（退出码 0） | 仅 Windows LF/CRLF 提示，无尾随空白或冲突标记 |

## 4. 未覆盖项、风险与后续事项

1. **未做真实线上联调与付费验收**：所有 ToAPIs 接口（`/v1/models?type=video`、`/v1/uploads/images`、`/v1/videos/generations`、`/v1/videos/generations/{id}` 及真实结果 CDN 下载与 `billing` 返回结构）仅基于 2026-12-29 公开文档与 loopback 模拟验证，尚未消耗额度实测；实际字段细节或渠道行为以获授权后的受控实测为准。
2. **未做 Electron 实机打包、安装、桌面窗口 GUI 与 safeStorage 真机验证**：本轮仅执行 CLI/Node/jsdom 自动化测试，未运行 `electron-builder` 打包或真实 Windows 安装态验收。
3. **遗留与观察项**：
   - `PurposeDefaultSettings.tsx`、`WorkbenchSettings.tsx`、`WorkbenchShell.tsx` 中存在少量 React 19 ESLint `set-state-in-effect` / `refs` 告警（与仓库既有文件风格一致，功能与测试通过，建议独立审核时确认是否顺带消除）。
   - `multi-reference.test.tsx` 第 4 项在 jsdom 并发或较慢环境下贴近 5000ms 默认阈值（单独加宽至 15s 稳定通过），未修改该旧测试文件。
   - 未覆盖全仓 `backend` 所有非工作台/旧历史套件，上述 4 个既有历史测试失败保持原样未擅自修改。
4. **下一步**：等待协调者安排独立复审；复审确认后，再由用户决定是否进行受控真实小额验证及后续提交/打包/发布。

## 5. 两轮审核修复与静默桌面回归补充（2026-12-29）

依据两轮独立审核结论（`review.md` 与协调者交接），完成以下 6 项业务修复、ESLint 新增告警清零及离线与真实源码 Electron 回归：

1. **连接表单切换清凭据**（`frontend/src/components/workbench/ConnectionForm.tsx`）：切换 `服务预设` 或修改自定义 `接口基础地址` 时同步清空表单已输入的 `apiKey` 与明文显示状态，防止误将旧输入凭据带入新预设或新源。
2. **v14 无来源有内容旧草稿防自动绑定**（`frontend/src/lib/workbench-generation.ts`、`WorkbenchShell.tsx`、`useWorkbenchTasks.ts`）：对 `sourceConnectionId === null` 且 `revision > 0` 的持久化旧草稿（覆盖默认组与自建剧本组），编辑或选型不再自动绑定当前服务、提交入口拦截阻断，须点击“确认迁移到当前服务”后才绑定并允许上传/生成；全新空白草稿与 `E02-R1` 默认型号即刻生效保持不变。
3. **每次上传/生成前复核冻结原凭据 & 首次目录失败阻断**（`backend/tasks/service.js`、`backend/tasks/toapis-video-adapter.js`、`backend/server.js`）：上传每张参考图及提交生成前均重新复核原冻结连接版本的凭据，原凭据清除后立即终止（`CREDENTIAL_REQUIRED`、`remoteOutcome='not_dispatched'`、0 次生成、不借新凭据）；ToAPIs 首次模型目录拉取失败或目标型号未验证 `visible` 时，在任务入口直接拒绝（`400 MODEL_UNAVAILABLE`），不进入上传或生成。
4. **502 假成功拒绝、身份错配拒绝、迟到核对不覆盖取消/超时、重启核对后只读续查**（`backend/tasks/toapis-video-adapter.js`、`backend/tasks/service.js`）：`submit` 先校验 HTTP `response.ok` 再提取任务 ID（拒绝 502 含 `id` 的错误体被误判为已受理）；`poll` 与 `reconcileByBusinessId` 强制核对 `upstreamTaskId`、`clientBusinessId` 与 `model`；已写入 `localOutcome`（取消/超时）的任务不被迟到核对覆盖；重启恢复保留有效期限内 ToAPIs `submission_unknown` 状态以便手动核对，核对返回 `queued` 后进入 `polling_paused` 仅允许原 ID 只读续查、禁止自动重发。
5. **`submission_unknown` 阶段展示优先**（`frontend/src/lib/workbench-generation.ts`）：`taskStage()` 优先返回“提交结果待核对（可能已计费，请手动核对）”，不再被 `phase` 标签覆盖为“解析结果”。
6. **新增 ESLint 告警与文档尾随空白清零**：消除本轮在 `PurposeDefaultSettings.tsx`、`WorkbenchSettings.tsx`、`WorkbenchShell.tsx`、`ConnectionForm.tsx`、`workbench-generation.ts` 与 `toapis-h3-workbench.test.tsx` 中引入的全部 ESLint 错误/警告（剩余 12 处均为基线 `c8f52f6` 既有代码提示），并清理本记录首部尾随空白。

### 修复后实测回归结果

| 范围 | 实际命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 后端 21 个相关回归测试集（含 ToAPIs 8 项回归） | `cd backend; node --test ...`（同 §3 21 文件列表） | **281/281 通过**（0 失败，0 跳过） | 新增覆盖 502 带 ID 假成功、凭据清除阻断上传/生成、首次清单失败阻断、迟到核对不覆盖取消、重启核对 `queued` 后只读续查 |
| 前端完整 TypeScript 检查 | `cd frontend; npx tsc --noEmit --incremental false` | **通过**（0 错误） | 全仓类型通过 |
| 前端全部 30 个工作台测试文件 + 客户端单测 | `cd frontend; npx vitest run --maxWorkers=2 --testTimeout=15000 src/components/workbench/__tests__/` 与 `src/lib/__tests__/connection-client.test.ts src/lib/__tests__/workbench-task-client.test.ts` | **333/333 工作台通过 + 17/17 客户端通过** | `toapis-h3-workbench.test.tsx` 扩至 7/7，覆盖表单切预设/换源清 Key、v14 默认组与自建组无来源旧草稿拦截与显式确认迁移、`submission_unknown` 提示优先 |
| 静默源码 Electron 桌面自动化套件 | `npm --prefix tests run test:electron` | **18/18 通过**（`runId=electron-e0224481`） | E01–E07 + E02-R1 + E02-R2 + 9 项自检全过，全程隐藏静默窗口，详见[Playwright 桌面测试实施记录](Playwright桌面自动化测试实施记录.md) |
| 空白与格式检查 | `git diff --check` 与文档尾随空格扫描 | **通过**（0 尾随空格） | 本轮新增/修改文档无尾随空格 |

## 6. 复审 P1/P2/P3 修复补充（2026-12-29）

针对复审报告（`E:\nr-kbnmemep\review.md`）发现的两项 P1 业务遗漏及 P2/P3 测试与门禁问题，先补齐可稳定复现失败的回归用例，再完成以下修复并重跑全套验证：

1. **P1-1 冷重启后业务 ID 核对直返 `completed` 的显式继续与独立下载预算**（`backend/tasks/service.js`）：
   - 预修复复现：`P1-1` 在默认生成 300s / 下载 180s 下，502 丢回执→冷重启→业务 ID 核对直返 `completed`→调用 `continue-queued` 返回 HTTP `400`（`Local execution has ended` 假超时）。
   - 修复：`continue-queued` 对 v2 尚未开始的排队下载（`attempt && !attempt.started_at`）不再以生成截止调用 `context(task).checkpoint()`，释放 `requires_continue=0` 后由真正入场的 `runDownload` 启动独立 180s 预算；已开始的尝试（`attempt.started_at` 已存在）与旧 v1 任务仍严格校验原截止且不可续期；`retry-download` 同步清零 `requires_continue=0`，取消/超时保护保持。
2. **P1-2 ToAPIs 创建 2xx 身份核验与三层查询契约明确化**（`backend/tasks/toapis-video-adapter.js`、`docs/tasks-v1.md`）：
   - 预修复复现：`P1-2` 中 200 即时完成回执返回错型号 `MiniMax-H3-Lite` 被误接受为 `completed` 并入库。
   - 修复：创建 2xx（排队或即时完成）在调用 `onAccepted`、写入 ID/计费或下载结果前核验合法 `id` 及任何显式返回的 `client_business_id` / `model`（冲突、空串或非字符串均保持 `submission_unknown` 与原 `client_business_id`，零绑定、零计费、零下载、零入库、不重发；仅含合法 `id` 的精简响应保持兼容）；普通按远端 ID GET 强制 `id` 一致，若提供 `model` 或 `client_business_id` 则须合法且一致；业务 ID 核对 GET 强制三项齐全且一致。
3. **P2/P3 测试门禁、清单完整性、隔离范围收敛与日志脱敏**（`tests/lib/electron-launcher.mjs`、`tests/lib/frontend-build.mjs`、`tests/lib/electron-source-entry.cjs`、`tests/lib/reporter.mjs`、`tests/run-suite.mjs`、`tests/e08-packaged.test.mjs`、`tests/e01-e04-workbench-ui.test.mjs`、`tests/e05-e07-workbench-flows.test.mjs`、`tests/self-check.test.mjs`）：
   - E08 结合 `config/windows-update.json` 与 `build-openchatcut-preview.cjs` 区分 `release` / `github-test` / `local-test` / `local-preview` 四渠道，拒绝伪造 `nova-image` 身份，缺干净提交证据不可认定当前构建通过，分列 `sourceAppVersion` 与 `targetPackageVersion` 并保持默认启动前阻塞（仅离线元数据测试，禁止实际启包）。
   - `verifyStaticBuildDir` 强制 `index.html` 在清单内、磁盘文件集与清单完全一致、拒绝重复/越界/符号链接。
   - 测试入口外包 `desktop/session-policy.cjs` 阻断渲染器外网/未登记回环子资源并在 `E01` 实测负例，文档将网络隔离声明收窄至已验证路径；超时与流式输出统一脱敏，不泄露完整 `input_snapshot_json`、提示词、凭据或敏感 URL。

### 复审修复后最终回归结果

| 范围 | 实际命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 后端 21 个相关回归测试集 | `cd backend; node --test ...`（含 `toapis-h3-pipeline.test.js` 5/5） | **283/283 通过**（0 失败，0 跳过） | 新增 `P1-1`（含 300s/180s、继续成功、首下 404 后重试、等待取消、已开始超时不可续期、v1 截止保持）与 `P1-2`（2xx 错型号/错业务 ID/非法字段拒绝、仅 ID 兼容、普通 GET 与业务核对正反例） |
| 独立 Playwright 负例自检 | `npm --prefix tests run test:self` | **10/10 通过** | 含静态清单 5 类负例、E08 四渠道离线元数据校验、流式/快照脱敏与版本分列 |
| 完整静默源码 Electron 套件 | `npm --prefix tests run test:electron` | **20/20 通过**（`runId=electron-ac7f838d`，`digest=d9dc4cb353d08c35`） | 新增 `E01` 渲染器拦截负例与 `E06-R1`（502→冷重启→业务 ID 核对直返 `completed`→继续成功 & 首下失败重试，1 POST/任务、只入库 1 份）；退出后 `tests/.tmp-build` 残留 0 项 |
| E08 打包预检门禁 | `$env:NOVA_E2E_EXE="...3.6.14-local.1\win-unpacked\Nova Studio Editor Preview.exe"; npm --prefix tests run test:packaged` | **BLOCKED（退出码 2，未启动窗口）** | `runId=packaged-be3ffe83`；`sourceAppVersion=3.4.0`，`targetPackageVersion=3.6.14-local.1`，`channel=local-preview`，`buildScope=old_package_smoke_only`，`PACKAGED_CONTAINMENT_UNPROVEN` |
| 后端修改文件 ESLint | `cd backend; npx eslint tasks/service.js tasks/toapis-video-adapter.js` | **0 新增错误** | `toapis-video-adapter.js` 0 错误；`service.js` 3 处均为基线 `c8f52f6` 既有代码 |

## 7. 复验定向收口修复（2026-12-29，对应 `E:\nova-r4-ds001sw\review.md`）

1. **显式 `null` 身份字段拒收**（`backend/tasks/toapis-video-adapter.js`、`backend/test/toapis-h3-pipeline.test.js`）：
   - 预修复复现：在 `toapis-h3-pipeline.test.js` 新增 `P2-null` 6 条断言，200 即时完成、202 排队与普通 GET 的 `model:null` / `client_business_id:null` 全部失败（分别误成 `completed` / `remote_queued` / `completed`）。
   - 修复：`readIdentityField` 仅在属性确实缺失（`!Object.hasOwn(payload, field) || payload[field] === undefined`）时按选填省略，显式 `null` 走非法类型拒收；`submit` 同步拒绝 `status:null`。创建保持 `submission_unknown` 与原本地业务 ID（零绑定、零账单、零下载、零作品、不重发）；普通 GET 暂停（`polling_paused`、`REMOTE_STATUS_UNKNOWN`），保留既有 ID 且不采纳账单或结果。`docs/tasks-v1.md` 契约不放宽，省略选填字段兼容、严格三项核对与已通过 P1 保持。
2. **E08 完整 40 位十六进制提交证明**（`tests/lib/electron-launcher.mjs`、`tests/e08-packaged.test.mjs`、`tests/run-suite.mjs`、`tests/self-check.test.mjs`）：
   - 仅当包内 `novaBuild.clean === true` 且 `novaBuild.commit` 为完整 40 位小写十六进制（`/^[0-9a-f]{40}$/`），同时独立提供完整 40 位小写十六进制 `NOVA_E2E_EXPECTED_COMMIT` 且两者精确匹配、且含 ToAPIs H3 规则时，才可判定 `buildScope='current_h3_commit_proven'` 与 `currentBuildProven=true`。
   - 未传预期提交、短/大写格式错（`BUILD_COMMIT_INVALID`）、提交不符（`BUILD_COMMIT_MISMATCH`）、工作树不干净或缺少规则（`H3_BUILD_MISMATCH` / `BUILD_EVIDENCE_MISSING`）均在严格模式阻塞；保持默认不启动（`PACKAGED_CONTAINMENT_UNPROVEN`）。通过合成临时 `app.asar` 在自检中覆盖校验函数、`run-suite.mjs packaged` 入口与 `packaged-results.json` 一致性，禁止实际启包。
3. **流式 UTF-8 按行缓冲脱敏**（`tests/lib/reporter.mjs`、`tests/run-suite.mjs`、`tests/self-check.test.mjs`）：
   - 新增 `createSanitizingLineStream`，对 `stdout` 与 `stderr` 各自使用独立 `StringDecoder('utf8')` 解码、按行缓冲（兼容 CRLF 与末尾无换行）整行脱敏后再输出终端并喂入 TAP 解析。自检覆盖 1/2/5/13/37 字节跨块切分 `Bearer`、`input_snapshot_json`、多字节中文与无尾换行，无泄漏且 TAP 计数完好。

### 定向收口后最终验证

| 范围 | 实际命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| ToAPIs 专项后端回归 | `cd backend; node --test test/toapis-connections-defaults.test.js test/toapis-h3-pipeline.test.js` | **17/17 通过** | 含 `P2-null` 全部 6 条显式 `null` 拒收子用例与既有 P1-1/P1-2 |
| 后端 21 个相关回归测试集 | `cd backend; node --test ...`（21 文件） | **290/290 通过**（0 失败，0 跳过） | `toapis-video-adapter.js` ESLint 0 错误 |
| Playwright 负例自检 | `npm --prefix tests run test:self` | **11/11 通过** | 含 E08 合成 `app.asar` 40 位提交端到端预检一致性与多字节/跨块流式脱敏 |
| 完整静默源码 Electron 套件 | `npm --prefix tests run test:electron` | **21/21 通过**（`runId=electron-5078ded9`，`digest=78271e433f84be60`） | 10 项隐藏 Electron 场景 + 11 项自检全过，`tests/.tmp-build` 残留 0 项 |

## 8. 2026-12-30 设置页交互与暗色布局优化（单 Lite 直存、双默认精简、模型显示解耦）

按用户授权优化当前开发版「设置 → 连接与模型」页，保持暗色风格与既有安全边界：

1. **后端与窄 IPC 契约加固**（`backend/connections/service.js`、`docs/connections-v1.md`）：
   - `savePurposeDefaults` 保持凭据、连接验证、可见性（`visibility === 'visible'`）、类别/提交能力、连接版本与默认设置修订校验不变，新增显式白名单参数 `enableHiddenImageModel` / `enableHiddenVideoModel` 与 CAS `expectedImageDisplayRevision` / `expectedVideoDisplayRevision`；当所选模型在已保存显示列表（`display.revision > 0`）中当前处于隐藏状态时，仅在同时传入显式启用开关且显示修订匹配时，在同一事务内原子追加该**单一**型号至显示列表（绝不回显或取消隐藏其他隐藏型号）；缺开关拒收 `PURPOSE_DEFAULT_INVALID`，修订冲突返回 `409 MODEL_DISPLAY_CONFLICT`。
   - `purposeDefaults()` 在 `display.revision > 0` 且未显式保存独立默认时，以已保存 `display.default*Model` 为准，不再因 `null` 复活过期的 `connection_preferences.default_*_model`。
   - `updateModelDisplay` 新增可选 `displayOnly?: boolean`，多供应商设置页下仅维护显示/隐藏而不强制第二套默认型号；当 `purposeDefaults().explicit === true` 时尝试移除正在使用的默认型号返回 `409 MODEL_DEFAULT_IN_USE`。
2. **顶部默认供应商与预选确认**（`frontend/src/components/workbench/PurposeDefaultSettings.tsx`、`frontend/src/lib/connection-client.ts`、`frontend/src/lib/workbench-client.ts`）：
   - 支持单视频/单图片或双默认一次保存。针对单 ToAPIs 已验证且仅返回 `MiniMax-H3-Lite`、显示列表未勾选或曾保存为空的真实路径，首次无显式默认或手动选定连接时直接预选唯一可用型号（支持异步目录晚到），标示 `已预选·待保存` 与同步启用提示，顶部可直接一键保存并原子启用显示，立即在生成页生效并跨冷重启保持。
   - 不静默覆盖手动选择、既有默认、显式清空、已编辑草稿或另一用途；取消修改不回弹预选；支持多型号与已隐藏型号从顶部直接选择；完整处理加载中、目录读取失败与 `重试加载`、未验证/缺凭据（可定位连接）、0 可用型号、`MODEL_DISPLAY_CONFLICT` / `PURPOSE_DEFAULTS_CONFLICT` 并发冲突与 `重新读取默认设置`。
3. **API 连接管理、模型显示解耦与紧凑暗色布局**（`frontend/src/components/workbench/WorkbenchSettings.tsx`、`frontend/src/components/workbench/ModelDisplaySettings.tsx`、`frontend/src/components/workbench/WorkbenchShell.tsx`、`frontend/src/app/globals.css`）：
   - 去除重复 `<h2>设置</h2>`、重复 `刷新列表` 按钮、第二处 `设为默认` 列与多余空白；合并状态与刷新时间至紧凑工具栏，常用操作集中在首屏并适配宽/窄窗口。
   - 明确区分 `生效中·默认图片` / `生效中·默认视频` 与 `当前管理`，侧栏底部在已验证连接但未设有效默认时准确显示 `已连接 N 个服务 · 未设默认`。
   - 下方模型管理在多供应商模式下只控制显示与隐藏，保护可见的生效中默认型号（禁用勾选 + `默认使用中`），同时保留未列出旧选择（含 `原默认·不可用`）的 `移除旧选择` 能力；ToAPIs 仅显示单栏 `视频模型`，不渲染空白 `图片模型` 面板与 `图片参考价分组`。
   - 保持 OpenSosen、首次引导、多连接、`model-display.test.tsx` 既有独立模式与全部未提交无关改动不受影响。

### 本轮验证结果与本地截图留存

| 范围 | 实际命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 后端默认与模型显示专项 | `cd backend; node --test test/toapis-connections-defaults.test.js test/model-display-settings.test.js` | **15/15 通过** | 含显式隐藏模型 CAS 启用、拒缺开关/旧修订/未列出/未接入、保护生效默认 `MODEL_DEFAULT_IN_USE` 与 `displayOnly` |
| 后端首轮回归（23 个文件） | 见 §9 末尾的复跑清单 | **314/320 通过，6 项失败** | 两轮共有的 22 个文件为 310/310。另一个文件 `workbench-lifecycle-display.test.js` 为 4/10，6 项失败与 HEAD `c8f52f6` 对照结果一致。 |
| 前端完整类型检查 | `cd frontend; npx tsc --noEmit --incremental false` | **0 错误** | 覆盖全部前端源码与测试 |
| 前端工作台与客户端单测 | `cd frontend; npx vitest run --maxWorkers=2 --testTimeout=15000 src/components/workbench/__tests__ src/lib/__tests__/connection-client.test.ts src/lib/__tests__/workbench-task-client.test.ts` | **32 文件 / 354/354 通过** | 含 `toapis-h3-workbench.test.tsx` 11/11（新增单 Lite 异步空显示预选、取消/清空隔离、异常态/重试/冲突恢复、`displayOnly` 默认保护）与 `model-display.test.tsx` 29/29 |
| ESLint 对照检查 | `cd frontend; npx eslint ...`（全部修改文件） | **新增 0 错误 0 警告** | `PurposeDefaultSettings.tsx`、`connection-client.ts`、`toapis-h3-workbench.test.tsx` 均 0 问题；其余 11 条为基线既有旧行 |
| Playwright 负例自检 | `npm --prefix tests run test:self` | **11/11 通过** | 退出码 0 |
| 完整静默源码 Electron 套件 | `npm --prefix tests run test:electron` | **22/22 通过**（`runId=electron-6ea2256c`，`digest=ff4e9d936f45aa30`） | 含新增 `E02-R3`（单 Lite 空显示直存、活跃默认保护、双供应商顶部启用隐藏 `sunburst` 不回显其他隐藏项、冷重启），`tests/.tmp-build` 残留 0 项 |
| 视觉截图留存（隐藏 Electron CDP） | `NOVA_E2E_SCREENSHOT_DIR=tests/reports/settings-screenshots node --test --test-concurrency=1 --test-name-pattern='E02-R3' tests/e01-e04-workbench-ui.test.mjs` | **1/1 通过，4 张 PNG 已逐张目视核验** | `tests/reports/settings-screenshots/settings-single-lite-1440x900.png`、`settings-single-lite-960x760.png`、`settings-dual-provider-1440x900.png`、`settings-dual-provider-960x760.png` |
| 格式与尾空格检查 | `git diff --check` | **退出码 0** | 无冲突标记与行尾空白 |

- **未覆盖与边界**：全程使用合成数据、假凭据、临时 SQLite 与 `127.0.0.1` 回环模拟，未读取用户真实配置/密钥/库，未调用真实线上服务或付费任务，未操作/关闭用户预览进程，未打包、安装、提交或发布；E08 仍仅做离线预检未启包。

## 9. 2026-12-30 首轮阻塞项修复与体验完善

针对独立复验报告（`E:/nova-r6-df4e0c84/review.md`）提出的两项 P1、两项 P2 及 P3 体验问题，先补可重现失败回归并确认修复前失败（后端 `toapis-connections-defaults.test.js` 6/7 缺 `CONNECTION_NOT_VERIFIED`；前端 `toapis-h3-workbench.test.tsx` 11/13 失败），再实施修复并全量回归：

1. **P1-1 既有显式默认下架/目录晚到绝不自动替换**（`PurposeDefaultSettings.tsx`）：
   - `resolveSlot` 仅在首次未显式配置（`!purposeDefaults.explicit`）或用户主动切换连接下拉时预选唯一候选；对已显式保存但当前未列出/不可用的原默认，严格保留原值并标注 `原默认·不可用`（绝不自动切换成另一候选型号或自动启用隐藏项），整单保存明确阻止并提示主动更换或清空，避免修改另一用途时连带改写型号或潜在费用。
2. **P1-2 冷启动/后台 401/502 健康状态同步与后端事务强制验证**（`backend/connections/service.js`、`WorkbenchShell.tsx`、`connection-client.ts`、`workbench-client.ts`、`docs/connections-v1.md`）：
   - `savePurposeDefaults` 事务内对每个非空槽位强制检查当前版本 `connection_checks.validation_state === 'verified'`，401（`auth_rejected`）/502（`unavailable`）等未通过态直接拒收 `409 CONNECTION_NOT_VERIFIED`，默认修订与显示修订均完全不变；显式清空（`null`）保持放行，验证恢复后可正常保存。
   - `WorkbenchShell` 启动与后台复查回调新增 `updateConnectionHealth`（按 `connectionId`、`connectionVersionId`、`route` 与 `routeRevision` 防迟到覆盖），将 401/502 健康状态实时同步到 `connections`；共享 `isPurposeSlotUsable` 统一区分「已配置」与「生效中（可用）」，侧栏、连接行、顶部卡片与生成页口径一致，同时保留历史目录只读查看。
3. **P2-A 取消后刷新不复活 preset**（`WorkbenchShell.tsx`、`ModelDisplaySettings.tsx`、`PurposeDefaultSettings.tsx`）：
   - 刷新模型仅调用 `onConnectionHealth` 更新健康与目录，不再借 `saveConnectionSummary` 调用 `derivePurposeDefaults(saved)` 重建旧 preset；`saveConnectionSummary` 改为带版本/线路防迟到校验同步权威 `workspace.purposeDefaults`；`PurposeDefaultSettings` 仅在 `purposeDefaults.revision`/`explicit` 变更时重置取消态，刷新不再复活 `MiniMax-H3`。
4. **P2-B 与 P3 体验完善**（`WorkbenchSettings.tsx`、`ModelDisplaySettings.tsx`、`PurposeDefaultSettings.tsx`、`WorkbenchShell.tsx`、`globals.css`）：
   - 切换管理连接或点击添加连接前检测模型显示未保存修改，弹出明确确认（`留在当前` / `放弃修改并切换`），不暂存密钥。
   - 未列出但仍占用显式默认的旧项禁用勾选且不展示无效的 `移除旧选择` 按钮，改为内联提示 `请先在上方更换或清空默认`；非默认未列出旧项仍可正常移除。
   - 去除“原子保存”术语（改为 `默认设置已保存`），缩短顶部隐藏启用提示（`保存后同步显示「…」，其他隐藏型号不变。`），下方按钮改为 `保存显示设置`，去除初始无修改时误显 `配置已保存` 及外部更新后的过时成功提示。
   - 修复 960px 侧栏单字换行（`已连接 N 个 · 未设默认` 与语义分行 `.wb-sidebar-service-line`），未改产品版本与版本逻辑。

### 修复后验证矩阵（均在隔离静默环境执行）

| 范围 | 实际命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 后端 6 个连接与目录核心集 | `cd backend; node --test test/toapis-connections-defaults.test.js test/model-display-settings.test.js test/workbench-connections.test.js test/workbench-connections-http.test.js test/model-catalog.test.js test/model-catalog-http.test.js` | **64/64 通过** | 含新增 401/502 事务拒收、零修订改动、显式清空放行与恢复复验用例 |
| 后端修复后回归（22 个文件） | 见本节末尾的复跑清单 | **311/311 通过**（0 失败，0 跳过） | 与首轮相同的 22 个文件相比，新增 1 项连接验证测试。此轮未运行 `workbench-lifecycle-display.test.js`。 |
| 前端完整类型检查与 ESLint 对照 | `cd frontend; npx tsc --noEmit --incremental false`；`npx eslint ...` | **`tsc` 0 错误，新增 ESLint 0 错误 0 警告** | `PurposeDefaultSettings.tsx`、`connection-client.ts`、`toapis-h3-workbench.test.tsx` 均 0 问题 |
| 前端 32 文件工作台与客户端单测 | `cd frontend; npx vitest run --maxWorkers=2 --testTimeout=15000 src/components/workbench/__tests__ src/lib/__tests__/connection-client.test.ts src/lib/__tests__/workbench-task-client.test.ts` | **32 文件 / 357/357 通过** | 含 `toapis-h3-workbench.test.tsx` 14/14（新增双向 P1-1、P1-2/P2-A、P2-B/P3）、`connection-routes.test.tsx` 14/14、`model-display.test.tsx` 29/29 |
| Playwright 负例自检 | `npm --prefix tests run test:self` | **11/11 通过** | 退出码 0 |
| 完整静默源码 Electron 套件 | `npm --prefix tests run test:electron` | **23/23 通过**（`runId=electron-342a9c3f`，`digest=a23ac5be27437f5f`） | 含 `E02-R3`（49.7s）与新增 `E02-R4`（51.1s，真实隐藏 Electron + SQLite 覆盖 P1-1/P1-2/P2-A/P2-B/P3），`tests/.tmp-build` 残留 0 项 |
| 刷新版视觉截图目视核验 | `NOVA_E2E_SCREENSHOT_DIR=tests/reports/settings-screenshots node --test --test-concurrency=1 --test-name-pattern='E02-R[34]' tests/e01-e04-workbench-ui.test.mjs` | **4 张 PNG 已刷新并逐张目视核验** | `tests/reports/settings-screenshots/settings-single-lite-1440x900.png`、`settings-single-lite-960x760.png`（侧栏 `已连接 1 个 · 未设默认` 单行无折字）、`settings-dual-provider-1440x900.png`、`settings-dual-provider-960x760.png` |
| 格式与边界核对 | `git diff --check`、文档尾空格与测试进程检查 | **全部通过（退出码 0，尾空格 0，残留测试 Electron 0）** | 未触碰用户预览进程及无关改动。复验发现的换预设问题见 §10。 |

### 后端回归统计更正与复跑清单

核对两轮原始日志（task-1308、task-1414）后，确认首轮统计误将旧库可见性文件中的 4 项通过计入了其余 22 个文件。首轮这 22 个文件共 310 项，修复后在 `toapis-connections-defaults.test.js` 新增 1 项，覆盖 401/502 时拒绝写入、修订不变、允许清空及重新验证后恢复。两轮共有文件的用例没有删减。

在隔离源码副本的 `backend` 目录用 PowerShell 运行以下命令。要复跑首轮的文件范围，在列表中加入 `test/workbench-lifecycle-display.test.js`。当前源码已包含新增用例，重跑首轮范围时总数会随源码变化。

```powershell
$testFiles = @(
    'test/toapis-connections-defaults.test.js'
    'test/toapis-h3-pipeline.test.js'
    'test/model-display-settings.test.js'
    'test/workbench-connections.test.js'
    'test/workbench-connections-http.test.js'
    'test/workbench-routes.test.js'
    'test/workbench-contracts.test.js'
    'test/workbench-tasks.test.js'
    'test/workbench-tasks-http.test.js'
    'test/workbench-lifecycle-contract.test.js'
    'test/workbench-lifecycle-runtime.test.js'
    'test/workbench-lifecycle-diagnostics.test.js'
    'test/workbench-b1-adapters.test.js'
    'test/workbench-b1-http.test.js'
    'test/workbench-storage.test.js'
    'test/workbench-storage-http.test.js'
    'test/model-catalog.test.js'
    'test/model-catalog-http.test.js'
    'test/video-config-profiles.test.js'
    'test/video-protocol-inheritance.test.js'
    'test/workbench-image-pricing.test.js'
    'test/desktop-boundary.test.js'
)
node --test @testFiles
```

## 10. 2026-12-30 换预设后保留原默认连接与型号

针对独立复验报告（`E:/nova-r7-aad0314e/review.md`）发现的扩展 P1（原默认连接切换预设失去原用途后，跨用途保存顺带清空原显式默认）与三项 P3 观察，先补可重现失败用例确认修复前失败（`toapis-h3-workbench.test.tsx` 14/16 通过、2 失败：`P1-provider` 与 `P3`），再实施修复并回归验证（本轮未改后端，保留 §8–§9 既有后端统计与复跑清单）：

1. **P1 原连接切预设失去原用途保护**（`frontend/src/components/workbench/PurposeDefaultSettings.tsx`）：
   - `resolveSlot` 对两种用途统一区分“用户主动清空（`edits[kind].connectionId === ''`）”与“已保存显式连接因切预设不再属于 `applicable`（`unsupportedPurpose`）”。
   - 当原显式连接不再支持该用途时，**不将其加入通用可选候选**，仅按已保存身份与型号渲染为不可用保留选项（`原连接不支持` 徽章、`原默认连接…不支持图片/视频` 提示与 `定位该连接`），整单保存严格禁用并给出明确阻断提示；冷重启、点击 `取消修改` 或仅改另一用途均不会触发清空或改写 SQLite。
   - `save()` 增加载荷防线，拒绝在缺少显式清空意图时将既有显式默认发送为 `null`；用户可随时主动选择 `暂不配置（清空）`、换选支持该用途的其他连接或将原连接改回原预设并重验后保存，不困住用户；单连接原同时承担图片与视频两用途时同样受双槽保护。
2. **P3 失效状态文案、过期通知与 960px 折行优化**（`frontend/src/components/workbench/ModelDisplaySettings.tsx`、`frontend/src/components/workbench/PurposeDefaultSettings.tsx`）：
   - 401/502 复查失败后，下方模型管理继续保持默认型号勾选锁定与后端 `MODEL_DEFAULT_IN_USE` 保护，徽章由 `默认使用中` 改为实际状态 `已配置·需验证`。
   - 顶部 `默认设置已保存` 提示在配置不可用或连接验证失败时自动收起。连接恢复后提示仍可能重现，见 §11。
   - 顶部隐藏项提示精简为 `保存后同步显示「<model>」`，960×760 窄窗单行完整展示，消除末尾单字折行。

### 本轮验证结果与边界

| 范围 | 实际命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 修复前失败复现 | `cd frontend; npx vitest run --maxWorkers=2 --testTimeout=15000 src/components/workbench/__tests__/toapis-h3-workbench.test.tsx` | **14/16 通过，2 失败** | 复现 `P1-provider`（原连接切预设失去用途）与 `P3`（401 过期提示与下方状态） |
| ESLint 与完整类型检查 | `cd frontend; npx eslint --max-warnings=0 src/components/workbench/PurposeDefaultSettings.tsx src/components/workbench/__tests__/toapis-h3-workbench.test.tsx`、`npx tsc --noEmit --incremental false` | **指定两文件 ESLint 通过，前端类型检查通过** | 独立复验另检查了 ModelDisplaySettings.tsx，结果见 §11。 |
| 前端定向回归（4 文件） | `cd frontend; npx vitest run --maxWorkers=2 --testTimeout=15000 src/components/workbench/__tests__/toapis-h3-workbench.test.tsx src/components/workbench/__tests__/connection-routes.test.tsx src/components/workbench/__tests__/model-display.test.tsx src/lib/__tests__/connection-client.test.ts` | **66/66 通过** | 含新增 `P1-provider` 与 `P3`（`toapis-h3-workbench.test.tsx` 16/16） |
| 静默源码 Electron 设置专项（含 SQLite 断言） | `cd tests; node ./run-suite.mjs electron '--test-name-pattern=^E02-R[345]:' ./e01-e04-workbench-ui.test.mjs` | **3/3 通过**（`runId=electron-850b14d2`，`digest=a1449109f8173373`，`tests/.tmp-build` 残留 0 项） | `E02-R3`（49.5s）、`E02-R4`（50.9s）及新增 `E02-R5`（90.4s：A 图 flare + B 视 Lite、A 改 ToAPIs 直接/冷重启取消后仅改 B 均阻断且 SQLite 修订不变、恢复 A 重验保存、401 P3 徽章与过期提示消失、换选 C、主动清空、双用途单连接 D 切 ToAPIs 均验证，0 次真实/模拟生成） |
| 刷新版视觉截图核验 | `cd tests; $env:NOVA_E2E_SCREENSHOT_DIR='E:\Learn\AI\nova-image-studio\tests\reports\settings-screenshots'; node ./run-suite.mjs electron '--test-name-pattern=^E02-R[345]:' ./e01-e04-workbench-ui.test.mjs` | **4 张 PNG 已刷新并逐张目视核验** | `settings-single-lite-960x760.png` 顶部 `保存后同步显示「MiniMax-H3-Lite」` 单行无末字折行，其余 3 张（`settings-single-lite-1440x900.png`、`settings-dual-provider-1440x900.png`、`settings-dual-provider-960x760.png`）布局清晰 |
| 格式与边界检查 | `git diff --check`、文档尾空格与测试进程检查 | **通过（退出码 0，尾空格 0，残留测试 Electron 0）** | 本轮未改后端，未重跑全量后端。未触碰用户预览进程及无关改动。 |

## 11. 2026-12-30 设置页源码离线验收通过

审核使用 `dev` 基线 `c8f52f6` 加未提交修改的独立副本。实施与复验的前端构建摘要均为 `a1449109f8173373`。隐藏 Electron 使用临时 SQLite、合成凭据和本地模拟供应商。原先两条会清空图片默认的操作路径均已通过复验。

| 操作 | 独立复验结果 |
| --- | --- |
| 首次配置仅提供 Lite 的 ToAPIs | 即使显示列表为空，也能一次保存视频默认。只启用选定型号，无需先去下方勾选。 |
| 将图片连接从 OpenSosen 改为仅视频的 ToAPIs，再只改视频型号 | 保留原图片连接和 flare，提示原连接不支持图片并禁用保存。直接操作、冷重启及取消后再试，默认修订均保持 1，视频仍为 Lite。与换预设验证完成后的快照相比，显示修订未变。 |
| 主动处理失效项 | 明确清空并保存才移除图片默认。改回原预设并重新验证，可保留 flare 并更新视频。原来同一连接兼作图、视频时，也能改选另一条合法连接。 |
| 冷启动或刷新返回 401、502 | 保留旧目录，显示“已配置·需验证”。界面禁止保存失效项，直接调用 IPC 返回 `CONNECTION_NOT_VERIFIED`，未改写默认或显示设置。允许主动清空，验证恢复后可重新选择。 |

### 可核对的证据

- 独立运行 `electron-d41398f6` 的 E02-R3、R4、R5 共 3/3 通过。运行命令与 §10 相同。另用独立脚本核查直接换预设、冷重启、验证失效和同一连接双用途，共 4/4 通过。显示修订逐值对照和手动刷新 502 由独立脚本补测。
- 前端定向 4 文件 66/66 通过，类型检查通过。已有两处 React `act` 警告。扩大 ESLint 检查到 `ModelDisplaySettings.tsx` 后发现 5 个错误和 1 个警告，与 HEAD 对照未新增。后端没有变动，沿用上一轮 64 项回归和 4 项独立检查。
- 已检查 960×760 与 1440×900 下单 Lite、双供应商共 4 张截图。独立审核临时证据目录为 `E:/nova-r8-aac71b68/`，报告见 `review.md`，数据库快照见 `probes.log` 和 `same.log`。该目录未纳入仓库。

### 两处非阻断提示问题

1. 验证失败后，旧目录内的型号行仍可能显示“可使用”，与“已配置·需验证”并存。保存限制仍然有效。
2. 连接恢复时，上次的“默认设置已保存”可能重新出现。复验未发现额外写入。

本次只验收设置页源码。未调用真实供应商，未重启用户预览，未执行打包、安装、升级或发布。

## 12. 2026-12-30 ToAPIs 按 Key 动态目录、MCP 只读信息与 r8 两处体验收口

本阶段实现按 Key 查询模型目录、受限只读 MCP 工具、结构化价格估算及设置页提示改进。最终验收范围见 §15。

### 实现摘要

1. **受限只读 ToAPIs MCP 客户端与定点结构化计价**：
   - 新增 `backend/connections/toapis-mcp.js`：固定对接 `https://api.toapis.cn/mcp`（不拼 `/v1`），实现协议 `2025-06-18`（`initialize` → `notifications/initialized` → `tools/call`），支持 JSON 与 SSE 响应、`Mcp-Session-Id`、超时、体量/分页/重复游标拦截、禁止 3xx 重定向；工具白名单严格限定 `list_models`、`get_balance`、`get_usage`、`get_model_docs` 四项，文本/来源 URL 做凭据脱敏。
   - 新增浏览器安全共享模块 `backend/connections/toapis-pricing.js`：采用 `BigInt` 定点运算解析结构化 `prices`（`per_second`/`output_seconds`），精确匹配分辨率、时长与超额参考图单价；验算 Lite 480P 4 秒 2 图为 **`9.1432` 积分**，按国内参考 `¥0.035/积分` 折算约 **`¥0.32`**；缺价、复杂条件或分组歧义返回不可用而不猜价。
2. **ToAPIs 按 Key 实时目录与受保护只读接口**（`backend/connections/service.js`、`backend/connections/http.js`、`backend/server.js`）：
   - `probeModels` 对 ToAPIs 优先执行 MCP 分页 `list_models`（`video` + `image`）；401/403 直接 `AUTH_REJECTED`（不绕过鉴权）；非鉴权失败安全退化到当前连接 `GET /v1/models?type=video` 与 `type=image`。
   - `models()` 与 `displaySettings()` 不再将本地 `TOAPIS_PRESET_MODELS`、默认初始化三勾选或历史 `knownModels` 混入 ToAPIs 实时列表与统计，新建 ToAPIs 默认不预填 `MiniMax-H3`，`revision=0` 仅投影当前 Key 返回的已适配型号且不假冒激活默认；失效显式默认与真实用户旧选择（`revision > 0`）标为 `historical` 单独提示。
   - `server.js` 在 `assertModelDisplay` 之前优先执行 ToAPIs 未验证/未列出目录门禁（保留 `400 MODEL_UNAVAILABLE` 语义）。
   - 新增 `GET /api/nova/connections/:id/toapis/account` 与 `GET /api/nova/connections/:id/toapis/docs`，按 `settingsKey(version)` 隔离缓存与并发合并，切 Key/清 Key 后拒收迟到响应，失败不影响目录与默认设置。
3. **前端设置页、生成页与 r8 两处非阻断提示收口**：
   - `ModelDisplaySettings.tsx`：ToAPIs 顶部增加账户/Key 剩余积分（区分 `不限`、`0`、`未知`）与今日消费/次数及手动刷新按钮，显示 `MCP 动态目录` / `HTTP 回退目录`；仅返回 Lite 时只列 Lite、图片空列表不占位；发现图片模型时以 `仅展示（暂未适配生成）` 分栏呈现，非适配视频标 `暂未适配`（禁勾选与禁设默认），支持价格摘要与安全纯文本 `参数文档` 弹窗，历史失效项独立分区；**r8 收口 #1**：连接未通过验证（如 401/502）时行状态改为 `需验证`，不再与 `已配置·需验证` 并存 `可使用`。
   - `PurposeDefaultSettings.tsx`：**r8 收口 #2**：在配置因凭据/验证失败/不支持/下架损坏或进入编辑态时永久清除 `saved` 通知状态，恢复 `verified` 时不再复活历史 `默认设置已保存` 提示，同时保留隐藏型号一键启用保存的成功反馈。
   - `WorkbenchShell.tsx` / `DraftEditor.tsx`：初始化与切连接按需获取 ToAPIs 余额（无定时轮询），视频生成页显示可用积分与结构化预计积分/人民币参考（标注 `¥0.035/积分` 参考，无实时价时标注本地参考快照日期，复杂/歧义显示 `暂无法估算`），历史任务 `billing` 不重算。

### 本轮验证结果与证据

| 范围 | 实际命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 后端定向回归（24 文件） | `node --test --test-timeout=30000 backend/test/toapis-mcp-dynamic-catalog.test.js backend/test/toapis-connections-defaults.test.js backend/test/toapis-h3-pipeline.test.js backend/test/model-catalog.test.js backend/test/model-catalog-http.test.js backend/test/model-display-settings.test.js backend/test/workbench-connections.test.js backend/test/workbench-connections-http.test.js backend/test/workbench-image-pricing.test.js backend/test/workbench-image-boundary.test.js backend/test/workbench-routes.test.js backend/test/workbench-contracts.test.js backend/test/workbench-storage.test.js backend/test/workbench-storage-http.test.js backend/test/workbench-tasks.test.js backend/test/workbench-tasks-http.test.js backend/test/workbench-task-adapter.test.js backend/test/workbench-b1-adapters.test.js backend/test/workbench-b1-http.test.js backend/test/workbench-downloads.test.js backend/test/workbench-lifecycle-contract.test.js backend/test/video-config-profiles.test.js backend/test/video-protocol-inheritance.test.js backend/test/upstream-rejection-reason.test.js` | **319/319 通过**（另补跑 ToAPIs 3 文件 **23/23 通过**） | 新增 `toapis-mcp-dynamic-catalog.test.js` 覆盖协议握手、JSON/SSE、会话头、禁工具、3xx/体量/重复游标拦截、401 不绕过、MCP 退化 HTTP、换/清 Key 迟到丢弃、定点 `9.1432 积分 ≈ ¥0.32`、超 5 图加价与歧义/缺价拒猜；`workbench-downloads-http.test.js` 与 `workbench-lifecycle-display.test.js` 属基线旧失败未改动 |
| 前端类型检查与 ESLint | `cd frontend; npx tsc --noEmit --incremental false`、`npx eslint --max-warnings=0 src/lib/connection-client.ts src/lib/workbench-model-catalog.ts src/components/workbench/PurposeDefaultSettings.tsx` | **全部通过（0 错误、0 警告）** | 既有旧文件（`DraftEditor.tsx`、`ModelDisplaySettings.tsx`、`WorkbenchSettings.tsx`、`WorkbenchShell.tsx`、`workbench-client.ts`）未新增 ESLint 告警 |
| 前端 Vitest 回归 | `cd frontend; npx vitest run src/components/workbench/__tests__/toapis-h3-workbench.test.tsx`（**18/18**）、`multi-reference.test.tsx` + `recent-video-limit.test.tsx`（**16/16**）；全量 `npx vitest run` 首跑 **1034/1039** | **受影响工作台回归全过** | 全量剩余 3 失败位于未改动基线文件 `desktop-cdp-defaults.test.ts`（1）与 `WorkspaceShell.agent-sessions.test.tsx`（2） |
| Playwright 隔离自检 | `npm --prefix tests run test:self` | **11/11 通过** | 隔离、环境白名单、回环守卫、流式脱敏与 E08 静态门禁通过 |
| 静默源码 Electron 回归 | 全套 `npm --prefix tests run test:electron`（`E01`、`E02-R1`、`E02-R2`、`E03`、`E04`、`E02-R5`、`E05`、`E06`、`E06-R1`、`E07` + 11 自检通过）；修复后复跑 `E02`（1/1）、`E02-R3` + `E02-R4`（2/2）与新增 `E02-R6`（1/1，`digest=4d1d98864ca1476c`） | **25/25 覆盖全部通过** | `E02-R6` 实机验证单 Lite 仅显示 Lite（无另两款、无空图区）、`9.1432 积分 · 约 ¥0.32`、可用积分、Key B 多页 SSE 非 H3 + 图片发现、0 积分区分、文档弹窗、MCP 502 回退 HTTP；`E02-R5` 实机验证 r8 两处修复 |
| 宽窄视觉截图核验 | `tests/reports/settings-screenshots/settings-toapis-mcp-{lite,expanded}-{1440x900,960x760}.png` | **4 张新截图已生成并逐张目视核验** | 单 Lite 与扩展双栏在 1440×900 与 960×760 均无溢出、无错位与单字折行 |

### 限制与待办

- 仅使用本地 loopback 模拟 MCP/HTTP、合成凭据、临时 SQLite 与隐藏 Electron 验证；未调用真实 ToAPIs 线上服务、未付费生成、未触碰用户预览（PID `43552`）、未打包、安装或提交发布。
- 首轮独立审核发现的问题及修复见 §13。

## 13. 2026-12-30 R9 独立复验问题全面修复（5 P1 + 3 P2 + P3）

针对独立复验报告（`E:/nova-r9-244dc2af/review.md`）指出的 5 项 P1、3 项 P2 及 P3 项，先编写 `backend/test/toapis-r9-regressions.test.js`（6 组用例修复前 0/6 全部复现失败），再逐项实施修复并完成回归验证：

1. **P1-1 ToAPIs 旧目录与验证失败禁新上传/生成**（`backend/connections/service.js`、`backend/server.js`、`backend/tasks/service.js`、`frontend/src/lib/workbench-generation.ts`、`ModelDisplaySettings.tsx`、`DraftEditor.tsx`）：
   - `ensureModels`、`createWorkbenchTask` 与 `tasks/service.js`（首次上传与派发前 `assertToapisDispatchAuthorized`）仅对 ToAPIs 新提交强制要求当前连接版本最近检查为 `verified` 且在原始授权目录与适配能力内；503/502 返回 `409 CONNECTION_NOT_VERIFIED`、401 返回 `401 AUTH_REJECTED`、首检未完成保持 `400 MODEL_UNAVAILABLE`，实现 0 上传、0 生成 POST，同时保留已有任务去重返回、原 ID 续查与下载。
   - 设置页在 ToAPIs 非 `verified` 时统计显示 `可用 0 个 / 共 N 个（旧目录只读）` 与 `旧目录（需验证）` 徽标；生成页禁用生成按钮，价格区显示 `暂不可用（需重新验证）` 并不称实时。
2. **P1-2 原始授权媒体类型隔离与 HTTP 回退分类修复**（`backend/connections/service.js`、`backend/server.js`、`workbench-generation.ts`）：
   - 为 ToAPIs 保留独立 `authorizedCategories`（仅取上游 MCP/HTTP 原始类型，不受 `model-settings` 手动分类、名称规则或旧勾选提升）；默认保存、显示新增与任务提交均强制核对 `authorizedCategories`。
   - HTTP 回退按 `type=video`/`type=image` 正确保留仅 `id` 条目与同名双用途，拒绝矛盾 `supported_endpoint_types` 扩权。
3. **P1-3 结构化价格保真、分媒体/分页隔离与 `creditsPerUsd` 缓存修复**（`backend/connections/toapis-pricing.js`、`backend/connections/toapis-mcp.js`、`backend/connections/service.js`、`workbench-model-catalog.ts`、`DraftEditor.tsx`）：
   - 清洗前即标记未知附加字段（`minimum_charge`、`time_ranges`、`input_unit_price` 等）与非标量条件（对象/数组），同分辨率存在复杂/冲突组时整项拒算；按媒体类型与分页保存币种与价格，禁止跨页覆盖币种、跨类借价与缺币种默认 `USD`；有结构化报价但无法确定时严禁回退本地快照伪装。
   - 修复 `models()` 读取 `cachedAccount?.payload?.balance?.creditsPerUsd ?? null`，未知汇率返回 `null` 不猜 `200`，验证 200 与 350 汇率（4s 2 图分别为 `9.1432` 积分约 `¥0.32` 与 `16.0006` 积分约 `¥0.56`，7 图为 `12.8576` 积分约 `¥0.45`）。
4. **P1-4 全字段凭据回显拦截与截断前脱敏**（`backend/connections/toapis-mcp.js`、`toapis-pricing.js`）：
   - 检测原文、百分号编码/解码、Base64/Base64URL，并在截断前扫描 `markdown`、`notice`、`language`（白名单正则）、`source_url` 与完整 `prices`/`conditions` 键值；命中污染的报价整条标记 `polluted` 拒算且不落盘。
5. **P1-5 清 Key/换 Key/删连接/新版本中止旧只读请求链**（`backend/connections/service.js`、`toapis-mcp.js`）：
   - 新增按连接维护的 `AbortController` 注册表与 `verifyActive` 复核钩子，在 `clear`/`remove`/`persist`（新版本）时立即中止旧版本在途链路，并在每次分页、工具续调与 HTTP 降级前复核身份，保证清 Key 后旧凭据新增外发为 `0`。
6. **P2-1/2/3 与 P3 收口**：
   - 今日用量按本地自然日（`localDateKey`）失效与独立记录 `balanceFetchedAt`/`usageFetchedAt`，跨日不沿用昨日消费，未知次数显示 `次数未知` 而不显示 `0 次`；
   - 账户与文档缓存按 `connectionVersionId` 隔离，改名同凭据不串旧版本快照；
   - MCP 握手严格校验协商协议版本（`SUPPORTED_PROTOCOL_VERSIONS`）及 JSON/SSE 的 JSON-RPC `2.0`、`id` 与 `result`/`error` 信封；
   - 校正 `ConnectionForm.tsx` 的 ToAPIs 检查目标与四种只读信息说明；余额为 `0` 或低于预计消耗时提供清晰非阻断提醒（保留用户决定权）；扩展 `E02-R6` 覆盖辅助查询 503、MCP 502 HTTP 回退全型号类别、全失效 503 阻断与 `960×760` 窄屏滚动 DOM 布局断言。

### 本轮验证结果与证据

| 范围 | 实际命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 修复前复现 | `node --test --test-timeout=20000 backend/test/toapis-r9-regressions.test.js` | **0/6 通过（6 失败）** | 精确复现 `r9-stale`、`r9-classify`、价格丢条件/跨类/汇率缓存、凭据回显落库、清 Key 后 3 次旧凭据外发与跨日/改名/握手缺陷 |
| 后端定向回归（25 文件） | `node --test --test-timeout=30000 --test-concurrency=3 backend/test/toapis-r9-regressions.test.js backend/test/toapis-mcp-dynamic-catalog.test.js ...`（同 §12 的 24 文件加新增 `toapis-r9-regressions.test.js`） | **325/325 通过**（ToAPIs 4 文件单跑 **29/29 通过**） | `r9-stale` 与 `r9-classify` 实测上传与生成均 `0` 次；清 Key 后旧凭据新增外发 `0` 次；全编码凭据脱敏与拒算通过 |
| 前端类型检查、ESLint 与 Vitest | `cd frontend; npx tsc --noEmit --incremental false`、`npx eslint --max-warnings=0 src/lib/connection-client.ts src/lib/workbench-model-catalog.ts src/lib/workbench-generation.ts src/components/workbench/PurposeDefaultSettings.tsx`、`npx vitest run --maxWorkers=2 --testTimeout=15000 src/components/workbench/__tests__/toapis-h3-workbench.test.tsx ...`（6 文件） | **`tsc` 0 错误、`eslint` 0 错误 0 警告、Vitest 85/85 通过** | `toapis-h3-workbench.test.tsx` 19/19 通过（含 R9 UI 回归：503 禁按钮与 `0/1` 旧目录、未知次数 `次数未知`、350 汇率、未知汇率拒猜、0 余额提醒） |
| Playwright 自检与静默源码 Electron | `npm --prefix tests run test:self`（**11/11**）；`cd tests; node ./run-suite.mjs electron '--test-name-pattern=^(E02:\|E03:\|E04:\|E02-R[3456]:)' ./e01-e04-workbench-ui.test.mjs`（`E02`/`E03`/`E04`/`E02-R3`–`E02-R5` **6/6**）+ 复跑 `E02-R6`（**1/1**，`digest=1d114aa21b64b742`） | **关键静默 Electron 7/7 + 自检 11/11 全通过** | 刷新 4 张宽窄 PNG 并复核 `settings-toapis-mcp-expanded-1440x900.png`；`960×760` 滚动后额外隐藏截图在 12s 有界超时内触发 Chromium 隐藏合成限制（未挂起），同步以严格 DOM 几何断言验证 `scrollWidth<=clientWidth`、`scrollY>0`、账户栏与 5 个模型行宽度均在 960px 内无溢出 |

### 限制与待办

- 仍仅在离线 loopback、临时 SQLite、合成凭据与隐藏 Electron 下验证；未调用真实供应商、未付费生成、未触碰用户预览 PID `43552`、未打包、安装、提交或发布；`E01`、`E02-R1`、`E02-R2`、`E05`–`E07` 沿用 §12 通过结果，未在本轮重复全量运行。
- 后续定向修复见 §14，独立复验结果见 §15。

## 14. 2026-12-30 R10 复验定向修复（多图在途鉴权复核、HTTP 冲突类型、定价严格解析、空汇率清除与跨午夜用量）

针对独立复验报告 `E:/nova-r10-11585d41/review.md` 复现的 6 项问题完成定向修复与最小必要回归（不扩大范围、不重跑全量 25/25 Electron 套件）：

1. **P1 多图逐张上传前复核与 HTTP 回退显式冲突类型阻断**：
   - `backend/tasks/service.js`：将 `refreshFrozenUploadAuth`（每张图片上传前依次调用 `refreshFrozenAuth()` 与 `checkToapisAuthorization()`）传入 `chosen.uploadReferences(...)`，同时保留全部上传完成、派发边界前的复核。首图上传在途发生 503、401 或目录退为仅图片时，立即阻断后续图片上传，总上传严格为 `1`、生成 POST 为 `0`，`dispatch_started_at`/`upstream_task_id`/`billing_json` 均为 `null`，已建任务重复 `localRequestId` 重放、原 ID 续查与下载不受影响。
   - `backend/connections/service.js`：`probeHttpModelEndpoint` 与 `authorizeHttpFallbackItem` 在 HTTP 回退路径（`/v1/models?type=video|image`）即使缺少 `supported_endpoint_types`，只要 `rawItem.type` 显式与请求媒体类别矛盾（如 `?type=video` 返回 `type:'image'`），即拒绝授予冲突媒体权限（提交被拒、0 上传 0 生成）；纯 `id` 条目保持兼容。
2. **P1/P2 定价严格字段校验、未知单位不误标按次与同版本空汇率清除**：
   - `backend/connections/toapis-pricing.js` 接受非负安全整数或纯数字字符串作为免费图片数。异常收费结构拒绝估价，未知计价单位不标为按次。视频输入单价的适用条件见 §15。
   - `frontend/src/components/workbench/ModelDisplaySettings.tsx` 与 `DraftEditor.tsx`：当同 `connectionVersionId` 存在非过期且 `balance !== null` 的最新 `toapisAccount` 快照时，以 `toapisAccount.balance.creditsPerUsd ?? null` 为准，不再用 `??` 回退到旧 `catalog.toapisCreditsPerUsd`（如旧 `200`）或本地配置快照。
3. **P2 跨午夜在途用量丢弃、前端自然日切换与旧开发无版本缓存净化**：
   - `backend/connections/service.js`：`toapisAccount` 在调用 `get_usage` 前记录请求所属 `usageRequestDateKey`，响应完成时比对当前 `currentDateKey`；若跨越本地午夜则丢弃昨日在途结果（`usageToday: null`、`usageError: 'USAGE_DATE_ROLLOVER'`、`usageRolledOver: true`），且次日不命中该缓存。
   - `frontend/src/lib/connection-client.ts`、`ModelDisplaySettings.tsx`、`WorkbenchShell.tsx`：新增 `currentLocalDateKey()`；`ModelDisplaySettings` 按当前本地日期核验 `usageDateKey`/`usageToday.start`（并仅注册单次下一午夜边界触发及 `focus`/`visibilitychange` 同步，无周期轮询/外呼），过午夜未得新值即显 `未知`；`WorkbenchShell.navigate` 再进设置/视频页时若缓存跨日或已标记 `usageRolledOver`，按需刷新一次。
   - `backend/connections/service.js`：`readToapisCatalogMeta`/`writeToapisCatalogMeta` 为派生缓存 `:toapis-catalog` 引入 `schemaVersion: 2`，读取旧开发无版本缓存时自动剥离旧 `prices`/`mcpError` 并就地覆写净化后的 `schemaVersion: 2`（仅触及派生缓存，不触碰凭据、用户业务数据及历史任务）。

### 本轮定向验证结果

| 范围 | 实际命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 后端 ToAPIs 定向回归（5 文件） | `node --test --test-timeout=25000 backend/test/toapis-r10-regressions.test.js backend/test/toapis-r9-regressions.test.js backend/test/toapis-mcp-dynamic-catalog.test.js backend/test/toapis-connections-defaults.test.js backend/test/toapis-h3-pipeline.test.js` | **36/36 通过**（0 失败） | 含新增 `toapis-r10-regressions.test.js` 7 项：3 图在途 503/401/image-only（1 上传 0 生成+去重）、HTTP 冲突 `type` 拒授（0 上传 0 生成）+纯 `id` 兼容、`"5"` 精确换算与非法结构拒算+`per_token` 不误标按次、跨午夜在途丢弃与次日未命中缓存、旧无版本 `:toapis-catalog` 净化落库 0 泄露 |
| 前端类型检查、ESLint 与定向 Vitest（3 文件） | `cd frontend; npx tsc --noEmit --incremental false`、`npx eslint --max-warnings=0 src/lib/connection-client.ts src/components/workbench/__tests__/toapis-h3-workbench.test.tsx`、`npx vitest run --maxWorkers=2 --testTimeout=15000 src/components/workbench/__tests__/toapis-h3-workbench.test.tsx src/components/workbench/__tests__/model-display.test.tsx src/lib/__tests__/connection-client.test.ts` | **`tsc` 0 错误、`eslint` 0 错误 0 警告、Vitest 56/56 通过** | 覆盖同版本空汇率清除旧 `200`、昨日 `usageDateKey` 显 `未知` 及非法定价结构拒算 |
| 静默隐藏源码 Electron 定向回归 | `$env:NOVA_E2E_SHOW_WINDOW = 'false'; cd tests; node ./run-suite.mjs electron '--test-name-pattern=^E02-R[67]:' ./e01-e04-workbench-ui.test.mjs`（`E02-R6` **1/1**，`digest=3a9e62c841a8c11e`）+ `node ./run-suite.mjs electron '--test-name-pattern=^E02-R7:' ./e01-e04-workbench-ui.test.mjs`（`E02-R7` **1/1**，`digest=3a9e62c841a8c11e`） | **`E02-R6` 1/1 + `E02-R7` 1/1 通过**（0 弹窗、0 `pageErrors`、0 上传 0 生成） | 实机验证同版本刷新余额缺 `credits_per_usd` 后设置页改显 `0.011429 USD/秒` 且视频页清旧 `200` 显 `暂无法估算`、非法 `free_input_image_count: {}` 阻断估算、设置页跨本地午夜后今日消费立即变 `未知` |

- 未重跑既有全量 25/25 Electron 套件与全量后端 25 文件，其余项沿用 §12–§13 通过记录；未调用真实供应商、未读真实凭据/库、未触碰用户预览、未打包/安装/提交/发布。

## 15. 2026-12-30 动态模型目录与费用显示验收

独立复验副本与 §14 的前端摘要均为 `3a9e62c841a8c11e`。后端定向检查 18/18、隐藏 Electron 独立场景 2/2 通过，均无跳过。首图在途时收到 401、503 或仅图片授权，后续图片不再上传，生成请求为零。HTTP 类型冲突、跨午夜用量、缺失换算率和旧缓存净化复验通过。临时证据位于 `E:/nova-r11-6bd9e54f/` 下的 `review.md`、`target.log` 和 `ui.log`。

随后按 Lite 实际返回的脱敏费率修正输入单价处理。按输出秒计价且明确没有输入视频时，合法的非零 `input_unit_price` 不计入图片费。实施方后端 18/18、前端 20/20、类型检查通过。主审用包含两档费率的样例独立复算，按 200 积分/USD 和每积分约 0.035 元，480P 4 秒 2 图为 9.1432 积分，7 图为 12.8576 积分，768P 5 秒无图为 18.571 积分。以上为估算，结算以实际账单为准。

最后的费率修改仅做定向验证。此前完整桌面套件 25/25 对应较早的源码版本。未对最终版本执行真实付费生成、安装或发布验收。

## 16. 2026-12-30 ToAPIs 多协议族视频接入（MiniMax-H3-Max / MAGI-2 / MAGI-2.5 / Muse Video 2，待独立复验）

按用户批准的协议复用方案，在原 `dev` 工作区完成集中协议族声明与四款新视频型号适配，使授权包含七型号的 ToAPIs 目录达到 `7/7` 可勾选、可设默认、可按合法参数生成（未知型号仍保持 `暂未适配`，OpenSosen 与旧 H3 三款行为及历史不可变快照保持不变）：

1. **集中协议族与型号能力声明**：
   - `backend/connections/toapis-h3-rules.json`（规则版本升至 `toapis-video-20261230-v2`，保留 `toapis-h3-20261229-v1` 历史快照兼容）与 `backend/connections/video-rules.js`：声明三个注册协议驱动 `toapis-video-h3-v1`、`toapis-video-magi-v1`、`toapis-video-muse-v1` 及通用判断 `isToapisVideoDriver`/`isToapisVideoRule`，新增模式级解析函数 `allowedResolutions`、`defaultResolutionForMode`、`allowedAspectRatios`、`defaultAspectRatioForMode`。
   - **MiniMax-H3-Max**（复用 `toapis-video-h3-v1`）：5–15 秒、默认 5 秒，`480P`（默认）/`768P`/`1080P`，`seedSupported: false`，`image_with_roles`，文生与多参考支持比例、单首帧/首尾帧跟随输入图、单图多参考在 UI 明确提示沿用输入比例，参考图上限 9，不设本地静态 CNY 价。
   - **MAGI-2 / MAGI-2.5**（共用 `toapis-video-magi-v1`）：4–30 秒、默认 5 秒，顶层扁平 JSON `video_generation_mode`（`text_to_video` / `first_frame_image_to_video` / `reference_to_video`），首帧 `image_urls` 1 张、尾帧 `last_frame_url`、多参考有序 `image_urls`，支持 `seed`（含 `0`）；`magi-2` 为 `540p`/`720p`/`1080p`（首尾帧仅 `1080p`）、全模式 6 比例、多参考上限 10；`magi-2.5` 仅 `1080p`、首帧/首尾帧禁止 `21:9`、官方多参考上限 50 受本机安全上限 32 约束。
   - **Muse Video 2**（`toapis-video-muse-v1`）：4–30 秒、默认 10 秒，仅 `720p`，不支持 `seed`，普通生成省略 `video_mode`；首帧 `first_frame_image`、尾帧 `last_frame_image`（禁止 `5:4`/`4:5`）、纯图多参考有序 `image_urls`（上限 20）。
2. **适配器、参考图限制与工作台联动**：
   - `backend/tasks/toapis-video-adapter.js`：以 `PROTOCOL_SUBMIT_BUILDERS` 协议族分发替代 H3 单一写死逻辑，各协议输出严格字段白名单（不泄漏 H3 专有 `image_with_roles`、`seed` 或未授权 `video_mode`），复用既有 `/v1/videos/generations`、`/v1/uploads/images`、`client_business_id`、逐张上传前授权复核、单次派发、查询、下载与 `billing`。
   - `backend/storage/application-limits.js`、`backend/tasks/workbench-input.js`、`backend/connections/capabilities.js`、`frontend/src/lib/reference-policy.ts`：参考图上限按协议与模式配置并受 `MAX_REFERENCE_ASSETS=32` 约束，OpenSosen 保持 3–7 张（`workbench-input.js` 显式保护）、H3 协议族保持 1–9 张。
   - `frontend/src/lib/workbench-model-catalog.ts`、`workbench-generation.ts`、`DraftEditor.tsx`、`WorkbenchShell.tsx`：去掉散落的 H3 专用判断，支持全协议模式级分辨率/比例/种子校验与切换保留（非法组合显式提示与一键调整，不静默替换、裁剪或丢图）；无动态报价时不借用 H3 静态价格。

### 本轮定向离线验证结果

| 范围 | 实际命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 后端 ToAPIs（6 文件）+ OpenSosen 视频规则（2 文件） | `node --test --test-timeout=30000 backend/test/toapis-multi-protocol.test.js backend/test/toapis-h3-pipeline.test.js backend/test/toapis-connections-defaults.test.js backend/test/toapis-mcp-dynamic-catalog.test.js backend/test/toapis-r9-regressions.test.js backend/test/toapis-r10-regressions.test.js backend/test/video-config-profiles.test.js backend/test/video-protocol-inheritance.test.js` | **50/50 通过**（0 失败） | 含新增 `toapis-multi-protocol.test.js`（MCP 与 HTTP 回退 `7/7`、四型号 × 四模式含 MAGI/Muse 16s `9:16` 双参考实测请求体、17 项非法/未知组合 0 上传 0 生成、冻结 `v1` 兼容、OpenSosen 7/H3 9/MAGI-2 10/Muse 20/MAGI-2.5 32 限额及价格隔离）；首次并行跑 `toapis-h3-pipeline.test.js` 时曾因并发构建负载出现一次 `180001 !== 180000` 1ms 计时抖动，静默复跑全通过 |
| 前端 `tsc`、定向 `eslint` 与 Vitest（3 文件） | `cd frontend; npx tsc --noEmit --incremental false`、`npx eslint --max-warnings=0 src/lib/reference-policy.ts src/lib/workbench-model-catalog.ts src/lib/workbench-generation.ts src/components/workbench/__tests__/toapis-h3-workbench.test.tsx`、`npx vitest run --maxWorkers=2 --testTimeout=15000 src/components/workbench/__tests__/toapis-h3-workbench.test.tsx src/components/workbench/__tests__/model-display.test.tsx src/lib/__tests__/connection-client.test.ts` | **`tsc` 0 错误、`eslint` 0 错误 0 警告、Vitest 57/57 通过** | 覆盖四型号参数约束、模式限制、保留非法草稿与参考图不丢图、无 H3 静态价格借用及未知型号阻断 |
| 静默隐藏源码 Electron（`E02-R8`） | `$env:NOVA_E2E_SHOW_WINDOW = 'false'; cd tests; node ./run-suite.mjs electron '--test-name-pattern=^E02-R8:' ./e01-e04-workbench-ui.test.mjs` | **1/1 通过**（`digest=5d11780c6f46379d`，0 弹窗，0 `pageErrors`） | 实机验证 MCP 与 HTTP 回退双来源均展示 `可用 7 个 / 共 8 个`（`kling-v2-master` 禁用），`magi-2` 与 `muse-video-2` 默认保存、生成页参数/限额/切型保留及 16s `9:16` 双图参考真实回环提交与本地落库 |

### 未覆盖项与限制

- 未重跑全量 25/25 Electron 套件与全量后端套件；旧基线 `backend/test/multi-reference.test.js` 存在既有历史基线失败（`6 !== 1` / `400 !== 201`），与本轮无关且未修改该文件，但已据此在 `workbench-input.js` 显式补齐 OpenSosen 3–7 张上限保护。
- 除无凭据公开官方文档核对外，未调用真实 ToAPIs/OpenSosen 服务、未付费生成、未读真实配置/凭据/库、未触碰用户预览、未打包/安装/提交/发布。本轮变更待交由独立复验。

## 17. 2026-12-30 R12 定向修复（OpenSosen 多图导入容量与 ToAPIs 提示词上限校验）

针对独立复验报告 `E:/nova-r12-1bd73c08/review.md` 的 P1 阻断与 P2 建议完成定向修复与最小必要回归：

1. **P1 OpenSosen 双图/多图共用入口导入容量修复**：
   - `frontend/src/lib/reference-policy.ts`、`backend/storage/application-limits.js`、`frontend/src/components/workbench/DraftEditor.tsx`、`frontend/src/components/workbench/WorkbenchShell.tsx`：当草稿处于 `video.dual_reference` 共用入口时，按该规则可用的 `video.dual_reference` 与 `video.multi_reference` 联合计算导入上限并受提供商安全上限约束（OpenSosen 仍封顶 `7` 张，最终提交仍由 `generationPlan` 按 2 张 / 3–7 张分流）；文件选择器、拖放、粘贴与作品库选图（`WorkbenchLibrary` 与 `transferToVideo`）统一使用一致容量，超限时整批拒收并完整保留已有素材；单图、首尾帧及 ToAPIs 各协议上限（H3 9 / MAGI-2 10 / Muse 20 / MAGI-2.5 32）保持不变。
2. **P2 ToAPIs 按型号集中配置提示词上限并在上传前拒收**：
   - `backend/connections/toapis-h3-rules.json`（规则版本升至 `toapis-video-20261230-v3`，历史 `v1`/`v2` 冻结快照保持兼容、去重与可恢复）、`backend/connections/video-rules.js`：依 `E:/nova-r12-1bd73c08/docs/` 官方原文集中配置 `promptMaxLength` 与 `promptTrimBeforeCount`——H3 四款（`MiniMax-H3`/`Lite`/`Highspeed`/`Max`）原始最多 `7000` 字符，`magi-2` 去首尾空白后 `8000` 字符，`magi-2.5` 去首尾空白后 `15000` 字符，`muse-video-2` 官方无明确上限设为 `null` 不推测。新增共享函数 `promptLengthForRule` 与 `validPrompt`。
   - `backend/tasks/workbench-input.js`、`backend/tasks/video-policy.js`、`backend/tasks/toapis-video-adapter.js`：新意图在上传与派发前按当前/冻结型号规则校验提示词长度，超限时返回 HTTP 400（0 上传、0 生成、不截断）；历史无 `promptMaxLength` 冻结快照继续支持去重与恢复。
   - `frontend/src/lib/workbench-model-catalog.ts`、`workbench-generation.ts`、`DraftEditor.tsx`：前端实时显示精确计数与上限（不设 `maxLength` 静默截断），超限时阻止提交并给出友好提示。

### 本轮定向验证结果与边界

| 范围 | 实际命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 后端 ToAPIs 定向回归（4 文件） | `node --test --test-timeout=30000 backend/test/toapis-multi-protocol.test.js backend/test/toapis-h3-pipeline.test.js backend/test/toapis-connections-defaults.test.js backend/test/toapis-r10-regressions.test.js` | **29/29 通过**（0 失败） | 新增提示词边界回归：H3 7000 / MAGI-2 去空白 8000 / MAGI-2.5 去空白 15000 / Muse 16000 通过且不截断；H3 7001 / H3-Max 含空白 7001 / MAGI-2 8001 / MAGI-2.5 15001 均返回 400 且 0 上传 0 生成；未修改历史 `backend/test/multi-reference.test.js` |
| 前端 `tsc`、定向 `eslint` 与 Vitest（2 文件） | `cd frontend; npx tsc --noEmit --incremental false`、`npx eslint --max-warnings=0 src/lib/reference-policy.ts src/lib/workbench-model-catalog.ts src/lib/workbench-generation.ts src/components/workbench/__tests__/toapis-h3-workbench.test.tsx src/components/workbench/__tests__/multi-reference.test.tsx`、`npx vitest run --maxWorkers=2 --testTimeout=15000 src/components/workbench/__tests__/multi-reference.test.tsx src/components/workbench/__tests__/toapis-h3-workbench.test.tsx` | **`tsc` 0 错误、`eslint` 0 错误 0 警告、Vitest 26/26 通过**（`multi-reference` 5/5、`toapis-h3-workbench` 21/21） | 恢复原 4 图批量导入回归，新增空稿 0/7 批量 7、已有 2 张拖放 +1 到 3/7、8 张整批拒收保留原图，以及四型号提示词边界与不截断 UI 校验 |
| 静默隐藏源码 Electron（`E04` + `E02-R8`） | `$env:NOVA_E2E_SHOW_WINDOW = 'false'; cd tests; node ./run-suite.mjs electron '--test-name-pattern=^(E04:\|E02-R8:)' ./e01-e04-workbench-ui.test.mjs` | **2/2 通过**（`digest=c58ad3eafe07970c`，0 弹窗，0 `pageErrors`） | `E04` 实机验证 H3 9 图上限及 OpenSosen 空稿 0/7 拒 8、导 2、追 1 到 3/7、再拒 5 保 3、追 4 到 7/7；`E02-R8` 实机验证 MCP 与 HTTP 回退 7/8 及 MAGI-2/Muse 16s 9:16 双参考回环提交 |

- 未重跑全量后端与 Electron 套件。既有后端 `multi-reference.test.js` 的三项历史失败保留。未操作用户预览 PID `45060`，未读取真实配置、凭据或库，未外呼付费、打包、安装、提交或发布。

## 18. 2026-12-30 四款新增型号定向源码离线验收通过

独立审核在 `dev` 基线 `c8f52f6` 加工作树修改上分两轮进行。R12 发现的两项问题在 R13 均已关闭。

- R12 验证四款新增型号的 16 组模式请求、后端定向测试 17/17、隐藏 Electron `E02-R8` 1/1 和冷重启探针 4/4。MCP 与 HTTP 回退目录中七款已适配型号均可选，额外的未知型号禁选。MAGI-2 与 Muse 分别完成 16 秒 9:16 双图模拟提交。MAGI-2.5 的 32 张参考图草稿重启后按序上传，只提交一次。独立构建摘要为 `935b4fc0fdd6983a`。
- R13 复用失败用例，隔离副本 70 项文件哈希与工作树一致，构建摘要为 `c58ad3eafe07970c`。隐藏 Electron 1/1 通过，OpenSosen 可一次导入 7 张，从 2 张追加到 3 张后再加 5 张会整批拒收，原 3 张顺序不变。前端选中用例 3/3 通过。
- R13 双图回环测试 14/14 通过。四款 H3 按原文计 7000 字符，两款 MAGI 分别去掉首尾空白后计 8000 和 15000 字符。六个超限请求均返回 `400 INPUT_INVALID`，上传和生成次数均为零。八个合法请求保留原文及空白，含 Muse 的 16000 和 16001 字符样本。Muse 沿用应用通用限制。

两轮均使用临时数据库、合成素材、测试凭据与本地模拟服务。R13 仅复验两项整改，未重复完整协议、冷重启或全量测试。结果不涵盖真实供应商生成、计费或安装包。临时报告位于 `E:/nova-r12-1bd73c08/review.md` 和 `E:/nova-r13-b91fc2ea/review.md`。
