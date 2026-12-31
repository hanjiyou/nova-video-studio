# Nova Playwright 桌面自动化测试实施记录

> 日期：2026-12-30
> 基线：`dev` 分支 `c8f52f6` 加当前 ToAPIs H3、两轮审核修复及设置页交互优化工作区改动
> 对应计划：[Nova Playwright 桌面自动化测试实施计划](../Playwright桌面自动化测试实施计划.md)
> **[源码离线验收通过](ToAPIs-H3与Playwright源码离线验收.md)**。默认静默运行。E08 仅完成打包前置校验逻辑的静态测试，未启动匹配当前源码的包。

## 1. 独立依赖与运行环境

- **独立包与锁文件**：`tests/package.json` 与 `tests/package-lock.json` 局部锁定 `playwright-core@1.65.2` 与 `pngjs@7.0.0`（均为 `devDependencies`）。实测 `npm --prefix tests ci --no-audit --no-fund` 可在 1 秒内离线/缓存复现，且根 `package-lock.json`、`frontend/package-lock.json`、`backend/package-lock.json` 均未改动。
- **打包隔离**：根 `package.json` 的 `build.files` 白名单仅包含 `desktop/**/*`、`backend/**/*`、`frontend/out/**/*`、`package.json`，且 `.gitignore` 已忽略 `tests/reports/` 与 `tests/.tmp-build/`。`self-check` 自动化校验确认 `tests/` 与 `playwright-core` 不会混入安装包。
- **Electron 来源与原生模块**：源码模式直接复用本项目 `node_modules/electron/dist/electron.exe`（Electron `43.4.0`，Node `v24.14.0`，win32 x64），直接加载既有预编译 `better-sqlite3`，未重编共享 Node 环境。

## 2. 安全隔离、静默窗口与模拟边界

1. **进程与环境隔离**（`tests/lib/paths.mjs`、`tests/lib/electron-launcher.mjs`）：
   - 每次用例在系统临时目录创建唯一根目录，独立分配 `NOVA_DATA_DIR`、`userData`、`APPDATA`、`LOCALAPPDATA`、`USERPROFILE`、`TEMP/TMP` 与 Chromium profile，并将子进程 `cwd` 设为隔离临时根目录（而非仓库根目录）。
   - 启动与构建均采用严格环境变量白名单（`sanitizeIsolatedEnv` / `sanitizeBuildEnv`），丢弃父进程中未列入白名单的凭据、代理、Token、数据库与覆盖路径变量。
   - 仅同一用例内的冷重启复用其专属临时目录；使用 `node --test --test-concurrency=1` 严格串行调度。
2. **隔离前端构建与完整文件集校验**（`tests/lib/frontend-build.mjs`）：
   - 在同盘符每轮唯一目录 `tests/.tmp-build/nova-pw-frontend-<digest>-<pid>-<uuid8>` 中复制前端及所需后端只读规则源码（显式排除 `.env*`、SQLite 与运行时资料），运行独立 `next build` 静态导出，不覆盖工作区 `frontend/out/`。
   - 产出并校验 `.nova-static-manifest.json`：要求 `index.html` 位于清单内、清单与磁盘实际文件集合完全一致、`fileCount` 匹配、每个文件字节数与 SHA-256 均一致，拒绝重复条目、符号链接、越界路径（如 `..`）或任何未列入清单的磁盘文件（包括未登记的伪造 `index.html`）。
   - `tests/run-suite.mjs` 使用 `process.exitCode` 而非在 `try` 内提前 `process.exit`，确保 `finally` 每次自动先解除联接再安全删除临时构建目录（实测退出后 `tests/.tmp-build` 残留项为 `0`）。
3. **源码模式已验证网络封锁范围与边界**（`tests/lib/network-guard.cjs`、`tests/lib/electron-source-entry.cjs`、`tests/lib/mock-suppliers.mjs`）：
   - 在加载 `desktop/main.cjs` 之前注入测试专用入口：
     - 主进程封装 `globalThis.fetch` 与 `electron.net.fetch`，仅允许本轮启动的受保护本地后端端口及 3 个回环模拟服务端口（OpenSosen、ToAPIs、跨域 CDN，均绑定 `127.0.0.1`），封锁 `localhost`、外部域名、未登记回环端口、协议相对地址（`//outside.invalid`）与恶意重定向（逐跳校验、最多 5 跳、跨逻辑源剥离 `Authorization`）；
     - `download-worker` 仅放行本次测试的 4 个精确合成源；
     - 外包 `desktop/session-policy.cjs` 的 `beforeRequest`（不改动生产源码），阻止 Chromium 渲染进程子资源请求访问除自身受保护后端源、`data:`、`blob:`、`devtools:` 外的任何外网或未登记回环端口（已在 `E01` 中用 `fetch('https://example.invalid/leak')` 与 `fetch('http://127.0.0.1:9/leak')` 真实负例验证）。
   - **明确边界**：上述隔离仅覆盖上述已验证的 Fetch、下载器与渲染进程 `webRequest` 路径，**不宣称**覆盖任意原生 Node `http`/`https`/`net`/`tls` 套接字、独立子进程外呼或打包态网络请求。
   - 模拟上游记录鉴权前的原始请求计数（`rawUploadPostCount`、`rawSubmitPostCount`、`rawPollGetCount`）与校验 multipart 上传 PNG 的 SHA-256。
4. **默认静默隐藏窗口与可见性验证及限制**（`tests/lib/electron-source-entry.cjs`）：
   - 源码模式默认在测试入口内子类化 `BrowserWindow`：固定 `show: false`、`skipTaskbar: true`、`focusable: false`、`paintWhenInitiallyHidden: true`、`backgroundThrottling: false`，并将 `show`/`showInactive`/`focus`/`restore`/`flashFrame` 设为空操作，避免先显示再隐藏或抢占前台焦点；不修改生产 `desktop/main.cjs` 窗口逻辑。
   - 如需人工排障可视化观察，可显式设置 `NOVA_E2E_SHOW_WINDOW=true`。
   - 可见性验证方式：`E01` 在真实运行中读取 `app.browserWindow(page)` 的 `isVisible()` 与 `isFocused()`，断言均为 `false`，同时完整渲染 DOM、执行点击/表单/媒体 `<video>` 校验与冷重启。
   - 已知限制：打包模式（E08）不修改 `app.asar` 也不注入源码入口，无法在打包态强制隐藏窗口或拦截应用外呼，因此在隔离与离线无法严格保证前默认预检阻塞而不启动窗口。
5. **受控系统对话框替身、失败日志与报告脱敏**：
   - 测试入口仅对 `dialog.showOpenDialog`（返回用例指定的本地合成 PNG 路径，替代操作系统原生文件选择器）与 `dialog.showSaveDialog` 提供受控替身，未绕开工作台设置、校验、草稿保存、上传或任务持久化链路。
   - 任务超时诊断仅输出安全摘要（`status`、`phase`、`remoteOutcome`、`localOutcome`、`requiresContinue`、`errorCode`、`outputCount`、`hasUpstreamId`、`hasBusinessId`），禁止序列化 `input_snapshot_json`、提示词或原始凭据。
   - `tests/lib/reporter.mjs` 与 `tests/run-suite.mjs` 对 `stdout` 与 `stderr` 各自采用独立 `StringDecoder('utf8')` 流式解码并按行缓冲（兼容 CRLF、多字节中文跨块切分与末尾无换行），整行执行 `sanitizeStreamText`（脱敏 `Bearer`、测试 Key、外部 URL、用户路径与 `input_snapshot_json`）后再写终端及解析 TAP 报告；报告中将 `sourceAppVersion`（根 `package.json` 版本 `3.4.0`）与 `targetPackageVersion` / `targetPackageChannel` / `packagedPrecheck`（含 `currentBuildProven`，仅当干净完整 40 位小写十六进制 `novaBuild.commit` 与独立提供的 40 位 `NOVA_E2E_EXPECTED_COMMIT` 精确匹配且含 H3 规则时为 `true`）明确分列；任一失败、仅阻塞或 0 条执行均返回非零退出码。

## 3. 新增与更新文件范围

- 测试工程与脚本：`tests/package.json`、`tests/package-lock.json`、`tests/README.md`、`tests/run-suite.mjs`
- 测试基础设施：`tests/lib/paths.mjs`、`tests/lib/network-guard.cjs`、`tests/lib/electron-source-entry.cjs`、`tests/lib/frontend-build.mjs`、`tests/lib/electron-launcher.mjs`、`tests/lib/mock-suppliers.mjs`、`tests/lib/synthetic-media.mjs`、`tests/lib/workbench-helpers.mjs`、`tests/lib/reporter.mjs`
- 测试用例：`tests/self-check.test.mjs`、`tests/e01-e04-workbench-ui.test.mjs`、`tests/e05-e07-workbench-flows.test.mjs`、`tests/e08-packaged.test.mjs`
- 仓库配套：`.gitignore`、`AGENTS.md`（§6 增补 `tests/` 命令约定）、`docs/Nova-Studio落地任务清单.md`、`docs/implementation/Playwright桌面自动化测试实施记录.md`

## 4. 实际执行命令与结果

验证环境：Windows 10/11 x64，Node `v24.14.0`，Electron `43.4.0`，合成 PNG/MP4、假凭据、临时 SQLite 与 `127.0.0.1` loopback 服务，全程静默无前台窗口弹窗。

| 类别 | 实际命令 | 结果 | 关键指标与说明 |
| --- | --- | --- | --- |
| 依赖可复现安装 | `npm --prefix tests ci --no-audit --no-fund` | **通过**（退出码 0） | 1s 恢复 2 个锁定包；根/frontend/backend 锁文件无改动 |
| 负例自检套件 | `npm --prefix tests run test:self` | **11/11 通过** | 校验路径隔离、环境白名单、网络/重定向守卫、静态清单完整文件集/防重复/防越界/`index.html`、联接清理、E08 四渠道离线元数据与完整 40 位提交端到端预检报告一致性、跨块 UTF-8/CRLF/无尾换行流式脱敏、打包白名单、合成 PNG 及源码/目标版本分列 |
| 完整静默源码 Electron 套件 | `npm --prefix tests run test:electron` | **23/23 通过**（0 失败，0 跳过，0 阻塞） | `runId=electron-342a9c3f`，隔离构建 `digest=a23ac5be27437f5f`，总耗时 520.1s；退出后 `tests/.tmp-build` 残留 0 项 |
| 设置页专项回归（含 `E02-R5`） | `cd tests; node ./run-suite.mjs electron '--test-name-pattern=^E02-R[345]:' ./e01-e04-workbench-ui.test.mjs` | **3/3 通过**（0 失败，0 跳过，0 阻塞） | `runId=electron-850b14d2`，隔离构建 `digest=a1449109f8173373`，总耗时 221.5s；新增 `E02-R5` 覆盖原连接切预设失去用途保护与 401 P3 徽章/提示，`tests/.tmp-build` 残留 0 项 |
| E08 打包预检门禁 | `$env:NOVA_E2E_EXE="E:\Learn\AI\nova-image-studio\release-local-editor\3.6.14-local.1\win-unpacked\Nova Studio Editor Preview.exe"; npm --prefix tests run test:packaged` | **BLOCKED（退出码 2，未启动进程）** | `runId=packaged-be3ffe83`；`sourceAppVersion=3.4.0`，`targetPackageVersion=3.6.14-local.1`，识别渠道 `local-preview`（`nova-studio-editor-preview`）、`asarClean=true`、`hasToapisRules=false`、`buildScope=old_package_smoke_only`，默认以 `PACKAGED_CONTAINMENT_UNPROVEN` 在启动前明确阻塞 |

### 源码 Electron 23 项明细（`electron-342a9c3f`）

| 编号 | 覆盖内容 | 结果 | 耗时 |
| --- | --- | --- | --- |
| E01 | 隔离启动、静默隐藏窗口断言（`isVisible=false` / `isFocused=false`）、渲染器外网及未登记回环端口拦截负例、引导完成、主导航、受保护后端与冷重启 | 通过 | 14.0s |
| E02 | OpenSosen 图 + ToAPIs 视频独立默认保存与冷重启持久化、`/models?type=video`、生成页无选商控件、跨连接旧草稿隔离 | 通过 | 28.6s |
| E02-R1 | 双默认保存视频选 `MiniMax-H3-Lite` 后未编辑空白视频页及新建空白草稿立即应用 Lite 并跨冷重启持久化 | 通过 | 29.8s |
| E02-R2 | 隔离 v14 旧图参考草稿迁移至 v15（默认组与自建剧本组均为 `NULL` 来源）：编辑/选 H3 不自动绑定、冷重启仍阻断且原始上传/生成均为 0；显式点击“确认迁移到当前服务”后绑定并成功完成 1 次上传与 1 次生成 | 通过 | 32.4s |
| E02-R3 | 设置页优化全链路：单 ToAPIs 仅 Lite 且显示列表保存为空时侧栏单行显示“已连接 1 个 · 未设默认”、无重复标题/刷新/空白图片面板、顶部自动预选 Lite 与取消不回弹、一键保存同步启用并锁定“默认使用中”、立即生效于视频页；新增 OpenSosen 后从顶部显式启用隐藏 `sunburst`（不回显其他隐藏项）并跨冷重启双默认保持；支持 `NOVA_E2E_SCREENSHOT_DIR` 输出 1440×900 与 960×760 静默截图 | 通过 | 49.7s |
| E02-R4 | 独立复验阻塞项全链路（真实隐藏 Electron + SQLite）：冷启动 401 `auth_rejected` 同步健康态、禁用保存且后端事务拒收 `CONNECTION_NOT_VERIFIED`（默认与显示修订零变更）；取消后手动刷新不复活旧 preset；显式默认下架时保留原型号且跨用途编辑被阻止（SQLite 无静默改写）、未列出显式默认禁无效移除并提示先改默认；切换管理连接拦截未保存显示勾选（`留在当前` 保留、`放弃修改并切换` 切换） | 通过 | 51.1s |
| E02-R5 | 独立复验（r7）扩展跨用途切换全链路（`electron-850b14d2`，真实隐藏 Electron + SQLite）：A 图 `flare` + B 视 `Lite`，A 改仅视频 ToAPIs 后直接及冷重启+取消下仅改 B 均被阻止且 SQLite 不变；恢复 A 原预设重验、改选 C、主动清空及同一连接原承担两用途切预设均正确受保护；401 后过期保存提示收起且下方保持锁定并显示 `已配置·需验证` | 通过 | 90.4s |
| E03 | H3 3 型号、4 模式、4–15s 边界、Lite 无 2K 与 `adaptive` 不兼容原值保留、单首帧/首尾帧跟随输入、双图参考≠首尾帧语义、标准 768P 10s 两图 ¥2.50 | 通过 | 35.3s |
| E04 | 合成 PNG 导入、调序、H3 9 图上限与拒第 10 张、OpenSosen 7 图上限、7 图标准 ¥2.70 / Lite ¥1.43、上传字节 SHA-256 与角色顺序校验 | 通过 | 49.4s |
| E05 | 单次生成 POST、上传→轮询→跨域零 Key CDN 下载、作品库 `<video>` `readyState`/无错误校验、SQLite 仅登记 1 条正式输出与冷重启回查 | 通过 | 38.1s |
| E06 | 上传失败与上传中取消均 0 次原始生成；回执丢失展示“提交结果待核对（可能已计费，请手动核对）”且手动核对前 0 轮询、冷重启与原业务 ID 核对后全程仅 1 次原始生成 POST | 通过 | 45.2s |
| E06-R1 | 丢回执（502）后先冷重启再按业务 ID 显式核对首次即 `completed`：保留显式继续语义（生成 300s / 下载 180s 独立预算、未启动下载不误用生成截止），继续后下载成功与首次下载失败后点击“重新下载”均成功，每任务原始生成仅 1 POST、只入库 1 份，无自动重发 | 通过 | 58.5s |
| E07 | 首次下载失败后切换默认视频供应商，恢复原任务仅以原 ToAPIs 任务 ID 与原连接凭据刷新下载，0 新建生成、0 借用新连接凭据，作品只登记 1 次 | 通过 | 37.4s |
| Self-check（11 项） | 隔离路径、环境白名单、网络/重定向守卫、静态清单完整文件集/防重复/防越界/`index.html`、联接清理、E08 四渠道与完整 40 位提交端到端预检/默认阻塞、跨块 UTF-8 流式行脱敏、打包白名单、合成 PNG、报告脱敏及源码/目标版本分列 | 11/11 通过 | 1.5s |

## 5. 未覆盖项与后续事项

1. **E08 匹配版本打包实机验收未执行**：当前仓库仅存 `3.6.14-local.1`（`local-preview` 渠道、`hasToapisRules=false`、`buildScope=old_package_smoke_only`），已按规则在启动前以 `PACKAGED_CONTAINMENT_UNPROVEN` 明确阻塞（要求 H3 验收时以 `H3_BUILD_MISMATCH` / `BUILD_EVIDENCE_MISSING` 拒绝）。待后续按统一交付流程独立构建与当前源码匹配的免安装产物后，再在授权范围内执行 E08 实机验证。
2. **未替代真实线上与安装验收**：所有运行均基于回环模拟与合成媒体，不能替代真实 ToAPIs/OpenSosen 线上接口、真实额度扣费、Windows 安装/卸载/差量升级与真实 `safeStorage` 验收。
3. **文件对话框替身限制**：源码自动化中 `dialog.showOpenDialog` 由测试入口注入合成文件路径，系统原生 Windows 文件选择弹窗本身不在本批自动化覆盖内。

## 2026-12-30 增补：ToAPIs MCP 动态目录回环模拟与 `E02-R6`

- `tests/lib/mock-suppliers.mjs` 新增本地回环 `POST /mcp`（协议 `2025-06-18`、支持 JSON 与 SSE、分页游标、`list_models`/`get_balance`/`get_usage`/`get_model_docs` 及按 Key 配置隔离与错误注入）。
- `tests/e01-e04-workbench-ui.test.mjs`：
  - 更新 `E02` 兼容 MCP `list_models` 与 HTTP 回退目录校验；
  - 在 `E02-R5` 补充 r8 两处实机断言（401 后行状态不显示 `可使用`；恢复 200 后不复活历史 `默认设置已保存`）；
  - 新增 `E02-R6`：静默隐藏 Electron 端到端覆盖单 Lite 仅显示 Lite（无 H3/Highspeed、无空图区）、账户/Key 积分与今日消费、视频生成页 `9.1432 积分 · 约 ¥0.32` 与可用积分、切 Key B 多页 SSE 非 H3 与图片发现、`暂未适配` 禁选默认、只读参数文档弹窗及 MCP 502 安全回退 HTTP，同时输出 4 张 `1440×900` / `960×760` 截图至 `tests/reports/settings-screenshots/`。
- 验证状态（2026-12-30，隔离构建摘要 `4d1d98864ca1476c`，`NOVA_E2E_SHOW_WINDOW=false`）：`test:self` 11/11 通过；源码 Electron 全部用例（`E01`–`E07`、`E02-R1`–`E02-R6`）分批与全套验证全部通过，无可见窗弹窗，未运行打包 EXE。
- R9 复验加固补充（2026-12-30，隔离构建摘要 `1d114aa21b64b742`）：`E02-R6` 增补辅助余额查询 503 不破坏目录/默认、MCP 502 回退 HTTP 后完整视频+图片类别校验、全失效 503 设置页 `可用 0 个（旧目录只读）` 与视频页禁用生成按钮断言，以及 `960×760` 滚动至账户/模型区后的严格 DOM 几何无溢出校验与有界截图尝试（隐藏窗口滚动重绘截图触发 Chromium 12s 有界超时，几何断言全部通过，4 张顶视宽窄 PNG 已刷新核验）；`test:self` 11/11、`E02`/`E03`/`E04`/`E02-R3`–`E02-R6` 7/7 全部通过。
