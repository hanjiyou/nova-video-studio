# Nova Studio Playwright 桌面自动化测试

本目录是独立于根、frontend、backend 的桌面端自动化验收测试包，使用 `playwright-core`（1.65.2）、`pngjs`（7.0.0）与 Node 内置 `node:test` 串行驱动真实 Electron 主进程、preload、IPC、SQLite 和前端工作台。

- **独立依赖与锁文件**：本目录维护自身的 `tests/package.json` 和 `tests/package-lock.json`，不修改根目录、`frontend/` 或 `backend/` 的依赖与锁文件，也不进入 `electron-builder.yml` 打包白名单。
- **运行数据与环境隔离**：源码模式每次运行在 `os.tmpdir()` 下创建独立临时根，以该临时根作为 Electron `cwd`（防止 `backend/server.js` 读取仓库 `.env`），通过严格环境变量白名单屏蔽父进程密钥、代理与覆盖项，独立配置 `NOVA_DATA_DIR`、`APPDATA`、`LOCALAPPDATA`、`USERPROFILE`、`TEMP`/`TMP` 与 Chromium `--user-data-dir`，仅用合成 PNG/MP4 与一次性假凭据，结束时自动清理。
- **源码模式网络封锁边界（仅限已验证路径）**：`lib/electron-source-entry.cjs` 与 `lib/network-guard.cjs` 在主进程封装 `globalThis.fetch`、`electron.net.fetch` 与 `download-worker`，仅放行本实例本地后端端口与已注册的 3 个 `127.0.0.1` 回环模拟端口，单独赋值 `pathname`/`search` 防协议相对路径越界，逐跳核验重定向并跨域剥离 `Authorization`；同时在测试入口外包 `desktop/session-policy.cjs` 的 `beforeRequest`，阻断渲染进程发往外网或未登记回环端口的子资源请求（已在 `E01` 做真实负例验证）。以上仅覆盖上述已验证的 Fetch、下载器与渲染进程 `webRequest` 路径，**不宣称**拦截任意原生 Node `http`/`https`/`net`/`tls` 套接字、子进程外呼或打包态网络请求。
- **默认静默隐藏窗口**：源码模式默认在 `BrowserWindow` 构造时即传入 `show: false`、`skipTaskbar: true`、`focusable: false`、`paintWhenInitiallyHidden: true`、`backgroundThrottling: false`（并屏蔽 `show`/`focus`/`restore`/`flashFrame`），无前台弹窗、不抢焦点、任务栏不闪烁，保留真实 Electron 渲染与 Playwright 断言；仅显式设置 `NOVA_E2E_SHOW_WINDOW=true` 时显示调试窗口。
- **隔离前端构建**：为避免 Windows 跨盘联接（C 盘临时目录与 E 盘 `frontend/node_modules`）导致 Webpack 解析异常，隔离构建在同盘 `tests/.tmp-build/`（已列入 `.gitignore`、按 `pid+uuid` 独占目录、退出自动回收）中复制前端源码并排除 `.env*` 与运行期数据，通过只读联接复用 `frontend/node_modules` 构建静态导出并生成 SHA-256 产物清单 `.nova-static-manifest.json`。`verifyStaticBuildDir` 校验 `index.html` 在清单内、清单与磁盘文件集合完全一致、拒绝重复条目/符号链接/越界路径与任何未列入清单的文件，不覆盖工作区既有 `frontend/out`、`frontend/.next` 或 `frontend/public/sw.js`。
- **受控系统对话框替身**：`lib/electron-source-entry.cjs` 为原生 `dialog.showOpenDialog` / `showMessageBox` 提供非阻塞受控替身（文件导入用例直接驱动页面 `<input type="file">`，无 Computer Use 或桌面录屏）。

## 前置步骤

在 Windows PowerShell 中，先确认仓库依赖就绪（根 `node_modules/electron` 与 `frontend/node_modules`），再恢复本测试目录的独立开发依赖：

```powershell
# 在仓库根目录执行（可复现恢复锁文件）
npm --prefix tests ci
```

从其他工作目录或另一 Orca 工作区使用绝对路径同样可直接运行（所有内部路径均基于 `import.meta.url` 解析，不依赖当前工作目录）：

```powershell
npm --prefix "E:\Learn\AI\nova-image-studio\tests" ci
npm --prefix "E:\Learn\AI\nova-image-studio\tests" run test:electron
```

## 常用验收命令

```powershell
# 1. 仅运行测试夹具与安全隔离负例校验（无 Electron 启动，秒级）
npm --prefix tests run test:self

# 2. 运行全部源码 Electron 桌面验收（self-check + E01–E07 + E02-R1/E02-R2，默认静默隐藏窗口，串行）
npm --prefix tests run test:electron

# 3. 单独运行某一测试文件或单条用例（示例：仅运行 E05）
node tests/run-suite.mjs electron ./e05-e07-workbench-flows.test.mjs --test-name-pattern="E05"

# 4. E08 免安装打包版验收入口（默认启动前完成身份/版本/app.asar 洁净度核验，因打包版无法注入源码网络封锁与静默窗口，未显式放行时在启动前阻塞）
$env:NOVA_E2E_EXE = "E:\Learn\AI\nova-image-studio\release-local-editor\3.6.14-local.1\win-unpacked\Nova Studio Editor Preview.exe"
npm --prefix tests run test:packaged

# 如要求验证与当前 ToAPIs H3 源码匹配的正式成品包：
$env:NOVA_E2E_REQUIRE_H3_PACKAGED = "true"
npm --prefix tests run test:packaged
```

可选环境变量：

| 变量 | 说明 |
| --- | --- |
| `NOVA_E2E_STATIC_DIR` | 复用已生成且通过 `.nova-static-manifest.json` 摘要与文件 SHA-256 核验的隔离静态前端目录 |
| `NOVA_E2E_KEEP_BUILD` | 设为 `true` 时在本次运行后保留隔离前端构建目录，便于连续调试 |
| `NOVA_E2E_POLL_INTERVAL_MS` | 覆盖源码模式任务轮询间隔（默认 `60` ms，合法范围 `1–5000`） |
| `NOVA_E2E_SHOW_WINDOW` | 源码模式默认静默隐藏；仅显式设为 `true` 时显示可见调试窗口（日常自动化保持默认） |
| `NOVA_E2E_EXE` | E08 打包版验证的目标免安装 `.exe` 绝对路径（禁止指向 NSIS 安装器或开发版 `electron.exe`） |
| `NOVA_E2E_EXPECTED_CHANNEL` | 可选，要求 E08 目标包交付渠道精确匹配 `release` / `github-test` / `local-test` / `local-preview` |
| `NOVA_E2E_EXPECTED_VERSION` | 可选，要求 E08 目标包 `package.json` 版本（`targetPackageVersion`）与该值精确一致 |
| `NOVA_E2E_EXPECTED_COMMIT` | 可选（启用 `NOVA_E2E_REQUIRE_H3_PACKAGED=true` 时必填），须为完整 40 位小写十六进制 Git 提交哈希，要求与包内干净构建的 40 位 `novaBuild.commit` 精确一致 |
| `NOVA_E2E_REQUIRE_H3_PACKAGED` | 设为 `true` 时强制要求 E08 目标包具备 ToAPIs H3 规则、包内干净完整 40 位 `novaBuild.commit` 且与独立提供的 40 位 `NOVA_E2E_EXPECTED_COMMIT` 精确一致（否则报 `H3_BUILD_MISMATCH` / `BUILD_EVIDENCE_MISSING` / `BUILD_COMMIT_INVALID` / `BUILD_COMMIT_MISMATCH`） |
| `NOVA_E2E_PACKAGED_ALLOW_LAUNCH` | E08 默认因打包版无法保证源码级网络封锁与无弹窗隐藏而在启动前阻塞（`PACKAGED_CONTAINMENT_UNPROVEN`）；仅在受控离线验收环境显式设为 `true` 时才启动包 |

## 用例清单

| 文件 | 覆盖场景 |
| --- | --- |
| `self-check.test.mjs` | 隔离目录预检、严格环境变量白名单、网络守卫（`//outside.invalid`、未注册回环端口、外网与恶意跳转拦截、跨域去鉴权）、静态构建清单完整文件集/防重复/防越界/`index.html` 校验、junction 安全回收、E08 四渠道离线元数据与完整 40 位提交跨校验器/入口/报告一致性及默认阻塞校验、流式 UTF-8 按行跨块脱敏（CRLF/无尾换行/多字节中文/TAP 保留）、打包白名单、`pngjs` 样本与源码/目标版本分列 |
| `e01-e04-workbench-ui.test.mjs` | **E01** 启动/静默隐藏校验/渲染器外网及未登记端口拦截负例/引导/导航/冷重启；**E02** OpenSosen 图 + ToAPIs 视独立默认持久化、`/v1/models?type=video` 与草稿来源隔离；**E02-R1** 默认 H3-Lite 立即生效于空白视频页与新草稿；**E02-R2** v14 有内容无来源草稿（默认组与自建剧本组）仅选 H3 不自动绑定、取消/重启前后原始上传与生成均为 0、显式确认迁移后正向提交成功；**E03** H3 三型号/四模式/4–15s/2K 与 adaptive 切 Lite 保留拦截/首尾帧与双图参考语义区分/¥2.50；**E04** 9 图上限与第 10 张拒绝、OpenSosen 7 图上限、¥2.70/¥1.43 估价及上传字节与角色顺序核验 |
| `e05-e07-workbench-flows.test.mjs` | **E05** 单次生成 POST、跨域零 Key CDN 下载、作品库视频 `readyState`/无 error 校验、SQLite 单一输出与冷重启；**E06** 上传失败与挂起取消 0 原始 POST、回执丢失优先展示 `提交结果待核对（可能已计费，请手动核对）` + 核对前 0 查询 + 业务 ID 显式核对 + 冷重启无重复扣费；**E06-R1** 丢回执后先冷重启再业务 ID 核对首次即 `completed`、保留显式继续（300s 生成 / 180s 独立下载预算）、继续成功及首下失败后显式重试各仅 1 次原始生成 POST 且只入库一份；**E07** 过期链接下载失败后切换默认视频供应商仍仅用原任务与原 ToAPIs 凭据刷新下载且 SQLite 作品只登记一次 |
| `e08-packaged.test.mjs` | **E08** 结合 `config/windows-update.json` 与 `build-openchatcut-preview.cjs` 区分四渠道身份、分列 `sourceAppVersion` 与 `targetPackageVersion`、校验 `app.asar` 洁净度与提交证据，保持默认启动前阻塞 |

## 输出报告位置

每次经 `run-suite.mjs` 执行后，脱敏汇总与机器可读结果写入 `tests/reports/`（已列入 `.gitignore`，不污染工作区）：

- `tests/reports/electron-summary.md` / `tests/reports/electron-results.json`
- `tests/reports/packaged-summary.md` / `tests/reports/packaged-results.json`

报告仅包含版本号、阶段、状态、耗时、错误分类与计数；不包含请求正文、Authorization 头、远端链接、媒体字节、个人路径或凭据。任何失败或 0 条实际执行均返回非零退出码。

## 失败排查

1. **隔离前端构建失败**：确认 `frontend/node_modules` 已安装；若需保留构建目录排查，设置 `$env:NOVA_E2E_KEEP_BUILD = "true"` 后重跑。
2. **Electron 启动或 `better-sqlite3` ABI 报错**：确认根目录已安装 `electron`（当前 43.4.0）与含预编译 N-API 二进制的 `better-sqlite3`（13.x）；不要改动共享 Node 环境。
3. **E08 报 `E08_BLOCKED`**：未设置 `NOVA_E2E_EXE`、路径不合法、版本/H3 能力不匹配，或未在受控隔离环境显式设置 `NOVA_E2E_PACKAGED_ALLOW_LAUNCH=true`。旧包若缺少 ToAPIs H3 规则，不能算作当前源码 H3 打包验收通过。
4. **发现业务缺陷**：保留真实失败断言与报告证据，不要在测试中放宽断言掩盖问题。
