'use strict';
const catalog = require('./model-catalog');
const routing = require('./route-policy');
const videoRules = require('./video-rules');
const toapisMcp = require('./toapis-mcp');
const { CNY_PER_CREDIT_REF, DEFAULT_CREDITS_PER_USD } = require('./toapis-pricing');
const { IMAGE_MODEL, PRICING_GROUPS, createImagePricing } = require('./image-pricing');
const imagePolicy = require('../tasks/image-policy');
const credentialInModel=(name,key)=>Boolean(key&&(containsCredential(name,key)||name.includes(Buffer.from(key).toString('base64'))||name.includes(Buffer.from(key).toString('base64url'))));
const { createHash, randomUUID } = require('node:crypto');
const { UUID } = require('../storage/store');
const { containsCredential } = require('./redaction');
const { OPENSOSEN_URL, TOAPIS_URL, PRESET_MODELS, TOAPIS_PRESET_MODELS, normalizeBaseUrl, seedCapabilities, seedVideoCapabilities, listCapabilities } = require('./capabilities');
const publicError = (code, message, statusCode = 400) => Object.assign(new Error(message), { code, statusCode, connectionError: true });
function exact(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key)))
        throw publicError('CONNECTION_INPUT_INVALID', '连接参数无效。');
}
function id(value) {
    if (typeof value !== 'string' || !UUID.test(value))
        throw publicError('CONNECTION_ID_INVALID', '连接标识无效。');
    return value;
}
function model(value, fallback, allowEmpty = false) {
    if (value === undefined)
        return fallback;
    if (allowEmpty && (value === '' || value === null))
        return '';
    if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value))
        throw publicError('CONNECTION_MODEL_INVALID', '模型名称无效，请保留完整型号。');
    return value;
}
function createConnectionService({ db, vault, fetchImpl = (...args) => fetch(...args), clock = () => Date.now(), checkTimeoutMs = 8000, cacheTtlMs = 600000, failureBackoffMs = 30000 }) {
    // Existing saved connections receive additive evidence versions at startup, without saving credentials or rebinding tasks.
    db.transaction(() => { for (const scope of db.prepare('SELECT DISTINCT provider,base_url FROM connection_versions').all()) seedCapabilities(db, scope.provider, scope.base_url); })();
    const inFlight = new Map(), rejectionRefresh = new Map();
    const toapisAccountCache = new Map(), toapisAccountInFlight = new Map();
    const toapisDocsCache = new Map(), toapisDocsInFlight = new Map();
    const activeOps = new Map(); // connectionId -> Set<{ versionId, controller }>
    const accountCacheTtlMs = 60000, docsCacheTtlMs = 600000;
    const loadImagePricing = createImagePricing({ fetchImpl, timeoutMs: checkTimeoutMs });
    function abortConnectionOps(connectionId) {
        const set = activeOps.get(connectionId);
        if (!set) return;
        for (const entry of set) {
            try { entry.controller.abort(); } catch { /* ignore */ }
        }
        activeOps.delete(connectionId);
    }
    function beginVersionOp(connectionId, versionId, externalSignal) {
        const controller = new AbortController();
        const onExternalAbort = () => controller.abort();
        if (externalSignal) {
            if (externalSignal.aborted) controller.abort();
            else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
        const entry = { versionId, controller };
        if (!activeOps.has(connectionId)) activeOps.set(connectionId, new Set());
        activeOps.get(connectionId).add(entry);
        const verifyActive = () => {
            if (controller.signal.aborted) return false;
            const row = connectionRow(connectionId);
            if (!row || row.current_version_id !== versionId) return false;
            const ver = versionRow(versionId);
            return Boolean(ver && vault.state(ver.credential_ref) === 'ready');
        };
        const release = () => {
            if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
            const set = activeOps.get(connectionId);
            if (set) {
                set.delete(entry);
                if (!set.size) activeOps.delete(connectionId);
            }
        };
        return { signal: controller.signal, verifyActive, release };
    }
    let candidate = null;
    function invalidateCandidate() { if (candidate) { candidate.controller.abort(); candidate = null; } }
    const versionRow = versionId => db.prepare(`SELECT v.*,p.protocol,p.default_image_model,p.default_video_model FROM connection_versions v JOIN connection_preferences p ON p.connection_version_id=v.id WHERE v.id=?`).get(id(versionId));
    const hasRemovalsTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='connection_removals'").get());
    const hasPurposeTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='connection_purpose_defaults'").get());
    const hasDownloadAttempts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_download_attempts'").get());
    const connectionRow = connectionId => db.prepare(hasRemovalsTable ? 'SELECT c.* FROM connections c WHERE c.id=? AND NOT EXISTS (SELECT 1 FROM connection_removals r WHERE r.connection_id=c.id)' : 'SELECT * FROM connections WHERE id=?').get(id(connectionId));
    const getVersion = versionId => {
        const row = versionRow(versionId);
        if (!row)
            throw publicError('CONNECTION_VERSION_NOT_FOUND', '找不到连接版本。', 404);
        return row;
    };
    const active = connectionId => {
        const row = connectionRow(connectionId);
        if (!row)
            throw publicError('CONNECTION_NOT_FOUND', '找不到连接。', 404);
        return row;
    };
    function getTransportRoute(versionId) {
        const version=getVersion(versionId);
        if(!routing.isBuiltin({provider:version.provider,baseUrl:version.base_url}))return null;
        const initialized=db.prepare("INSERT OR IGNORE INTO connection_routes VALUES(?,'cn',1)").run(version.connection_id).changes;
        if(initialized)db.prepare('DELETE FROM connection_checks WHERE connection_version_id IN (SELECT id FROM connection_versions WHERE connection_id=?)').run(version.connection_id);
        const row=db.prepare('SELECT route,revision FROM connection_routes WHERE connection_id=?').get(version.connection_id);
        return routing.snapshot(row);
    }
    const routeKey=value=>value?value.route+':'+value.revision:'custom';
    const sameRoute=(a,b)=>routeKey(a)===routeKey(b);
    const routeFields=versionId=>{const value=getTransportRoute(versionId);return {routeSupported:Boolean(value),route:value?.route||null,routeRevision:value?.revision||null};};
    const currentId = () => {
        const row = db.prepare('SELECT connection_id FROM connection_defaults WHERE singleton=1').get();
        if (!row?.connection_id) return undefined;
        return connectionRow(row.connection_id) ? row.connection_id : undefined;
    };
    function activeTaskCountFor(connectionId) {
        const hasOutcome = Boolean(db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name='local_outcome'").get());
        if (!hasOutcome) return 0;
        const sql = hasDownloadAttempts
            ? `SELECT count(*) AS n FROM tasks t JOIN connection_versions v ON v.id=t.connection_version_id WHERE v.connection_id=? AND ((t.local_outcome IS NULL AND t.status IN ('local_queued','submitting','submission_unknown','remote_queued','generating','polling_paused','remote_completed','downloading')) OR EXISTS(SELECT 1 FROM task_download_attempts d WHERE d.task_id=t.id AND d.outcome IS NULL))`
            : `SELECT count(*) AS n FROM tasks t JOIN connection_versions v ON v.id=t.connection_version_id WHERE v.connection_id=? AND t.local_outcome IS NULL AND t.status IN ('local_queued','submitting','submission_unknown','remote_queued','generating','polling_paused','remote_completed','downloading')`;
        return db.prepare(sql).get(connectionId)?.n || 0;
    }
    function historicalTaskCountFor(connectionId) {
        return db.prepare('SELECT count(*) AS n FROM tasks t JOIN connection_versions v ON v.id=t.connection_version_id WHERE v.connection_id=?').get(connectionId)?.n || 0;
    }
    function purposeDefaults() {
        const emptySlot = { connectionId: null, connectionVersionId: null, model: null };
        if (hasPurposeTable) {
            const row = db.prepare('SELECT * FROM connection_purpose_defaults WHERE singleton=1').get();
            if (row) {
                const slot = (connId, modelName) => {
                    if (!connId) return { ...emptySlot };
                    const conn = connectionRow(connId);
                    if (!conn) return { ...emptySlot };
                    return { connectionId: conn.id, connectionVersionId: conn.current_version_id, model: modelName || null };
                };
                return {
                    revision: row.revision,
                    explicit: true,
                    image: slot(row.image_connection_id, row.image_model),
                    video: slot(row.video_connection_id, row.video_model),
                    updatedAt: row.updated_at,
                };
            }
        }
        const legacyId = currentId();
        if (!legacyId) {
            return { revision: 0, explicit: false, image: { ...emptySlot }, video: { ...emptySlot }, updatedAt: null };
        }
        const legacy = connectionRow(legacyId);
        if (!legacy) {
            return { revision: 0, explicit: false, image: { ...emptySlot }, video: { ...emptySlot }, updatedAt: null };
        }
        const version = getVersion(legacy.current_version_id);
        const display = displaySettings(version);
        const imageSupported = version.provider !== 'toapis';
        const legacyImageModel = display.revision > 0 ? (display.defaultImageModel || null) : (display.defaultImageModel || version.default_image_model || null);
        const legacyVideoModel = display.revision > 0 ? (display.defaultVideoModel || null) : (display.defaultVideoModel || version.default_video_model || null);
        const imageSlot = imageSupported
            ? { connectionId: legacy.id, connectionVersionId: version.id, model: legacyImageModel }
            : { ...emptySlot };
        const videoSlot = { connectionId: legacy.id, connectionVersionId: version.id, model: legacyVideoModel };
        return { revision: 0, explicit: false, image: imageSlot, video: videoSlot, updatedAt: null };
    }
    function summary(connectionId) {
        const connection = active(connectionId), version = getVersion(connection.current_version_id), route=routeFields(version.id);
        const check = db.prepare('SELECT * FROM connection_checks WHERE connection_version_id=?').get(version.id);
        const credentialState = vault.state(version.credential_ref);
        const defaults = purposeDefaults();
        return { ...route, connectionId: connection.id, connectionVersionId: version.id, displayName: connection.display_name, baseUrl: version.base_url, provider: version.provider, protocol: version.protocol,
            hasCredential: credentialState !== 'missing', credentialState, validationState: check?.validation_state || 'unverified', lastCheckedAt: check?.last_checked_at || null, lastSuccessAt: check?.last_success_at || null, modelsFetchedAt: check?.models_fetched_at || null, errorCode: check?.error_code || null,
            defaultImageModel: version.default_image_model, defaultVideoModel: version.default_video_model, isDefault: currentId() === connectionId,
            isImageDefault: defaults.image.connectionId === connectionId, isVideoDefault: defaults.video.connectionId === connectionId,
            supportsImage: version.provider !== 'toapis', supportsVideo: true,
            activeTaskCount: activeTaskCountFor(connectionId), historicalTaskCount: historicalTaskCountFor(connectionId) };
    }
    function connectionForPurpose(kind) {
        if (!['image', 'video'].includes(kind)) throw publicError('CONNECTION_INPUT_INVALID', '用途无效。');
        const slot = purposeDefaults()[kind];
        return slot.connectionId ? summary(slot.connectionId) : null;
    }
    async function pricing(connectionId, { force = false, model: requestedModel = IMAGE_MODEL } = {}) {
        const connection = active(connectionId), versionId = connection.current_version_id, version = getVersion(versionId);
        const name = model(requestedModel), display = displaySettings(version), selected = getTransportRoute(versionId);
        const scope = { provider: version.provider, baseUrl: version.base_url, protocol: version.protocol };
        const supported = selected && imagePolicy.imageRule(name, scope);
        const value = supported ? await loadImagePricing(selected.route, { scope: versionId + ':' + routeKey(selected), force, model: name, group: display.pricingGroup }) : { model: name, group: display.pricingGroup, estimate: null, reason: 'PRICING_UNSUPPORTED', cached: false };
        const stale = active(connectionId).current_version_id !== versionId || !sameRoute(selected, getTransportRoute(versionId)) || displaySettings(version).revision !== display.revision;
        return { connectionVersionId: versionId, route: selected?.route || null, routeRevision: selected?.revision || null, displayRevision: display.revision, ...value, stale, ...(stale ? { estimate: null } : {}) };
    }
    function prepare(input) {
        exact(input, ['connectionId', 'expectedVersionId', 'displayName', 'baseUrl', 'provider', 'apiKey', 'defaultImageModel', 'defaultVideoModel', 'route', 'expectedRouteRevision']);
        const connectionId = input.connectionId ? id(input.connectionId) : randomUUID();
        const previous = input.connectionId ? active(connectionId) : null;
        if (previous && input.expectedVersionId !== previous.current_version_id)
            throw publicError('CONNECTION_VERSION_CONFLICT', '连接已更新，请重新读取后保存。', 409);
        if (!previous && input.expectedVersionId !== undefined)
            throw publicError('CONNECTION_INPUT_INVALID', '新连接不能指定旧版本。');
        const old = previous ? getVersion(previous.current_version_id) : null;
        const requestedProvider = input.provider;
        const fallbackBaseUrl = old?.base_url || (requestedProvider === 'toapis' ? TOAPIS_URL : OPENSOSEN_URL);
        const baseUrl = normalizeBaseUrl(input.baseUrl === undefined ? fallbackBaseUrl : input.baseUrl);
        const provider = requestedProvider === undefined ? (old?.provider || (baseUrl === TOAPIS_URL ? 'toapis' : Object.values(routing.BASES).includes(baseUrl) ? 'opensosen' : 'openai-compatible')) : requestedProvider;
        if (!['opensosen', 'toapis', 'openai-compatible'].includes(provider))
            throw publicError('CONNECTION_PROVIDER_INVALID', '服务预设无效。');
        if (provider === 'toapis' && baseUrl !== TOAPIS_URL)
            throw publicError('CONNECTION_URL_INVALID', 'ToAPIs 国内预设仅支持精确地址 https://api.toapis.cn/v1。');
        const displayName = input.displayName === undefined ? (previous?.display_name || (provider === 'toapis' ? 'ToAPIs' : 'OpenSosen')) : input.displayName;
        if (typeof displayName !== 'string' || !displayName.trim() || displayName.length > 100 || /\p{Cc}/u.test(displayName))
            throw publicError('CONNECTION_INPUT_INVALID', '连接名称无效。');
        if (old && (old.base_url !== baseUrl || old.provider !== provider) && input.apiKey === undefined && old.credential_ref)
            throw publicError('CREDENTIAL_REQUIRED', '修改服务地址或供应商时请重新输入凭据，避免向其他服务发送旧凭据。', 409);
        const isToapis = provider === 'toapis';
        const image = model(input.defaultImageModel, isToapis ? '' : (old?.default_image_model || PRESET_MODELS[0]), isToapis);
        const video = model(input.defaultVideoModel, isToapis ? (old?.provider === 'toapis' ? (old.default_video_model || '') : '') : (old?.default_video_model || PRESET_MODELS[2]), isToapis);
        if (input.apiKey && [displayName, baseUrl, image, video].filter(Boolean).some(value => containsCredential(value,input.apiKey)))
            throw publicError('CONNECTION_INPUT_INVALID', '凭据不能出现在连接名称、地址或模型中。');
        const supported=routing.isBuiltin({provider,baseUrl}), currentRoute=old?getTransportRoute(old.id):null;
        const storedRoute=currentRoute||(old?db.prepare('SELECT route,revision FROM connection_routes WHERE connection_id=?').get(connectionId):null);
        if(input.route!==undefined&&(!supported||!Object.hasOwn(routing.BASES,input.route)))throw publicError('TRANSPORT_ROUTE_INVALID','访问线路无效。');
        if(input.expectedRouteRevision!==undefined&&(!Number.isSafeInteger(input.expectedRouteRevision)||input.expectedRouteRevision<1))throw publicError('TRANSPORT_ROUTE_INVALID','线路版本无效。');
        if(previous&&input.route!==undefined&&input.expectedRouteRevision!==(storedRoute?.revision||1))throw publicError('CONNECTION_ROUTE_CONFLICT','访问线路已更新，请重新读取后保存。',409);
        const transportRoute=supported?{route:input.route??storedRoute?.route??'cn',revision:storedRoute?.revision||1}:null;
        return { connectionId, previous, old, baseUrl, provider, displayName, image, video, transportRoute, currentRoute, storedRoute };
    }
    function save(input) { invalidateCandidate(); return persist(input); }
    function persist(input) {
        const { connectionId, previous, old, baseUrl, provider, displayName, image, video, transportRoute, storedRoute } = prepare(input);
        return db.transaction(() => {
            const now = new Date(clock()).toISOString();
            const unchanged=old&&input.apiKey===undefined&&old.base_url===baseUrl&&old.provider===provider&&previous.display_name===displayName&&old.default_image_model===image&&old.default_video_model===video;
            const versionId = unchanged?old.id:randomUUID();
            const credentialRef = input.apiKey === undefined ? (old?.credential_ref || null) : vault.store(input.apiKey);
            if (!previous)
                db.prepare('INSERT INTO connections(id,display_name,created_at,updated_at) VALUES(?,?,?,?)').run(connectionId, displayName, now, now);
            if(!unchanged){
                if (previous) abortConnectionOps(connectionId);
                db.prepare('INSERT INTO connection_versions(id,connection_id,base_url,provider,credential_ref,created_at) VALUES(?,?,?,?,?,?)').run(versionId, connectionId, baseUrl, provider, credentialRef, now);
            db.prepare('INSERT INTO connection_preferences VALUES(?,?,?,?)').run(versionId, 'openai', image, video);}
            db.prepare('UPDATE connections SET display_name=?,current_version_id=?,updated_at=? WHERE id=?').run(displayName, versionId, now, connectionId);
            if (!currentId() && !(hasPurposeTable && db.prepare('SELECT 1 FROM connection_purpose_defaults WHERE singleton=1').get()))
                db.prepare('INSERT INTO connection_defaults VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET connection_id=excluded.connection_id').run(connectionId);
            if(transportRoute){
                const changed=storedRoute&&storedRoute.route!==transportRoute.route;
                db.prepare('INSERT INTO connection_routes VALUES(?,?,?) ON CONFLICT(connection_id) DO UPDATE SET route=excluded.route,revision=excluded.revision').run(connectionId,transportRoute.route,transportRoute.revision+(changed?1:0));
                if(changed){db.prepare('DELETE FROM connection_checks WHERE connection_version_id IN (SELECT id FROM connection_versions WHERE connection_id=?)').run(connectionId);diagnostic('route_changed','saved',{operation:'settings',route:transportRoute.route,routeRevision:transportRoute.revision+1,previousRoute:storedRoute.route,previousRouteRevision:storedRoute.revision});}
            }
            seedCapabilities(db, provider, baseUrl);
            return summary(connectionId);
        })();
    }
    function clear(input) {
        invalidateCandidate();
        exact(input, ['connectionId', 'expectedVersionId']);
        const connection = active(input.connectionId);
        if (input.expectedVersionId !== connection.current_version_id)
            throw publicError('CONNECTION_VERSION_CONFLICT', '连接已更新，请重新读取后清除。', 409);
        return db.transaction(() => {
            const old = getVersion(connection.current_version_id), versionId = randomUUID(), now = new Date(clock()).toISOString();
            abortConnectionOps(connection.id);
            clearToapisMemoryFor(old);
            vault.revokeConnection(connection.id);
            db.prepare('INSERT INTO connection_versions(id,connection_id,base_url,provider,credential_ref,created_at) VALUES(?,?,?,?,NULL,?)').run(versionId, connection.id, old.base_url, old.provider, now);
            db.prepare('INSERT INTO connection_preferences VALUES(?,?,?,?)').run(versionId, old.protocol, old.default_image_model, old.default_video_model);
            db.prepare('UPDATE connections SET current_version_id=?,updated_at=? WHERE id=?').run(versionId, now, connection.id);
            return summary(connection.id);
        })();
    }
    function select(input) {
        invalidateCandidate();
        exact(input, ['connectionId', 'expectedVersionId']);
        const connection = active(input.connectionId);
        if (input.expectedVersionId !== connection.current_version_id)
            throw publicError('CONNECTION_VERSION_CONFLICT', '连接已更新，请重新读取。', 409);
        db.prepare('INSERT INTO connection_defaults VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET connection_id=excluded.connection_id').run(connection.id);
        return summary(connection.id);
    }
    function savePurposeDefaults(input) {
        invalidateCandidate();
        exact(input, [
            'expectedRevision',
            'imageConnectionId',
            'imageModel',
            'videoConnectionId',
            'videoModel',
            'expectedImageVersionId',
            'expectedVideoVersionId',
            'enableHiddenImageModel',
            'enableHiddenVideoModel',
            'expectedImageDisplayRevision',
            'expectedVideoDisplayRevision',
        ]);
        if (!hasPurposeTable)
            throw publicError('STORAGE_MIGRATION_REQUIRED', '数据库尚未升级到支持独立默认供应商的版本。', 500);
        return db.transaction(() => {
            const current = purposeDefaults();
            if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== current.revision)
                throw publicError('PURPOSE_DEFAULTS_CONFLICT', '默认供应商设置已在其他操作中更新，请重新读取后保存。', 409);
            const resolved = {};
            for (const kind of ['image', 'video']) {
                const connField = kind + 'ConnectionId', modelField = kind + 'Model';
                const verField = kind === 'image' ? 'expectedImageVersionId' : 'expectedVideoVersionId';
                const enableHiddenField = kind === 'image' ? 'enableHiddenImageModel' : 'enableHiddenVideoModel';
                const expectedDisplayRevField = kind === 'image' ? 'expectedImageDisplayRevision' : 'expectedVideoDisplayRevision';
                const connId = input[connField], modelName = input[modelField], expectedVer = input[verField];
                const enableHidden = input[enableHiddenField], expectedDisplayRev = input[expectedDisplayRevField];
                if (enableHidden !== undefined && typeof enableHidden !== 'boolean')
                    throw publicError('CONNECTION_INPUT_INVALID', '隐藏型号启用参数无效。');
                if (expectedDisplayRev !== undefined && (!Number.isSafeInteger(expectedDisplayRev) || expectedDisplayRev < 0))
                    throw publicError('CONNECTION_INPUT_INVALID', '模型显示修订号无效。');
                if (connId === null) {
                    if (modelName !== null || enableHidden === true)
                        throw publicError('PURPOSE_DEFAULT_INVALID', '未选择连接时默认型号必须为空。');
                    resolved[kind] = { connectionId: null, model: null, version: null, enableHidden: false };
                    continue;
                }
                const checkedId = id(connId);
                const conn = active(checkedId);
                const version = getVersion(conn.current_version_id);
                if (expectedVer !== undefined && expectedVer !== version.id)
                    throw publicError('CONNECTION_VERSION_CONFLICT', '所选连接已更新，请重新读取后保存。', 409);
                if (vault.state(version.credential_ref) !== 'ready')
                    throw publicError('CREDENTIAL_REQUIRED', '所选连接尚未配置可用凭据，请先保存并检测连接。', 409);
                const check = db.prepare('SELECT validation_state FROM connection_checks WHERE connection_version_id=?').get(version.id);
                if (check?.validation_state !== 'verified') {
                    throw publicError(
                        'CONNECTION_NOT_VERIFIED',
                        check?.validation_state === 'auth_rejected'
                            ? '所选连接凭据验证失败（已拒绝），请更新并重新检测连接后再保存默认。'
                            : '所选连接当前未通过验证，请先检测连接成功后再保存默认。',
                        409,
                    );
                }
                if (kind === 'image' && version.provider === 'toapis')
                    throw publicError('PURPOSE_DEFAULT_INVALID', 'ToAPIs 首期仅支持视频生成，暂不支持作为默认图片连接。');
                if (typeof modelName !== 'string' || !catalog.ID.test(modelName))
                    throw publicError('PURPOSE_DEFAULT_INVALID', '请为所选连接指定有效的默认型号。');
                const cat = models(checkedId);
                const display = displaySettings(version);
                if (expectedDisplayRev !== undefined && expectedDisplayRev !== display.revision)
                    throw publicError('MODEL_DISPLAY_CONFLICT', '所选连接的模型显示配置已更新，请重新读取后保存。', 409);
                const entry = cat.models.find(item => item.model === modelName);
                if (!entry || !entry.categories.includes(kind) || (version.provider === 'toapis' && !entry.authorizedCategories?.includes(kind)) || !entry.submissionEnabledByKind[kind])
                    throw publicError('PURPOSE_DEFAULT_INVALID', '所选默认型号不支持当前用途或尚未接入生成。');
                if (entry.visibility !== 'visible')
                    throw publicError('PURPOSE_DEFAULT_INVALID', '请先检测连接并选择当前连接可见且已接入的型号。');
                const hiddenInDisplay = display.revision > 0 && !display[kind + 'Models'].includes(modelName);
                if (hiddenInDisplay) {
                    if (enableHidden !== true)
                        throw publicError('PURPOSE_DEFAULT_INVALID', '默认型号当前处于隐藏状态，需明确启用显示后再保存。');
                    if (expectedDisplayRev !== display.revision)
                        throw publicError('MODEL_DISPLAY_CONFLICT', '启用已隐藏型号时须核对当前模型显示版本，请重新读取后保存。', 409);
                }
                resolved[kind] = { connectionId: checkedId, model: modelName, version, enableHidden: hiddenInDisplay && enableHidden === true };
            }
            const now = new Date(clock()).toISOString();
            const nextRevision = current.revision + 1;
            db.prepare(`INSERT INTO connection_purpose_defaults(singleton,image_connection_id,image_model,video_connection_id,video_model,revision,updated_at) VALUES(1,?,?,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET image_connection_id=excluded.image_connection_id,image_model=excluded.image_model,video_connection_id=excluded.video_connection_id,video_model=excluded.video_model,revision=excluded.revision,updated_at=excluded.updated_at`)
                .run(resolved.image.connectionId, resolved.image.model, resolved.video.connectionId, resolved.video.model, nextRevision, now);
            for (const kind of ['image', 'video']) {
                const slot = resolved[kind];
                if (!slot.connectionId || !slot.version) continue;
                const display = displaySettings(slot.version);
                const listKey = kind + 'Models', defaultKey = kind === 'image' ? 'defaultImageModel' : 'defaultVideoModel';
                // Only add the explicitly selected model; never unhide other hidden models.
                const nextList = display[listKey].includes(slot.model) ? display[listKey] : [...display[listKey], slot.model];
                if (display[defaultKey] !== slot.model || nextList.length !== display[listKey].length) {
                    const value = { imageModels: display.imageModels, videoModels: display.videoModels, defaultImageModel: display.defaultImageModel, defaultVideoModel: display.defaultVideoModel, pricingGroup: display.pricingGroup };
                    value[listKey] = nextList;
                    value[defaultKey] = slot.model;
                    writeSetting(settingsKey(slot.version) + ':display', value);
                }
            }
            const fallbackDefault = resolved.image.connectionId || resolved.video.connectionId;
            if (fallbackDefault)
                db.prepare('INSERT INTO connection_defaults VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET connection_id=excluded.connection_id').run(fallbackDefault);
            else
                db.prepare('DELETE FROM connection_defaults WHERE singleton=1').run();
            diagnostic('settings', 'saved', { operation: 'purpose_defaults' });
            return { purposeDefaults: purposeDefaults(), connections: list() };
        }).immediate();
    }
    function remove(input) {
        invalidateCandidate();
        exact(input, ['connectionId', 'expectedVersionId', 'allowActiveTasks']);
        if (!hasRemovalsTable)
            throw publicError('STORAGE_MIGRATION_REQUIRED', '数据库尚未升级，无法移除连接。', 500);
        if (input.allowActiveTasks !== undefined && typeof input.allowActiveTasks !== 'boolean')
            throw publicError('CONNECTION_INPUT_INVALID', '移除参数无效。');
        return db.transaction(() => {
            const connection = active(input.connectionId);
            if (input.expectedVersionId !== connection.current_version_id)
                throw publicError('CONNECTION_VERSION_CONFLICT', '连接已更新，请重新读取后再移除。', 409);
            const activeTasks = activeTaskCountFor(connection.id);
            if (activeTasks > 0 && input.allowActiveTasks !== true)
                throw Object.assign(publicError('CONNECTION_HAS_ACTIVE_TASKS', '该连接仍有进行中的任务，请先确认影响后再移除；历史任务与作品将保留。', 409), { activeTaskCount: activeTasks });
            const now = new Date(clock()).toISOString();
            abortConnectionOps(connection.id);
            clearToapisMemoryFor(getVersion(connection.current_version_id));
            const current = purposeDefaults();
            const affectsImage = current.image.connectionId === connection.id;
            const affectsVideo = current.video.connectionId === connection.id;
            if (hasRemovalsTable) {
                db.prepare('INSERT OR REPLACE INTO connection_removals(connection_id,removed_at) VALUES(?,?)').run(connection.id, now);
                db.prepare('UPDATE connections SET updated_at=? WHERE id=?').run(now, connection.id);
            }
            if (hasPurposeTable && (affectsImage || affectsVideo || current.explicit)) {
                const nextImageConn = affectsImage ? null : current.image.connectionId;
                const nextImageModel = affectsImage ? null : current.image.model;
                const nextVideoConn = affectsVideo ? null : current.video.connectionId;
                const nextVideoModel = affectsVideo ? null : current.video.model;
                const nextRevision = current.revision + (affectsImage || affectsVideo ? 1 : 0);
                db.prepare(`INSERT INTO connection_purpose_defaults(singleton,image_connection_id,image_model,video_connection_id,video_model,revision,updated_at) VALUES(1,?,?,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET image_connection_id=excluded.image_connection_id,image_model=excluded.image_model,video_connection_id=excluded.video_connection_id,video_model=excluded.video_model,revision=excluded.revision,updated_at=excluded.updated_at`)
                    .run(nextImageConn, nextImageModel, nextVideoConn, nextVideoModel, Math.max(1, nextRevision), now);
            }
            const legacy = db.prepare('SELECT connection_id FROM connection_defaults WHERE singleton=1').get();
            if (legacy?.connection_id === connection.id) {
                const nextCurrent = purposeDefaults();
                const replacement = nextCurrent.image.connectionId || nextCurrent.video.connectionId;
                if (replacement) db.prepare('UPDATE connection_defaults SET connection_id=? WHERE singleton=1').run(replacement);
                else db.prepare('DELETE FROM connection_defaults WHERE singleton=1').run();
            }
            diagnostic('settings', 'saved', { operation: 'connection_removed' });
            return { removed: true, connectionId: connection.id, purposeDefaults: purposeDefaults(), connections: list() };
        }).immediate();
    }
    function getAuth(versionId) {
        const version = getVersion(versionId);
        return { connectionVersionId: version.id, baseUrl: version.base_url, provider: version.provider, protocol: version.protocol, apiKey: vault.read(version.credential_ref) };
    }
    function settingsKey(version) {
        return 'model-settings:' + createHash('sha256').update(JSON.stringify([version.connection_id,version.provider,version.base_url,version.credential_ref])).digest('hex');
    }
    function versionCacheKey(version) {
        return version.id + ':' + settingsKey(version);
    }
    function clearToapisMemoryFor(version) {
        if (!version) return;
        const suffix = ':' + settingsKey(version);
        const exactPrefix = versionCacheKey(version);
        for (const key of [...toapisAccountCache.keys()]) {
            if (key === exactPrefix || key.endsWith(suffix)) toapisAccountCache.delete(key);
        }
        for (const key of [...toapisDocsCache.keys()]) {
            if (key.startsWith(exactPrefix + ':') || key.includes(suffix + ':')) toapisDocsCache.delete(key);
        }
    }
    function readToapisCatalogMeta(version) {
        if (version.provider !== 'toapis') return null;
        const metaKey = settingsKey(version) + ':toapis-catalog';
        const row = db.prepare('SELECT value_json FROM app_settings WHERE key=?').get(metaKey);
        if (!row) return null;
        try {
            const parsed = JSON.parse(row.value_json);
            if (!parsed || typeof parsed !== 'object') return null;
            // Drop/re-sanitize legacy unversioned derived dev catalog cache (schemaVersion !== 2) so stale credential echoes or unversioned prices can never leak!
            if (parsed.schemaVersion !== 2) {
                const cleanModels = {};
                if (parsed.models && typeof parsed.models === 'object') {
                    for (const [mId, mVal] of Object.entries(parsed.models)) {
                        if (!catalog.ID.test(mId)) continue;
                        const types = Array.isArray(mVal?.types) ? mVal.types.filter(t => t === 'image' || t === 'video') : [];
                        cleanModels[mId] = { types, docsAvailable: mVal?.docsAvailable === true, pricingByType: {} };
                    }
                }
                const sanitized = {
                    schemaVersion: 2,
                    source: parsed.source === 'mcp' || parsed.source === 'http_fallback' ? parsed.source : 'http_fallback',
                    mcpError: null,
                    fetchedAt: typeof parsed.fetchedAt === 'string' ? parsed.fetchedAt : null,
                    models: cleanModels,
                };
                try { writeSetting(metaKey, sanitized); } catch { /* ignore read-only db */ }
                return sanitized;
            }
            return parsed;
        } catch { return null; }
    }
    function writeToapisCatalogMeta(version, meta) {
        if (version.provider !== 'toapis' || !meta) return;
        writeSetting(settingsKey(version) + ':toapis-catalog', { ...meta, schemaVersion: 2 });
    }
    function preferences(version) { const row=db.prepare('SELECT value_json FROM app_settings WHERE key=?').get(settingsKey(version)); return row?JSON.parse(row.value_json):{}; }
    function knownModels(version) { const row=db.prepare('SELECT value_json FROM app_settings WHERE key=?').get(settingsKey(version)+':known'); return row?catalog.entries(JSON.parse(row.value_json)):[]; }
    function rememberModels(version, entries) { const known=new Map([...knownModels(version),...entries].map(item=>[item.model,item])); writeSetting(settingsKey(version)+':known',[...known.values()].slice(-5000)); }
    function writeSetting(key,value) { db.prepare('INSERT INTO app_settings VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=app_settings.revision+1,updated_at=excluded.updated_at').run(key,JSON.stringify(value),new Date(clock()).toISOString()); }
    function presetModelsFor(version) {
        return version.provider === 'toapis' ? TOAPIS_PRESET_MODELS : PRESET_MODELS;
    }
    function submissionEnabled(version, name, kind) {
        const scope = { provider: version.provider, baseUrl: version.base_url, protocol: version.protocol };
        return (kind === 'image' ? imagePolicy.imageRule(name, scope) : catalog.videoRule(name, scope))?.submissionEnabled === true;
    }
    function configuredModels(version, kind) {
        if (version.provider === 'toapis') {
            if (kind === 'image') return [];
            return Object.keys(catalog.TOAPIS_RULES.models).filter(name => submissionEnabled(version, name, 'video'));
        }
        const candidates = kind === 'image' ? Object.keys(imagePolicy.POLICY.models) : Object.keys(catalog.RULES.models);
        return candidates.filter(name => submissionEnabled(version, name, kind));
    }
    function rawAuthorizedCategoriesFor(version, modelId, visibleItem, toapisMeta) {
        if (!visibleItem) return [];
        if (version.provider === 'toapis' && toapisMeta?.models?.[modelId] && Array.isArray(toapisMeta.models[modelId].types)) {
            return [...new Set(toapisMeta.models[modelId].types.filter(t => t === 'image' || t === 'video'))];
        }
        const types = visibleItem.endpointTypes || [];
        const cats = [];
        if (types.some(t => ['image-generation', 'image-editor'].includes(t))) cats.push('image');
        if (types.some(t => ['video-generation', 'video', 'openai-video'].includes(t))) cats.push('video');
        return cats;
    }
    function displaySettings(version) {
        const key = settingsKey(version) + ':display';
        let row = db.prepare('SELECT value_json,revision FROM app_settings WHERE key=?').get(key);
        if (version.provider === 'toapis') {
            const check = db.prepare('SELECT models_fetched_at,models_json FROM connection_checks WHERE connection_version_id=?').get(version.id);
            const visibleEntries = check?.models_fetched_at ? catalog.entries(JSON.parse(check.models_json)) : null;
            const toapisMeta = readToapisCatalogMeta(version);
            const visibleMap = visibleEntries ? new Map(visibleEntries.map(item => [item.model, item])) : null;
            const authorizedVideoIds = visibleEntries
                ? visibleEntries
                    .filter(item => rawAuthorizedCategoriesFor(version, item.model, item, toapisMeta).includes('video') && submissionEnabled(version, item.model, 'video'))
                    .map(item => item.model)
                : null;
            if (!row) {
                if (!authorizedVideoIds) {
                    return { revision: 0, imageModels: [], videoModels: [], defaultImageModel: null, defaultVideoModel: null, pricingGroup: null };
                }
                const value = {
                    imageModels: [],
                    videoModels: authorizedVideoIds,
                    defaultImageModel: null,
                    defaultVideoModel: null,
                    pricingGroup: null,
                };
                db.prepare('INSERT OR IGNORE INTO app_settings VALUES(?,?,0,?)').run(key, JSON.stringify(value), new Date(clock()).toISOString());
                row = db.prepare('SELECT value_json,revision FROM app_settings WHERE key=?').get(key);
            }
            const value = JSON.parse(row.value_json);
            if (row.revision === 0 && visibleMap) {
                const authSet = new Set(authorizedVideoIds || []);
                const filteredVideo = (value.videoModels || []).filter(name => authSet.has(name));
                return { revision: 0, imageModels: [], videoModels: filteredVideo, defaultImageModel: null, defaultVideoModel: null, pricingGroup: null };
            }
            return { revision: row.revision, imageModels: value.imageModels || [], videoModels: value.videoModels || [], defaultImageModel: value.defaultImageModel ?? null,
                defaultVideoModel: value.defaultVideoModel ?? null, pricingGroup: null };
        }
        if (!row) {
            const imageModels = configuredModels(version, 'image'), videoModels = configuredModels(version, 'video');
            const value = { imageModels, videoModels, defaultImageModel: imageModels.includes(version.default_image_model) ? version.default_image_model : imageModels[0] || null,
                defaultVideoModel: videoModels.includes(version.default_video_model) ? version.default_video_model : videoModels[0] || null, pricingGroup: null };
            // Persist the initial choices once: later protocol additions and catalog refreshes stay unchecked.
            db.prepare('INSERT OR IGNORE INTO app_settings VALUES(?,?,0,?)').run(key, JSON.stringify(value), new Date(clock()).toISOString());
            row = db.prepare('SELECT value_json,revision FROM app_settings WHERE key=?').get(key);
        }
        let value = JSON.parse(row.value_json);
        if (value.pricingGroup !== null && !PRICING_GROUPS.includes(value.pricingGroup)) {
            writeSetting(key, { ...value, pricingGroup: null });
            row = db.prepare('SELECT value_json,revision FROM app_settings WHERE key=?').get(key);
            value = JSON.parse(row.value_json);
        }
        return { revision: row.revision, imageModels: value.imageModels, videoModels: value.videoModels, defaultImageModel: value.defaultImageModel,
            defaultVideoModel: value.defaultVideoModel, pricingGroup: PRICING_GROUPS.includes(value.pricingGroup) ? value.pricingGroup : null };
    }
    function updateModelDisplay(connectionId, input) {
        exact(input, ['connectionVersionId','expectedRouteRevision','expectedRevision','imageModels','videoModels','defaultImageModel','defaultVideoModel','pricingGroup','displayOnly']);
        if (input.displayOnly !== undefined && typeof input.displayOnly !== 'boolean') throw publicError('MODEL_DISPLAY_INVALID','显示模式参数无效。');
        const displayOnly = input.displayOnly === true;
        return db.transaction(() => {
            const connection = active(connectionId), version = getVersion(connection.current_version_id);
            if (input.connectionVersionId !== version.id) throw publicError('CONNECTION_VERSION_CONFLICT','连接已更新，请重新读取。',409);
            if (!Object.hasOwn(input,'expectedRouteRevision') || input.expectedRouteRevision !== (getTransportRoute(version.id)?.revision ?? null)) throw publicError('CONNECTION_ROUTE_CONFLICT','访问线路已更新，请重新读取。',409);
            const previous = displaySettings(version);
            if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== previous.revision) throw publicError('MODEL_DISPLAY_CONFLICT','模型显示设置已更新，请重新读取后保存。',409);
            const available = models(connectionId).models;
            const activePurpose = purposeDefaults();
            for (const kind of ['image','video']) {
                const names = input[kind + 'Models'], defaultName = input[kind === 'image' ? 'defaultImageModel' : 'defaultVideoModel'];
                if (!Array.isArray(names) || names.length > 5000 || new Set(names).size !== names.length || names.some(name => typeof name !== 'string' || !catalog.ID.test(name) || !available.some(item => item.model === name && item.categories.includes(kind) && (previous[kind+'Models'].includes(name) || ((item.visibility==='visible' || item.visibility==='unknown'&&item.custom) && (version.provider !== 'toapis' || (item.authorizedCategories?.includes(kind) && submissionEnabled(version, name, kind)))))))) throw publicError('MODEL_DISPLAY_INVALID','请选择当前清单中分类正确且可用的完整型号；未列出旧选择只可保留或移除。');
                if (activePurpose.explicit && activePurpose[kind].connectionId === connection.id && activePurpose[kind].model && !names.includes(activePurpose[kind].model)) {
                    throw publicError('MODEL_DEFAULT_IN_USE','该型号当前正在作为默认型号使用，请先在上方默认供应商中更换或清空后再隐藏。',409);
                }
                if (defaultName !== null && (typeof defaultName !== 'string' || !names.includes(defaultName)) || (!displayOnly && names.length > 0 && defaultName === null)) throw publicError('MODEL_DISPLAY_INVALID','默认模型必须在已显示型号中；全部隐藏时默认模型须为空。');
                const priorDefault=previous[kind==='image'?'defaultImageModel':'defaultVideoModel'];
                const retainedAbsentDefault=defaultName!==null && defaultName===priorDefault && previous[kind+'Models'].includes(defaultName) && available.some(item=>item.model===defaultName && item.visibility==='absent' && item.categories.includes(kind));
                if (defaultName !== null && !retainedAbsentDefault && !available.some(item => item.model === defaultName && item.categories.includes(kind) && item.visibility === 'visible' && submissionEnabled(version, defaultName, kind))) throw publicError('MODEL_DISPLAY_INVALID','默认模型须为上游当前可见且已接入的型号；原未列出默认仅可原样保留。');
            }
            if (input.pricingGroup !== null && !PRICING_GROUPS.includes(input.pricingGroup)) throw publicError('MODEL_DISPLAY_INVALID','请选择现行图片价格分组。');
            const value = { imageModels: input.imageModels, videoModels: input.videoModels, defaultImageModel: input.defaultImageModel, defaultVideoModel: input.defaultVideoModel, pricingGroup: input.pricingGroup };
            writeSetting(settingsKey(version) + ':display', value);
            diagnostic('settings','saved',{operation:'model_display'});
            return models(connectionId);
        }).immediate();
    }
    function assertModelDisplay(versionId, name, kind) {
        const version = getVersion(versionId);
        if (active(version.connection_id).current_version_id !== versionId) throw publicError('CONNECTION_VERSION_CONFLICT','连接已更新，请重新提交。',409);
        if (!['image','video'].includes(kind)) throw publicError('MODEL_DISPLAY_INVALID','媒体类型无效。');
        if (!displaySettings(version)[kind + 'Models'].includes(name)) throw publicError('MODEL_HIDDEN','该模型已隐藏，请在设置中显示后再提交。',409);
        return true;
    }
    function diagnostic(reason,result,extra={}) {
        try {const key='model-catalog-diagnostics',row=db.prepare('SELECT value_json FROM app_settings WHERE key=?').get(key),events=row?JSON.parse(row.value_json):[];
        events.push({at:new Date(clock()).toISOString(),reason,result,...extra}); writeSetting(key,events.slice(-100));}catch{/* Diagnostics must not affect connection or task control. */}
    }
    function updateModelSettings(connectionId,input) {
        exact(input,['connectionVersionId','model','categories','custom','defaultSeconds']);
        const connection=active(connectionId),version=getVersion(connection.current_version_id);
        if(input.connectionVersionId!==version.id)throw publicError('CONNECTION_VERSION_CONFLICT','连接已更新，请重新读取。',409);
        const name=model(input.model); if(name && version.credential_ref && credentialInModel(name,vault.read(version.credential_ref)))throw publicError('CONNECTION_INPUT_INVALID','型号不能包含凭据。'); if(!name)throw publicError('CONNECTION_MODEL_INVALID','请输入完整型号。');
        if(input.categories!==undefined&&input.categories!==null&&(!Array.isArray(input.categories)||input.categories.length>2||input.categories.some(c=>!['image','video'].includes(c))))throw publicError('CONNECTION_INPUT_INVALID','分类无效。');
        if(input.custom!==undefined&&typeof input.custom!=='boolean')throw publicError('CONNECTION_INPUT_INVALID','型号设置无效。');
        const rule=catalog.videoRule(name,version);
        if(input.defaultSeconds!==undefined&&!videoRules.validSeconds(rule,input.defaultSeconds))throw publicError('CONNECTION_INPUT_INVALID','默认秒数超出型号范围。');
        const saved=preferences(version),previous=saved[name]||{};
        if(!Object.hasOwn(saved,name)&&Object.keys(saved).length>=500)throw publicError('CONNECTION_INPUT_INVALID','手动型号设置过多。');
        saved[name]={...previous,...(input.categories!==undefined?{categories:input.categories===null?undefined:[...new Set(input.categories)]}:{}),...(input.custom!==undefined?{custom:input.custom}:{}),...(input.defaultSeconds!==undefined?{defaultSeconds:input.defaultSeconds}:{})};
        writeSetting(settingsKey(version),saved);diagnostic('settings','saved');return models(connectionId);
    }
    function models(connectionId) {
        const connection = active(connectionId), version = getVersion(connection.current_version_id), route=routeFields(version.id);
        const check = db.prepare('SELECT * FROM connection_checks WHERE connection_version_id=?').get(version.id);
        const visible = check?.models_fetched_at ? catalog.entries(JSON.parse(check.models_json)) : null;
        const saved=preferences(version),known=knownModels(version);
        const display = displaySettings(version);
        const isToapis = version.provider === 'toapis';
        const toapisMeta = isToapis ? readToapisCatalogMeta(version) : null;
        const liveIds = (visible || []).map(item => item.model);
        const liveSet = new Set(liveIds);
        let ids;
        if (isToapis) {
            const activePurpose = purposeDefaults();
            const historicalRefs = [];
            if (activePurpose.explicit) {
                if (activePurpose.image.connectionId === connection.id && activePurpose.image.model) historicalRefs.push(activePurpose.image.model);
                if (activePurpose.video.connectionId === connection.id && activePurpose.video.model) historicalRefs.push(activePurpose.video.model);
            }
            if (display.revision > 0) {
                historicalRefs.push(...display.imageModels, ...display.videoModels);
                if (display.defaultImageModel) historicalRefs.push(display.defaultImageModel);
                if (display.defaultVideoModel) historicalRefs.push(display.defaultVideoModel);
            }
            historicalRefs.push(...Object.keys(saved));
            ids = [...new Set([...liveIds, ...historicalRefs].filter(Boolean))];
        } else {
            ids = [...new Set([...presetModelsFor(version),version.default_image_model,version.default_video_model,...Object.keys(saved),...known.map(item=>item.model),...display.imageModels,...display.videoModels,...liveIds].filter(Boolean))];
        }
        const types=name=>visible?.find(item=>item.model===name)?.endpointTypes ?? known.find(item=>item.model===name)?.endpointTypes ?? [];
        const classificationFor=name=>catalog.classify(name,types(name),saved[name]?.categories);
        const videoModels=ids.filter(name=>classificationFor(name).categories.includes('video'));
        seedVideoCapabilities(db,version.provider,version.base_url,videoModels);
        const capabilities=listCapabilities(db,version.provider,version.base_url);
        const scope = {provider:version.provider,baseUrl:version.base_url,protocol:version.protocol};
        const closedSet = isToapis ? catalog.TOAPIS_RULES.models : catalog.RULES.models;
        const cachedAccount = isToapis ? toapisAccountCache.get(versionCacheKey(version)) : null;
        const verifiedCreditsPerUsd = cachedAccount?.payload?.balance?.creditsPerUsd ?? null;
        return { ...route, transportEvidence:getTransportRoute(version.id)?.route==='cn'?'generation_unverified':'see_capability_evidence', connectionVersionId: version.id, validationState: check?.validation_state || 'unverified', modelsFetchedAt: check?.models_fetched_at || null, refreshError:check?.error_code || null, modelSettings:saved, displaySettings:display, pricingGroups:isToapis?[]:[...PRICING_GROUPS],
            catalogSource: isToapis ? (toapisMeta?.source || (check?.models_fetched_at ? 'http_fallback' : 'none')) : 'http',
            mcpCatalogError: isToapis ? (toapisMeta?.mcpError || null) : null,
            ...(isToapis ? { toapisCreditsPerUsd: verifiedCreditsPerUsd } : {}),
            models: ids.map(modelId => {
                const item=visible?.find(item=>item.model===modelId), override=saved[modelId], classification=classificationFor(modelId);
                const metaEntry = isToapis ? (toapisMeta?.models?.[modelId] || null) : null;
                const authorizedCategories = isToapis ? rawAuthorizedCategoriesFor(version, modelId, item, toapisMeta) : classification.categories;
                const isAuthorizedFor = kind => isToapis ? authorizedCategories.includes(kind) : classification.categories.includes(kind);
                const reason=kind=>!isAuthorizedFor(kind)?'category-mismatch':submissionEnabled(version,modelId,kind)?null:kind==='video'&&Object.hasOwn(closedSet,modelId)&&closedSet[modelId]?.submissionEnabled===false?'disabled':'protocol-unavailable';
                const pricingByType = metaEntry?.pricingByType || null;
                const videoPricing = pricingByType?.video || (metaEntry && Array.isArray(metaEntry.prices) && authorizedCategories.includes('video') ? { currency: toapisMeta?.currency ?? null, prices: metaEntry.prices } : null);
                const imagePricing = pricingByType?.image || (metaEntry && Array.isArray(metaEntry.prices) && authorizedCategories.includes('image') ? { currency: toapisMeta?.currency ?? null, prices: metaEntry.prices } : null);
                const dynamicPricesByKind = isToapis ? { video: videoPricing?.prices ?? null, image: imagePricing?.prices ?? null } : undefined;
                const priceCurrencyByKind = isToapis ? { video: videoPricing?.currency ?? null, image: imagePricing?.currency ?? null } : undefined;
                const primaryPricing = authorizedCategories.includes('video') ? videoPricing : authorizedCategories.includes('image') ? imagePricing : null;
                return {model:modelId,endpointTypes:types(modelId),...classification,
                    ...(isToapis ? { authorizedCategories } : {}),
                    custom:override?.custom===true,submissionReasonByKind:Object.fromEntries(['image','video'].map(kind=>[kind,reason(kind)])),
                    submissionEnabled:authorizedCategories.some(kind=>submissionEnabled(version,modelId,kind)),submissionEnabledByKind:Object.fromEntries(['image','video'].map(kind=>[kind,isAuthorizedFor(kind)&&submissionEnabled(version,modelId,kind)])),visibility:visible?(item?'visible':'absent'):'unknown',
                    ...(isToapis ? { historical: Boolean(visible && !liveSet.has(modelId)), docsAvailable: metaEntry?.docsAvailable === true, dynamicPrices: primaryPricing?.prices ?? null, priceCurrency: primaryPricing?.currency ?? null, dynamicPricesByKind, priceCurrencyByKind } : {})};
            }), capabilities, videoRules:videoRules.videoRules(scope,videoModels), videoRuleVersion:videoRules.videoRuleVersionForScope(scope) };
    }
    async function ensureModels(versionId) {
        const selected=getTransportRoute(versionId);
        const version=getVersion(versionId),connection=active(version.connection_id);
        if(connection.current_version_id!==versionId)throw publicError('CONNECTION_VERSION_CONFLICT','连接已更新，请重新提交。',409);
        await checkConnection(connection.id,{connectionVersionId:versionId,reason:'submit'});
        if(active(connection.id).current_version_id!==versionId||!sameRoute(selected,getTransportRoute(versionId)))throw publicError('CONNECTION_VERSION_CONFLICT','连接已更新，请重新提交。',409);
        const result=models(connection.id),check=db.prepare('SELECT validation_state,models_fetched_at FROM connection_checks WHERE connection_version_id=?').get(versionId);
        if(check?.validation_state==='auth_rejected')throw publicError('AUTH_REJECTED','当前连接鉴权被拒绝。',401);
        if(version.provider==='toapis'){
            if(!check?.models_fetched_at)throw publicError('MODEL_UNAVAILABLE','ToAPIs 模型清单尚未成功核验，请先在设置中测试连接并刷新模型。',400);
            if(check?.validation_state!=='verified')throw publicError('CONNECTION_NOT_VERIFIED','ToAPIs 连接最近一次校验未通过，旧目录仅只读展示；请重新验证连接后再上传或生成。',409);
        }
        return result;
    }
    function assertToapisDispatchAuthorized(versionId, modelName, kind) {
        const version = getVersion(versionId);
        if (version.provider !== 'toapis') return true;
        if (!connectionRow(version.connection_id)) throw publicError('CONNECTION_NOT_FOUND', '原连接已移除，无法发起新上传或生成。', 409);
        if (vault.state(version.credential_ref) !== 'ready') throw publicError('CREDENTIAL_REQUIRED', '原连接凭据已失效或已清除，无法继续上传或生成。', 409);
        const check = db.prepare('SELECT validation_state,models_fetched_at FROM connection_checks WHERE connection_version_id=?').get(versionId);
        if (check?.validation_state === 'auth_rejected') throw publicError('AUTH_REJECTED', 'ToAPIs 原连接鉴权已拒绝，禁止上传或生成。', 401);
        if (!check?.models_fetched_at) throw publicError('MODEL_UNAVAILABLE', 'ToAPIs 模型清单尚未成功核验，禁止上传或生成。', 400);
        if (check?.validation_state !== 'verified') throw publicError('CONNECTION_NOT_VERIFIED', 'ToAPIs 连接最近校验未通过，禁止使用旧目录发起上传或生成。', 409);
        const cat = models(version.connection_id);
        if (cat.connectionVersionId !== versionId) throw publicError('CONNECTION_VERSION_CONFLICT', '连接版本已更新，请重新提交。', 409);
        const listed = cat.models.find(item => item.model === modelName);
        if (!listed || listed.visibility !== 'visible' || !listed.authorizedCategories?.includes(kind) || !listed.submissionEnabledByKind?.[kind]) {
            throw publicError('MODEL_UNAVAILABLE', '所选型号不在当前 ToAPIs 授权目录或不支持该媒体类型，禁止上传或生成。', 400);
        }
        return true;
    }
    async function modelRejected(versionId,selected) {
        if(selected===undefined)selected=getTransportRoute(versionId);
        const version=getVersion(versionId);if(!connectionRow(version.connection_id) || active(version.connection_id).current_version_id!==versionId)return;
        if(!sameRoute(selected??null,getTransportRoute(versionId)))return;
        const key=versionId+':'+routeKey(selected);if(rejectionRefresh.has(key)&&clock()-rejectionRefresh.get(key)<failureBackoffMs)return;
        rejectionRefresh.set(key,clock());
        return checkConnection(version.connection_id,{connectionVersionId:versionId,force:true,reason:'model_rejected'});
    }
    async function probeHttpModelEndpoint(auth, rawUrl, signal, { verifyActive, endpointKind = null } = {}) {
        if (signal?.aborted || (typeof verifyActive === 'function' && !verifyActive())) {
            return { state: 'offline', errorCode: 'MCP_ABORTED', visible: null, rawItems: null, httpStatus: null };
        }
        let state = 'offline', errorCode = 'CONNECTION_OFFLINE', visible = null, rawItems = null, httpStatus = null;
        try {
            const request=routing.resolveRequest(auth,{url:rawUrl,method:'GET'},'models',auth.transportRoute);
            const response = await fetchImpl(request.url, { method: 'GET', headers: { Authorization: 'Bearer ' + auth.apiKey, Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.any([AbortSignal.timeout(checkTimeoutMs), ...(signal ? [signal] : [])]) });
            httpStatus = response.status;
            if (response.status >= 300 && response.status < 400) {
                state = 'redirect_rejected';
                errorCode = 'CONNECTION_REDIRECT_REJECTED';
                await response.body?.cancel();
            }
            else if ([401, 403].includes(response.status)) {
                state = 'auth_rejected';
                errorCode = 'AUTH_REJECTED';
                await response.body?.cancel();
            }
            else if ([404, 405, 501].includes(response.status)) {
                state = 'models_unsupported';
                errorCode = 'MODEL_LIST_UNSUPPORTED';
                await response.body?.cancel();
            }
            else if (!response.ok) {
                state = 'unavailable';
                errorCode = 'CONNECTION_UNAVAILABLE';
                await response.body?.cancel();
            }
            else {
                let size = 0;
                const chunks = [];
                for await (const chunk of response.body) {
                    size += chunk.length;
                    if (size > 1024 * 1024)
                        throw publicError('MODEL_LIST_INVALID', '模型列表过大。');
                    chunks.push(Buffer.from(chunk));
                }
                const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (auth.provider === 'toapis' && payload?.success === false)
                    throw publicError('MODEL_LIST_INVALID', '模型列表响应报告失败。');
                if (!Array.isArray(payload?.data) || payload.data.length > 5000 || payload.data.some(item =>
                    !item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string' || !catalog.ID.test(item.id) ||
                    (item.supported_endpoint_types !== undefined && (!Array.isArray(item.supported_endpoint_types) || item.supported_endpoint_types.some(type => typeof type !== 'string')))))
                    throw publicError('MODEL_LIST_INVALID', '模型列表格式无效。');
                rawItems = payload.data.filter(item => !credentialInModel(item.id, auth.apiKey) && !toapisMcp.hasCredentialLeak(item.id, auth.apiKey));
                const normalizedData = endpointKind
                    ? rawItems.map(item => {
                        const explicitTypes = Array.isArray(item.supported_endpoint_types) && item.supported_endpoint_types.length > 0 ? item.supported_endpoint_types : null;
                        const explicitMediaType = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
                        if (explicitMediaType && ['image', 'video'].includes(explicitMediaType) && explicitMediaType !== endpointKind) {
                            return { ...item, supported_endpoint_types: [] };
                        }
                        return explicitTypes ? item : { ...item, supported_endpoint_types: [endpointKind === 'image' ? 'image-generation' : 'video-generation'] };
                    })
                    : rawItems;
                visible = catalog.entries(normalizedData).filter(item => !credentialInModel(item.model,auth.apiKey));
                state = 'verified';
                errorCode = null;
            }
        }
        catch (error) {
            if (['CREDENTIAL_REQUIRED', 'CREDENTIAL_UNAVAILABLE'].includes(error.code)) {
                state = error.code === 'CREDENTIAL_REQUIRED' ? 'unconfigured' : 'credential_unavailable';
                errorCode = error.code;
            }
            else if (error.code === 'MODEL_LIST_INVALID' || error instanceof SyntaxError) {
                state = 'models_invalid';
                errorCode = 'MODEL_LIST_INVALID';
            }
        }
        return { state, errorCode, visible, rawItems, httpStatus };
    }
    function authorizeHttpFallbackItem(rawItem, endpointKind) {
        const videoTypes = new Set(['video-generation', 'video', 'openai-video']);
        const imageTypes = new Set(['image-generation', 'image-editor']);
        const explicitMediaType = typeof rawItem?.type === 'string' ? rawItem.type.trim().toLowerCase() : '';
        if (explicitMediaType && ['image', 'video'].includes(explicitMediaType) && explicitMediaType !== endpointKind) {
            // Explicit contradicting `type` on HTTP fallback (e.g. type='image' on ?type=video) MUST NOT grant authority!
            return { authorized: [], endpointTypes: [] };
        }
        const explicit = Array.isArray(rawItem?.supported_endpoint_types) && rawItem.supported_endpoint_types.length > 0
            ? rawItem.supported_endpoint_types
            : null;
        if (!explicit) {
            // ID-only entry on a typed /v1/models?type=... endpoint inherits that exact endpoint media type.
            return {
                authorized: [endpointKind],
                endpointTypes: [endpointKind === 'image' ? 'image-generation' : 'video-generation'],
            };
        }
        const matchesEndpoint = endpointKind === 'video'
            ? explicit.some(t => videoTypes.has(t))
            : explicit.some(t => imageTypes.has(t));
        // Contradictory explicit declarations (e.g. image-generation on ?type=video or video-generation on ?type=image) NEVER expand authority.
        return {
            authorized: matchesEndpoint ? [endpointKind] : [],
            endpointTypes: explicit.filter(t => ['image-generation', 'image-editor', 'video-generation', 'video', 'openai-video', 'chat-completions', 'responses', 'openai', 'anthropic', 'gemini'].includes(t)),
        };
    }
    async function probeModels(getCredential, signal, verifyActive) {
        let auth;
        try {
            auth = getCredential();
        } catch (error) {
            if (['CREDENTIAL_REQUIRED', 'CREDENTIAL_UNAVAILABLE'].includes(error.code)) {
                return { state: error.code === 'CREDENTIAL_REQUIRED' ? 'unconfigured' : 'credential_unavailable', errorCode: error.code, visible: null, httpStatus: null };
            }
            return { state: 'offline', errorCode: 'CONNECTION_OFFLINE', visible: null, httpStatus: null };
        }
        if (auth.provider === 'toapis' && auth.baseUrl === TOAPIS_URL) {
            let mcpError = null;
            try {
                const mcpResult = await toapisMcp.listAllModels(auth, { fetchImpl, timeoutMs: checkTimeoutMs, signal, verifyActive });
                return {
                    state: 'verified',
                    errorCode: null,
                    visible: mcpResult.visible,
                    httpStatus: 200,
                    toapisCatalog: { source: 'mcp', mcpError: null, models: mcpResult.modelsMeta },
                };
            } catch (error) {
                if (error.code === 'MCP_ABORTED' || signal?.aborted || (typeof verifyActive === 'function' && !verifyActive())) {
                    return { state: 'offline', errorCode: 'MCP_ABORTED', visible: null, httpStatus: null };
                }
                if (error.code === 'AUTH_REJECTED') {
                    return { state: 'auth_rejected', errorCode: 'AUTH_REJECTED', visible: null, httpStatus: error.httpStatus || 401 };
                }
                if (error.code === 'CONNECTION_REDIRECT_REJECTED') {
                    return { state: 'redirect_rejected', errorCode: 'CONNECTION_REDIRECT_REJECTED', visible: null, httpStatus: error.httpStatus || 302 };
                }
                if (['CREDENTIAL_REQUIRED', 'CREDENTIAL_UNAVAILABLE'].includes(error.code)) {
                    return { state: error.code === 'CREDENTIAL_REQUIRED' ? 'unconfigured' : 'credential_unavailable', errorCode: error.code, visible: null, httpStatus: null };
                }
                mcpError = error.code || 'MCP_UNAVAILABLE';
            }
            // Re-verify active identity before degrading to HTTP fallback!
            if (signal?.aborted || (typeof verifyActive === 'function' && !verifyActive())) {
                return { state: 'offline', errorCode: 'MCP_ABORTED', visible: null, httpStatus: null };
            }
            // Safe degradation to current connection's HTTP /v1/models when MCP is unavailable.
            const videoRes = await probeHttpModelEndpoint(auth, auth.baseUrl + '/models?type=video', signal, { verifyActive, endpointKind: 'video' });
            if (videoRes.state !== 'verified') return videoRes;
            if (signal?.aborted || (typeof verifyActive === 'function' && !verifyActive())) {
                return { state: 'offline', errorCode: 'MCP_ABORTED', visible: null, httpStatus: null };
            }
            const imageRes = await probeHttpModelEndpoint(auth, auth.baseUrl + '/models?type=image', signal, { verifyActive, endpointKind: 'image' });
            if (imageRes.state === 'auth_rejected' || imageRes.state === 'redirect_rejected') return imageRes;
            if (imageRes.errorCode === 'MCP_ABORTED') return imageRes;
            const merged = new Map();
            const modelsMeta = {};
            const ingest = (rawList, endpointKind) => {
                for (const rawItem of rawList || []) {
                    const modelId = rawItem.id;
                    const { authorized, endpointTypes } = authorizeHttpFallbackItem(rawItem, endpointKind);
                    const existing = merged.get(modelId);
                    if (existing) {
                        existing.endpointTypes = [...new Set([...existing.endpointTypes, ...endpointTypes])];
                    } else {
                        merged.set(modelId, { model: modelId, endpointTypes: [...endpointTypes] });
                    }
                    if (!modelsMeta[modelId]) {
                        modelsMeta[modelId] = { types: [...authorized], docsAvailable: false, pricingByType: {} };
                    } else {
                        for (const t of authorized) {
                            if (!modelsMeta[modelId].types.includes(t)) modelsMeta[modelId].types.push(t);
                        }
                    }
                }
            };
            ingest(videoRes.rawItems, 'video');
            if (imageRes.state === 'verified') ingest(imageRes.rawItems, 'image');
            return {
                state: 'verified',
                errorCode: null,
                visible: [...merged.values()],
                httpStatus: 200,
                toapisCatalog: { source: 'http_fallback', mcpError, models: modelsMeta },
            };
        }
        return probeHttpModelEndpoint(auth, auth.baseUrl + '/models', signal, { verifyActive });
    }
    async function checkConnection(connectionId, input = {}) {
        exact(input, ['connectionVersionId', 'force', 'reason', 'expectedRouteRevision']);
        const reason=['startup','submit','manual','connection_changed','model_rejected'].includes(input.reason)?input.reason:'manual';
        const connection = active(connectionId), versionId = connection.current_version_id;
        if (input.connectionVersionId !== versionId)
            throw publicError('CONNECTION_VERSION_CONFLICT', '连接已更新，请重新检查。', 409);
        if (input.force !== undefined && typeof input.force !== 'boolean')
            throw publicError('CONNECTION_INPUT_INVALID', '检查参数无效。');
        const selected=getTransportRoute(versionId), flightKey=versionId+':'+routeKey(selected);
        if(input.expectedRouteRevision!==undefined&&input.expectedRouteRevision!==selected?.revision)throw publicError('CONNECTION_ROUTE_CONFLICT','访问线路已更新，请重新检查。',409);
        // A caller must observe an ongoing refresh rather than an older successful cache.
        if (inFlight.has(flightKey)) return inFlight.get(flightKey);
        const old = db.prepare('SELECT * FROM connection_checks WHERE connection_version_id=?').get(versionId);
        const freshSuccess = !old?.error_code && old?.models_fetched_at && clock() - Date.parse(old.models_fetched_at) < cacheTtlMs;
        const backingOff = old?.error_code && clock() - Date.parse(old.last_checked_at) < failureBackoffMs;
        if ((!input.force && freshSuccess) || (reason !== 'manual' && backingOff))
            return { stale: false, cached: true, connection: summary(connectionId), ...models(connectionId) };
        const pending = (async () => {
            const version = getVersion(versionId);
            const op = beginVersionOp(connectionId, versionId);
            let state, errorCode, visible, toapisCatalog;
            try {
                [{ state, errorCode, visible, toapisCatalog }] = await Promise.all([
                    probeModels(() => ({...getAuth(versionId),transportRoute:selected}), op.signal, op.verifyActive),
                    version.provider === 'toapis' ? Promise.resolve(null) : pricing(connectionId, { force: true }).catch(() => null),
                ]);
            } finally {
                op.release();
            }
            if (!connectionRow(connectionId) || active(connectionId).current_version_id !== versionId||!sameRoute(selected,getTransportRoute(versionId)))
                return { stale: true, cached: false, connectionVersionId: versionId };
            const now = new Date(clock()).toISOString();
            db.prepare(`INSERT INTO connection_checks(connection_version_id,validation_state,last_checked_at,last_success_at,models_fetched_at,models_json,error_code) VALUES(?,?,?,?,?,?,?) ON CONFLICT(connection_version_id) DO UPDATE SET validation_state=excluded.validation_state,last_checked_at=excluded.last_checked_at,last_success_at=excluded.last_success_at,models_fetched_at=excluded.models_fetched_at,models_json=excluded.models_json,error_code=excluded.error_code`)
                .run(versionId, state, now, state === 'verified' ? now : (old?.last_success_at || null), visible ? now : (old?.models_fetched_at || null), visible ? JSON.stringify(visible) : (old?.models_json || '[]'), errorCode);
            if(visible)rememberModels(getVersion(versionId),[...catalog.entries(JSON.parse(old?.models_json||'[]')),...visible]);
            if(visible && toapisCatalog)writeToapisCatalogMeta(getVersion(versionId), { ...toapisCatalog, fetchedAt: now });
            const previousNames=new Set(catalog.entries(JSON.parse(old?.models_json||'[]')).map(item=>item.model)),nextNames=new Set((visible||[]).map(item=>item.model));
            diagnostic(reason,state,{operation:'models',route:selected?.route||null,routeRevision:selected?.revision||null,targetHost:selected?new URL(routing.BASES[selected.route]).hostname:null,count:visible?.length || 0,usingCache:!visible&&Boolean(old?.models_fetched_at),removedCount:visible?[...previousNames].filter(name=>!nextNames.has(name)).length:0,addedCount:visible?[...nextNames].filter(name=>!previousNames.has(name)).length:0,classificationCounts:visible?visible.reduce((counts,item)=>{const source=catalog.classify(item.model,item.endpointTypes).classificationSource;counts[source]=(counts[source]||0)+1;return counts;},{}):{}});
            return { stale: false, cached: false, connection: summary(connectionId), ...models(connectionId) };
        })();
        inFlight.set(flightKey, pending);
        try {
            return await pending;
        }
        finally {
            inFlight.delete(flightKey);
        }
    }
    function cancelCandidate(input) {
        exact(input, ['operationId']); id(input.operationId);
        if (candidate?.id === input.operationId) invalidateCandidate();
        return { cancelled: true };
    }
    async function validateAndSave(input, store) {
        exact(input, ['connectionId','expectedVersionId','displayName','baseUrl','provider','apiKey','defaultImageModel','defaultVideoModel','operationId','expectedOnboardingRevision','route','expectedRouteRevision']);
        const { operationId, expectedOnboardingRevision, ...fields } = input;
        id(operationId); invalidateCandidate();
        // Validate the same immutable field set used by persist, before any network call.
        const prepared = prepare(fields);
        const key = fields.apiKey === undefined ? vault.read(prepared.old?.credential_ref) : fields.apiKey;
        if (typeof key !== 'string' || !key || key.length > 4096 || key.trim() !== key || /\p{Cc}/u.test(key)) throw publicError('CREDENTIAL_REQUIRED','请填写有效的 API Key。');
        if ([prepared.displayName,prepared.baseUrl,prepared.image,prepared.video].filter(Boolean).some(value=>containsCredential(value,key))) throw publicError('CONNECTION_INPUT_INVALID','凭据不能出现在连接名称、地址或模型中。');
        if (expectedOnboardingRevision !== undefined && (!Number.isInteger(expectedOnboardingRevision) || expectedOnboardingRevision < 0 || !store)) throw publicError('CONNECTION_INPUT_INVALID','引导版本无效。');
        invalidateCandidate();
        const operation = { id: operationId, controller: new AbortController() }; candidate = operation;
        try {
            const unchangedSaved = prepared.previous && fields.apiKey === undefined &&
                prepared.old.base_url === prepared.baseUrl && prepared.old.provider === prepared.provider &&
                prepared.previous.display_name === prepared.displayName && prepared.old.default_image_model === prepared.image &&
                prepared.old.default_video_model === prepared.video && sameRoute(prepared.currentRoute, prepared.transportRoute);
            const [result] = await Promise.all([
                probeModels(() => ({ baseUrl: prepared.baseUrl,provider:prepared.provider,transportRoute:prepared.transportRoute, apiKey: key }), operation.controller.signal),
                unchangedSaved && prepared.provider !== 'toapis' ? pricing(prepared.connectionId, { force: true }).catch(() => null) : Promise.resolve(null),
            ]);
            if (candidate !== operation || operation.controller.signal.aborted || prepared.previous&&(!connectionRow(prepared.connectionId) || active(prepared.connectionId).current_version_id!==fields.expectedVersionId||!sameRoute(prepared.currentRoute,getTransportRoute(fields.expectedVersionId)))) return { stale: true, cancelled: true };
            if (result.state !== 'verified') {
                // An unchanged saved configuration may record its latest failure, while a
                // failed edited candidate never mutates the active profile or credential.
                let currentConnection;
                if (prepared.previous && fields.apiKey === undefined) {
                    const old=summary(prepared.connectionId);
                    if(old.connectionVersionId===fields.expectedVersionId&&old.baseUrl===prepared.baseUrl&&old.provider===prepared.provider&&old.displayName===prepared.displayName&&sameRoute(prepared.transportRoute,getTransportRoute(old.connectionVersionId))){
                        const check=db.prepare('SELECT * FROM connection_checks WHERE connection_version_id=?').get(old.connectionVersionId),now=new Date(clock()).toISOString();
                        db.prepare('INSERT INTO connection_checks VALUES(?,?,?,?,?,?,?) ON CONFLICT(connection_version_id) DO UPDATE SET validation_state=excluded.validation_state,last_checked_at=excluded.last_checked_at,error_code=excluded.error_code')
                            .run(old.connectionVersionId,result.state,now,check?.last_success_at||null,check?.models_fetched_at||null,check?.models_json||'[]',result.errorCode);
                        currentConnection=summary(prepared.connectionId);
                    }
                }
                return { stale:false,validationState:result.state,errorCode:result.errorCode,httpStatus:result.httpStatus,...(currentConnection?{currentConnection}: {}) };
            }
            // No await between the host revision check and the transaction. Edits/cancel/new
            // operations invalidate this capability before it can create any persisted row.
            return db.transaction(() => {
                if (candidate !== operation || operation.controller.signal.aborted || prepared.previous&&(!connectionRow(prepared.connectionId) || active(prepared.connectionId).current_version_id!==fields.expectedVersionId||!sameRoute(prepared.currentRoute,getTransportRoute(fields.expectedVersionId)))) return { stale: true, cancelled: true };
                const old = prepared.previous ? summary(prepared.connectionId) : null;
                const unchanged = old && fields.apiKey === undefined && old.baseUrl === prepared.baseUrl && old.provider === prepared.provider && old.displayName === prepared.displayName && old.defaultImageModel === prepared.image && old.defaultVideoModel === prepared.video;
                // Revalidate the current version even when reusing an unchanged saved connection.
                prepare(fields);
                const connection = unchanged&&sameRoute(prepared.transportRoute,getTransportRoute(old.connectionVersionId)) ? old : persist(fields), now = new Date(clock()).toISOString();
                db.prepare('INSERT INTO connection_checks(connection_version_id,validation_state,last_checked_at,last_success_at,models_fetched_at,models_json,error_code) VALUES(?,?,?,?,?,?,?) ON CONFLICT(connection_version_id) DO UPDATE SET validation_state=excluded.validation_state,last_checked_at=excluded.last_checked_at,last_success_at=excluded.last_success_at,models_fetched_at=excluded.models_fetched_at,models_json=excluded.models_json,error_code=excluded.error_code')
                    .run(connection.connectionVersionId,'verified',now,now,now,JSON.stringify(result.visible),null);
                const savedVersion = getVersion(connection.connectionVersionId);
                rememberModels(savedVersion,result.visible);
                if (result.toapisCatalog) writeToapisCatalogMeta(savedVersion, { ...result.toapisCatalog, fetchedAt: now });
                const onboarding = expectedOnboardingRevision === undefined ? undefined : store.putSetting('onboarding',{ value:{dismissed:false,step:'defaults'},expectedRevision:expectedOnboardingRevision });
                return { stale:false, connection:summary(connection.connectionId), ...models(connection.connectionId), ...(onboarding ? {onboarding} : {}) };
            })();
        } finally { if (candidate === operation) candidate = null; }
    }
    function completeSetup(input, store) {
        exact(input,['connectionId','expectedVersionId','defaultImageModel','defaultVideoModel','expectedOnboardingRevision']);
        if (!store) throw publicError('CONNECTION_SERVICE_NOT_READY','本机设置服务未就绪。');
        const {expectedOnboardingRevision,...fields}=input;
        const old=active(fields.connectionId);if(old.current_version_id!==fields.expectedVersionId)throw publicError('CONNECTION_VERSION_CONFLICT','连接已更新，请重新读取。',409);
        const legacyFields = { ...fields };
        for (const field of ['defaultImageModel','defaultVideoModel']) if (legacyFields[field] === null) delete legacyFields[field];
        const previous=summary(fields.connectionId);prepare(legacyFields);store.checkOutputDirectory();invalidateCandidate();
        return db.transaction(()=>{
            const previousVersion = getVersion(previous.connectionVersionId), display = displaySettings(previousVersion), available = models(fields.connectionId).models;
            const value = { ...display }; delete value.revision; const priorDisplay = JSON.stringify(value);
            for (const kind of ['image','video']) {
                const field = kind === 'image' ? 'defaultImageModel' : 'defaultVideoModel', name = fields[field];
                if (name === undefined) continue;
                if (display.revision > 0 && name !== display[field]) throw publicError('MODEL_DISPLAY_CONFLICT','模型显示默认已更新，请重新读取后完成设置。',409);
                if (name === null) { value[field] = null; value[kind + 'Models'] = []; continue; }
                if (!available.some(item => item.model === name && item.categories.includes(kind) && item.visibility === 'visible' && submissionEnabled(previousVersion, name, kind))) throw publicError('MODEL_DISPLAY_INVALID','默认模型须为上游当前可见且已接入的型号。');
                value[field] = name;
                if (!value[kind + 'Models'].includes(name)) value[kind + 'Models'] = [...value[kind + 'Models'], name];
            }
            const unchanged=(legacyFields.defaultImageModel === undefined || legacyFields.defaultImageModel===previous.defaultImageModel)&&(legacyFields.defaultVideoModel === undefined || legacyFields.defaultVideoModel===previous.defaultVideoModel);
            const connection=unchanged?previous:persist(legacyFields), version=getVersion(connection.connectionVersionId);
            // Only defaults changed: origin and credential are identical, so a prior read-only
            // check still describes this exact service. Tasks continue to reference old versions.
            if(!unchanged)db.prepare('INSERT INTO connection_checks SELECT ?,validation_state,last_checked_at,last_success_at,models_fetched_at,models_json,error_code FROM connection_checks WHERE connection_version_id=?').run(connection.connectionVersionId,previous.connectionVersionId);
            if (JSON.stringify(value) !== priorDisplay) writeSetting(settingsKey(version) + ':display', value);
            if (hasPurposeTable) {
                const current = purposeDefaults();
                const now = new Date(clock()).toISOString();
                const imgConn = value.defaultImageModel ? connection.connectionId : null;
                const vidConn = value.defaultVideoModel ? connection.connectionId : null;
                db.prepare(`INSERT INTO connection_purpose_defaults(singleton,image_connection_id,image_model,video_connection_id,video_model,revision,updated_at) VALUES(1,?,?,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET image_connection_id=excluded.image_connection_id,image_model=excluded.image_model,video_connection_id=excluded.video_connection_id,video_model=excluded.video_model,revision=excluded.revision,updated_at=excluded.updated_at`)
                    .run(imgConn, value.defaultImageModel, vidConn, value.defaultVideoModel, current.revision + 1, now);
            }
            const onboarding=expectedOnboardingRevision===undefined?undefined:store.putSetting('onboarding',{value:{dismissed:true,step:'completed'},expectedRevision:expectedOnboardingRevision});
            return {connection:summary(connection.connectionId),displaySettings:displaySettings(version),purposeDefaults:purposeDefaults(),...(onboarding?{onboarding}:{})};
        })();
    }
    async function toapisAccount(connectionId, { refresh = false } = {}) {
        const connection = active(connectionId), versionId = connection.current_version_id, version = getVersion(versionId);
        if (version.provider !== 'toapis' || version.base_url !== TOAPIS_URL) {
            throw publicError('TOAPIS_ONLY_ENDPOINT', '仅 ToAPIs 国内预设连接支持账户余额与消费查询。', 400);
        }
        if (vault.state(version.credential_ref) !== 'ready') {
            return {
                connectionVersionId: versionId,
                stale: false,
                cached: false,
                balance: null,
                usageToday: null,
                fetchedAt: null,
                balanceFetchedAt: null,
                usageFetchedAt: null,
                usageDateKey: toapisMcp.localDateKey(clock()),
                balanceError: 'CREDENTIAL_REQUIRED',
                usageError: 'CREDENTIAL_REQUIRED',
                cnyPerCreditRef: CNY_PER_CREDIT_REF,
            };
        }
        const vKey = versionCacheKey(version);
        const todayKey = toapisMcp.localDateKey(clock());
        const cached = toapisAccountCache.get(vKey);
        if (!refresh && cached && !cached.usageRolledOver && cached.usageDateKey === todayKey && clock() - cached.fetchedAtMs < accountCacheTtlMs) {
            return { ...cached.payload, stale: false, cached: true };
        }
        if (toapisAccountInFlight.has(vKey)) {
            return toapisAccountInFlight.get(vKey);
        }
        const pending = (async () => {
            const op = beginVersionOp(connectionId, versionId);
            let balance = null, usageToday = null, balanceError = null, usageError = null, usageRequestDateKey = null;
            try {
                const auth = getAuth(versionId);
                const session = toapisMcp.createMcpSession(auth, { fetchImpl, timeoutMs: checkTimeoutMs, signal: op.signal, verifyActive: op.verifyActive });
                try {
                    balance = await toapisMcp.getBalance(auth, { session });
                } catch (error) {
                    if (error.code === 'MCP_ABORTED' || !op.verifyActive()) {
                        return { connectionVersionId: versionId, stale: true, cached: false, balance: null, usageToday: null, fetchedAt: null, balanceFetchedAt: null, usageFetchedAt: null, usageDateKey: todayKey, balanceError: null, usageError: null, cnyPerCreditRef: CNY_PER_CREDIT_REF };
                    }
                    balanceError = error.code || 'MCP_UNAVAILABLE';
                }
                if (!op.verifyActive()) {
                    return { connectionVersionId: versionId, stale: true, cached: false, balance: null, usageToday: null, fetchedAt: null, balanceFetchedAt: null, usageFetchedAt: null, usageDateKey: todayKey, balanceError: null, usageError: null, cnyPerCreditRef: CNY_PER_CREDIT_REF };
                }
                if (balanceError === 'AUTH_REJECTED') {
                    usageError = 'AUTH_REJECTED';
                } else {
                    try {
                        const usageNowMs = clock();
                        usageRequestDateKey = toapisMcp.localDateKey(usageNowMs);
                        usageToday = await toapisMcp.getUsage(auth, { session, nowMs: usageNowMs });
                    } catch (error) {
                        if (error.code === 'MCP_ABORTED' || !op.verifyActive()) {
                            return { connectionVersionId: versionId, stale: true, cached: false, balance: null, usageToday: null, fetchedAt: null, balanceFetchedAt: null, usageFetchedAt: null, usageDateKey: todayKey, balanceError: null, usageError: null, cnyPerCreditRef: CNY_PER_CREDIT_REF };
                        }
                        usageError = error.code || 'MCP_UNAVAILABLE';
                    }
                }
            } finally {
                op.release();
            }
            const stillCurrent = Boolean(
                connectionRow(connectionId) &&
                active(connectionId).current_version_id === versionId &&
                vault.state(version.credential_ref) === 'ready'
            );
            if (!stillCurrent) {
                return { connectionVersionId: versionId, stale: true, cached: false, balance: null, usageToday: null, fetchedAt: null, balanceFetchedAt: null, usageFetchedAt: null, usageDateKey: todayKey, balanceError: null, usageError: null, cnyPerCreditRef: CNY_PER_CREDIT_REF };
            }
            const fetchedAtMs = clock();
            const nowIso = new Date(fetchedAtMs).toISOString();
            const currentDateKey = toapisMcp.localDateKey(fetchedAtMs);
            // Discard an in-flight usage response if local midnight elapsed between request start and completion!
            const effectiveUsageDateKey = usageToday?.dateKey || usageRequestDateKey;
            const usageRolledOver = Boolean(usageToday && effectiveUsageDateKey && effectiveUsageDateKey !== currentDateKey);
            if (usageRolledOver) {
                usageToday = null;
                usageError = 'USAGE_DATE_ROLLOVER';
            }
            const prevEntry = toapisAccountCache.get(vKey);
            const prev = prevEntry?.payload;
            const sameDayPrev = prev && prevEntry.usageDateKey === currentDateKey && !prevEntry.usageRolledOver ? prev : null;
            const finalBalance = balance ?? (balanceError !== 'AUTH_REJECTED' ? (prev?.balance ?? null) : null);
            const finalUsage = usageToday ?? (usageError !== 'AUTH_REJECTED' ? (sameDayPrev?.usageToday ?? null) : null);
            const balanceFetchedAt = balance ? nowIso : (balanceError !== 'AUTH_REJECTED' ? (prev?.balanceFetchedAt ?? null) : null);
            const usageFetchedAt = usageToday ? nowIso : (usageError !== 'AUTH_REJECTED' ? (sameDayPrev?.usageFetchedAt ?? null) : null);
            const payload = {
                connectionVersionId: versionId,
                balance: finalBalance,
                usageToday: finalUsage,
                fetchedAt: (balance || usageToday) ? nowIso : (balanceFetchedAt || usageFetchedAt || null),
                balanceFetchedAt,
                usageFetchedAt,
                usageDateKey: currentDateKey,
                usageRolledOver,
                balanceError,
                usageError,
                cnyPerCreditRef: CNY_PER_CREDIT_REF,
            };
            if (balance || usageToday || balanceError === 'AUTH_REJECTED' || usageRolledOver) {
                toapisAccountCache.set(vKey, { fetchedAtMs, usageDateKey: currentDateKey, usageRolledOver, payload });
            } else if (prevEntry && prevEntry.usageDateKey !== currentDateKey) {
                // New day and usage failed: drop stale yesterday usage from cache!
                toapisAccountCache.set(vKey, { fetchedAtMs, usageDateKey: currentDateKey, usageRolledOver: true, payload });
            }
            return { ...payload, stale: false, cached: false };
        })();
        toapisAccountInFlight.set(vKey, pending);
        try {
            return await pending;
        } finally {
            toapisAccountInFlight.delete(vKey);
        }
    }
    async function toapisModelDocs(connectionId, { model: modelName, refresh = false } = {}) {
        const connection = active(connectionId), versionId = connection.current_version_id, version = getVersion(versionId);
        if (version.provider !== 'toapis' || version.base_url !== TOAPIS_URL) {
            throw publicError('TOAPIS_ONLY_ENDPOINT', '仅 ToAPIs 国内预设连接支持模型文档查询。', 400);
        }
        if (typeof modelName !== 'string' || !catalog.ID.test(modelName)) {
            throw publicError('CONNECTION_MODEL_INVALID', '模型名称无效。', 400);
        }
        if (vault.state(version.credential_ref) !== 'ready') {
            throw publicError('CREDENTIAL_REQUIRED', '缺少可用凭据，无法查询模型参数文档。', 409);
        }
        const vKey = versionCacheKey(version);
        const cacheKey = vKey + ':' + modelName;
        const cached = toapisDocsCache.get(cacheKey);
        if (!refresh && cached && clock() - cached.fetchedAtMs < docsCacheTtlMs) {
            return { ...cached.payload, stale: false, cached: true };
        }
        if (toapisDocsInFlight.has(cacheKey)) {
            return toapisDocsInFlight.get(cacheKey);
        }
        const pending = (async () => {
            const op = beginVersionOp(connectionId, versionId);
            let docs;
            try {
                const auth = getAuth(versionId);
                docs = await toapisMcp.getModelDocs(auth, { model: modelName, fetchImpl, timeoutMs: checkTimeoutMs, signal: op.signal, verifyActive: op.verifyActive });
            } catch (error) {
                if (error.code === 'MCP_ABORTED' || !op.verifyActive()) {
                    return { connectionVersionId: versionId, model: modelName, stale: true, cached: false, docs: null, fetchedAt: null };
                }
                throw error;
            } finally {
                op.release();
            }
            const stillCurrent = Boolean(
                connectionRow(connectionId) &&
                active(connectionId).current_version_id === versionId &&
                vault.state(version.credential_ref) === 'ready'
            );
            if (!stillCurrent) {
                return { connectionVersionId: versionId, model: modelName, stale: true, cached: false, docs: null, fetchedAt: null };
            }
            const fetchedAtMs = clock();
            const payload = {
                connectionVersionId: versionId,
                model: modelName,
                docs,
                fetchedAt: new Date(fetchedAtMs).toISOString(),
            };
            toapisDocsCache.set(cacheKey, { fetchedAtMs, payload });
            return { ...payload, stale: false, cached: false };
        })();
        toapisDocsInFlight.set(cacheKey, pending);
        try {
            return await pending;
        } finally {
            toapisDocsInFlight.delete(cacheKey);
        }
    }
    const list = () => db.prepare(hasRemovalsTable ? 'SELECT c.id FROM connections c WHERE NOT EXISTS (SELECT 1 FROM connection_removals r WHERE r.connection_id=c.id) ORDER BY c.created_at,c.id' : 'SELECT id FROM connections ORDER BY created_at,id').all().map(row => summary(row.id));
    return { save, clear, select, remove, savePurposeDefaults, purposeDefaults, connectionForPurpose, validateAndSave, cancelCandidate, completeSetup, summary, list, current: () => currentId() ? summary(currentId()) : null, models, pricing, toapisAccount, toapisModelDocs, updateModelSettings, updateModelDisplay, assertModelDisplay, assertToapisDispatchAuthorized, ensureModels, modelRejected, check: checkConnection, getAuth, getTransportRoute };
}
module.exports = { createConnectionService, publicError };
