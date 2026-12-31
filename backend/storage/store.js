'use strict';
const { validEditorSettings, normalizeEditorSettings } = require('./editor-settings');
const { normalizeWorkName } = require('./work-names');
const { parseImageDimensions } = require('../tasks/image-constraints');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createOutputDirectories } = require('./output-directories');
const { createGroups, DEFAULT_GROUP, bounded } = require('./groups');
const { fileFailure } = require('./download-errors');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const { MODES: TASK_MODES, DEFAULT_EXECUTION_SETTINGS, validateExecutionSettings, normalizeExecutionSettings, taskFields } = require('../tasks/lifecycle-contract');
const MODES = new Set(Object.keys(TASK_MODES));
const MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg', 'audio/flac': 'flac' };
const { MAX_REFERENCE_ASSETS } = require('./application-limits');
const MAX_ASSET_BYTES = 100 * 1024 * 1024; // Application budget, not a provider capability.
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function fail(code, message = '存储请求无效。', statusCode = 400) { return Object.assign(new Error(message), { code, statusCode }); }
function uuid(value) { if (typeof value !== 'string' || !UUID.test(value))
    throw fail('INVALID_ID'); return value; }
function exactKeys(value, keys) {
    if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(key => !keys.includes(key)))
        throw fail('INVALID_STORAGE_INPUT');
}
function safeJson(value, maxBytes = 65536) {
    function visit(item, depth) {
        if (depth > 12)
            throw fail('INVALID_STORAGE_INPUT');
        if (item === null || typeof item === 'boolean' || typeof item === 'string')
            return;
        if (typeof item === 'number' && Number.isFinite(item))
            return;
        if (Array.isArray(item)) {
            if (item.length > 256)
                throw fail('INVALID_STORAGE_INPUT');
            item.forEach(child => visit(child, depth + 1));
            return;
        }
        if (!item || Object.getPrototypeOf(item) !== Object.prototype)
            throw fail('INVALID_STORAGE_INPUT');
        for (const [key, child] of Object.entries(item)) {
            if (/api.?key|authorization|token|secret|password|credential|base64|(^|_)path$|filePath|directory|(^|_)url$/i.test(key))
                throw fail('SENSITIVE_STORAGE_FIELD', '此存储接口不接收凭据、路径或原始响应。');
            visit(child, depth + 1);
        }
    }
    visit(value, 0);
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > maxBytes)
        throw fail('STORAGE_INPUT_TOO_LARGE');
    return json;
}
function createWorkbenchStore({ db, rootDirectory }) {
    const liveDownloadProgress = new Map();
    const previewReader = require('./preview-reader').createPreviewReader({ fail });
    const root = path.resolve(rootDirectory);
    const assetRoot = path.join(root, 'assets');
    fs.mkdirSync(assetRoot, { recursive: true });
    const canonicalRoot = fs.realpathSync.native(assetRoot);
    const outputDirectories = createOutputDirectories({ db, defaultDirectory: root });
    const groups = createGroups({ db, outputDirectories });
    let groupActivityGuard = () => false;
    function objectsFor(ref) {
        if (!ref || ref === outputDirectories.DEFAULT) return canonicalRoot;
        const base = outputDirectories.directory(ref), objects = path.join(base, 'assets');
        return objects;
    }
    function row(id) { return db.prepare('SELECT * FROM assets WHERE id=?').get(uuid(id)); }
    function trustedPath(asset) {
        if (!asset) throw fail('ASSET_PATH_REJECTED');
        try {
            const managedRoot = objectsFor(asset.root_ref);
            if (asset.group_id) {
                const parts = asset.storage_key.split(/[\\/]/);
                if (!['图片','视频'].includes(parts[1]) || !db.prepare('SELECT 1 FROM group_directory_versions WHERE group_id=? AND root_ref=? AND directory_name=?').get(asset.group_id, asset.root_ref, parts[0])) throw fail('ASSET_PATH_REJECTED');
                // Include assets itself and the default root in junction/containment checks.
                const rootDirectory = outputDirectories.directory(asset.root_ref);
                if (!groups.safeDirectory(rootDirectory, ['assets'])) return null;
            }
            return groups.safeFile(managedRoot, asset.storage_key, Boolean(asset.group_id), Boolean(asset.named_legacy));
        } catch (error) {
            if (error.code === 'DIRECTORY_NOT_WRITABLE') return null;
            throw error; // Unsafe links remain explicit errors, never a missing-file bypass.
        }
    }
    function summary(asset) {
        if (!asset)
            return null;
        const exists = Boolean(trustedPath(asset));
        const availability = exists ? (asset.availability === 'missing' ? 'available' : asset.availability) : 'missing';
        if (availability !== asset.availability)
            db.prepare('UPDATE assets SET availability=? WHERE id=?').run(availability, asset.id);
        return { assetId: asset.id, kind: asset.kind, displayName: asset.display_name, mimeType: asset.mime_type,
            byteLength: asset.byte_length, sha256: asset.sha256, width: asset.width, height: asset.height, durationSeconds: asset.duration_seconds,
            validationState: asset.validation_state, availability, createdAt: asset.created_at, previewUrl: '/api/nova/assets/' + asset.id + '/content' };
    }
    function importBuffer(bytes, { mimeType, displayName = 'asset', sourceKind = 'imported', rootRef = null, validation = null } = {}) {
        if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_ASSET_BYTES)
            throw fail('ASSET_SIZE_INVALID');
        const rawMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
        const mime = ({ 'image/jpg': 'image/jpeg', 'audio/mp3': 'audio/mpeg', 'audio/x-wav': 'audio/wav', 'audio/x-m4a': 'audio/mp4' })[rawMime] || rawMime;
        const ext = MIME_EXT[mime];
        if (!ext || !['imported', 'generated', 'legacy'].includes(sourceKind))
            throw fail('ASSET_TYPE_INVALID');
        const kind = mime.split('/')[0];
        const sha = digest(bytes);
        const storageKey = path.join(sha.slice(0, 2), sha + '.' + ext);
        rootRef = rootRef === outputDirectories.DEFAULT ? null : rootRef;
        const objectRoot = objectsFor(rootRef);
        const directory = path.join(objectRoot, sha.slice(0, 2));
        fs.mkdirSync(directory, { recursive: true });
        if (!fs.realpathSync.native(directory).startsWith(objectRoot + path.sep))
            throw fail('ASSET_PATH_REJECTED');
        const destination = path.join(objectRoot, storageKey);
        const existing = db.prepare('SELECT * FROM assets WHERE root_ref IS ? AND group_id IS NULL AND named_legacy=0 AND sha256=? AND mime_type=? AND kind=?').get(rootRef, sha, mime, kind);
        if (fs.existsSync(destination)) {
            if (fs.lstatSync(destination).isSymbolicLink() || digest(fs.readFileSync(destination)) !== sha)
                throw fail('ASSET_FILE_CONFLICT', '受管理文件与记录不一致，原文件已保留。', 409);
        }
        else {
            const temporary = path.join(directory, '.' + randomUUID() + '.part');
            let fd;
            try {
                fd = fs.openSync(temporary, 'wx');
                fs.writeFileSync(fd, bytes);
                fs.fsyncSync(fd);
                fs.closeSync(fd);
                fd = undefined;
                // Atomic, exclusive publication. A collision is never overwritten.
                try {
                    fs.linkSync(temporary, destination);
                }
                catch (error) {
                    if (error.code !== 'EEXIST' || digest(fs.readFileSync(destination)) !== sha)
                        throw error;
                }
            }
            finally {
                if (fd !== undefined)
                    fs.closeSync(fd);
                if (fs.existsSync(temporary))
                    fs.unlinkSync(temporary);
            }
        }
        if (existing) {
            db.prepare("UPDATE assets SET availability='available' WHERE id=?").run(existing.id);
            if (validation) db.prepare("UPDATE assets SET validation_state='verified',width=?,height=?,duration_seconds=? WHERE id=?").run(validation.width, validation.height, validation.durationSeconds ?? null, existing.id);
            return summary(row(existing.id));
        }
        const id = randomUUID();
        const name = path.basename(String(displayName)).replace(/\p{Cc}/gu, '').slice(0, 240) || 'asset';
        const dims = (mime === 'image/png' || mime === 'image/jpeg') ? parseImageDimensions(bytes, mime) : null;
        const width = dims?.width ?? null;
        const height = dims?.height ?? null;
        db.prepare(`INSERT INTO assets(id,kind,storage_key,display_name,mime_type,byte_length,sha256,width,height,source_kind,created_at,root_ref,validation_state,duration_seconds)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, kind, storageKey, name, mime, bytes.length, sha, validation?.width ?? width, validation?.height ?? height, sourceKind, new Date().toISOString(), rootRef, validation ? 'verified' : 'unverified', validation?.durationSeconds ?? null);
        return summary(row(id));
    }
    function publishGrouped(bytes, metadata, location) {
        const objectRoot = objectsFor(location.root_ref), destination = bounded(path.join(objectRoot, location.storage_key));
        const directory = groups.safeDirectory(outputDirectories.directory(location.root_ref || outputDirectories.DEFAULT), ['assets', ...location.storage_key.split(/[\\/]/).slice(0, -1)], true);
        let existing = db.prepare('SELECT * FROM assets WHERE root_ref IS ? AND storage_key=?').get(location.root_ref, location.storage_key);
        if (existing && existing.sha256 !== metadata.sha256) throw fail('ASSET_FILE_CONFLICT', '恢复结果与原输出摘要不一致。', 409);
        if (fs.existsSync(destination)) {
            if (!existing || fs.lstatSync(destination).isSymbolicLink() || digest(fs.readFileSync(destination)) !== metadata.sha256) throw fail('ASSET_FILE_CONFLICT', '目标文件已改变，已有文件保留。', 409);
        }
        // Persist ownership before publication. A crash between file publication and
        // worker checkpoint can therefore recover this exact file and asset identity.
        if (!existing) {
            const id = randomUUID();
            db.prepare(`INSERT INTO assets(id,kind,storage_key,display_name,mime_type,byte_length,sha256,width,height,duration_seconds,source_kind,validation_state,availability,created_at,root_ref,group_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
                .run(id, metadata.mimeType.split('/')[0], location.storage_key, path.basename(location.storage_key), metadata.mimeType, bytes.length, metadata.sha256, metadata.width, metadata.height, metadata.durationSeconds ?? null, 'generated', 'unverified', 'missing', new Date().toISOString(), location.root_ref, location.group_id);
            existing = row(id);
        }
        if (!fs.existsSync(destination)) {
            const temporary = bounded(path.join(directory, '.' + randomUUID() + '.part'));
            let fd;
            try {
                fd = fs.openSync(temporary, 'wx'); fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
                fs.linkSync(temporary, destination);
            } finally { if (fd !== undefined) fs.closeSync(fd); if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
        }
        db.prepare("UPDATE assets SET availability='available',validation_state='verified' WHERE id=?").run(existing.id);
        return summary(row(existing.id));
    }
    function importFile(filePath, options = {}) {
        // Host-only entry. HTTP/IPC callers cannot supply this path.
        const source = fs.realpathSync.native(filePath);
        const stat = fs.statSync(source);
        if (!stat.isFile() || stat.size < 1 || stat.size > MAX_ASSET_BYTES)
            throw fail('ASSET_SIZE_INVALID');
        const mime = options.mimeType || Object.entries(MIME_EXT).find(([, extension]) => '.' + extension === path.extname(source).toLowerCase())?.[0]
            || (/\.jpeg$/i.test(source) ? 'image/jpeg' : null);
        return importBuffer(fs.readFileSync(source), { ...options, mimeType: mime, displayName: options.displayName || path.basename(source) });
    }
    function readAsset(id) {
        const asset = row(id);
        if (!asset)
            throw fail('ASSET_NOT_FOUND', '找不到素材。', 404);
        const file = trustedPath(asset);
        if (!file) {
            db.prepare("UPDATE assets SET availability='missing' WHERE id=?").run(id);
            throw fail('ASSET_MISSING', '素材文件缺失，记录已保留。', 404);
        }
        const bytes = fs.readFileSync(file);
        if (bytes.length !== asset.byte_length || digest(bytes) !== asset.sha256) {
            db.prepare("UPDATE assets SET availability='corrupt' WHERE id=?").run(id);
            throw fail('ASSET_CORRUPT', '素材文件与摘要不符，记录已保留。', 409);
        }
        if(asset.availability!=='available'){db.prepare("UPDATE assets SET availability='available' WHERE id=?").run(id);asset.availability='available';}
        return { bytes, asset: summary(asset) };
    }
    async function openPreviewAsset(id) {
        const asset = row(id);
        if (!asset) throw fail('ASSET_NOT_FOUND', '找不到素材。', 404);
        function mapped(cause) {
            if (cause.code === 'ASSET_CORRUPT') db.prepare("UPDATE assets SET availability='corrupt' WHERE id=?").run(id);
            if (['ENOENT','ENOTDIR','ASSET_MISSING'].includes(cause.code)) {
                db.prepare("UPDATE assets SET availability='missing' WHERE id=?").run(id);
                return fail('ASSET_MISSING', '素材文件缺失，记录已保留。', 404);
            }
            if (cause.statusCode) return cause;
            if (['ENOSPC','EDQUOT','EBUSY','EPERM','ETXTBSY','EACCES','ENAMETOOLONG'].includes(cause.code)) return fileFailure(cause);
            return fail('STORAGE_OPERATION_FAILED', '媒体读取失败，已有文件和记录保留。', 500);
        }
        let opened;
        try {
            const file = trustedPath(asset);
            if (!file) throw fail('ASSET_MISSING');
            if (!Number.isSafeInteger(asset.byte_length) || asset.byte_length < 1 || asset.byte_length > MAX_ASSET_BYTES) throw fail('ASSET_SIZE_INVALID');
            opened = await previewReader.open(file, asset);
            if (asset.availability !== 'available') { db.prepare("UPDATE assets SET availability='available' WHERE id=?").run(id); asset.availability='available'; }
            return { asset: summary(asset), byteLength: opened.byteLength,
                read: async (...args) => { try { return await opened.read(...args); } catch (cause) { throw mapped(cause); } },
                close: () => opened.close() };
        } catch (cause) {
            if (opened) await opened.close().catch(() => {});
            throw mapped(cause);
        }
    }
    function references(items) {
        if (!Array.isArray(items) || items.length > MAX_REFERENCE_ASSETS)
            throw fail('INVALID_ASSET_ORDER');
        return items.map((item, index) => {
            exactKeys(item, ['assetId', 'position', 'role']);
            if (item.position !== index || item.role !== 'reference' || !row(item.assetId))
                throw fail('INVALID_ASSET_ORDER');
            return { assetId: uuid(item.assetId), position: index, role: 'reference' };
        });
    }
    function taskAssets(taskId, role = 'input') {
        if (!['input', 'output'].includes(role))
            throw fail('INVALID_ASSET_ROLE');
        return db.prepare('SELECT a.*,ta.position FROM task_assets ta JOIN assets a ON a.id=ta.asset_id WHERE ta.task_id=? AND ta.role=? ORDER BY ta.position').all(uuid(taskId), role)
            .map(asset => ({ ...summary(asset), position: asset.position, role: role === 'input' ? 'reference' : 'result' }));
    }
    function bindTaskAssets(taskId, items, role = 'input') {
        uuid(taskId);
        const checked = references(items);
        if (!['input', 'output'].includes(role))
            throw fail('INVALID_ASSET_ROLE');
        db.transaction(() => {
            const task = db.prepare('SELECT input_snapshot_json FROM tasks WHERE id=?').get(taskId);
            if (!task)
                throw fail('TASK_NOT_FOUND');
            if (role === 'input' && task.input_snapshot_json && JSON.stringify(JSON.parse(task.input_snapshot_json).inputAssets) !== JSON.stringify(checked))
                throw fail('IMMUTABLE_TASK_INPUTS');
            db.prepare('DELETE FROM task_assets WHERE task_id=? AND role=?').run(taskId, role);
            const insert = db.prepare('INSERT INTO task_assets(task_id,asset_id,role,position) VALUES(?,?,?,?)');
            for (const item of checked)
                insert.run(taskId, item.assetId, role, item.position);
        })();
    }
    function appendTaskEvent(taskId, type, payload = {}) {
        uuid(taskId);
        if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(type))
            throw fail('INVALID_EVENT_TYPE');
        db.prepare('INSERT INTO task_events(task_id,type,payload_json,created_at) VALUES(?,?,?,?)').run(taskId, type, safeJson(payload, 8192), new Date().toISOString());
    }
    function setTaskSnapshot(taskId, snapshot) {
        uuid(taskId);
        exactKeys(snapshot, ['contractVersion', 'localRequestId', 'connectionVersionId', 'capabilityVersionId', 'mode', 'model', 'prompt', 'parameters', 'inputAssets', 'adapterId', 'adapterVersion', 'outputDirectoryVersionId', 'outputRootRef', 'transportRoute', 'groupId', 'groupName', 'groupDirectoryVersionId', 'workName']);
        if (snapshot.contractVersion !== 1 || ![...MODES, 'legacy.plugin'].includes(snapshot.mode) || typeof snapshot.prompt !== 'string' || snapshot.prompt.length > 65536 || typeof snapshot.model !== 'string' || !snapshot.model || snapshot.model.length > 256)
            throw fail('INVALID_TASK_SNAPSHOT');
        for (const field of ['adapterId', 'adapterVersion'])
            if (snapshot[field] !== undefined && (typeof snapshot[field] !== 'string' || snapshot[field].length > 128))
                throw fail('INVALID_TASK_SNAPSHOT');
        if (snapshot.workName !== undefined) snapshot = { ...snapshot, workName: normalizeWorkName(snapshot.workName) };
        const input = references(snapshot.inputAssets || []);
        for (const field of ['localRequestId', 'connectionVersionId', 'capabilityVersionId', 'outputDirectoryVersionId', 'outputRootRef', 'groupId', 'groupDirectoryVersionId'])
            if (snapshot[field] != null)
                uuid(snapshot[field]);
        if(snapshot.transportRoute!==undefined)require('../connections/route-policy').snapshot(snapshot.transportRoute);
        const json = JSON.stringify({ ...snapshot, inputAssets: input });
        if (Buffer.byteLength(json) > 262144)
            throw fail('STORAGE_INPUT_TOO_LARGE');
        safeJson(snapshot.parameters || {});
        db.transaction(() => {
            const task = db.prepare('SELECT input_snapshot_json FROM tasks WHERE id=?').get(taskId);
            if (!task)
                throw fail('TASK_NOT_FOUND');
            if (task.input_snapshot_json) {
                if (task.input_snapshot_json !== json)
                    throw fail('IMMUTABLE_TASK_SNAPSHOT');
                return;
            }
            db.prepare(`UPDATE tasks SET input_snapshot_json=?,local_request_id=?,connection_version_id=?,capability_version_id=?,adapter_id=?,adapter_version=?,output_directory_version_id=?,output_root_ref=? WHERE id=?`)
                .run(json, snapshot.localRequestId || null, snapshot.connectionVersionId || null, snapshot.capabilityVersionId || null, snapshot.adapterId || null, snapshot.adapterVersion || null, snapshot.outputDirectoryVersionId || null, snapshot.outputRootRef || null, taskId);
            groups.attach(taskId, snapshot);
            bindTaskAssets(taskId, input);
        })();
    }
    const hasDraftSourceColumn = Boolean(db.prepare("SELECT 1 FROM pragma_table_info('drafts') WHERE name='source_connection_id'").get());
    const hasGroupDraftSourceColumn = Boolean(db.prepare("SELECT 1 FROM pragma_table_info('group_drafts') WHERE name='source_connection_id'").get());
    function getDraft(mode, groupId = DEFAULT_GROUP) {
        const group = groups.get(groupId);
        if (group.id !== DEFAULT_GROUP) return getGroupDraft(mode, group.id);
        if (!MODES.has(mode))
            throw fail('INVALID_DRAFT_MODE');
        const draft = db.prepare('SELECT * FROM drafts WHERE mode=?').get(mode);
        if (!draft)
            return { mode, groupId: DEFAULT_GROUP, workName: '', prompt: '', model: '', parameters: {}, inputAssets: [], ...(hasDraftSourceColumn ? { sourceConnectionId: null } : {}), revision: 0, updatedAt: null };
        const assets = db.prepare('SELECT a.*,da.position FROM draft_assets da JOIN assets a ON a.id=da.asset_id WHERE da.mode=? ORDER BY da.position').all(mode);
        return { mode, groupId: DEFAULT_GROUP, workName: draft.work_name || '', prompt: draft.prompt, model: draft.model, parameters: JSON.parse(draft.parameters_json), ...(hasDraftSourceColumn ? { sourceConnectionId: draft.source_connection_id || null } : {}), revision: draft.revision, updatedAt: draft.updated_at,
            inputAssets: assets.map(asset => ({ ...summary(asset), position: asset.position, role: 'reference' })) };
    }
    function putDraft(mode, value, groupId = DEFAULT_GROUP) {
        const group = groups.get(groupId);
        if (group.id !== DEFAULT_GROUP) return putGroupDraft(mode, value, group.id);
        if (!MODES.has(mode))
            throw fail('INVALID_DRAFT_MODE');
        exactKeys(value, ['workName', 'prompt', 'model', 'parameters', 'inputAssets', 'expectedRevision', 'sourceConnectionId']);
        if (typeof value.prompt !== 'string' || value.prompt.length > 65536 || typeof value.model !== 'string' || value.model.length > 256)
            throw fail('INVALID_DRAFT');
        if (value.sourceConnectionId !== undefined && value.sourceConnectionId !== null) uuid(value.sourceConnectionId);
        const workName = value.workName === undefined ? undefined : normalizeWorkName(value.workName);
        const parameters = safeJson(value.parameters || {});
        const input = references(value.inputAssets || []);
        db.transaction(() => {
            const previous = db.prepare(hasDraftSourceColumn ? 'SELECT revision,work_name,source_connection_id FROM drafts WHERE mode=?' : 'SELECT revision,work_name FROM drafts WHERE mode=?').get(mode);
            if (value.expectedRevision !== undefined && value.expectedRevision !== (previous?.revision || 0))
                throw fail('DRAFT_REVISION_CONFLICT', '草稿已更新，请先读取最新版本。', 409);
            if (hasDraftSourceColumn) {
                const sourceConn = value.sourceConnectionId === undefined ? (previous?.source_connection_id ?? null) : value.sourceConnectionId;
                db.prepare(`INSERT INTO drafts(mode,prompt,model,parameters_json,revision,updated_at,work_name,source_connection_id) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(mode) DO UPDATE SET prompt=excluded.prompt,model=excluded.model,parameters_json=excluded.parameters_json,revision=excluded.revision,updated_at=excluded.updated_at,work_name=excluded.work_name,source_connection_id=excluded.source_connection_id`)
                    .run(mode, value.prompt, value.model, parameters, (previous?.revision || 0) + 1, new Date().toISOString(), workName ?? previous?.work_name ?? '', sourceConn);
            } else {
                db.prepare(`INSERT INTO drafts(mode,prompt,model,parameters_json,revision,updated_at,work_name) VALUES(?,?,?,?,?,?,?) ON CONFLICT(mode) DO UPDATE SET prompt=excluded.prompt,model=excluded.model,parameters_json=excluded.parameters_json,revision=excluded.revision,updated_at=excluded.updated_at,work_name=excluded.work_name`)
                    .run(mode, value.prompt, value.model, parameters, (previous?.revision || 0) + 1, new Date().toISOString(), workName ?? previous?.work_name ?? '');
            }
            db.prepare('DELETE FROM draft_assets WHERE mode=?').run(mode);
            const insert = db.prepare('INSERT INTO draft_assets VALUES(?,?,?)');
            for (const item of input)
                insert.run(mode, item.assetId, item.position);
        })();
        return getDraft(mode);
    }
    function getGroupDraft(mode, groupId) {
        if (!MODES.has(mode)) throw fail('INVALID_DRAFT_MODE');
        const draft = db.prepare('SELECT * FROM group_drafts WHERE group_id=? AND mode=?').get(groupId, mode);
        if (!draft) return { mode, groupId, workName: '', prompt: '', model: '', parameters: {}, inputAssets: [], ...(hasGroupDraftSourceColumn ? { sourceConnectionId: null } : {}), revision: 0, updatedAt: null };
        const assets = db.prepare('SELECT a.*,da.position FROM group_draft_assets da JOIN assets a ON a.id=da.asset_id WHERE da.group_id=? AND da.mode=? ORDER BY da.position').all(groupId, mode);
        return { mode, groupId, workName: draft.work_name || '', prompt: draft.prompt, model: draft.model, parameters: JSON.parse(draft.parameters_json), ...(hasGroupDraftSourceColumn ? { sourceConnectionId: draft.source_connection_id || null } : {}), revision: draft.revision, updatedAt: draft.updated_at,
            inputAssets: assets.map(asset => ({ ...summary(asset), position: asset.position, role: 'reference' })) };
    }
    function putGroupDraft(mode, value, groupId) {
        if (!MODES.has(mode)) throw fail('INVALID_DRAFT_MODE');
        exactKeys(value, ['workName','prompt','model','parameters','inputAssets','expectedRevision','sourceConnectionId']);
        if (typeof value.prompt !== 'string' || value.prompt.length > 65536 || typeof value.model !== 'string' || value.model.length > 256) throw fail('INVALID_DRAFT');
        if (value.sourceConnectionId !== undefined && value.sourceConnectionId !== null) uuid(value.sourceConnectionId);
        const workName = value.workName === undefined ? undefined : normalizeWorkName(value.workName);
        const parameters = safeJson(value.parameters || {}), input = references(value.inputAssets || []);
        db.transaction(() => {
            const previous = db.prepare(hasGroupDraftSourceColumn ? 'SELECT revision,work_name,source_connection_id FROM group_drafts WHERE group_id=? AND mode=?' : 'SELECT revision,work_name FROM group_drafts WHERE group_id=? AND mode=?').get(groupId, mode);
            if (value.expectedRevision !== undefined && value.expectedRevision !== (previous?.revision || 0)) throw fail('DRAFT_REVISION_CONFLICT', '草稿已更新，请先读取最新版本。', 409);
            if (hasGroupDraftSourceColumn) {
                const sourceConn = value.sourceConnectionId === undefined ? (previous?.source_connection_id ?? null) : value.sourceConnectionId;
                db.prepare('INSERT INTO group_drafts(group_id,mode,prompt,model,parameters_json,revision,updated_at,work_name,source_connection_id) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(group_id,mode) DO UPDATE SET prompt=excluded.prompt,model=excluded.model,parameters_json=excluded.parameters_json,revision=excluded.revision,updated_at=excluded.updated_at,work_name=excluded.work_name,source_connection_id=excluded.source_connection_id').run(groupId, mode, value.prompt, value.model, parameters, (previous?.revision || 0) + 1, new Date().toISOString(), workName ?? previous?.work_name ?? '', sourceConn);
            } else {
                db.prepare('INSERT INTO group_drafts(group_id,mode,prompt,model,parameters_json,revision,updated_at,work_name) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(group_id,mode) DO UPDATE SET prompt=excluded.prompt,model=excluded.model,parameters_json=excluded.parameters_json,revision=excluded.revision,updated_at=excluded.updated_at,work_name=excluded.work_name').run(groupId, mode, value.prompt, value.model, parameters, (previous?.revision || 0) + 1, new Date().toISOString(), workName ?? previous?.work_name ?? '');
            }
            db.prepare('DELETE FROM group_draft_assets WHERE group_id=? AND mode=?').run(groupId, mode);
            const insert = db.prepare('INSERT INTO group_draft_assets VALUES(?,?,?,?)');
            for (const item of input) insert.run(groupId, mode, item.assetId, item.position);
        })();
        return getGroupDraft(mode, groupId);
    }
    function putSetting(key, value) {
        exactKeys(value, ['value', 'expectedRevision']);
        if (!['theme', 'workspace', 'onboarding', 'taskExecution', 'editor'].includes(key))
            throw fail('INVALID_SETTING_KEY');
        if (key === 'editor' && !validEditorSettings(value.value)) throw fail('INVALID_SETTING_VALUE');
        if (key === 'taskExecution') value = { ...value, value: normalizeExecutionSettings(value.value, getSetting(key).value) };
        if (key === 'theme' && !['system', 'light', 'dark'].includes(value.value))
            throw fail('INVALID_SETTING_VALUE');
        if (key === 'workspace') {
            exactKeys(value.value, ['wideMode', 'activeMode', 'activePage', 'returnPage', 'recentVideoTaskLimit', 'activeGroupId']);
            if (value.value.activeGroupId !== undefined) groups.get(value.value.activeGroupId);
            if (value.value.recentVideoTaskLimit !== undefined && (!Number.isInteger(value.value.recentVideoTaskLimit) || value.value.recentVideoTaskLimit < 1 || value.value.recentVideoTaskLimit > 100))
                throw fail('INVALID_SETTING_VALUE');
            if (value.value.wideMode !== undefined && typeof value.value.wideMode !== 'boolean')
                throw fail('INVALID_SETTING_VALUE');
            if (value.value.activeMode !== undefined && !MODES.has(value.value.activeMode))
                throw fail('INVALID_SETTING_VALUE');
        }
        if (key === 'workspace' && value.value.activePage !== undefined && !['image','video','editor','library','settings'].includes(value.value.activePage)) throw fail('INVALID_SETTING_VALUE');
        if (key === 'workspace' && value.value.returnPage !== undefined && !['image','video','editor','library'].includes(value.value.returnPage)) throw fail('INVALID_SETTING_VALUE');
        if (key === 'onboarding') {
            exactKeys(value.value, ['dismissed', 'step']);
            if (value.value.dismissed !== undefined && typeof value.value.dismissed !== 'boolean')
                throw fail('INVALID_SETTING_VALUE');
            if (value.value.step !== undefined && (typeof value.value.step !== 'string' || value.value.step.length > 64))
                throw fail('INVALID_SETTING_VALUE');
        }
        const json = safeJson(value.value);
        db.transaction(() => {
            const previous = db.prepare('SELECT revision FROM app_settings WHERE key=?').get(key);
            if (value.expectedRevision !== undefined && value.expectedRevision !== (previous?.revision || 0))
                throw fail('SETTING_REVISION_CONFLICT', '设置已更新。', 409);
            db.prepare(`INSERT INTO app_settings VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=excluded.revision,updated_at=excluded.updated_at`).run(key, json, (previous?.revision || 0) + 1, new Date().toISOString());
        })();
        return getSetting(key);
    }
    function getSetting(key) {
        if (!['theme', 'workspace', 'onboarding', 'taskExecution', 'editor'].includes(key))
            throw fail('INVALID_SETTING_KEY');
        const item = db.prepare('SELECT * FROM app_settings WHERE key=?').get(key);
        const result = item ? { key, value: JSON.parse(item.value_json), revision: item.revision, updatedAt: item.updated_at } : { key, value: key === 'taskExecution' ? { ...DEFAULT_EXECUTION_SETTINGS } : null, revision: 0, updatedAt: null };
        if (key === 'taskExecution') result.value = normalizeExecutionSettings(result.value);
        if (key === 'editor') result.value = normalizeEditorSettings(result.value);
        return result;
    }
    function linkLegacyAsset(kind, relativeKey, assetId) {
        if (!['image', 'plugin-media'].includes(kind) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(relativeKey) || relativeKey.includes('..'))
            throw fail('INVALID_LEGACY_ASSET');
        const asset = summary(row(assetId));
        if (!asset)
            throw fail('ASSET_NOT_FOUND');
        const existing = db.prepare('SELECT asset_id FROM asset_legacy_links WHERE kind=? AND relative_key=?').get(kind, relativeKey);
        if (existing && existing.asset_id !== asset.assetId)
            throw fail('LEGACY_ASSET_CONFLICT', '原素材映射冲突，未覆盖。', 409);
        db.prepare('INSERT OR IGNORE INTO asset_legacy_links VALUES(?,?,?)').run(kind, relativeKey, asset.assetId);
        if (kind === 'image') {
            const match = relativeKey.match(/^([a-f0-9-]{36})-(\d+)-(\d+)\./i);
            if (match && db.prepare('SELECT 1 FROM tasks WHERE id=?').get(match[1])) {
                const links = db.prepare("SELECT relative_key,asset_id FROM asset_legacy_links WHERE kind='image' AND relative_key LIKE ?").all(match[1] + '-%')
                    .map(link => ({ ...link, parts: link.relative_key.match(/^[a-f0-9-]{36}-(\d+)-(\d+)\./i) })).filter(link => link.parts)
                    .sort((a, b) => Number(a.parts[1]) - Number(b.parts[1]) || Number(a.parts[2]) - Number(b.parts[2]));
                bindTaskAssets(match[1], links.map((link, position) => ({ assetId: link.asset_id, position, role: 'reference' })), 'output');
            }
        }
        return asset;
    }
    function registerLegacyFile(kind, relativeKey, sourcePath, mimeType) {
        return db.transaction(() => linkLegacyAsset(kind, relativeKey, importFile(sourcePath, { mimeType, displayName: relativeKey, sourceKind: 'legacy' }).assetId))();
    }
    function legacyAsset(kind, relativeKey) { const link = db.prepare('SELECT asset_id FROM asset_legacy_links WHERE kind=? AND relative_key=?').get(kind, relativeKey); return link ? summary(row(link.asset_id)) : null; }
    function legacyImage(taskId, index) {
        uuid(taskId);
        if (!Number.isInteger(index) || index < 0)
            throw fail('INVALID_IMAGE_INDEX');
        const link = db.prepare("SELECT asset_id FROM asset_legacy_links WHERE kind='image' AND relative_key LIKE ? ORDER BY relative_key LIMIT 1").get(taskId + '-' + index + '-%');
        return link ? summary(row(link.asset_id)) : null;
    }
    let recoveryResolver=()=>({canRetryDownload:false,recoveryKind:'none',recoveryReason:null});
    function record(task) {
        let request = {};
        try {
            request = JSON.parse(task.input_snapshot_json || task.request_json);
        }
        catch { /* Preserve unreadable legacy metadata without inventing fields. */ }
        const membership = groups.membership(task.id);
        const groupRoot = membership?.root_ref ? db.prepare('SELECT directory FROM storage_roots WHERE id=?').get(membership.root_ref) : null;
        const rootRow = db.prepare('SELECT directory FROM storage_roots WHERE id=?').get(task.output_root_ref || outputDirectories.DEFAULT);
        const downloadAttempt = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_download_attempts'").get() ? db.prepare('SELECT *, (SELECT count(*) FROM task_download_attempts older WHERE older.task_id=task_download_attempts.task_id AND older.rowid<=task_download_attempts.rowid) AS attempt_number FROM task_download_attempts WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(task.id) : null;
        const recovery=recoveryResolver(task),inputs=taskAssets(task.id),outputs=taskAssets(task.id,'output');
        const revision=db.prepare('SELECT revision FROM tasks WHERE id=?').get(task.id)?.revision||0;
        return { transportRoute:task.transport_route_json?JSON.parse(task.transport_route_json):request.transportRoute||null,revision,...recovery, ...taskFields(task, request, downloadAttempt), removedFromWorkbench: Boolean(db.prepare('SELECT 1 FROM workbench_removed_tasks WHERE task_id=?').get(task.id)), prompt: typeof request.prompt === 'string' ? request.prompt : '', model: typeof request.model === 'string' ? request.model : '', parameters: request.parameters || {}, capabilityVersionId: task.capability_version_id,
            downloadProgress: downloadAttempt ? liveDownloadProgress.get(downloadAttempt.id) || (downloadAttempt.progress_json ? JSON.parse(downloadAttempt.progress_json) : null) : null,
            downloadAttempt: downloadAttempt ? { transportRoute:downloadAttempt.transport_route_json?JSON.parse(downloadAttempt.transport_route_json):null,id:downloadAttempt.id,attemptNumber:downloadAttempt.attempt_number,queuedAt:downloadAttempt.queued_at,active:downloadAttempt.outcome===null,startedAt:downloadAttempt.started_at,deadlineAt:downloadAttempt.deadline_at,timeoutSeconds:downloadAttempt.timeout_seconds,outcome:downloadAttempt.outcome,finishedAt:downloadAttempt.finished_at } : null,
            workName: task.work_name ?? (typeof request.workName === 'string' ? request.workName : ''), submittedWorkName: typeof request.workName === 'string' ? request.workName : '', nameRevision: task.work_name_revision || 0,
            savedAt: task.saved_at || null, taskCategory: task.display_category || queries.categoryFor(task.id),
            groupRevision: membership?.revision || 1,
            groupId: membership?.group_id || DEFAULT_GROUP, groupName: membership?.name || '未分组', submittedGroupId: request.groupId || DEFAULT_GROUP, submittedGroupName: request.groupName || '未分组',
            outputLocation: groupRoot ? path.join(groupRoot.directory, 'assets', membership.directory_name, task.execution_media_kind === 'image' || request.mode?.startsWith('image.') ? '图片' : '视频') : rootRow?.directory || null,
            inputAssets: inputs, outputAssets: outputs };
    }
    const groupMoves = require('./group-moves').createGroupMoves({ db, groups, outputDirectories, trustedPath, isTaskExecutionActive: id => groupActivityGuard(id) });
    function freezeSubmission(snapshot) { groupMoves.recover({ groupId: snapshot.groupId || DEFAULT_GROUP }); return groups.freeze(snapshot); }
    const queries = require('./workbench-query').createWorkbenchQueries({ db, record, group: id => groups.get(id), fail });
    const listTasks = options => queries.listTasks(options);
    const importFiles = files => { if (!Array.isArray(files) || files.length > MAX_REFERENCE_ASSETS)
        throw fail('INVALID_IMPORT_SELECTION'); return db.transaction(() => files.map(file => importFile(file)))(); };
    const service = {
        setRecoveryResolver: resolver=>{recoveryResolver=resolver;},
        setLiveDownloadProgress: (id,value) => value ? liveDownloadProgress.set(id,value) : liveDownloadProgress.delete(id), importBuffer, importFile, importFiles, readAsset, openPreviewAsset, getAsset: id => summary(row(id)), bindTaskAssets, taskAssets, appendTaskEvent, setTaskSnapshot,
        outputDirectory: () => outputDirectories.current(), checkOutputDirectory: () => outputDirectories.checkCurrent(), selectOutputDirectory: directory => outputDirectories.select(directory),
        groups: () => {
            const value=groups.list(), recovery=groupMoves.recoveryStatus();
            return { ...value, recovery: recovery.unresolved, items:value.items.map(group=>({ ...group, ...queries.counts(group.groupId), recoveryRequired:recovery.unresolved.some(op=>op.groupIds.includes(group.groupId)) })) };
        },
        createGroup: value => { groupMoves.recover(); return groups.create(value); },
        checkTaskGroupReady: task => groupMoves.recover({taskId:task.id,groupId:groups.membership(task.id)?.group_id}),
        setGroupActivityGuard: guard => { groupActivityGuard=guard; }, recoverGroupOperations: () => groupMoves.recover(),
        moveTaskToGroup: (id,value) => { const result=groupMoves.moveTask(id,value); return { ...result, task:record(db.prepare('SELECT * FROM tasks WHERE id=?').get(uuid(id))) }; },
        renameTaskWork: (id,value) => { const result=groupMoves.renameTaskWork(id,value); return { ...result, task:record(db.prepare('SELECT * FROM tasks WHERE id=?').get(uuid(id))) }; },
        renameGroup: (id,value) => { const result=groupMoves.renameGroup(id,value); return { ...result, group:{ ...groups.view(groups.get(id)), ...queries.counts(id) } }; },
        archiveGroup: (id,value) => { const result=groupMoves.archiveGroup(id,value); return { ...result, group:{ ...groups.view(groups.get(id)), ...queries.counts(id) } }; },
        deleteGroup: id => groupMoves.deleteGroup(id), previewHistoryGroups: value => groupMoves.previewHistory(value), organizeHistoryGroups: value => groupMoves.organizeHistory(value),
        freezeOutputDirectory: snapshot => freezeSubmission(snapshot),
        checkTaskOutputDirectory: task => { const snapshot = JSON.parse(task.input_snapshot_json || '{}'); if (snapshot.groupDirectoryVersionId) freezeSubmission(snapshot); },
        downloadDirectory: rootRef => {
            const directory = groups.safeDirectory(outputDirectories.directory(rootRef || outputDirectories.DEFAULT), ['.nova-parts'], true);
            bounded(path.join(directory, '00000000-0000-4000-8000-000000000000.part'));
            return directory;
        },
        publishVerifiedFile: (file, metadata, rootRef, output) => {
            const bytes = fs.readFileSync(file);
            if (digest(bytes) !== metadata.sha256) throw fail('ASSET_CORRUPT');
            if (!Number.isInteger(metadata.width) || !Number.isInteger(metadata.height) || metadata.width < 1 || metadata.height < 1) throw fail('MEDIA_INVALID');
            if (output?.task) {
                groupMoves.recover({taskId:output.task.id,groupId:groups.membership(output.task.id)?.group_id});
                const ext = MIME_EXT[metadata.mimeType], location = groups.location(output.task, output.position, ext);
                if (location) return publishGrouped(bytes, metadata, location);
            }
            return importBuffer(bytes, { mimeType: metadata.mimeType, sourceKind: 'generated', rootRef, validation: metadata });
        },
        getDraft, putDraft, getSetting, putSetting, registerLegacyFile, linkLegacyAsset, legacyAsset, legacyImage, listTasks,
        createDiagnostics: runtime => require('./diagnostics').createDiagnostics(db, runtime),
        allowDiagnosticDestination: destination => {
            const normalized = path.resolve(destination).toLowerCase();
            const roots = [path.dirname(db.name), root, ...db.prepare('SELECT directory FROM storage_roots').all().map(item => item.directory)];
            return roots.every(directory => { let canonical;try {canonical=fs.realpathSync.native(directory);} catch(error) {if(!['ENOENT','ENOTDIR'].includes(error.code))throw error;canonical=path.resolve(directory);} const protectedRoot=canonical.toLowerCase(),relative=path.relative(protectedRoot,normalized);return relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative); });
        },
        getTask: id => { const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(uuid(id)); return task ? record(task) : null; },
        ...require('./workbench-library').createWorkbenchLibrary({ db, getTask: id => { const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(uuid(id)); return task ? record(task) : null; }, readAsset, trustedPath, row, freeze: snapshot => freezeSubmission(snapshot) }),
        events: id => db.prepare('SELECT id,type,payload_json,created_at FROM task_events WHERE task_id=? ORDER BY id').all(uuid(id)).map(item => ({ id: item.id, type: item.type, payload: JSON.parse(item.payload_json), createdAt: item.created_at })),
        resolveAssetPath: id => { const asset = row(id); if (!asset)
            throw fail('ASSET_NOT_FOUND', '找不到素材。', 404); const file = trustedPath(asset); if (!file)
            throw fail('ASSET_MISSING', '素材文件缺失。', 404); return file; },
        countReferences: id => db.prepare('SELECT (SELECT count(*) FROM task_assets WHERE asset_id=?) + (SELECT count(*) FROM draft_assets WHERE asset_id=?) + (SELECT count(*) FROM group_draft_assets WHERE asset_id=?) AS n').get(uuid(id), id, id).n,
        deleteTaskHistory: id => db.transaction(() => { uuid(id); db.prepare('DELETE FROM task_items WHERE task_id=?').run(id); db.prepare('DELETE FROM tasks WHERE id=?').run(id); })(),
    };
    return Object.fromEntries(Object.entries(service).map(([name, method]) => [name, (...args) => {
            try {
                return method(...args);
            }
            catch (cause) {
                if (cause.statusCode)
                    throw cause;
                if (['ENOSPC','EDQUOT','EBUSY','EPERM','ETXTBSY','EACCES','ENOENT','ENOTDIR','ENAMETOOLONG'].includes(cause.code)) throw fileFailure(cause);
                throw Object.assign(fail('STORAGE_OPERATION_FAILED', '存储操作失败，已有记录和文件保留。', 500), { cause });
            }
        }]));
}
module.exports = { createWorkbenchStore, UUID, MODES, MIME_EXT, MAX_ASSET_BYTES, fail, safeJson };
