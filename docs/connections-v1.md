# 连接、凭据与能力接口 v1

> 2026-12-29 源码实现状态（源码离线验收通过，未提交/打包/发布，未做真实付费调用）：按[ToAPIs 视频接入与默认供应商开发计划](ToAPIs视频接入与默认供应商开发计划.md)完成首期多连接、独立默认用途连接与 ToAPIs H3 协议接入。新增 `toapis` 国内预设（仅精确地址 `https://api.toapis.cn/v1`、无 OpenSosen cn/com 线路映射、只读模型检查 `GET /v1/models?type=video`、仅识别显式 `openai-video` 与配置内 3 个 H3 型号），独立安全存储 Key。SQLite v15 追加 `connection_removals`、`connection_purpose_defaults`、`drafts/group_drafts.source_connection_id` 与 `tasks.client_business_id/billing_json`，保留 v1–v14 历史 SQL 与 checksum。新增受保护桌面 IPC `nova:save-purpose-defaults`（原子保存图/视频默认连接与型号，支持 `expectedRevision` CAS 冲突保护；显式清空不回退）和 `nova:remove-connection`（软移除并保护活动任务与历史记录/作品）；`GET /api/nova/connections`、`GET /api/nova/connections/current` 与新增 `GET /api/nova/connections/defaults` 返回 `purposeDefaults` 与脱敏连接列表。详见[实施记录](implementation/ToAPIs-H3视频接入与默认供应商实施记录.md)。

> 2026-11-20 交付状态：本页视频动态协议继承与模型显示/刷新补充已随GitHub Test 3.6.13发布。包来源及验证见[交付记录](implementation/3.6.13-交付记录.md)，不代表安装或全部供应商参数验收。

> 2026-11-20 变更已完成源码与离线范围审核，未交付：视频型号的动态协议继承、逐型号不可变能力记录、未列出禁选与刷新隔离按[最新计划](视频模型通用接入设计.md)执行；maxSeconds可为null、sizeOptional表示尺寸可省略。当前完成源码与离线范围审核，未交付，原连接版本、线路revision、显示CAS和凭据边界保持。

> 2026-11-05交付状态：本页相关作品命名/搜索、视频模型规则、剪辑启动日志和超时设置已随GitHub Test 3.6.12发布；具体适用范围、验证和待验边界见[交付记录](implementation/3.6.12-交付记录.md)。下方“未提交/未发布”等按原日期保留为阶段事实；Seedance及进一步剪辑融合状态保持。

> 2026-11-05 Seedance实测补充：用户批准按Grok同协议候选进行文生/单图各一次1秒，实际通过原Nova驱动向cn线路提交；两次HTTP500 get_channel_failed，后台提示auto分组下该模型无可用渠道。目录包含型号及公开Sora协议分组标签不等于Key能分配渠道，也未验证1秒、上传语义、查询或取回。正式模型配置未开放，详见[实测记录](implementation/Seedance一秒文生与图生实测.md)。

## 2026-11-02 当前源码：视频有效配置

型号差异集中在`backend/connections/model-rules.json`，由共享`video-rules.js`合并已实现协议后校验。models响应新增`videoRules:Record<model,VideoRule>`和`videoRuleVersion:string`，沿用原连接版本及线路/revision身份。规则包含profile、modes、referenceLimits、时长范围/默认值、sendSize、候选/默认尺寸、可空费率和submissionEnabled。不支持的驱动、模式或畸形规则不返回可用能力；应用参考图总预算仍来自统一资源策略。

当前配置能力以新版本追加，证据仍为unverified/applicationVerified=false；`configured-video-profile-v1`说明配置授权，不等于真实调用成功。此类能力新增`configurationCurrent:boolean`，界面仅选择与当前规则一致的快照；旧记录不删除、不改写。新生成同时校验当前规则和所选不可变能力，历史任务按原规则恢复，不借新配置改参数。

Seedance现已明确登记为视频类别；profile为空且submissionEnabled=false，原因protocol-unconfirmed。旧版手动分类定位仍属历史阶段，当前新增分类配置不表示协议已接通。已有用户显示勾选、上游新增默认隐藏、默认型号、路由和凭据规则保持。详见[实施记录](implementation/视频模型集中配置规则实施记录.md)。本次源码尚未打包发布。

> 2026-11-02发布后状态：GitHub Test 3.6.11已提交、推送、独立构建并公开发布，包含剪辑基础入口、参考图粘贴和保存提示优化。素材/工程/成片进一步融合继续暂缓，未验证能力与正式签名/安装升级门槛保持；旧local.1/local.2不变。以下“仅源码/未打包/3.6.10基线”均为发布前阶段记录，当前以[3.6.11交付记录](implementation/3.6.11-交付记录.md)为准。

> 2026-11-02 模型定位补充：当前服务清单已包含doubao-seedance-2.0-mini；其通用openai端点标记不足以自动归为视频，当前名称规则也未识别Seedance。手动指定视频类别可解决列表显示，但不会增加生成能力；现有视频规则与驱动尚未接入该型号，仍应显示“未接入”。本轮仅定位并说明，未新增协议、付费调用或成功验收；当前源码/安装包状态见[总任务清单](Nova-Studio落地任务清单.md)。

## 2026-10-28 模型显示、默认及现行价格分组

本节替代下方“仅 flare / 固定中质量组”的当前行为；历史实施记录保留。清单分类、协议接入、上游可见性、用户显示选择分别返回。上游清单出现一个型号不授予协议能力，勾选也不绕过协议能力校验。

- `GET /api/nova/connections/:id/models` 和新增 `GET /api/nova/connections/:id/model-display` 返回 `displaySettings:{revision,imageModels,videoModels,defaultImageModel,defaultVideoModel,pricingGroup}`；`imageModels/videoModels` 是完整型号数组，默认可为 null。每个 models 条目增加 `submissionEnabled:boolean`，由实际图片/视频协议配置按连接来源计算。顶层 `pricingGroups` 返回精确允许的两个价格组。
- `PUT /api/nova/connections/:id/model-display` 原子接收完整 `{connectionVersionId,expectedRouteRevision,expectedRevision,imageModels,videoModels,defaultImageModel,defaultVideoModel,pricingGroup}`。custom 源的 expectedRouteRevision 为 null。旧连接版本、旧线路、旧显示 revision 分别返回 409 `CONNECTION_VERSION_CONFLICT`、`CONNECTION_ROUTE_CONFLICT`、`MODEL_DISPLAY_CONFLICT`，不部分保存。成功返回完整 models 同形响应。
- 选择必须来自已知清单且分类匹配，不接受重复型号。非空显示列表须有位于其中的默认型号，该默认还须当前上游 visible、协议 submissionEnabled；不合法返回 `MODEL_DISPLAY_INVALID`。允许显示未接入型号，但不能将其作为默认。全部隐藏时列表为空、默认为 null。pricingGroup 允许 null，独立于生成能力。
- 使用既有 app_settings，首次读取按协议配置持久化 revision=0 的初始选择：内置已配置图片 flare/sunburst、视频当前可提交型号；Preview 仍关闭。后续清单刷新、移除和恢复都不改变勾选与默认，新发现或后来配置接入的型号不自动勾选。旧价格组迁移为 null，不替用户选择新组。配置按稳定连接及原凭据身份隔离；同身份仅改旧默认、名称或切线路保留，换 Key、来源或连接隔离。
- displaySettings.default* 是新界面的权威默认；summary.default* 保留旧连接版本的兼容事实。旧 completeSetup 接受各类默认 null（显式不设置该类，同时清空该类显示列表），以支持仅图片或尚无已接入协议的自定义连接；旧不可空 preferences 字段保留兼容值，新界面读取 displaySettings。非空默认在同一事务验证并同步；revision=0 时有效新默认可同时加入显示，已保存显示策略若冲突则明确 409。既有缺席默认可保留为历史，但不能作为一次新保存的有效默认。
- 只在新工作台任务首次创建、排重及清单检查后调用显示校验；隐藏返回 409 `MODEL_HIDDEN`。历史排重、已入队执行、轮询、下载和恢复不按当前显示重新拦截。新草稿 GET 仅在未保存的空草稿内采用当前显示默认，且型号必须当前 visible 和已接入；既有草稿原样返回。
- `GET /api/nova/connections/:id/pricing?model=完整型号` 默认 flare，兼容图片型号按所选精确组 `【生图分组】image2超分` 或 `【生图分组】Image2-满参` 的公开基础价×倍率返回单一 perImage。缺选择为 `PRICING_GROUP_REQUIRED`；缺型号、组、非法数字或未知计费规则明确不可用，不回退旧中质量或其他组。合法 0 保留，不执行表达式。
- 价格仍只匿名读取所选内置源 `/api/pricing`，不读 Key、不带本地授权、不跟重定向。首次初始化和实际模型刷新获取一个有界内存快照；选择分组或请求另一个兼容图片型号只重算，不额外外呼。返回 displayRevision，并按连接版本、线路 revision 和显示 revision 丢弃迟到报价。价格不可用不改变模型检查或生成能力。

实施与离线证据见[模型显示后端实施](implementation/模型显示后端实施.md)。


## 2026-10-26 中质量公开参考价（已实现，源码与定向验证主审通过）

GET /api/nova/connections/:id/pricing 保持受保护的本地只读入口。上游只允许精确内置OpenSosen所选cn/com源的 /api/pricing，匿名GET、不读Key、不转发本地授权头、不跟随重定向。保留响应大小及超时上限。

仅投影flare模型已知固定按张规则，精确使用“【生图分组】Image2原生-中质量”的基础价×倍率，返回单一每张数字，不再返回min/max范围。响应携带连接版本、线路及修订号、陈旧标记和不可用原因。缺目标组或非法规则明确不可用，合法0保留；不执行表达式。首次初始化或实际模型刷新更新；普通读取使用内存快照、不因TTL或重挂载外呼，并发合并，换身份隔离及迟到保护。报价失败不改变模型验证结论或生成能力，无新增持久化、定时轮询或账号计费查询。见[需求补充](模型清单与参数费用联动实施计划.md)。


## 统一访问线路补充（2026-10-26）

第一批后端已通过源码与离线范围主审；第二批界面与契约已完成，源码与离线范围主审通过，见[实施规划](OpenSosen线路切换实施规划.md)和[第二批记录](implementation/R06-R08-统一线路界面与整体验收.md)。本节替代下文“每次保存均创建版本”、仅按版本缓存及早期固定检查策略中同主题的旧描述。

- 仅 provider=opensosen 且 baseUrl 精确为 `https://newapi.opensosen.com/v1` 或 `https://newapi.opensosen.cn/v1` 的内置源支持线路。SQLite v11 追加 `connection_routes(connection_id,route,revision)`，新建及旧内置连接初始化为 cn/revision=1，并清除旧线路检查；其他供应商/自定义地址不自动纳入。
- `baseUrl`、`connectionVersionId` 和原 Key 引用仍为不可变身份；只切线不创建新连接版本，不需重新输入 Key。使用既有 com 身份的线路控件切 cn，不以改地址模拟切线；直接编辑 cn 身份不扩展生成能力矩阵。其他地址变化仍需新 Key。
- `ConnectionSummary` 和 models 新增 `routeSupported:boolean`、`route:'cn'|'com'|null`、`routeRevision:number|null`。自定义源为 false/null/null。前端兼容旧摘要缺字段：保留原 baseUrl 与检查目标，不猜测其已保存 cn，也不假装宿主支持线路。
- `saveConnection` / `validateAndSaveConnection` 增加可选 `route` 和 `expectedRouteRevision`。更新现有连接时，若显式带 route，必须携带当前修订；不匹配返回 409 `CONNECTION_ROUTE_CONFLICT`，不覆盖其他操作。省略 route 保留当前线路；省略字段的旧调用继续兼容。原 `expectedVersionId` 保护仍保留。
- `check` 增加可选 `expectedRouteRevision`，页面读取到修订后须带上；仅 GET 所选实际目标的 `/v1/models`。候选验证使用当前表单线路，编辑/取消/卸载使旧候选作废；线路冲突或宿主 stale 回执不推进首次引导。
- 成功缓存10分钟、失败退避30秒、在途合并及候选验证按连接版本与 route/revision 隔离。设置/模型清单旧线路的迟到响应不覆盖当前线路；这不丢弃已派发生成响应。明确型号拒绝刷新也必须匹配原任务版本和线路，历史缺记录不推断当前 cn。
- models 的 `transportEvidence` 为 `generation_unverified`（cn）或 `see_capability_evidence`。后者只表示查看具体能力证据，不能等同所有 com 模式已验证；列表可见/检查成功不授予生成能力，Preview 等既有闸门保持。
- 设置显示实际所选只读地址、当前保存地址和只读检查目标；自定义地址仍可编辑。切线参与 dirty、更新安装阻止及候选取消。冲突“重新读取线路与版本”同步外层当前连接，并保留本次名称、地址、线路和 Key；须再次明确保存/测试，不能静默覆盖用户输入。

线路不控制VPN，不保证更快。新建任务冻结所选线路；已发出的请求保持原线路，后续查询和新的下载尝试使用原任务所属连接的当前线路，始终使用原版本Key。详见[任务契约](tasks-v1.md)与[媒体契约](b2-media-v1.md)。

T05 已接入原版本凭据闸门、完整查询暂停和保守占位，动作语义见[任务服务契约](tasks-v1.md)；不会把旧损坏/撤销版本重绑到新凭据。下文保留 T04 的原始阶段边界。

T04提供宿主服务和接口基础，图片、视频使用同一个默认连接。完整设置表单和首次启动界面由T10接入；生成适配、完整队列与恢复由T05–T08接入。本阶段不读取、导入或迁移旧版exe/data、localStorage或IndexedDB中的凭据。

## 存储与凭据

schema v3在T03的升级前一致备份/单事务机制上增加credential_entries、connection_preferences、connection_defaults、connection_checks和model_capabilities；v1/v2 SQL及checksum保持不变。凭据表只保存Electron safeStorage密文，不保存Key明文；真实Windows检查覆盖加密、重启解密及损坏密文。系统加密不可用、Linux basic_text或加密失败时拒绝保存，没有明文回退。其他系统的原生安全存储尚未实际验收。

页面只通过窄preload方法瞬时传入Key。ConnectionSummary不返回Key、密文或credentialRef；后端通过宿主注入的内部vault读取临时凭据，没有环境开关、HTTP或IPC读Key方法。Node HTTP测试注入的AES测试替身只存在于backend/test/support，不进入安装包；实际Electron使用真实safeStorage。

每次保存创建新connectionVersionId，固定规范化地址、provider、credentialRef、协议和图片/视频默认模型；版本、偏好和能力记录都有不可变约束。稳定connectionId只指向当前版本。省略apiKey可在同一地址沿用原凭据，空字符串不作为掩码或清除操作；改地址必须重新输入凭据。不同Key保存为独立密文引用，旧任务不会读取当前默认连接或新Key。地址只接受不含userinfo、查询和片段的HTTP(S)基础URL，去掉已粘贴的models/images/videos端点和末尾斜线，空路径补/v1。

清除操作撤销该connectionId全部版本的凭据密文，并创建无凭据的新当前版本；不删除任务、上游ID或素材。已派发请求不能靠清除来证明远端取消；下一次派发/查询前重新读原版本，缺失/解密失败则停下，记credential_access_paused并保留polling_paused记录。完整恢复操作和状态协调仍由T05实现。重新保存可修复当前连接并创建新版本，但不会把旧损坏版本自动重定向到新凭据；旧任务仍明确暂停。

## 桌面方法与HTTP

preload只开放saveConnection(input)、clearConnectionCredential(input)、selectConnection(input)。IPC验证实际主webContents和主frame，参数数量及字段白名单；不接受文件路径、任意方法或读取凭据引用。

saveConnection接收connectionId?、expectedVersionId?、displayName?、baseUrl?、provider?、apiKey?、defaultImageModel?、defaultVideoModel?。更新必须提供精确旧版本，冲突返回CONNECTION_VERSION_CONFLICT。clear/select只接收connectionId和expectedVersionId。返回{ok,connection?,code?}，保存客户端只保留脱敏结果并释放自己的瞬时Key副本；T10表单必须在完成后清空输入状态。

| 方法/路径 | 行为 |
| --- | --- |
| GET /api/nova/connections | 脱敏连接列表及共享默认连接 |
| GET /api/nova/connections/current | 当前脱敏连接，未配置为null |
| GET /api/nova/connections/:id | 该连接当前版本的脱敏摘要 |
| GET /api/nova/connections/:id/models | 缓存的可见性和独立能力记录，不发请求 |
| POST /api/nova/connections/:id/check | 只收connectionVersionId和force?，仅GET上游/models |

没有HTTP保存或清除凭据接口。桌面任务只接收connectionVersionId；客户端去掉apiKey/baseUrl/protocol，服务端也拒绝原始Key、地址覆盖和旧proxy入口。原Web模式继续其旧路径，未升级为此桌面凭据模型。桌面旧provider/plugin浏览器凭据读写停用，不探测已有值；旧设置面板不是T04完成的产品界面，T10接入统一表单。

图片任务在入队前保存连接版本；执行时从该版本重新取地址和凭据，旧图片适配器仍处理其/v1拼接。原声明式插件模板已自带/v1时只做一次兼容拼接，脚本driver不据此猜测新协议；插件原有主机清单/内网拒绝仍有效，绑定版本后另限制同一服务源并拒绝凭据进入URL和自动重定向。插件每次查询重新获得原版本凭据，清除后不继续使用捕获的旧查询上下文。绑定版本的上游响应在解析/记录前检查已知凭据回显，任务ID/错误/成功资产不得携带Key；图片资源URL含Key则在下载前拒绝。桌面图片/插件错误在normalizeError截断前共用已知凭据检测；命中后隐藏整条上游详情，避免编码Key进入HTTP/WS和SQLite错误字段。检测覆盖原文及最多两轮百分号字节解码（含全字节/混合编码），无关非法百分号或非法UTF-8字节不会中断检测；图片成功URL和插件响应复用该检查。原Web错误路径保持既有行为。T07仍负责新OpenSosen视频适配器。

## 只读检查和缓存

检查只发GET {canonicalBaseUrl}/models，不创建图片/视频、不要求文本模型，不跟随重定向。应用预算为8秒、1MiB响应、最多5000条列表记录；这些不是供应商限制。默认5分钟缓存，只在显式调用check时使用/刷新，启动和浏览页面不自动检查。相同版本的并发检查共用一次请求；当前版本在检查期间变化时丢弃旧结果，返回stale=true。缓存按不可变版本持久化，更换端口不会改变其身份。

状态区分unverified、verified（仅只读检查）、unconfigured、credential_unavailable、offline、auth_rejected、models_unsupported、models_invalid、unavailable及redirect_rejected。401/403与404/405/501列表不支持分别记录；错误不保存上游原始正文。失败保留上次成功时间和旧模型可见性，同时明确当前检查失败，不能把旧可见性当成当前在线。模型缺失不会悄悄替换用户默认型号。

## 精确型号和证据

三个预设固定为gpt-image-2.5-flare、grok-imagine-video-6s、grok-imagine-video-1.5-6s。上游列表只决定visible/absent/unknown，不创建或升级能力证据；未知可见型号没有自动生成的能力组合。

能力记录绑定provider、精确baseUrl、完整型号、模式、协议、精确参数和evidenceVersion。仅https://newapi.opensosen.com/v1的1.5单图/双图记录为historically_verified，参数限定6秒、1280x720、multipart、有序重复input_reference和1/2个参考文件，证据H01/H02/H03/H06；applicationVerified仍false。其他服务源不继承这项历史证据。flare文生/编辑、两个视频型号的文生、普通型号参考图及其他组合仍为unverified；没有从mock或模型可见性声称真实生成通过。默认模型选择不代表该模式已经可生成。

T04未调用真实供应商模型接口或付费生成，没有在本阶段验收完整生成、下载或设置UI。使用假Key和loopback进行真实传输；实际公共插件主机只通过fetch替身验证，无网络放宽。

## B1 能力使用边界

B1 新创建必须携带 capabilityVersionId，宿主核对其服务源、provider、精确模型、模式、协议和精确参数，不用模型可见性代替能力证据。当前仍只有原 OpenSosen 1.5 单/双参考保留 historically_verified，所有未验证记录不因离线/原生合成测试而升级。缺证据返回 CAPABILITY_UNVERIFIED，保留原产品需求供 T15 验证；不存在自动换型号或改绑新凭据。新接口见 [B1 适配契约](b1-adapters-v1.md)。
## B3 首次引导与设置补充

B3/T10 已接入共享表单，实施/验证记录见 [B3](implementation/B3-T09-T10-四页框架与首次引导.md)，已由主会话审核接受本批T09/T10范围，见[主审记录](implementation/b3-evidence/approval-review.json)。原已保存版本的 HTTP check 保留；新增以下窄 preload/IPC：

| 方法 | 输入与行为 |
| --- | --- |
| validateAndSaveConnection | 原 save 字段 + UUID operationId + 可选 expectedOnboardingRevision；先在宿主用瞬时凭据做相同 GET /models，只读成功后才事务保存密文、连接版本、检查和 defaults 步骤；失败不新增连接或凭据 |
| cancelConnectionValidation | 仅 operationId；作废并中止候选；编辑/取消/新检查/其他配置写入后，旧响应不得晚到保存 |
| completeWorkbenchSetup | connectionId、expectedVersionId、两个完整默认型号、可选 expectedOnboardingRevision；目录复查后事务保存默认型号与 completed/dismissed；旧任务不改绑 |
| checkOutputDirectory | 无输入；宿主复查当前目录可写，返回受控名称和 opaque 引用 |

候选检查没有 HTTP Key 保存/读取入口；复用原 8 秒/1 MiB/5000 条、禁止重定向与固定错误边界。只有主 webContents+主 frame 可调用。无新 Key 时只能在宿主读取同一已保存版本；改地址仍必须新填 Key。检查失败区分 auth_rejected（并保留本次 HTTP401/403 分类）、models_unsupported、models_invalid、offline、unavailable，不将其当成生成可用性。

宿主在写入前核对 operation 身份与 expectedVersionId，且检查通过到同步事务间没有异步间隙；仅 UI 丢弃返回不作为竞态保证。未修改的已保存连接检查不新建版本；该配置检查失败时更新健康状态、保留上次成功/模型缓存。编辑候选失败不污染原连接。型号默认项变更沿用同一地址和凭据的检查记录，但创建新不可变版本；已有任务仍引用旧版本。成功检查的 defaults 步骤、最终完成状态均通过事务保证重启分流正确。

renderer 只在当前表单保存瞬时输入；保存成功清空，离页/取消引导/Esc 不把 Key 写入草稿或浏览器存储。离线/过期缓存与生成能力证据分别显示，未验证模式不因列表可见而启用。

## 设置页默认供应商与模型显示补充（2026-12-30）

1. **`savePurposeDefaults` 显式启用隐藏型号与 CAS 校验**：
   - 窄 IPC `savePurposeDefaults` 在既有字段（`expectedRevision`、`imageConnectionId`、`imageModel`、`videoConnectionId`、`videoModel`、`expectedImageVersionId`、`expectedVideoVersionId`）基础上，新增显式可选白名单字段：`enableHiddenImageModel`、`enableHiddenVideoModel`、`expectedImageDisplayRevision`、`expectedVideoDisplayRevision`。
   - 事务内强制核对每个非空槽位当前连接版本的 `connection_checks.validation_state === 'verified'`；当最近检查为未验证、401（`auth_rejected`）、502（`unavailable`）等非通过态时，拒绝新增或更改默认并返回 `409 CONNECTION_NOT_VERIFIED`，默认修订与模型显示修订均保持不变（仍允许将任一用途显式清空为 `null`，验证恢复 200 后可正常保存）。
   - 同时严格保持凭据有效、模型可见（`visibility === 'visible'`）、类别与提交能力可用、连接版本匹配及默认配置 CAS 修订校验。当所选模型在已保存显示列表（`display.revision > 0`）中当前处于隐藏状态时，仅在同时传入对应 `enableHidden*Model: true` 且 `expected*DisplayRevision === display.revision` 时，在同一事务中原子追加该**单一**型号至对应显示列表并递增显示修订（不回显或取消隐藏其他隐藏型号）；缺显式开关返回 `PURPOSE_DEFAULT_INVALID`，修订不一致返回 `409 MODEL_DISPLAY_CONFLICT`。
   - 旧兼容回退 `purposeDefaults()` 在 `display.revision > 0` 时以已保存 `display.default*Model` 为准，不再因 `display.default*Model === null` 回退到过期的 `connection_preferences.default_*_model`。
2. **`PUT /api/nova/connections/:id/model-display` 显示开关模式与默认型号保护**：
   - 可选布尔字段 `displayOnly?: boolean`：在多供应商设置页中传入 `displayOnly: true` 时，下方模型管理仅维护可见性开关而不强制要求同时指定第二套默认型号（兼容不传 `displayOnly` 的既有独立调用）。
   - 当独立默认供应商已显式保存（`purposeDefaults().explicit === true`）且某型号当前作为默认型号绑定时（含已未列出但仍占用的旧默认），尝试将其从显示列表移除将返回 `409 MODEL_DEFAULT_IN_USE`，界面禁止无效移除并提示先在顶部更换或清空默认；非默认未列出旧项仍可正常移除。

## 8. ToAPIs 按 Key 动态目录与受限只读 MCP 信息（2026-12-30 增量）

1. **按 Key 实时动态目录与历史失效分离**：
   - ToAPIs 连接的当前模型表严格以该 Key 实际返回的全量模型（视频与图片分页拉全并去重）为准；不再将本地静态预设（`TOAPIS_PRESET_MODELS`）、`revision=0` 默认初始化三勾选、历史 `knownModels` 或规则表混入当前列表与统计。
   - 若某 Key 仅返回 `MiniMax-H3-Lite`，列表与统计只含该型号，且图片模型为空时不渲染空白图片面板；历史失效的显式默认或真实用户保存选择（`revision > 0`）单独归入 `历史失效项` 供处理，不污染实时列表。
   - 目录可见与生成能力严格分离：缺少集中协议规则的新发现视频型号及所有 ToAPIs 图片型号以只读方式展示（标注 `暂未适配` / `仅展示`），可查看价格与参数文档，不可勾选生成、不可设为默认。
2. **受限只读 Streamable HTTP MCP 客户端**（`backend/connections/toapis-mcp.js`）：
   - 仅限 ToAPIs 国内预设精确端点 `https://api.toapis.cn/mcp`（不拼 `/v1`），复用宿主凭据与网络策略，协议版本 `2025-06-18`（`initialize` → `notifications/initialized` → `tools/call`），支持 `application/json` 与 `text/event-stream`（SSE），维护 `Mcp-Session-Id`，强制超时、响应体大小上限、分页上限、重复游标拦截与禁止 3xx 重定向（`redirect: 'manual'`）。
   - 工具白名单严格限定 `list_models`、`get_balance`、`get_usage`、`get_model_docs` 四个只读工具；禁止 MCP 写操作、任务内容查询、任意工具/URL 透传或明文凭据外泄（文档与提示文本均经凭据脱敏）。
   - 缓存与并发合并按连接版本与凭据（`settingsKey(version)`）严格隔离；切 Key 或清 Key 后迟到结果丢弃不回写。
   - MCP 返回 401/403 直接判 `AUTH_REJECTED`（不借 HTTP 绕过鉴权）；非鉴权不可用时安全退化到当前连接的 `GET /v1/models?type=video`（及 `/v1/models?type=image`），不拿本地预设冒充授权。辅助信息（余额、消费、文档）失败不冲掉已验证目录与默认配置。
3. **新增受保护本地只读接口**（`backend/connections/http.js`，仅 `GET`）：
   - `GET /api/nova/connections/:id/toapis/account[?refresh=1]`：返回按连接版本隔离的账户/Key 剩余积分（区分 `不限`、`0`、`未知`）、今日消费与次数、错误分类及国内充值参考折算率（`cnyPerCreditRef: 0.035`）。
   - `GET /api/nova/connections/:id/toapis/docs?model=<id>[&refresh=1]`：按需读取并脱敏单个型号的只读参数说明（`model`、`sourceUrl`、`language`、`stale`、`notice`、`markdown`），前端仅作纯文本安全展示，不执行脚本也不作为提交规则。
4. **定点结构化计价**（`backend/connections/toapis-pricing.js`）：
   - 优先使用 MCP `list_models` 返回的结构化 `prices`（`USD`、`per_second`、`output_seconds`），按大整数定点运算精确匹配分辨率、秒数与 `free_input_image_count` / `input_image_unit_price`（如 Lite 480P 4 秒 2 图 = `9.1432` 积分，按 `¥0.035/积分` 国内充值参考折算约 `¥0.32`）。
   - 价格按媒体类型（视频/图片）与分页各自保留币种与报价数组，不跨页覆盖币种、不跨类借价、缺币种不猜 `USD`；清洗前即识别不支持的附加字段（如 `minimum_charge`、`time_ranges`、`input_unit_price`）与非标量条件（对象/数组），同分辨率存在复杂或冲突分支时整项拒算（不跳过冲突组只挑简单组）；`credits_per_usd` 严格读取当前版本已核实账户值（未知时为 `null` 不猜 `200`）。
   - 仅在无任何实时结构化报价项且连接当前已 `verified` 时才使用带快照日期标注的本地参考快照；绝不重算历史任务的 `billing`。
5. **ToAPIs 提交门禁、原始授权类型与凭据/中止防线（2026-12-30 R9 加固）**：
   - 仅 ToAPIs 对新提交强制当前连接版本最近检查为 `verified` 且型号在原始上游授权媒体目录（`authorizedCategories`）与适配能力内；MCP/HTTP 503、502、401 或旧目录状态下阻止新建上传与生成（含 `ensureModels` 与 `tasks/service.js` 首次上传/派发前复核），保留已建任务去重、原 ID 续查与下载。
   - 用户手动分类（`model-settings`）、名称规则或旧勾选不得提升 ToAPIs 授权媒体类型；HTTP 回退按 `type=video`/`type=image` 正确保留仅 `id` 条目与同名双用途，拒绝矛盾 `supported_endpoint_types` 扩权。
   - 凭据回显检测覆盖原文、百分号编码/解码、Base64/Base64URL，并在截断前扫描所有可变元数据（含 `prices.group`、`conditions` 键与嵌套值、`language`、`notice`、`markdown`、`source_url`），命中污染的报价整条拒算且不落盘。
   - 清除凭据、换 Key、改名生成新版本或移除连接时立即中止旧版本在途只读请求链，每次分页、工具续调与 HTTP 降级前复核身份；账户与文档缓存按 `connectionVersionId` 与本地自然日隔离，跨日不沿用昨日消费，`count=null` 显示 `次数未知` 而不伪装 `0 次`；MCP 握手明确校验协商协议版本与 JSON-RPC `2.0` 响应信封。

## 9. ToAPIs 多协议族视频接入（2026-12-30 增量）

1. **集中声明协议族与型号能力**（`backend/connections/toapis-h3-rules.json`、`backend/connections/video-rules.js`、`backend/tasks/toapis-video-adapter.js`）：
   - 规则版本升级为 `toapis-video-20261230-v3`，保留既有不可变历史快照（如 `toapis-h3-20261229-v1`/`v2`）可继续执行、去重与恢复；同一连接下仅已登记协议族且在当前 Key 原始视频目录中返回的型号可勾选、设为默认并提交，未知型号仍动态显示为 `暂未适配` 且禁止提交，不把未知型号套用 H3。
   - **提示词上限集中声明**（依官方文档原文，新意图在上传前拒收、不静默截断，历史冻结快照不受影响）：H3 四款（`MiniMax-H3`/`Lite`/`Highspeed`/`Max`）原始最多 `7000` 个 Unicode 字符；`magi-2` 去首尾空白后 `1–8000` 个 Unicode 字符；`magi-2.5` 去首尾空白后 `1–15000` 个 Unicode 字符；`muse-video-2` 官方未规定明确字符上限（`promptMaxLength: null`，不推测上限）。
   - **H3 协议族（`toapis-video-h3-v1`）**：共用 `image_with_roles`（`first_frame`/`last_frame`/`reference_image`），原三款（`MiniMax-H3`、`MiniMax-H3-Lite`、`MiniMax-H3-Highspeed`）保持原规则与快照；新增 `MiniMax-H3-Max`（5–15 秒、默认 5 秒，`480P`/`768P`/`1080P`、默认 `480P`，不支持 `seed`，文生/多参考支持比例、首帧/首尾帧跟随输入图，单图多参考提示沿用输入图比例，参考图上限 9）。
   - **MAGI 协议族（`toapis-video-magi-v1`）**：顶层扁平 JSON，`video_generation_mode` 为 `text_to_video` / `first_frame_image_to_video` / `reference_to_video`，首帧 `image_urls` 1 张、尾帧 `last_frame_url`、多参考有序 `image_urls`，支持 `seed`（含 `0`），4–30 秒、默认 5 秒；`magi-2` 支持 `540p`/`720p`/`1080p`（首尾帧仅 `1080p`）、全模式 6 比例、多参考上限 10；`magi-2.5` 仅 `1080p`、首帧/首尾帧不支持 `21:9`、官方多参考上限 50（受本机单任务安全上限 32 约束）。
   - **Muse Video 2 协议族（`toapis-video-muse-v1`）**：`muse-video-2`，普通生成省略 `video_mode`（不开放 `edit`/`extend` 与音视频/PDF 输入），4–30 秒、默认 10 秒，仅 `720p`，不支持 `seed`；首帧 `first_frame_image`、尾帧 `last_frame_image`（不支持 `5:4`/`4:5`）、纯图多参考有序 `image_urls`（上限 20）。
2. **每协议/模式参考图限制与价格隔离**：
   - OpenSosen 保持 3–7 张硬限制，H3 协议族保持 1–9 张，不因新协议全局抬高旧通道限制；`magi-2`（10）、`muse-video-2`（20）、`magi-2.5`（受本机 `MAX_REFERENCE_ASSETS=32` 约束）按集中规则逐模型校验；切换型号/模式时保留旧草稿参数与参考图，非法组合显式提示且不自动替换、裁剪或丢图。
   - 新增四款不设静态本地人民币价（`pricing: null`），完全依赖 MCP 实时结构化定价或明确显示 `暂无法估算`，不借用 H3 静态价格。
   - 统一复用 ToAPIs `/v1/videos/generations`、`/v1/uploads/images`、`client_business_id`、逐张上传前授权复核、单次派发、查询、下载与 `billing`。
