'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { randomUUID, createHash, randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const Database = require('better-sqlite3');
const { migrateDatabase, MIGRATIONS } = require('../storage/migrations');
const { createConnectionService } = require('../connections/service');
const { OPENSOSEN_URL, TOAPIS_URL } = require('../connections/capabilities');
const catalog = require('../connections/model-catalog');
const videoRules = require('../connections/video-rules');
const { createCredentialVault } = require('../../desktop/credential-vault.cjs');
const { registerDesktopIpc } = require('../../desktop/ipc.cjs');
const { validateToapisImageBytes, parseImageDimensions } = require('../tasks/image-constraints');
const { buildSubmitBody, rolesForMode, sanitizeBilling } = require('../tasks/toapis-video-adapter');

const KEY_OPEN = 'synthetic-opensosen-key-A1';
const KEY_TOAPIS_1 = 'synthetic-toapis-key-B1';
const KEY_TOAPIS_2 = 'synthetic-toapis-key-B2';

function fakeSafeStorage() {
    const key = createHash('sha256').update('synthetic-toapis-test-safe-storage').digest();
    return {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => 'test_crypto',
        encryptString(value) {
            const iv = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', key, iv);
            const enc = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
            return Buffer.concat([iv, cipher.getAuthTag(), enc]);
        },
        decryptString(bytes) {
            const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
            decipher.setAuthTag(bytes.subarray(12, 28));
            return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
        },
    };
}

function cleanup(directory) {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function makePng(width, height) {
    // Minimal PNG header + IHDR chunk (exact valid PNG dimensions for unit tests)
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdrLen = Buffer.alloc(4); ihdrLen.writeUInt32BE(13, 0);
    const ihdrType = Buffer.from('IHDR', 'ascii');
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(width, 0);
    ihdrData.writeUInt32BE(height, 4);
    ihdrData[8] = 8; ihdrData[9] = 2;
    const crc = Buffer.alloc(4);
    return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

function makeJpeg(width, height) {
    // Minimal JPEG SOI + SOF0 segment + EOI
    const soi = Buffer.from([0xff, 0xd8]);
    const sof0 = Buffer.alloc(11);
    sof0[0] = 0xff; sof0[1] = 0xc0;
    sof0.writeUInt16BE(9, 2);
    sof0[4] = 8;
    sof0.writeUInt16BE(height, 5);
    sof0.writeUInt16BE(width, 7);
    sof0[9] = 3;
    const eoi = Buffer.from([0xff, 0xd9]);
    return Buffer.concat([soi, sof0, eoi]);
}

async function setup(t, { fetchImpl, migrations = MIGRATIONS } = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toapis-conn-'));
    const dbPath = path.join(directory, 'tasks.sqlite');
    const db = new Database(dbPath);
    await migrateDatabase({ db, dbPath, migrations });
    const safeStorage = fakeSafeStorage();
    const vault = createCredentialVault({ db, safeStorage });
    const calls = [];
    const defaultFetch = async (url, init) => {
        const parsed = new URL(url);
        calls.push({ url: String(url), pathname: parsed.pathname, search: parsed.search, authorization: init?.headers?.Authorization });
        if (parsed.pathname === '/api/pricing') return Response.json({ data: [] });
        if (parsed.origin === 'https://api.toapis.cn') {
            if (parsed.pathname === '/mcp') return new Response('Not Found', { status: 404 });
            if (parsed.pathname + parsed.search === '/v1/models?type=image') {
                return Response.json({ success: true, object: 'list', data: [] });
            }
            assert.equal(parsed.pathname + parsed.search, '/v1/models?type=video');
            return Response.json({
                success: true,
                object: 'list',
                data: [
                    { id: 'MiniMax-H3', supported_endpoint_types: ['openai-video'] },
                    { id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] },
                    { id: 'MiniMax-H3-Highspeed', supported_endpoint_types: ['openai-video'] },
                    { id: 'MiniMax-H3-Max-Turbo', supported_endpoint_types: ['openai-video'] },
                    { id: 'sora-2', supported_endpoint_types: ['openai-video'] },
                    { id: 'gpt-4o-chat', supported_endpoint_types: ['openai'] },
                    { id: 'gemini-3-pro-image-preview', supported_endpoint_types: ['image-generation'] },
                ],
            });
        }
        return Response.json({
            data: [
                { id: 'gpt-image-2.5-flare', supported_endpoint_types: ['image-generation'] },
                { id: 'grok-imagine-video-1.5-6s', supported_endpoint_types: ['video-generation'] },
            ],
        });
    };
    const service = createConnectionService({ db, vault, fetchImpl: fetchImpl || defaultFetch });
    t.after(() => { db.close(); cleanup(directory); });
    return { directory, dbPath, db, vault, safeStorage, service, calls };
}

test('ToAPIs preset enforces exact China HTTPS URL, queries /v1/models?type=video, isolates keys and separates classification from H3 submission', async t => {
    const f = await setup(t);
    assert.throws(() => f.service.save({ provider: 'toapis', baseUrl: 'https://api.toapis.com/v1', apiKey: KEY_TOAPIS_1 }), { code: 'CONNECTION_URL_INVALID' });
    assert.throws(() => f.service.save({ provider: 'toapis', baseUrl: 'https://evil.invalid/v1', apiKey: KEY_TOAPIS_1 }), { code: 'CONNECTION_URL_INVALID' });

    const toapis1 = f.service.save({ provider: 'toapis', displayName: 'ToAPIs 主号', apiKey: KEY_TOAPIS_1 });
    const toapis2 = f.service.save({ provider: 'toapis', displayName: 'ToAPIs 备用', apiKey: KEY_TOAPIS_2 });
    assert.equal(toapis1.baseUrl, TOAPIS_URL);
    assert.equal(toapis1.routeSupported, false);
    assert.equal(toapis1.route, null);
    assert.notEqual(toapis1.connectionId, toapis2.connectionId);

    // Changing provider or origin never reuses an old credential.
    assert.throws(() => f.service.save({ connectionId: toapis1.connectionId, expectedVersionId: toapis1.connectionVersionId, provider: 'opensosen', baseUrl: OPENSOSEN_URL }), { code: 'CREDENTIAL_REQUIRED' });

    const checked = await f.service.check(toapis1.connectionId, { connectionVersionId: toapis1.connectionVersionId, force: true });
    assert.equal(checked.connection.validationState, 'verified');
    assert.equal(checked.catalogSource, 'http_fallback');
    const videoCall = f.calls.find(c => c.pathname + c.search === '/v1/models?type=video');
    assert.ok(videoCall);
    assert.equal(videoCall.authorization, 'Bearer ' + KEY_TOAPIS_1);

    // Exactly three H3 models are submissionEnabled; unsupported video models are visible but disabled; image/chat models are never H3.
    const byId = Object.fromEntries(checked.models.map(m => [m.model, m]));
    for (const h3 of ['MiniMax-H3', 'MiniMax-H3-Lite', 'MiniMax-H3-Highspeed']) {
        assert.equal(byId[h3].visibility, 'visible');
        assert.deepEqual(byId[h3].categories, ['video']);
        assert.equal(byId[h3].submissionEnabledByKind.video, true);
    }
    assert.equal(byId['MiniMax-H3-Max-Turbo'].visibility, 'visible');
    assert.equal(byId['MiniMax-H3-Max-Turbo'].submissionEnabledByKind.video, false);
    assert.equal(byId['sora-2'].visibility, 'visible');
    assert.equal(byId['sora-2'].submissionEnabledByKind.video, false);
    assert.deepEqual(byId['gpt-4o-chat'].categories, []);
    assert.equal(byId['gpt-4o-chat'].submissionEnabled, false);
    assert.deepEqual(byId['gemini-3-pro-image-preview'].categories, ['image']);
    assert.equal(byId['gemini-3-pro-image-preview'].submissionEnabledByKind.video, false);

    // Legal empty list vs error response
    let emptyMode = true;
    const f2 = await setup(t, {
        fetchImpl: async () => emptyMode
            ? Response.json({ success: true, object: 'list', data: [] })
            : Response.json({ success: false, message: 'upstream temporary error' }),
    });
    const conn = f2.service.save({ provider: 'toapis', apiKey: KEY_TOAPIS_1 });
    const emptyRes = await f2.service.check(conn.connectionId, { connectionVersionId: conn.connectionVersionId, force: true });
    assert.equal(emptyRes.connection.validationState, 'verified');
    assert.ok(emptyRes.models.every(m => m.visibility === 'absent'));
    emptyMode = false;
    const failRes = await f2.service.check(conn.connectionId, { connectionVersionId: conn.connectionVersionId, force: true });
    assert.equal(failRes.connection.validationState, 'models_invalid');
    assert.equal(failRes.connection.errorCode, 'MODEL_LIST_INVALID');

    // No plaintext credentials in SQLite file
    const rawDb = fs.readFileSync(f.dbPath);
    assert.equal(rawDb.includes(Buffer.from(KEY_TOAPIS_1)), false);
    assert.equal(rawDb.includes(Buffer.from(KEY_TOAPIS_2)), false);
});

test('atomic purpose defaults split image (OpenSosen) and video (ToAPIs), reject CAS conflicts and invalid pairs, and never fall back when cleared', async t => {
    const f = await setup(t);
    const open = f.service.save({ provider: 'opensosen', displayName: 'OpenSosen 图片', apiKey: KEY_OPEN });
    const toapis = f.service.save({ provider: 'toapis', displayName: 'ToAPIs 视频', apiKey: KEY_TOAPIS_1 });
    await f.service.check(open.connectionId, { connectionVersionId: open.connectionVersionId, force: true });
    await f.service.check(toapis.connectionId, { connectionVersionId: toapis.connectionVersionId, force: true });

    // Reject atomic save if one side is invalid (no partial write)
    assert.throws(() => f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: open.connectionId,
        imageModel: 'gpt-image-2.5-flare',
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3-Max-Turbo',
    }), { code: 'PURPOSE_DEFAULT_INVALID' });
    assert.equal(f.service.purposeDefaults().revision, 0);

    // Reject ToAPIs as image default
    assert.throws(() => f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: toapis.connectionId,
        imageModel: 'MiniMax-H3',
        videoConnectionId: null,
        videoModel: null,
    }), { code: 'PURPOSE_DEFAULT_INVALID' });

    // Atomic save: OpenSosen image + ToAPIs video
    const saved = f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: open.connectionId,
        imageModel: 'gpt-image-2.5-flare',
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3',
    });
    assert.equal(saved.purposeDefaults.revision, 1);
    assert.equal(saved.purposeDefaults.explicit, true);
    assert.equal(saved.purposeDefaults.image.connectionId, open.connectionId);
    assert.equal(saved.purposeDefaults.image.model, 'gpt-image-2.5-flare');
    assert.equal(saved.purposeDefaults.video.connectionId, toapis.connectionId);
    assert.equal(saved.purposeDefaults.video.model, 'MiniMax-H3');
    assert.equal(f.service.connectionForPurpose('image').connectionId, open.connectionId);
    assert.equal(f.service.connectionForPurpose('video').connectionId, toapis.connectionId);

    // Stale revision conflict
    assert.throws(() => f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3-Lite',
    }), { code: 'PURPOSE_DEFAULTS_CONFLICT' });

    // Explicitly clearing image does NOT fall back to video or legacy connection
    const clearedImg = f.service.savePurposeDefaults({
        expectedRevision: 1,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3-Lite',
    });
    assert.equal(clearedImg.purposeDefaults.revision, 2);
    assert.equal(clearedImg.purposeDefaults.image.connectionId, null);
    assert.equal(clearedImg.purposeDefaults.image.model, null);
    assert.equal(f.service.connectionForPurpose('image'), null);
    assert.equal(f.service.connectionForPurpose('video').connectionId, toapis.connectionId);
    assert.equal(clearedImg.purposeDefaults.video.model, 'MiniMax-H3-Lite');

    // Clearing ToAPIs video key does not break OpenSosen image
    f.service.savePurposeDefaults({
        expectedRevision: 2,
        imageConnectionId: open.connectionId,
        imageModel: 'gpt-image-2.5-flare',
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3',
    });
    const toapisAfterClear = f.service.clear({ connectionId: toapis.connectionId, expectedVersionId: toapis.connectionVersionId });
    assert.equal(toapisAfterClear.hasCredential, false);
    assert.equal(f.service.connectionForPurpose('image').hasCredential, true);
    assert.equal(f.service.getAuth(open.connectionVersionId).apiKey, KEY_OPEN);
});

test('v14 database upgrades cleanly to v15, preserves legacy defaults and tasks, and supports soft removal without cascading delete', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-v14-upgrade-'));
    const dbPath = path.join(directory, 'tasks.sqlite');
    t.after(() => cleanup(directory));

    // Create a v14 database with an OpenSosen connection and an existing task
    let db = new Database(dbPath);
    await migrateDatabase({ db, dbPath, migrations: MIGRATIONS.slice(0, 14) });
    const safeStorage = fakeSafeStorage();
    let vault = createCredentialVault({ db, safeStorage });
    let svc = createConnectionService({ db, vault, fetchImpl: async () => Response.json({ data: [] }) });
    const open = svc.save({ provider: 'opensosen', displayName: '旧版连接', apiKey: KEY_OPEN });
    const histTaskId = randomUUID();
    db.prepare(`INSERT INTO tasks(id,status,mode,request_json,connection_version_id,created_at,execution_media_kind,lifecycle_version) VALUES(?,?,?,?,?,?,?,2)`)
        .run(histTaskId, 'remote_queued', 'video.text', '{}', open.connectionVersionId, new Date().toISOString(), 'video');
    db.close();

    // Upgrade to v15 (and repeat startup idempotently)
    db = new Database(dbPath);
    const mig = await migrateDatabase({ db, dbPath });
    assert.deepEqual(mig.applied, [15]);
    assert.ok(mig.backupFile && fs.existsSync(mig.backupFile));
    const migRepeat = await migrateDatabase({ db, dbPath });
    assert.deepEqual(migRepeat.applied, []);

    vault = createCredentialVault({ db, safeStorage });
    svc = createConnectionService({ db, vault, fetchImpl: async () => Response.json({ data: [] }) });
    const defaults = svc.purposeDefaults();
    assert.equal(defaults.explicit, false);
    assert.equal(defaults.image.connectionId, open.connectionId);
    assert.equal(defaults.video.connectionId, open.connectionId);

    // Soft removal warns on active task unless allowActiveTasks=true, then preserves historical task & version
    assert.throws(() => svc.remove({ connectionId: open.connectionId, expectedVersionId: open.connectionVersionId }), { code: 'CONNECTION_HAS_ACTIVE_TASKS' });
    const removed = svc.remove({ connectionId: open.connectionId, expectedVersionId: open.connectionVersionId, allowActiveTasks: true });
    assert.equal(removed.removed, true);
    assert.equal(removed.connections.length, 0);
    assert.equal(removed.purposeDefaults.image.connectionId, null);
    assert.equal(removed.purposeDefaults.video.connectionId, null);
    // Historical task and its connection version + credential stay intact
    assert.ok(db.prepare('SELECT id FROM tasks WHERE id=?').get(histTaskId));
    assert.equal(svc.getAuth(open.connectionVersionId).apiKey, KEY_OPEN);
    db.close();
});

test('H3 parameter rules, wire resolution mapping, fixed-point CNY pricing, and local image constraints match specification', () => {
    const scope = { provider: 'toapis', baseUrl: TOAPIS_URL, protocol: 'openai' };
    const h3 = videoRules.videoRule('MiniMax-H3', scope);
    const lite = videoRules.videoRule('MiniMax-H3-Lite', scope);
    const fast = videoRules.videoRule('MiniMax-H3-Highspeed', scope);
    assert.ok(h3 && lite && fast);
    assert.equal(videoRules.videoRule('MiniMax-H3-Max-Turbo', scope), null);

    // Example 2 exact fixed-point pricing assertions
    assert.equal(videoRules.estimateVideoPrice(h3, { seconds: 10, resolution: '768P' }, 2).display, '2.50');
    assert.equal(videoRules.estimateVideoPrice(h3, { seconds: 10, resolution: '768P' }, 7).display, '2.70');
    assert.equal(videoRules.estimateVideoPrice(lite, { seconds: 10, resolution: '768P' }, 7).display, '1.43');
    assert.equal(videoRules.estimateVideoPrice(h3, { seconds: 5, resolution: '2K' }, 0).display, '2.00');
    assert.equal(videoRules.estimateVideoPrice(fast, { seconds: 5, resolution: '480P' }, 6).display, '0.75');
    assert.equal(videoRules.estimateVideoPrice(lite, { seconds: 5, resolution: '768P' }, 6).display, '0.72'); // 715 milliYuan -> half-up 0.72
    // Missing pricing never fakes 0.00
    assert.equal(videoRules.estimateVideoPrice({ ...h3, pricing: null }, { seconds: 5, resolution: '768P' }, 0), null);

    // Parameter validation matrix
    assert.equal(videoRules.validParameters(h3, { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, 'video.text'), true);
    assert.equal(videoRules.validParameters(h3, { seconds: 5, resolution: '768P', aspectRatio: 'adaptive' }, 'video.text'), false);
    assert.equal(videoRules.validParameters(h3, { seconds: 16, resolution: '768P', aspectRatio: '16:9' }, 'video.text'), false);
    assert.equal(videoRules.validParameters(h3, { seconds: 3, resolution: '768P', aspectRatio: '16:9' }, 'video.text'), false);
    assert.equal(videoRules.validParameters(lite, { seconds: 5, resolution: '2K', aspectRatio: '16:9' }, 'video.text'), false);
    assert.equal(videoRules.validParameters(lite, { seconds: 5, resolution: '768P', aspectRatio: 'adaptive' }, 'video.multi_reference'), false);
    assert.equal(videoRules.validParameters(lite, { seconds: 5, resolution: '768P', aspectRatio: '9:16' }, 'video.multi_reference'), true);
    assert.equal(videoRules.validParameters(h3, { seconds: 5, resolution: '768P', aspectRatio: 'adaptive' }, 'video.multi_reference'), true);
    assert.equal(videoRules.validParameters(h3, { seconds: 5, resolution: '768P' }, 'video.single_reference'), true);
    assert.equal(videoRules.validParameters(h3, { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, 'video.single_reference'), false);
    assert.equal(videoRules.validParameters(h3, { seconds: 5, resolution: '768P', seed: 42 }, 'video.first_last_frame'), true);
    assert.equal(videoRules.validParameters(h3, { seconds: 5, resolution: '768P', seed: -1 }, 'video.first_last_frame'), false);

    // Wire body resolution & role mapping
    const textBody = buildSubmitBody({ mode: 'video.text', model: 'MiniMax-H3', prompt: 'space', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }, h3, [], 'nova-1');
    assert.equal(textBody.resolution, '768p');
    assert.equal(textBody.image_with_roles, undefined);
    assert.equal(textBody.client_business_id, 'nova-1');

    const flfBody = buildSubmitBody({ mode: 'video.first_last_frame', model: 'MiniMax-H3-Lite', prompt: 'grow', parameters: { seconds: 6, resolution: '768P' }, inputAssets: [{ assetId: 'a', position: 0, role: 'reference' }, { assetId: 'b', position: 1, role: 'reference' }] }, lite, ['https://files.toapis.cn/1.png', 'https://files.toapis.cn/2.png'], 'nova-2');
    assert.equal(flfBody.resolution, '768P');
    assert.equal(flfBody.aspect_ratio, undefined);
    assert.deepEqual(flfBody.image_with_roles, [
        { url: 'https://files.toapis.cn/1.png', role: 'first_frame' },
        { url: 'https://files.toapis.cn/2.png', role: 'last_frame' },
    ]);

    // 2 images in multi_reference stay reference_image (NEVER inferred as first/last frame)
    assert.deepEqual(rolesForMode('video.multi_reference', ['https://files.toapis.cn/1.png', 'https://files.toapis.cn/2.png']), [
        { url: 'https://files.toapis.cn/1.png', role: 'reference_image' },
        { url: 'https://files.toapis.cn/2.png', role: 'reference_image' },
    ]);

    // Image constraints (PNG & JPEG dimensions, aspect ratio 0.4..2.5, size)
    assert.deepEqual(parseImageDimensions(makePng(1280, 720), 'image/png'), { width: 1280, height: 720 });
    assert.deepEqual(parseImageDimensions(makeJpeg(640, 960), 'image/jpeg'), { width: 640, height: 960 });
    assert.equal(validateToapisImageBytes(makePng(512, 512), 'image/png').width, 512);
    assert.equal(validateToapisImageBytes(makeJpeg(1000, 400), 'image/jpeg').width, 1000); // ratio 2.5 exact boundary
    assert.equal(validateToapisImageBytes(makePng(400, 1000), 'image/png').height, 1000); // ratio 0.4 exact boundary
    assert.throws(() => validateToapisImageBytes(makePng(255, 512), 'image/png'), { code: 'IMAGE_CONSTRAINT_INVALID' });
    assert.throws(() => validateToapisImageBytes(makePng(5761, 3000), 'image/png'), { code: 'IMAGE_CONSTRAINT_INVALID' });
    assert.throws(() => validateToapisImageBytes(makePng(1001, 400), 'image/png'), { code: 'IMAGE_CONSTRAINT_INVALID' }); // ratio > 2.5
    assert.throws(() => validateToapisImageBytes(makePng(399, 1000), 'image/png'), { code: 'IMAGE_CONSTRAINT_INVALID' }); // ratio < 0.4

    // Billing sanitizer
    assert.deepEqual(sanitizeBilling({ billing: { status: 'settled', credits: '100', cost_usd: '0.5' }, usage: { charge_type: 'per_second', output_seconds: 10, input_images: 2 } }, KEY_TOAPIS_1), {
        status: 'settled',
        credits: '100',
        costUsd: '0.5',
        usage: { chargeType: 'per_second', outputSeconds: 10, inputImages: 2 },
    });
    assert.equal(sanitizeBilling({}, KEY_TOAPIS_1), null);
});

test('desktop IPC exposes narrow save-purpose-defaults and remove-connection with sender check', async t => {
    const f = await setup(t);
    const open = f.service.save({ provider: 'opensosen', displayName: 'OS', apiKey: KEY_OPEN });
    await f.service.check(open.connectionId, { connectionVersionId: open.connectionVersionId, force: true });
    const handlers = new Map();
    const ipc = registerDesktopIpc({
        ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), removeHandler: ch => handlers.delete(ch) },
        dialog: {}, shell: {}, getWindow: () => null,
        policy: { isTrustedSender: e => e?.trusted === true },
        runtimeInfo: () => ({}),
        getConnectionService: () => f.service,
    });
    t.after(() => ipc.dispose());

    assert.deepEqual(await handlers.get('nova:save-purpose-defaults')({ trusted: false }, {}), { ok: false, code: 'IPC_FORBIDDEN' });
    const saved = await handlers.get('nova:save-purpose-defaults')({ trusted: true }, {
        expectedRevision: 0,
        imageConnectionId: open.connectionId,
        imageModel: 'gpt-image-2.5-flare',
        videoConnectionId: null,
        videoModel: null,
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.purposeDefaults.image.connectionId, open.connectionId);
    assert.equal(saved.purposeDefaults.video.connectionId, null);

    const removed = await handlers.get('nova:remove-connection')({ trusted: true }, {
        connectionId: open.connectionId,
        expectedVersionId: open.connectionVersionId,
    });
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    assert.equal(removed.connections.length, 0);
});

test('savePurposeDefaults explicit hidden-model enable requires CAS display revision, enables only chosen model, preserves visibility/capability/credential gates, and updateModelDisplay protects active default', async t => {
    // Only MiniMax-H3-Lite is visible (exact real-world screenshot scenario; H3 & Highspeed absent)
    const f = await setup(t, {
        fetchImpl: async url => {
            const parsed = new URL(url);
            if (parsed.origin === 'https://api.toapis.cn') {
                return Response.json({
                    success: true,
                    object: 'list',
                    data: [
                        { id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] },
                        { id: 'MiniMax-H3-Max-Turbo', supported_endpoint_types: ['openai-video'] },
                    ],
                });
            }
            return Response.json({ data: [] });
        },
    });
    const toapis = f.service.save({ provider: 'toapis', displayName: 'ToAPIs 仅 Lite', apiKey: KEY_TOAPIS_1 });
    await f.service.check(toapis.connectionId, { connectionVersionId: toapis.connectionVersionId, force: true });

    // Simulate displaySettings previously saved empty (revision = 1, videoModels = [])
    const initialCat = f.service.models(toapis.connectionId);
    f.service.updateModelDisplay(toapis.connectionId, {
        connectionVersionId: toapis.connectionVersionId,
        expectedRouteRevision: null,
        expectedRevision: initialCat.displaySettings.revision,
        imageModels: [],
        videoModels: [],
        defaultImageModel: null,
        defaultVideoModel: null,
        pricingGroup: null,
    });
    const emptyDisplay = f.service.models(toapis.connectionId).displaySettings;
    assert.equal(emptyDisplay.revision, 1);
    assert.deepEqual(emptyDisplay.videoModels, []);

    // 1. Without explicit enableHiddenVideoModel: true -> MUST still reject (never blindly loosen service.js:266!)
    assert.throws(() => f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3-Lite',
        expectedVideoVersionId: toapis.connectionVersionId,
    }), { code: 'PURPOSE_DEFAULT_INVALID' });

    // 2. With enableHiddenVideoModel: true but missing or stale expectedVideoDisplayRevision -> MUST reject 409 MODEL_DISPLAY_CONFLICT!
    assert.throws(() => f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3-Lite',
        expectedVideoVersionId: toapis.connectionVersionId,
        enableHiddenVideoModel: true,
    }), { code: 'MODEL_DISPLAY_CONFLICT' });
    assert.throws(() => f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3-Lite',
        expectedVideoVersionId: toapis.connectionVersionId,
        enableHiddenVideoModel: true,
        expectedVideoDisplayRevision: 0,
    }), { code: 'MODEL_DISPLAY_CONFLICT' });

    // 3. Even with enableHiddenVideoModel: true, absent (MiniMax-H3) and unintegrated (MiniMax-H3-Max-Turbo) MUST still be rejected!
    assert.throws(() => f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3',
        expectedVideoVersionId: toapis.connectionVersionId,
        enableHiddenVideoModel: true,
        expectedVideoDisplayRevision: 1,
    }), { code: 'PURPOSE_DEFAULT_INVALID' });
    assert.throws(() => f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3-Max-Turbo',
        expectedVideoVersionId: toapis.connectionVersionId,
        enableHiddenVideoModel: true,
        expectedVideoDisplayRevision: 1,
    }), { code: 'PURPOSE_DEFAULT_INVALID' });

    // 4. With explicit enableHiddenVideoModel: true AND exact expectedVideoDisplayRevision: 1 -> succeeds atomically & enables ONLY MiniMax-H3-Lite!
    const saved = f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3-Lite',
        expectedVideoVersionId: toapis.connectionVersionId,
        enableHiddenVideoModel: true,
        expectedVideoDisplayRevision: 1,
    });
    assert.equal(saved.purposeDefaults.revision, 1);
    assert.equal(saved.purposeDefaults.image.connectionId, null);
    assert.equal(saved.purposeDefaults.video.connectionId, toapis.connectionId);
    assert.equal(saved.purposeDefaults.video.model, 'MiniMax-H3-Lite');

    const updatedDisplay = f.service.models(toapis.connectionId).displaySettings;
    assert.deepEqual(updatedDisplay.videoModels, ['MiniMax-H3-Lite']);
    assert.equal(updatedDisplay.defaultVideoModel, 'MiniMax-H3-Lite');
    assert.equal(updatedDisplay.revision, 2);

    // 5. Active default model is protected from being hidden via updateModelDisplay!
    assert.throws(() => f.service.updateModelDisplay(toapis.connectionId, {
        connectionVersionId: toapis.connectionVersionId,
        expectedRouteRevision: null,
        expectedRevision: updatedDisplay.revision,
        imageModels: [],
        videoModels: [],
        defaultImageModel: null,
        defaultVideoModel: null,
        pricingGroup: null,
        displayOnly: true,
    }), { code: 'MODEL_DEFAULT_IN_USE' });

    // 6. On a non-default connection (or after clearing video default), displayOnly: true allows show/hide without a second mandatory default!
    f.service.savePurposeDefaults({
        expectedRevision: 1,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: null,
        videoModel: null,
    });
    const savedDisplayOnly = f.service.updateModelDisplay(toapis.connectionId, {
        connectionVersionId: toapis.connectionVersionId,
        expectedRouteRevision: null,
        expectedRevision: updatedDisplay.revision,
        imageModels: [],
        videoModels: ['MiniMax-H3-Lite'],
        defaultImageModel: null,
        defaultVideoModel: null,
        pricingGroup: null,
        displayOnly: true,
    });
    assert.deepEqual(savedDisplayOnly.displaySettings.videoModels, ['MiniMax-H3-Lite']);
    assert.equal(savedDisplayOnly.displaySettings.defaultVideoModel, null);
});

test('savePurposeDefaults enforces current validation_state === verified in transaction (blocks 401/502, keeps revisions unchanged, allows explicit clear, recovers after re-verify)', async t => {
    let mode = 'ok_lite';
    const f = await setup(t, {
        fetchImpl: async url => {
            const parsed = new URL(url);
            if (parsed.origin === 'https://api.toapis.cn') {
                if (mode === 'err_401') {
                    return new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401, headers: { 'content-type': 'application/json' } });
                }
                if (mode === 'err_502') {
                    return new Response(JSON.stringify({ error: { message: 'bad gateway' } }), { status: 502, headers: { 'content-type': 'application/json' } });
                }
                if (mode === 'ok_h3_only') {
                    return Response.json({
                        success: true,
                        object: 'list',
                        data: [{ id: 'MiniMax-H3', supported_endpoint_types: ['openai-video'] }],
                    });
                }
                return Response.json({
                    success: true,
                    object: 'list',
                    data: [{ id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] }],
                });
            }
            return Response.json({ data: [] });
        },
    });
    const toapis = f.service.save({ provider: 'toapis', displayName: 'ToAPIs 鉴权复验', apiKey: KEY_TOAPIS_1 });
    await f.service.check(toapis.connectionId, { connectionVersionId: toapis.connectionVersionId, force: true });

    // Save empty display list (revision=1, videoModels=[])
    const cat0 = f.service.models(toapis.connectionId);
    f.service.updateModelDisplay(toapis.connectionId, {
        connectionVersionId: toapis.connectionVersionId,
        expectedRouteRevision: null,
        expectedRevision: cat0.displaySettings.revision,
        imageModels: [],
        videoModels: [],
        defaultImageModel: null,
        defaultVideoModel: null,
        pricingGroup: null,
        displayOnly: true,
    });
    assert.equal(f.service.models(toapis.connectionId).displaySettings.revision, 1);

    // 1. Cold-start/background 401 -> validationState becomes auth_rejected while cached catalog stays readable
    mode = 'err_401';
    const check401 = await f.service.check(toapis.connectionId, { connectionVersionId: toapis.connectionVersionId, force: true, reason: 'startup' });
    assert.equal(check401.connection.validationState, 'auth_rejected');
    assert.ok(check401.models.some(m => m.model === 'MiniMax-H3-Lite' && m.visibility === 'visible'));
    assert.throws(() => f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3-Lite',
        expectedVideoVersionId: toapis.connectionVersionId,
        enableHiddenVideoModel: true,
        expectedVideoDisplayRevision: 1,
    }), { code: 'CONNECTION_NOT_VERIFIED' });
    assert.equal(f.service.purposeDefaults().revision, 0);
    assert.equal(f.service.models(toapis.connectionId).displaySettings.revision, 1);
    assert.deepEqual(f.service.models(toapis.connectionId).displaySettings.videoModels, []);

    // 2. Background 502 -> validationState becomes unavailable -> MUST also block without touching revisions
    mode = 'err_502';
    const check502 = await f.service.check(toapis.connectionId, { connectionVersionId: toapis.connectionVersionId, force: true, reason: 'manual' });
    assert.equal(check502.connection.validationState, 'unavailable');
    assert.throws(() => f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3-Lite',
        expectedVideoVersionId: toapis.connectionVersionId,
        enableHiddenVideoModel: true,
        expectedVideoDisplayRevision: 1,
    }), { code: 'CONNECTION_NOT_VERIFIED' });
    assert.equal(f.service.purposeDefaults().revision, 0);
    assert.equal(f.service.models(toapis.connectionId).displaySettings.revision, 1);

    // 3. Recovery 200 -> validationState returns to verified -> save succeeds normally
    mode = 'ok_lite';
    const checkOk = await f.service.check(toapis.connectionId, { connectionVersionId: toapis.connectionVersionId, force: true, reason: 'manual' });
    assert.equal(checkOk.connection.validationState, 'verified');
    const saved = f.service.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: toapis.connectionId,
        videoModel: 'MiniMax-H3-Lite',
        expectedVideoVersionId: toapis.connectionVersionId,
        enableHiddenVideoModel: true,
        expectedVideoDisplayRevision: 1,
    });
    assert.equal(saved.purposeDefaults.revision, 1);
    assert.equal(saved.purposeDefaults.video.model, 'MiniMax-H3-Lite');
    assert.equal(f.service.models(toapis.connectionId).displaySettings.revision, 2);

    // 4. Subsequent 401 -> explicit clear MUST still be allowed (never traps user!)
    mode = 'err_401';
    await f.service.check(toapis.connectionId, { connectionVersionId: toapis.connectionVersionId, force: true, reason: 'startup' });
    const cleared = f.service.savePurposeDefaults({
        expectedRevision: 1,
        imageConnectionId: null,
        imageModel: null,
        videoConnectionId: null,
        videoModel: null,
    });
    assert.equal(cleared.purposeDefaults.revision, 2);
    assert.equal(cleared.purposeDefaults.video.connectionId, null);
});
