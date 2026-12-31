'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const test = require('node:test');
const { randomUUID, createHash } = require('node:crypto');
const Database = require('better-sqlite3');
const { start } = require('./support/desktop-http-runtime.cjs');

const VALID_VIDEO = fs.readFileSync(path.join(__dirname, 'fixtures', 'b2', 'valid-video.mp4'));
const VALID_PNG_512 = makeSolidPng(512, 512, [40, 120, 220]);
const VALID_PNG_LANDSCAPE = makeSolidPng(1280, 720, [180, 90, 40]);
const SMALL_PNG_100 = makeSolidPng(100, 100, [10, 10, 10]);

const KEY_OPEN = 'synthetic-opensosen-live-key-1';
const KEY_TOAPIS = 'synthetic-toapis-live-key-2';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, timeoutMs = 15000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        const result = await fn();
        if (result) return result;
        await delay(30);
    }
    throw new Error('Timed out waiting for condition');
}

function cleanup(directory) {
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const kind = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([kind, data])), 0);
    return Buffer.concat([len, kind, data, crc]);
}
function makeSolidPng(width, height, rgb) {
    const zlib = require('node:zlib');
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; ihdr[9] = 2;
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0;
    for (let x = 0; x < width; x++) { row[1 + x * 3] = rgb[0]; row[2 + x * 3] = rgb[1]; row[3 + x * 3] = rgb[2]; }
    const raw = Buffer.concat(Array.from({ length: height }, () => row));
    const idat = zlib.deflateSync(raw);
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

async function startCdnServer() {
    const calls = [];
    let expireFirst = false;
    let redirectOnce = false;
    let fail404Remaining = 0;
    const server = http.createServer((req, res) => {
        calls.push({ method: req.method, url: req.url, authorization: req.headers.authorization || null });
        if (fail404Remaining > 0) {
            fail404Remaining--;
            res.writeHead(404, { 'content-type': 'text/plain' });
            res.end('not found');
            return;
        }
        if (req.url.startsWith('/redirect/')) {
            res.writeHead(302, { location: 'https://cdn.toapis.invalid/video/final.mp4?sig=signed-hop-token-999' });
            res.end();
            return;
        }
        if (expireFirst && req.url.includes('expired=1')) {
            expireFirst = false;
            res.writeHead(410, { 'content-type': 'text/plain' });
            res.end('gone');
            return;
        }
        if (redirectOnce) {
            redirectOnce = false;
            res.writeHead(302, { location: 'https://cdn.toapis.invalid/video/redirected.mp4?sig=redirect-token-888' });
            res.end();
            return;
        }
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(VALID_VIDEO.length) });
        res.end(VALID_VIDEO);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        origin: 'http://127.0.0.1:' + server.address().port,
        calls,
        setExpireFirst(v) { expireFirst = v; },
        setRedirectOnce(v) { redirectOnce = v; },
        setFail404Remaining(n) { fail404Remaining = n; },
        async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); },
    };
}

async function startToapisServer() {
    const calls = [];
    const tasks = new Map();
    const byBiz = new Map();
    let uploadFail = false;
    let uploadHold = null;
    let uploadBadUrl = false;
    let submitDropAfterCreate = false;
    let submit502WithFakeId = false;
    let modelsFail = false;
    let submitOverride = null;
    let pollOverride = null;
    let submitCounter = 0;
    let uploadCounter = 0;
    let expireUrlMode = false;

    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks);
        const url = new URL(req.url, 'https://api.toapis.cn');
        const entry = { method: req.method, path: url.pathname + url.search, authorization: req.headers.authorization || null, raw, json: null };
        if ((req.headers['content-type'] || '').includes('application/json')) {
            try { entry.json = JSON.parse(raw.toString('utf8')); } catch { /* ignore */ }
        }
        calls.push(entry);

        if (req.headers.authorization !== 'Bearer ' + KEY_TOAPIS) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'authentication_error', message: 'Invalid key' } }));
            return;
        }

        if (req.method === 'GET' && url.pathname === '/v1/models') {
            if (modelsFail) {
                res.writeHead(503, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'catalog unavailable' } }));
                return;
            }
            if (url.searchParams.get('type') === 'image') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ success: true, object: 'list', data: [] }));
                return;
            }
            assert.equal(url.searchParams.get('type'), 'video');
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                success: true,
                object: 'list',
                data: [
                    { id: 'MiniMax-H3', supported_endpoint_types: ['openai-video'] },
                    { id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] },
                    { id: 'MiniMax-H3-Highspeed', supported_endpoint_types: ['openai-video'] },
                    { id: 'MiniMax-H3-Max-Turbo', supported_endpoint_types: ['openai-video'] },
                ],
            }));
            return;
        }

        if (req.method === 'POST' && url.pathname === '/v1/uploads/images') {
            if (uploadHold) {
                await uploadHold.promise;
            }
            if (uploadFail) {
                res.writeHead(500, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ success: false, message: 'upload storage unavailable' }));
                return;
            }
            uploadCounter++;
            const returnedUrl = uploadBadUrl
                ? 'http://insecure.invalid/upload.png'
                : `https://files.toapis.cn/uploads/u_${uploadCounter}.png`;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                success: true,
                data: { id: 'up_' + uploadCounter, url: returnedUrl, mime_type: 'image/png', size: raw.length },
            }));
            return;
        }

        if (req.method === 'POST' && url.pathname === '/v1/videos/generations') {
            submitCounter++;
            const id = 'vid_h3_' + submitCounter;
            const record = {
                id,
                client_business_id: entry.json.client_business_id,
                model: entry.json.model,
                polls: 0,
                body: entry.json,
            };
            tasks.set(id, record);
            if (record.client_business_id) byBiz.set(record.client_business_id, record);

            if (submitOverride) {
                const custom = submitOverride(record, entry.json);
                if (custom) {
                    res.writeHead(custom.status || 200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify(custom.body));
                    return;
                }
            }
            if (submit502WithFakeId) {
                submit502WithFakeId = false;
                res.writeHead(502, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ id: 'err_trace_502', error: { message: 'bad gateway with trace id' } }));
                return;
            }
            if (submitDropAfterCreate) {
                submitDropAfterCreate = false;
                res.writeHead(502, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'gateway lost response after create' } }));
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                id,
                object: 'generation.task',
                model: record.model,
                status: 'queued',
                progress: 0,
                created_at: Math.floor(Date.now() / 1000),
            }));
            return;
        }

        const pollMatch = url.pathname.match(/^\/v1\/videos\/generations\/([^/]+)$/);
        if (req.method === 'GET' && pollMatch) {
            const lookup = decodeURIComponent(pollMatch[1]);
            const record = tasks.get(lookup) || byBiz.get(lookup);
            if (!record) {
                res.writeHead(404, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 404, message: '任务不存在', type: 'not_found_error' } }));
                return;
            }
            if (pollOverride) {
                const custom = pollOverride(record, lookup);
                if (custom) {
                    res.writeHead(custom.status || 200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify(custom.body));
                    return;
                }
            }
            record.polls++;
            if (record.polls === 1 && !byBiz.has(lookup)) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    id: record.id,
                    client_business_id: record.client_business_id,
                    object: 'generation.task',
                    model: record.model,
                    status: 'in_progress',
                    progress: 55,
                    created_at: Math.floor(Date.now() / 1000),
                    billing: { status: 'pending' },
                }));
                return;
            }
            const videoUrl = expireUrlMode && record.polls === 2
                ? `https://cdn.toapis.invalid/video/${record.id}.mp4?expired=1&sig=old-secret-token`
                : `https://cdn.toapis.invalid/redirect/${record.id}.mp4?sig=fresh-secret-token`;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                id: record.id,
                client_business_id: record.client_business_id,
                object: 'generation.task',
                model: record.model,
                status: 'completed',
                progress: 100,
                result: { type: 'video', data: [{ url: videoUrl, format: 'mp4' }] },
                billing: { status: 'settled', credits: '100', cost_usd: '0.5' },
                usage: { charge_type: 'per_second', output_seconds: record.body.duration },
            }));
            return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        origin: 'http://127.0.0.1:' + server.address().port,
        calls,
        get submitCount() { return submitCounter; },
        get uploadCount() { return uploadCounter; },
        setUploadFail(v) { uploadFail = v; },
        setUploadBadUrl(v) { uploadBadUrl = v; },
        setSubmitDropAfterCreate(v) { submitDropAfterCreate = v; },
        setSubmit502WithFakeId(v) { submit502WithFakeId = v; },
        setModelsFail(v) { modelsFail = v; },
        setSubmitOverride(fn) { submitOverride = fn; },
        setPollOverride(fn) { pollOverride = fn; },
        setExpireUrlMode(v) { expireUrlMode = v; },
        holdUploads() {
            let resolve;
            const promise = new Promise(r => { resolve = r; });
            uploadHold = { promise, release() { uploadHold = null; resolve(); } };
            return uploadHold;
        },
        async close() { uploadHold?.release(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); },
    };
}

async function startOpensosenServer() {
    const calls = [];
    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const url = new URL(req.url, 'https://newapi.opensosen.com');
        calls.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization || null });
        if (url.pathname === '/api/pricing') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [] })); return; }
        if (req.method === 'GET' && url.pathname === '/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'gpt-image-2.5-flare', supported_endpoint_types: ['image-generation'] }, { id: 'grok-imagine-video-1.5-6s', supported_endpoint_types: ['video-generation'] }] }));
            return;
        }
        if (req.method === 'POST' && url.pathname === '/v1/images/generations') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ b64_json: VALID_PNG_512.toString('base64') }] }));
            return;
        }
        if (req.method === 'POST' && url.pathname === '/v1/videos') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: 'opensosen_vid_1', status: 'queued' }));
            return;
        }
        if (req.method === 'GET' && url.pathname === '/v1/videos/opensosen_vid_1') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ id: 'opensosen_vid_1', status: 'completed', progress: 100 }));
            return;
        }
        if (req.method === 'GET' && url.pathname === '/v1/videos/opensosen_vid_1/content') {
            res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(VALID_VIDEO.length) });
            res.end(VALID_VIDEO);
            return;
        }
        res.writeHead(404); res.end('{}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        origin: 'http://127.0.0.1:' + server.address().port,
        calls,
        async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); },
    };
}

async function importPng(runtime, bytes, name) {
    const res = await runtime.request('/api/nova/assets/import', {
        method: 'POST',
        headers: { 'content-type': 'image/png', 'x-nova-filename': encodeURIComponent(name) },
        body: bytes,
    });
    assert.equal(res.status, 201);
    return (await res.json()).asset;
}

test('full ToAPIs H3 HTTP pipeline: all 4 modes, ordered upload, dual-ref != first/last, 9 refs, CDN redirect with zero key, billing, redaction, and OpenSosen coexistence', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toapis-e2e-'));
    const toapis = await startToapisServer();
    const cdn = await startCdnServer();
    const opensosen = await startOpensosenServer();
    let runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, opensosenOrigin: opensosen.origin, pollIntervalMs: 30 });
    t.after(async () => { await runtime.stop(); await toapis.close(); await cdn.close(); await opensosen.close(); cleanup(directory); });

    const openConn = await runtime.saveConnection({ provider: 'opensosen', displayName: 'OpenSosen 图片', apiKey: KEY_OPEN });
    const toapisConn = await runtime.saveConnection({ provider: 'toapis', displayName: 'ToAPIs 视频', apiKey: KEY_TOAPIS });
    const openModels = await (await runtime.request(`/api/nova/connections/${openConn.connectionId}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ connectionVersionId: openConn.connectionVersionId, force: true }) })).json();
    const toapisModels = await (await runtime.request(`/api/nova/connections/${toapisConn.connectionId}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ connectionVersionId: toapisConn.connectionVersionId, force: true }) })).json();
    assert.equal(toapisModels.connection.validationState, 'verified');

    // Save independent purpose defaults: OpenSosen image + ToAPIs video
    const defaultsRes = await runtime.savePurposeDefaults({
        expectedRevision: 0,
        imageConnectionId: openConn.connectionId,
        imageModel: 'gpt-image-2.5-flare',
        videoConnectionId: toapisConn.connectionId,
        videoModel: 'MiniMax-H3',
    });
    assert.equal(defaultsRes.purposeDefaults.image.connectionId, openConn.connectionId);
    assert.equal(defaultsRes.purposeDefaults.video.connectionId, toapisConn.connectionId);

    // Empty drafts initialize from respective purpose default!
    const imgDraft = await (await runtime.request('/api/nova/storage/drafts/image.text')).json();
    const vidDraft = await (await runtime.request('/api/nova/storage/drafts/video.text')).json();
    assert.equal(imgDraft.draft.model, 'gpt-image-2.5-flare');
    assert.equal(vidDraft.draft.model, 'MiniMax-H3');

    // Reject forged adapter/url fields and legacy plugin-tasks bypass on ToAPIs
    const capFor = (model, mode) => toapisModels.capabilities.find(c => c.model === model && c.mode === mode && c.configurationCurrent).capabilityVersionId;
    const forged = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: toapisConn.connectionVersionId, capabilityVersionId: capFor('MiniMax-H3', 'video.text'), mode: 'video.text', model: 'MiniMax-H3', prompt: 'test', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [], adapterId: 'forged' }),
    });
    assert.equal(forged.status, 400);
    const bypass = await runtime.request('/api/nova/plugin-tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: toapisConn.connectionVersionId, pluginId: 'ccode-h3', model: 'MiniMax-H3', fields: { prompt: 'bypass' } }),
    });
    assert.equal(bypass.status, 400);

    // Reject too-small image locally with ZERO ToAPIs upload or submit calls!
    const smallAsset = await importPng(runtime, SMALL_PNG_100, 'tiny.png');
    const preUploads = toapis.uploadCount, preSubmits = toapis.submitCount;
    const tinyReject = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: toapisConn.connectionVersionId, capabilityVersionId: capFor('MiniMax-H3', 'video.single_reference'), mode: 'video.single_reference', model: 'MiniMax-H3', prompt: 'tiny', parameters: { seconds: 5, resolution: '768P' }, inputAssets: [{ assetId: smallAsset.assetId, position: 0, role: 'reference' }] }),
    });
    assert.equal(tinyReject.status, 400);
    assert.equal(toapis.uploadCount, preUploads);
    assert.equal(toapis.submitCount, preSubmits);

    // Import 9 valid unique PNGs (different colors so distinct sha256)
    const assets = [];
    for (let i = 0; i < 9; i++) {
        assets.push(await importPng(runtime, makeSolidPng(512, 512, [10 + i * 20, 80, 200]), `ref-${i + 1}.png`));
    }
    const landscapeAsset = await importPng(runtime, VALID_PNG_LANDSCAPE, 'landscape.png');
    const refItems = list => list.map((a, position) => ({ assetId: a.assetId, position, role: 'reference' }));

    // Helper to prepare + submit + wait for completed work
    async function runVideoTask(input) {
        const prep = await runtime.request('/api/nova/storage/submissions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
        assert.equal(prep.status, 201, `prepare failed: ${await prep.clone().text()}`);
        const frozen = (await prep.json()).input;
        const created = await runtime.request('/api/nova/workbench/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(frozen) });
        assert.equal(created.status, 202);
        const taskId = (await created.json()).taskId;
        // Duplicate click with same localRequestId returns same taskId
        const dup = await runtime.request('/api/nova/workbench/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(frozen) });
        assert.equal(dup.status, 202);
        assert.equal((await dup.json()).taskId, taskId);
        const done = await until(async () => {
            const t = await (await runtime.request('/api/nova/storage/tasks/' + taskId)).json();
            return t.task?.status === 'completed' ? t.task : null;
        }, 30000);
        return done;
    }

    // 1. Text-to-video (MiniMax-H3, 768P -> wire "768p", explicit seed)
    const tText = await runVideoTask({
        localRequestId: randomUUID(), connectionVersionId: toapisConn.connectionVersionId,
        capabilityVersionId: capFor('MiniMax-H3', 'video.text'), mode: 'video.text', model: 'MiniMax-H3',
        prompt: '太空飞船起飞', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9', seed: 12345 }, inputAssets: [],
    });
    assert.equal(tText.outputAssets.length, 1);
    assert.equal(tText.outputAssets[0].validationState, 'verified');
    assert.equal(tText.billing.status, 'settled');
    assert.equal(tText.billing.credits, '100');
    assert.equal(tText.billing.costUsd, '0.5');
    const textReq = toapis.calls.filter(c => c.path === '/v1/videos/generations' && c.method === 'POST').at(-1).json;
    assert.equal(textReq.resolution, '768p');
    assert.equal(textReq.aspect_ratio, '16:9');
    assert.equal(textReq.seed, 12345);
    assert.equal(textReq.image_with_roles, undefined);
    assert.equal(textReq.client_business_id, 'nova-' + tText.localTaskId);

    // 2. Single first-frame (landscape image, NO aspect_ratio sent)
    const tSingle = await runVideoTask({
        localRequestId: randomUUID(), connectionVersionId: toapisConn.connectionVersionId,
        capabilityVersionId: capFor('MiniMax-H3', 'video.single_reference'), mode: 'video.single_reference', model: 'MiniMax-H3',
        prompt: '镜头推进', parameters: { seconds: 5, resolution: '768P' }, inputAssets: refItems([landscapeAsset]),
    });
    const singleReq = toapis.calls.filter(c => c.path === '/v1/videos/generations' && c.method === 'POST').at(-1).json;
    assert.equal(singleReq.aspect_ratio, undefined);
    assert.deepEqual(singleReq.image_with_roles.map(x => x.role), ['first_frame']);

    // 3. First-and-last frame (2 images -> first_frame + last_frame, NO aspect_ratio)
    const tFlf = await runVideoTask({
        localRequestId: randomUUID(), connectionVersionId: toapisConn.connectionVersionId,
        capabilityVersionId: capFor('MiniMax-H3-Highspeed', 'video.first_last_frame'), mode: 'video.first_last_frame', model: 'MiniMax-H3-Highspeed',
        prompt: '平滑过渡', parameters: { seconds: 6, resolution: '768P' }, inputAssets: refItems([assets[0], assets[1]]),
    });
    const flfReq = toapis.calls.filter(c => c.path === '/v1/videos/generations' && c.method === 'POST').at(-1).json;
    assert.equal(flfReq.resolution, '768P');
    assert.equal(flfReq.aspect_ratio, undefined);
    assert.deepEqual(flfReq.image_with_roles.map(x => x.role), ['first_frame', 'last_frame']);

    // 4a. Multi-reference with 2 images -> BOTH MUST be reference_image (NOT first/last frame!)
    const tMulti2 = await runVideoTask({
        localRequestId: randomUUID(), connectionVersionId: toapisConn.connectionVersionId,
        capabilityVersionId: capFor('MiniMax-H3-Lite', 'video.multi_reference'), mode: 'video.multi_reference', model: 'MiniMax-H3-Lite',
        prompt: '双图参考', parameters: { seconds: 5, resolution: '768P', aspectRatio: '9:16' }, inputAssets: refItems([assets[0], assets[1]]),
    });
    const multi2Req = toapis.calls.filter(c => c.path === '/v1/videos/generations' && c.method === 'POST').at(-1).json;
    assert.equal(multi2Req.aspect_ratio, '9:16');
    assert.deepEqual(multi2Req.image_with_roles.map(x => x.role), ['reference_image', 'reference_image']);

    // 4b. Multi-reference with 9 images -> exact 9 uploads & 9 reference_image roles
    const tMulti9 = await runVideoTask({
        localRequestId: randomUUID(), connectionVersionId: toapisConn.connectionVersionId,
        capabilityVersionId: capFor('MiniMax-H3', 'video.multi_reference'), mode: 'video.multi_reference', model: 'MiniMax-H3',
        prompt: '九图参考', parameters: { seconds: 5, resolution: '768P', aspectRatio: 'adaptive' }, inputAssets: refItems(assets),
    });
    const multi9Req = toapis.calls.filter(c => c.path === '/v1/videos/generations' && c.method === 'POST').at(-1).json;
    assert.equal(multi9Req.image_with_roles.length, 9);
    assert.ok(multi9Req.image_with_roles.every(x => x.role === 'reference_image'));

    // Cross-origin CDN download + redirect NEVER sent Authorization header!
    assert.ok(cdn.calls.length >= 10);
    assert.ok(cdn.calls.every(c => c.authorization === null), 'CDN download must never receive Authorization header');

    // OpenSosen image generation still works alongside ToAPIs video, even after clearing ToAPIs key!
    const flareCap = openModels.capabilities.find(c => c.model === 'gpt-image-2.5-flare' && c.mode === 'image.text' && c.isCurrent).capabilityVersionId;
    await runtime.clearConnectionCredential({ connectionId: toapisConn.connectionId, expectedVersionId: toapisConn.connectionVersionId });
    const openImgRes = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: openConn.connectionVersionId, capabilityVersionId: flareCap, mode: 'image.text', model: 'gpt-image-2.5-flare', prompt: 'OpenSosen 出图', parameters: {}, inputAssets: [] }),
    });
    assert.equal(openImgRes.status, 202);
    const openImgId = (await openImgRes.json()).taskId;
    const openImgDone = await until(async () => {
        const t = await (await runtime.request('/api/nova/storage/tasks/' + openImgId)).json();
        return t.task?.status === 'completed' ? t.task : null;
    });
    assert.equal(openImgDone.outputAssets[0].validationState, 'verified');

    // Persistence & secret/signed-URL/upload-URL redaction check after restart
    await runtime.stop();
    const rawSqlite = fs.readFileSync(path.join(directory, 'tasks.sqlite'));
    for (const secret of [KEY_OPEN, KEY_TOAPIS, 'signed-hop-token-999', 'fresh-secret-token', 'https://files.toapis.cn/uploads/']) {
        assert.equal(rawSqlite.includes(Buffer.from(secret)), false, `SQLite must not contain ${secret}`);
    }
    runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, opensosenOrigin: opensosen.origin, pollIntervalMs: 30 });
    const afterRestart = await (await runtime.request('/api/nova/connections/current')).json();
    assert.equal(afterRestart.purposeDefaults.image.connectionId, openConn.connectionId);
    assert.equal(afterRestart.purposeDefaults.video.connectionId, toapisConn.connectionId);
    assert.equal(afterRestart.purposeDefaults.video.model, 'MiniMax-H3');
    // All 5 ToAPIs tasks + 1 OpenSosen image task survived restart
    const lib = await (await runtime.request('/api/nova/storage/tasks?scope=library&limit=20')).json();
    assert.equal(lib.total, 6);
    assert.equal(runtime.output().includes(KEY_TOAPIS), false);
    assert.equal(runtime.output().includes(KEY_OPEN), false);
    void tSingle; void tFlf; void tMulti2; void tMulti9;
});

test('ToAPIs H3 fault & recovery matrix: upload failure/cancel/restart => 0 submits; lost submit => reconcile by business ID (1 submit); expired URL refreshes via original task', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toapis-fault-'));
    const toapis = await startToapisServer();
    const cdn = await startCdnServer();
    let runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, pollIntervalMs: 30 });
    t.after(async () => { await runtime.stop(); await toapis.close(); await cdn.close(); cleanup(directory); });

    const conn = await runtime.saveConnection({ provider: 'toapis', displayName: 'ToAPIs Fault', apiKey: KEY_TOAPIS });
    const models = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }) })).json();
    const capSingle = models.capabilities.find(c => c.model === 'MiniMax-H3' && c.mode === 'video.single_reference' && c.configurationCurrent).capabilityVersionId;
    const capText = models.capabilities.find(c => c.model === 'MiniMax-H3' && c.mode === 'video.text' && c.configurationCurrent).capabilityVersionId;
    const asset = await importPng(runtime, VALID_PNG_512, 'frame.png');

    // 1. Upload failure => 0 generation POSTs, remoteOutcome === 'not_dispatched'
    toapis.setUploadFail(true);
    const r1 = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capSingle, mode: 'video.single_reference', model: 'MiniMax-H3', prompt: 'fail upload', parameters: { seconds: 5, resolution: '768P' }, inputAssets: [{ assetId: asset.assetId, position: 0, role: 'reference' }] }),
    });
    const id1 = (await r1.json()).taskId;
    const t1 = await until(async () => {
        const res = await (await runtime.request('/api/nova/storage/tasks/' + id1)).json();
        return res.task.status === 'failed' ? res.task : null;
    });
    assert.equal(t1.taskError.code, 'UPLOAD_FAILED');
    assert.equal(t1.remoteOutcome, 'not_dispatched');
    assert.equal(toapis.submitCount, 0);
    toapis.setUploadFail(false);

    // 2. Cancel mid-upload => 0 generation POSTs
    const hold = toapis.holdUploads();
    const r2 = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capSingle, mode: 'video.single_reference', model: 'MiniMax-H3', prompt: 'cancel upload', parameters: { seconds: 5, resolution: '768P' }, inputAssets: [{ assetId: asset.assetId, position: 0, role: 'reference' }] }),
    });
    const id2 = (await r2.json()).taskId;
    await until(() => toapis.calls.some(c => c.path === '/v1/uploads/images'));
    await runtime.request(`/api/nova/tasks/${id2}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    hold.release();
    await delay(150);
    const t2 = (await (await runtime.request('/api/nova/storage/tasks/' + id2)).json()).task;
    assert.equal(t2.status, 'local_cancelled');
    assert.equal(t2.remoteOutcome, 'not_dispatched');
    assert.equal(toapis.submitCount, 0);

    // 3. Lost submit response (502 after server created task) => submission_unknown, 1 submit, explicit reconcile-business-id completes download without re-POST!
    toapis.setSubmitDropAfterCreate(true);
    const r3 = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capText, mode: 'video.text', model: 'MiniMax-H3', prompt: 'lost ack', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }),
    });
    const id3 = (await r3.json()).taskId;
    const t3Unknown = await until(async () => {
        const res = await (await runtime.request('/api/nova/storage/tasks/' + id3)).json();
        return res.task.status === 'submission_unknown' ? res.task : null;
    });
    assert.equal(toapis.submitCount, 1);
    assert.equal(t3Unknown.clientBusinessId, 'nova-' + id3);
    assert.equal(t3Unknown.upstreamTaskId, null);

    // Explicit reconcile by business ID (GET only!)
    const recRes = await runtime.request(`/api/nova/tasks/${id3}/reconcile-business-id`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(recRes.status, 200);
    const t3Done = await until(async () => {
        const res = await (await runtime.request('/api/nova/storage/tasks/' + id3)).json();
        return res.task.status === 'completed' ? res.task : null;
    }, 20000);
    assert.equal(t3Done.upstreamTaskId, 'vid_h3_1');
    assert.equal(t3Done.outputAssets.length, 1);
    assert.equal(toapis.submitCount, 1, 'reconcile must never re-send generation POST');

    // 4. Expired signed download URL refreshes via original task poll, never re-generates!
    toapis.setExpireUrlMode(true);
    cdn.setExpireFirst(true);
    const r4 = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capText, mode: 'video.text', model: 'MiniMax-H3', prompt: 'expired link', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }),
    });
    const id4 = (await r4.json()).taskId;
    const t4Done = await until(async () => {
        const res = await (await runtime.request('/api/nova/storage/tasks/' + id4)).json();
        return res.task.status === 'completed' ? res.task : null;
    }, 30000);
    assert.equal(t4Done.outputAssets.length, 1);
    assert.equal(toapis.submitCount, 2, 'expired link must refresh via GET poll, never re-POST');
    assert.ok(cdn.calls.every(c => c.authorization === null));

    // 5. Non-HTTPS upload URL rejected before generation POST
    toapis.setUploadBadUrl(true);
    const r5 = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capSingle, mode: 'video.single_reference', model: 'MiniMax-H3', prompt: 'bad upload url', parameters: { seconds: 5, resolution: '768P' }, inputAssets: [{ assetId: asset.assetId, position: 0, role: 'reference' }] }),
    });
    const id5 = (await r5.json()).taskId;
    const t5 = await until(async () => {
        const res = await (await runtime.request('/api/nova/storage/tasks/' + id5)).json();
        return res.task.status === 'failed' ? res.task : null;
    });
    assert.equal(t5.taskError.code, 'UPLOAD_URL_INVALID');
    assert.equal(t5.remoteOutcome, 'not_dispatched');
    assert.equal(toapis.submitCount, 2);
    toapis.setUploadBadUrl(false);

    // 6. Crash & restart mid-upload => remoteOutcome === 'not_dispatched', 0 extra submits
    const holdCrash = toapis.holdUploads();
    const uploadCallsBeforeCrash = toapis.calls.filter(c => c.path === '/v1/uploads/images').length;
    const r6 = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capSingle, mode: 'video.single_reference', model: 'MiniMax-H3', prompt: 'crash during upload', parameters: { seconds: 5, resolution: '768P' }, inputAssets: [{ assetId: asset.assetId, position: 0, role: 'reference' }] }),
    });
    const id6 = (await r6.json()).taskId;
    await until(() => toapis.calls.filter(c => c.path === '/v1/uploads/images').length > uploadCallsBeforeCrash);
    await runtime.crash();
    holdCrash.release();
    runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, pollIntervalMs: 30 });
    const t6 = (await (await runtime.request('/api/nova/storage/tasks/' + id6)).json()).task;
    assert.equal(t6.status, 'failed');
    assert.equal(t6.remoteOutcome, 'not_dispatched');
    assert.equal(toapis.submitCount, 2);
});

test('ToAPIs review regressions: unverified catalog gate, mid-upload credential clear, 502-with-id rejection, reconcile identity & post-cancel immutability, and post-restart reconcile->resume GET', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toapis-reg-'));
    const toapis = await startToapisServer();
    const cdn = await startCdnServer();
    let runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, pollIntervalMs: 30 });
    t.after(async () => { await runtime.stop(); await toapis.close(); await cdn.close(); cleanup(directory); });

    // 1. First ToAPIs catalog fetch fails => modelsFetchedAt is null => MUST block upload & generation with 400 MODEL_UNAVAILABLE!
    toapis.setModelsFail(true);
    const conn = await runtime.saveConnection({ provider: 'toapis', displayName: 'ToAPIs Reg', apiKey: KEY_TOAPIS });
    const failedModels = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/models`)).json();
    const capText = failedModels.capabilities.find(c => c.model === 'MiniMax-H3' && c.mode === 'video.text' && c.configurationCurrent).capabilityVersionId;
    const capFlf = failedModels.capabilities.find(c => c.model === 'MiniMax-H3' && c.mode === 'video.first_last_frame' && c.configurationCurrent).capabilityVersionId;
    const unverifiedRes = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capText, mode: 'video.text', model: 'MiniMax-H3', prompt: 'blocked unverified catalog', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }),
    });
    assert.equal(unverifiedRes.status, 400);
    assert.equal((await unverifiedRes.json()).code, 'MODEL_UNAVAILABLE');
    assert.equal(toapis.submitCount, 0);

    // Enable catalog and verify models
    toapis.setModelsFail(false);
    const okModels = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }) })).json();
    assert.equal(okModels.connection.validationState, 'verified');

    // 2. HTTP 502 with "id": "err_trace_502" MUST NOT be accepted as remote_queued; enters submission_unknown!
    toapis.setSubmit502WithFakeId(true);
    const r502 = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capText, mode: 'video.text', model: 'MiniMax-H3', prompt: '502 with fake id', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }),
    });
    const id502 = (await r502.json()).taskId;
    const t502 = await until(async () => {
        const res = await (await runtime.request('/api/nova/storage/tasks/' + id502)).json();
        return res.task.status === 'submission_unknown' ? res.task : null;
    });
    assert.equal(t502.upstreamTaskId, null);
    assert.equal(toapis.submitCount, 1);

    // 3. Reconcile rejects missing client_business_id or mismatched model with 409 REMOTE_STATUS_UNKNOWN
    toapis.setPollOverride(rec => ({ status: 200, body: { id: rec.id, model: rec.model, status: 'queued' } })); // missing client_business_id
    const recMissingBiz = await runtime.request(`/api/nova/tasks/${id502}/reconcile-business-id`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(recMissingBiz.status, 409);
    assert.equal((await recMissingBiz.json()).code, 'REMOTE_STATUS_UNKNOWN');

    toapis.setPollOverride(rec => ({ status: 200, body: { id: rec.id, client_business_id: rec.client_business_id, model: 'MiniMax-H3-Lite', status: 'queued' } })); // wrong model
    const recWrongModel = await runtime.request(`/api/nova/tasks/${id502}/reconcile-business-id`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(recWrongModel.status, 409);
    assert.equal((await recWrongModel.json()).code, 'REMOTE_STATUS_UNKNOWN');

    // 4. Restart while submission_unknown (with client_business_id) preserves submission_unknown (0 auto-POST, 0 auto-GET);
    //    reconcile returning queued -> polling_paused with upstreamTaskId -> explicit resume-polling completes via GET only!
    toapis.setPollOverride(null);
    await runtime.crash();
    const pollsBeforeRestart = toapis.calls.filter(c => c.method === 'GET' && c.path.startsWith('/v1/videos/generations/')).length;
    runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, pollIntervalMs: 30 });
    await delay(150);
    assert.equal(toapis.submitCount, 1, 'Restart must never re-POST submission_unknown');
    assert.equal(toapis.calls.filter(c => c.method === 'GET' && c.path.startsWith('/v1/videos/generations/')).length, pollsBeforeRestart, 'Restart must not auto-GET before explicit reconcile');
    const t502AfterRestart = (await (await runtime.request('/api/nova/storage/tasks/' + id502)).json()).task;
    assert.equal(t502AfterRestart.status, 'submission_unknown');

    // First reconcile returns queued -> transitions to polling_paused with upstreamTaskId bound
    let returnQueuedOnce = true;
    toapis.setPollOverride(rec => {
        if (!returnQueuedOnce) return null;
        returnQueuedOnce = false;
        return { status: 200, body: { id: rec.id, client_business_id: rec.client_business_id, model: rec.model, status: 'queued', progress: 0 } };
    });
    const recQueued = await runtime.request(`/api/nova/tasks/${id502}/reconcile-business-id`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(recQueued.status, 200);
    const t502Paused = (await recQueued.json()).task;
    assert.equal(t502Paused.status, 'polling_paused');
    assert.equal(t502Paused.upstreamTaskId, 'vid_h3_1');

    // Explicit resume-polling completes using original ID GET only (still 1 generation POST total)
    const resumed = await runtime.request(`/api/nova/tasks/${id502}/resume-polling`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(resumed.status, 200);
    const t502Done = await until(async () => {
        const res = await (await runtime.request('/api/nova/storage/tasks/' + id502)).json();
        return res.task.status === 'completed' ? res.task : null;
    }, 20000);
    assert.equal(t502Done.outputAssets.length, 1);
    assert.equal(toapis.submitCount, 1);

    // 5. Late reconcile after local_cancelled MUST NOT overwrite status or localOutcome!
    toapis.setSubmitDropAfterCreate(true);
    const rCancel = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capText, mode: 'video.text', model: 'MiniMax-H3', prompt: 'cancel then late reconcile', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }),
    });
    const idCancel = (await rCancel.json()).taskId;
    await until(async () => (await (await runtime.request('/api/nova/storage/tasks/' + idCancel)).json()).task.status === 'submission_unknown');
    await runtime.request(`/api/nova/tasks/${idCancel}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const cancelledRow = (await (await runtime.request('/api/nova/storage/tasks/' + idCancel)).json()).task;
    assert.equal(cancelledRow.status, 'local_cancelled');
    const lateRec = await runtime.request(`/api/nova/tasks/${idCancel}/reconcile-business-id`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(lateRec.status, 200);
    const afterLateRec = (await lateRec.json()).task;
    assert.equal(afterLateRec.status, 'local_cancelled', 'Late reconcile must never overwrite local_cancelled');
    assert.equal(afterLateRec.localOutcome, 'cancelled');
    assert.equal(afterLateRec.remoteOutcome, 'confirmed_result');

    // 6. Clearing frozen credential mid-upload stops remaining uploads & generation POST (0 submits, never borrows new key)!
    const a1 = await importPng(runtime, makeSolidPng(512, 512, [11, 22, 33]), 'mid-1.png');
    const a2 = await importPng(runtime, makeSolidPng(512, 512, [44, 55, 66]), 'mid-2.png');
    const holdMid = toapis.holdUploads();
    const submitsBeforeClear = toapis.submitCount;
    const uploadsBeforeClear = toapis.calls.filter(c => c.path === '/v1/uploads/images').length;
    const rMid = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capFlf, mode: 'video.first_last_frame', model: 'MiniMax-H3', prompt: 'clear key mid upload', parameters: { seconds: 5, resolution: '768P' }, inputAssets: [{ assetId: a1.assetId, position: 0, role: 'reference' }, { assetId: a2.assetId, position: 1, role: 'reference' }] }),
    });
    const idMid = (await rMid.json()).taskId;
    await until(() => toapis.calls.filter(c => c.path === '/v1/uploads/images').length > uploadsBeforeClear);
    // Clear credential while upload #1 is held, then even save a NEW key on a newer version -> old task MUST NOT borrow it!
    const clearedConn = await runtime.clearConnectionCredential({ connectionId: conn.connectionId, expectedVersionId: conn.connectionVersionId });
    await runtime.saveConnection({ connectionId: conn.connectionId, expectedVersionId: clearedConn.connectionVersionId, apiKey: 'synthetic-newer-key-never-borrow' });
    holdMid.release();
    const tMid = await until(async () => {
        const res = await (await runtime.request('/api/nova/storage/tasks/' + idMid)).json();
        return res.task.status === 'failed' ? res.task : null;
    });
    assert.equal(tMid.taskError.code, 'CREDENTIAL_REQUIRED');
    assert.equal(tMid.remoteOutcome, 'not_dispatched');
    assert.equal(toapis.submitCount, submitsBeforeClear, 'Cleared credential mid-upload must prevent generation POST');
    assert.equal(toapis.calls.filter(c => c.path === '/v1/uploads/images').length, uploadsBeforeClear + 1, 'Must not send 2nd upload after credential cleared');
});

test('P1-1: cold restart while submission_unknown -> reconcile immediately returns completed -> explicit continue starts 180s download budget (not 300s generation deadline), retry-download unblocked, already-started attempt not renewed, v1 & cancel preserved', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toapis-p1-1-'));
    const toapis = await startToapisServer();
    const cdn = await startCdnServer();
    let runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, pollIntervalMs: 30 });
    t.after(async () => {
        await runtime?.stop();
        await toapis.close();
        await cdn.close();
        cleanup(directory);
    });

    const conn = await runtime.saveConnection({ provider: 'toapis', displayName: 'ToAPIs P1-1', apiKey: KEY_TOAPIS });
    const models = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }),
    })).json();
    const capText = models.capabilities.find(c => c.model === 'MiniMax-H3' && c.mode === 'video.text' && c.configurationCurrent).capabilityVersionId;

    // Confirm real default timeouts: video generation 300s, video download 180s
    const execSetting = (await (await runtime.request('/api/nova/storage/settings/taskExecution')).json()).setting.value;
    assert.equal(execSetting.videoTimeoutSeconds, 300);
    assert.equal(execSetting.videoDownloadTimeoutSeconds, 180);

    // Part A: 502 after create -> cold restart -> reconcile immediately returns completed -> continue-queued succeeds (180s download budget)
    toapis.setSubmit502WithFakeId(true);
    const rA = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capText, mode: 'video.text', model: 'MiniMax-H3', prompt: 'p1-1 restart reconcile completed ok', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }),
    });
    const idA = (await rA.json()).taskId;
    await until(async () => (await (await runtime.request('/api/nova/storage/tasks/' + idA)).json()).task.status === 'submission_unknown');
    assert.equal(toapis.submitCount, 1);

    await runtime.crash();
    runtime = null;
    runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, pollIntervalMs: 30 });
    await delay(120);
    assert.equal(toapis.submitCount, 1);
    assert.equal(toapis.calls.filter(c => c.method === 'GET' && c.path.startsWith('/v1/videos/generations/')).length, 0);

    // Reconcile immediately returns completed (byBiz lookup returns completed directly in mock)
    const recA = await runtime.request(`/api/nova/tasks/${idA}/reconcile-business-id`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(recA.status, 200);
    const afterRecA = (await recA.json()).task;
    assert.equal(afterRecA.status, 'remote_completed');
    assert.equal(afterRecA.requiresContinue, true, 'Must preserve explicit continue semantics after restart');
    assert.equal(cdn.calls.length, 0, 'Must not download before explicit continue');
    {
        const db = new Database(path.join(directory, 'tasks.sqlite'), { readonly: true });
        try {
            const att = db.prepare('SELECT started_at, deadline_at, timeout_seconds, outcome FROM task_download_attempts WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(idA);
            assert.equal(att.started_at, null, 'Queued download attempt must not start before explicit continue');
            assert.equal(att.deadline_at, null);
            assert.equal(att.timeout_seconds, 180);
            assert.equal(att.outcome, null);
        } finally { db.close(); }
    }

    // Explicit continue releases wait and starts download with independent 180s budget
    const contA = await runtime.request(`/api/nova/tasks/${idA}/continue-queued`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(contA.status, 200, 'continue-queued on unstarted v2 download must not fail with false timeout');
    const doneA = await until(async () => {
        const res = await (await runtime.request('/api/nova/storage/tasks/' + idA)).json();
        return res.task.status === 'completed' ? res.task : null;
    }, 15000);
    assert.equal(doneA.outputAssets.length, 1);
    assert.equal(toapis.submitCount, 1);
    {
        const db = new Database(path.join(directory, 'tasks.sqlite'), { readonly: true });
        try {
            const att = db.prepare('SELECT started_at, deadline_at, timeout_seconds, outcome FROM task_download_attempts WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(idA);
            assert.ok(att.started_at && att.deadline_at);
            assert.equal(Date.parse(att.deadline_at) - Date.parse(att.started_at), 180_000);
            assert.equal(att.outcome, 'completed');
        } finally { db.close(); }
    }

    // Part B: 502 -> restart -> reconcile completed -> continue -> first download fails (404) -> explicit retry-download must NOT be blocked by requires_continue!
    toapis.setSubmit502WithFakeId(true);
    const rB = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capText, mode: 'video.text', model: 'MiniMax-H3', prompt: 'p1-1 restart reconcile first download fail then retry', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }),
    });
    const idB = (await rB.json()).taskId;
    await until(async () => (await (await runtime.request('/api/nova/storage/tasks/' + idB)).json()).task.status === 'submission_unknown');
    assert.equal(toapis.submitCount, 2);

    await runtime.crash();
    runtime = null;
    runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, pollIntervalMs: 30 });
    const recB = await runtime.request(`/api/nova/tasks/${idB}/reconcile-business-id`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(recB.status, 200);
    assert.equal((await recB.json()).task.requiresContinue, true);

    // Fail first download attempt via 404
    cdn.setFail404Remaining(10);
    const contB = await runtime.request(`/api/nova/tasks/${idB}/continue-queued`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(contB.status, 200);
    const failedB = await until(async () => {
        const res = await (await runtime.request('/api/nova/storage/tasks/' + idB)).json();
        return res.task.status === 'download_failed' ? res.task : null;
    }, 15000);
    assert.equal(failedB.outputAssets.length, 0);

    // Even if requires_continue were still 1 (e.g., interrupted download after restart), explicit retry-download MUST clear requires_continue and complete
    {
        const db = new Database(path.join(directory, 'tasks.sqlite'));
        try { db.prepare('UPDATE tasks SET requires_continue=1 WHERE id=?').run(idB); } finally { db.close(); }
    }
    cdn.setFail404Remaining(0);
    const retryB = await runtime.request(`/api/nova/tasks/${idB}/retry-download`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: randomUUID() }) });
    assert.equal(retryB.status, 200);
    const doneB = await until(async () => {
        const res = await (await runtime.request('/api/nova/storage/tasks/' + idB)).json();
        return res.task.status === 'completed' ? res.task : null;
    }, 15000);
    assert.equal(doneB.outputAssets.length, 1);
    assert.equal(doneB.requiresContinue, false);
    assert.equal(toapis.submitCount, 2, 'Explicit continue and retry-download must NEVER re-POST generation');

    // Part C: Cancel while waiting (remote_completed + requires_continue=1) ends cleanly without downloading; already-started expired attempt cannot be renewed by continue-queued
    toapis.setSubmit502WithFakeId(true);
    const rC = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capText, mode: 'video.text', model: 'MiniMax-H3', prompt: 'p1-1 cancel waiting download', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }),
    });
    const idC = (await rC.json()).taskId;
    await until(async () => (await (await runtime.request('/api/nova/storage/tasks/' + idC)).json()).task.status === 'submission_unknown');
    await runtime.crash();
    runtime = null;
    runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, pollIntervalMs: 30 });
    assert.equal((await runtime.request(`/api/nova/tasks/${idC}/reconcile-business-id`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
    const cdnBeforeCancel = cdn.calls.length;
    assert.equal((await runtime.request(`/api/nova/tasks/${idC}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
    await delay(100);
    const afterCancelC = (await (await runtime.request('/api/nova/storage/tasks/' + idC)).json()).task;
    assert.equal(afterCancelC.status, 'download_failed');
    assert.equal(afterCancelC.localOutcome, 'cancelled');
    assert.equal(cdn.calls.length, cdnBeforeCancel);
    assert.equal(toapis.submitCount, 3);

    // Part D: Already-started download attempt whose deadline expired MUST NOT be renewed by continue-queued (and v1 expired deadline still blocked)
    toapis.setSubmit502WithFakeId(true);
    const rD = await runtime.request('/api/nova/workbench/tasks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capText, mode: 'video.text', model: 'MiniMax-H3', prompt: 'p1-1 started expired attempt no renew', parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }),
    });
    const idD = (await rD.json()).taskId;
    await until(async () => (await (await runtime.request('/api/nova/storage/tasks/' + idD)).json()).task.status === 'submission_unknown');
    await runtime.crash();
    runtime = null;
    runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, pollIntervalMs: 30 });
    assert.equal((await runtime.request(`/api/nova/tasks/${idD}/reconcile-business-id`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
    {
        const pastStart = new Date(Date.now() - 200_000).toISOString();
        const pastDeadline = new Date(Date.now() - 20_000).toISOString();
        const db = new Database(path.join(directory, 'tasks.sqlite'));
        try {
            db.prepare('UPDATE task_download_attempts SET started_at=?, deadline_at=? WHERE task_id=? AND outcome IS NULL').run(pastStart, pastDeadline, idD);
        } finally { db.close(); }
    }
    const contExpired = await runtime.request(`/api/nova/tasks/${idD}/continue-queued`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.notEqual(contExpired.status, 200, 'Already-started expired download attempt must never be renewed');
    const afterExpiredD = (await (await runtime.request('/api/nova/storage/tasks/' + idD)).json()).task;
    assert.equal(afterExpiredD.status, 'download_failed');
    assert.equal(afterExpiredD.localOutcome, 'timed_out');

    // Part E: Legacy v1 remote_completed with requires_continue=1 and expired execution_deadline_at STILL enforces v1 whole-task deadline
    const idE = randomUUID();
    const pastStart = new Date(Date.now() - 400_000).toISOString();
    const pastDeadline = new Date(Date.now() - 100_000).toISOString();
    {
        const db = new Database(path.join(directory, 'tasks.sqlite'));
        try {
            const template = db.prepare('SELECT * FROM tasks WHERE id=?').get(idA);
            const clone = {
                ...template,
                id: idE,
                local_request_id: randomUUID(),
                status: 'remote_completed',
                upstream_task_id: 'vid_v1_legacy_1',
                client_business_id: null,
                dispatch_started_at: pastStart,
                execution_attempt_id: randomUUID(),
                execution_deadline_at: pastDeadline,
                execution_timeout_seconds: 300,
                lifecycle_version: 1,
                generation_outcome: null,
                generation_finished_at: null,
                local_outcome: null,
                local_finished_at: null,
                completed_at: null,
                requires_continue: 1,
                created_at: pastStart,
                revision: 1,
            };
            const cols = Object.keys(clone);
            db.prepare(`INSERT INTO tasks(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`).run(...cols.map(c => clone[c]));
            db.prepare("INSERT INTO task_downloads(task_id,state,created_at,updated_at) VALUES(?,'waiting',?,?)").run(idE, pastStart, pastStart);
        } finally { db.close(); }
    }
    const contV1Expired = await runtime.request(`/api/nova/tasks/${idE}/continue-queued`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.notEqual(contV1Expired.status, 200, 'Legacy v1 expired deadline must still fail continue-queued');
    const afterV1E = (await (await runtime.request('/api/nova/storage/tasks/' + idE)).json()).task;
    assert.equal(afterV1E.status, 'timed_out');
    assert.equal(afterV1E.localOutcome, 'timed_out');
});

test('P1-2: ToAPIs 2xx create identity verification (reject mismatched/illegal model or business_id before onAccepted/billing/download; allow minimal id-only), ordinary GET optional identity rules, and 3-field reconcile rules', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toapis-p1-2-'));
    const toapis = await startToapisServer();
    const cdn = await startCdnServer();
    const runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, pollIntervalMs: 30 });
    t.after(async () => {
        await runtime.stop();
        await toapis.close();
        await cdn.close();
        cleanup(directory);
    });

    const conn = await runtime.saveConnection({ provider: 'toapis', displayName: 'ToAPIs P1-2', apiKey: KEY_TOAPIS });
    const models = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }),
    })).json();
    const capText = models.capabilities.find(c => c.model === 'MiniMax-H3' && c.mode === 'video.text' && c.configurationCurrent).capabilityVersionId;

    const createTask = async prompt => {
        const res = await runtime.request('/api/nova/workbench/tasks', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capText, mode: 'video.text', model: 'MiniMax-H3', prompt, parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }),
        });
        assert.equal(res.status, 202);
        return (await res.json()).taskId;
    };

    const immediateVideoUrl = 'https://cdn.toapis.invalid/video/immediate.mp4?sig=imm';

    // 1. Create 200 immediate completed with WRONG model -> MUST stay submission_unknown, 0 bind, 0 billing, 0 download, 0 output, 0 resubmit
    toapis.setSubmitOverride(rec => ({
        status: 200,
        body: {
            id: rec.id,
            client_business_id: rec.client_business_id,
            model: 'MiniMax-H3-Lite',
            status: 'completed',
            result: { type: 'video', data: [{ url: immediateVideoUrl, format: 'mp4' }] },
            billing: { status: 'settled', credits: '99' },
        },
    }));
    const idWrongModel = await createTask('p1-2 create wrong model');
    const tWrongModel = await until(async () => {
        const task = (await (await runtime.request('/api/nova/storage/tasks/' + idWrongModel)).json()).task;
        return ['submission_unknown', 'completed', 'failed'].includes(task.status) ? task : null;
    });
    assert.equal(tWrongModel.status, 'submission_unknown');
    assert.equal(tWrongModel.upstreamTaskId, null);
    assert.equal(tWrongModel.clientBusinessId, 'nova-' + idWrongModel);
    assert.equal(tWrongModel.billing, null);
    assert.equal(tWrongModel.outputAssets.length, 0);
    assert.equal(cdn.calls.length, 0);

    // 2. Create 200 immediate completed with WRONG client_business_id -> MUST stay submission_unknown, 0 bind, 0 download
    toapis.setSubmitOverride(rec => ({
        status: 200,
        body: {
            id: rec.id,
            client_business_id: 'nova-completely-different',
            model: rec.model,
            status: 'completed',
            result: { type: 'video', data: [{ url: immediateVideoUrl, format: 'mp4' }] },
            billing: { status: 'settled', credits: '99' },
        },
    }));
    const idWrongBiz = await createTask('p1-2 create wrong biz');
    const tWrongBiz = await until(async () => {
        const task = (await (await runtime.request('/api/nova/storage/tasks/' + idWrongBiz)).json()).task;
        return ['submission_unknown', 'completed', 'failed'].includes(task.status) ? task : null;
    });
    assert.equal(tWrongBiz.status, 'submission_unknown');
    assert.equal(tWrongBiz.upstreamTaskId, null);
    assert.equal(tWrongBiz.clientBusinessId, 'nova-' + idWrongBiz);
    assert.equal(tWrongBiz.billing, null);
    assert.equal(tWrongBiz.outputAssets.length, 0);
    assert.equal(cdn.calls.length, 0);
    // Free concurrency slot after verifying submission_unknown
    await runtime.request(`/api/nova/tasks/${idWrongBiz}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

    // 3. Create 200 queued with illegal field types (empty model / non-string client_business_id) -> MUST stay submission_unknown, 0 bind
    toapis.setSubmitOverride(rec => ({
        status: 200,
        body: { id: rec.id, client_business_id: 12345, model: '', status: 'queued' },
    }));
    const idIllegal = await createTask('p1-2 create illegal identity fields');
    const tIllegal = await until(async () => {
        const task = (await (await runtime.request('/api/nova/storage/tasks/' + idIllegal)).json()).task;
        return ['submission_unknown', 'remote_queued', 'completed', 'failed'].includes(task.status) ? task : null;
    });
    assert.equal(tIllegal.status, 'submission_unknown');
    assert.equal(tIllegal.upstreamTaskId, null);
    assert.equal(tIllegal.clientBusinessId, 'nova-' + idIllegal);
    assert.equal(tIllegal.outputAssets.length, 0);
    await runtime.request(`/api/nova/tasks/${idIllegal}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

    // 4. Create 200 minimal ID-only response { id } MUST remain compatible and complete via ordinary GET (even when GET omits optional model/client_business_id)
    toapis.setSubmitOverride(rec => ({ status: 200, body: { id: rec.id } }));
    toapis.setPollOverride(rec => ({
        status: 200,
        body: {
            id: rec.id,
            status: 'completed',
            result: { type: 'video', data: [{ url: `https://cdn.toapis.invalid/video/${rec.id}.mp4?sig=ok`, format: 'mp4' }] },
        },
    }));
    const idMinimal = await createTask('p1-2 minimal id create and optional-fields poll');
    const tMinimal = await until(async () => {
        const task = (await (await runtime.request('/api/nova/storage/tasks/' + idMinimal)).json()).task;
        return ['completed', 'polling_paused', 'submission_unknown', 'failed'].includes(task.status) ? task : null;
    });
    assert.equal(tMinimal.status, 'completed', 'Minimal { id } create + ordinary GET omitting optional model/client_business_id must succeed');
    assert.equal(tMinimal.outputAssets.length, 1);

    // 5. Ordinary GET by upstreamTaskId MUST reject illegal empty model or wrong client_business_id or wrong upstream id
    toapis.setSubmitOverride(null);
    toapis.setPollOverride(rec => ({
        status: 200,
        body: {
            id: rec.id,
            model: '',
            status: 'completed',
            result: { type: 'video', data: [{ url: `https://cdn.toapis.invalid/video/${rec.id}.mp4?sig=bad`, format: 'mp4' }] },
        },
    }));
    const idPollBadModel = await createTask('p1-2 poll empty model');
    const tPollBadModel = await until(async () => {
        const task = (await (await runtime.request('/api/nova/storage/tasks/' + idPollBadModel)).json()).task;
        return ['polling_paused', 'completed', 'failed'].includes(task.status) ? task : null;
    });
    assert.equal(tPollBadModel.status, 'polling_paused', 'Ordinary GET with illegal empty model must pause as REMOTE_STATUS_UNKNOWN');
    assert.equal(tPollBadModel.taskError.code, 'REMOTE_STATUS_UNKNOWN');
    assert.equal(tPollBadModel.outputAssets.length, 0);

    toapis.setPollOverride(rec => ({
        status: 200,
        body: {
            id: 'vid_wrong_other_task',
            client_business_id: rec.client_business_id,
            model: rec.model,
            status: 'completed',
            result: { type: 'video', data: [{ url: `https://cdn.toapis.invalid/video/${rec.id}.mp4?sig=bad2`, format: 'mp4' }] },
        },
    }));
    const idPollWrongId = await createTask('p1-2 poll wrong id');
    const tPollWrongId = await until(async () => {
        const task = (await (await runtime.request('/api/nova/storage/tasks/' + idPollWrongId)).json()).task;
        return ['polling_paused', 'completed', 'failed'].includes(task.status) ? task : null;
    });
    assert.equal(tPollWrongId.status, 'polling_paused');
    assert.equal(tPollWrongId.taskError.code, 'REMOTE_STATUS_UNKNOWN');
    assert.equal(tPollWrongId.outputAssets.length, 0);

    // 6. Business-ID reconcile requires all three (id, client_business_id, model): omitting model MUST be rejected with 409
    toapis.setPollOverride(rec => ({
        status: 200,
        body: { id: rec.id, client_business_id: rec.client_business_id, status: 'completed', result: { type: 'video', data: [{ url: immediateVideoUrl, format: 'mp4' }] } },
    }));
    const recNoModel = await runtime.request(`/api/nova/tasks/${idWrongModel}/reconcile-business-id`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(recNoModel.status, 409);
    assert.equal((await recNoModel.json()).code, 'REMOTE_STATUS_UNKNOWN');

    // Still 0 resubmits: exactly 6 submits for the 6 created tasks!
    assert.equal(toapis.submitCount, 6);
});

test('P2-null: explicit null model or client_business_id is rejected on create 200 completed, create 202 queued, and ordinary GET (6 cases)', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toapis-p2-null-'));
    const toapis = await startToapisServer();
    const cdn = await startCdnServer();
    const runtime = await start(directory, { toapisOrigin: toapis.origin, toapisCdnOrigin: cdn.origin, pollIntervalMs: 30 });
    t.after(async () => {
        await runtime.stop();
        await toapis.close();
        await cdn.close();
        cleanup(directory);
    });

    const conn = await runtime.saveConnection({ provider: 'toapis', displayName: 'ToAPIs Null Gate', apiKey: KEY_TOAPIS });
    const models = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }),
    })).json();
    const capText = models.capabilities.find(c => c.model === 'MiniMax-H3' && c.mode === 'video.text' && c.configurationCurrent).capabilityVersionId;

    const createTask = async prompt => {
        const res = await runtime.request('/api/nova/workbench/tasks', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ localRequestId: randomUUID(), connectionVersionId: conn.connectionVersionId, capabilityVersionId: capText, mode: 'video.text', model: 'MiniMax-H3', prompt, parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' }, inputAssets: [] }),
        });
        assert.equal(res.status, 202);
        return (await res.json()).taskId;
    };

    const videoUrl = 'https://cdn.toapis.invalid/video/null-check.mp4?sig=null-check';
    let expectedSubmits = 0;

    // Cases 1-4: Create 200 immediate completed & Create 202 queued with model:null or client_business_id:null
    const createCases = [
        {
            label: 'create 200 immediate completed + model:null',
            build: rec => ({ status: 200, body: { id: rec.id, client_business_id: rec.client_business_id, model: null, status: 'completed', result: { type: 'video', data: [{ url: videoUrl, format: 'mp4' }] }, billing: { status: 'settled', credits: '50' } } }),
        },
        {
            label: 'create 200 immediate completed + client_business_id:null',
            build: rec => ({ status: 200, body: { id: rec.id, client_business_id: null, model: rec.model, status: 'completed', result: { type: 'video', data: [{ url: videoUrl, format: 'mp4' }] }, billing: { status: 'settled', credits: '50' } } }),
        },
        {
            label: 'create 202 queued + model:null',
            build: rec => ({ status: 202, body: { id: rec.id, client_business_id: rec.client_business_id, model: null, status: 'queued', billing: { status: 'pending' } } }),
        },
        {
            label: 'create 202 queued + client_business_id:null',
            build: rec => ({ status: 202, body: { id: rec.id, client_business_id: null, model: rec.model, status: 'queued', billing: { status: 'pending' } } }),
        },
    ];

    for (const c of createCases) {
        await t.test(c.label, async () => {
            const cdnBefore = cdn.calls.length;
            const pollsBefore = toapis.calls.filter(x => x.method === 'GET' && x.path.startsWith('/v1/videos/generations/')).length;
            toapis.setSubmitOverride(c.build);
            toapis.setPollOverride(null);
            const id = await createTask(c.label);
            expectedSubmits++;
            const task = await until(async () => {
                const current = (await (await runtime.request('/api/nova/storage/tasks/' + id)).json()).task;
                return ['submission_unknown', 'remote_queued', 'completed', 'failed'].includes(current.status) ? current : null;
            });
            assert.equal(task.status, 'submission_unknown', `${c.label}: must stay submission_unknown`);
            assert.equal(task.upstreamTaskId, null, `${c.label}: must not bind upstreamTaskId`);
            assert.equal(task.clientBusinessId, 'nova-' + id, `${c.label}: must preserve local clientBusinessId`);
            assert.equal(task.billing, null, `${c.label}: must not store billing`);
            assert.equal(task.outputAssets.length, 0, `${c.label}: must have 0 outputs`);
            assert.equal(cdn.calls.length, cdnBefore, `${c.label}: must trigger 0 CDN downloads`);
            assert.equal(toapis.calls.filter(x => x.method === 'GET' && x.path.startsWith('/v1/videos/generations/')).length, pollsBefore, `${c.label}: must trigger 0 polls`);
            assert.equal(toapis.submitCount, expectedSubmits, `${c.label}: must not resubmit`);
            await runtime.request(`/api/nova/tasks/${id}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        });
    }

    // Cases 5-6: Ordinary GET by upstreamTaskId with model:null or client_business_id:null
    const pollCases = [
        {
            label: 'ordinary GET + model:null',
            build: rec => ({ status: 200, body: { id: rec.id, client_business_id: rec.client_business_id, model: null, status: 'completed', result: { type: 'video', data: [{ url: videoUrl, format: 'mp4' }] }, billing: { status: 'settled', credits: '50' } } }),
        },
        {
            label: 'ordinary GET + client_business_id:null',
            build: rec => ({ status: 200, body: { id: rec.id, client_business_id: null, model: rec.model, status: 'completed', result: { type: 'video', data: [{ url: videoUrl, format: 'mp4' }] }, billing: { status: 'settled', credits: '50' } } }),
        },
    ];

    for (const c of pollCases) {
        await t.test(c.label, async () => {
            const cdnBefore = cdn.calls.length;
            toapis.setSubmitOverride(rec => ({ status: 200, body: { id: rec.id, status: 'queued' } }));
            toapis.setPollOverride(c.build);
            const id = await createTask(c.label);
            expectedSubmits++;
            const task = await until(async () => {
                const current = (await (await runtime.request('/api/nova/storage/tasks/' + id)).json()).task;
                return ['polling_paused', 'completed', 'failed'].includes(current.status) ? current : null;
            });
            assert.equal(task.status, 'polling_paused', `${c.label}: must pause as polling_paused`);
            assert.equal(task.taskError?.code, 'REMOTE_STATUS_UNKNOWN');
            assert.ok(task.upstreamTaskId, `${c.label}: must retain already-bound upstreamTaskId`);
            assert.equal(task.billing, null, `${c.label}: must not adopt billing from rejected poll`);
            assert.equal(task.outputAssets.length, 0, `${c.label}: must have 0 outputs`);
            assert.equal(cdn.calls.length, cdnBefore, `${c.label}: must trigger 0 CDN downloads`);
            assert.equal(toapis.submitCount, expectedSubmits, `${c.label}: must not resubmit`);
            await runtime.request(`/api/nova/tasks/${id}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        });
    }
});
