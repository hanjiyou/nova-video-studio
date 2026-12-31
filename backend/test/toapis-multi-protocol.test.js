'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');
const { randomUUID, createHash, randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const Database = require('better-sqlite3');
const { migrateDatabase } = require('../storage/migrations');
const { createConnectionService } = require('../connections/service');
const videoRules = require('../connections/video-rules');
const videoPolicy = require('../tasks/video-policy');
const { TOAPIS_URL } = require('../connections/capabilities');
const { MAX_VIDEO_REFERENCE_ASSETS, maxVideoReferenceAssets } = require('../storage/application-limits');
const { createCredentialVault } = require('../../desktop/credential-vault.cjs');
const { start } = require('./support/desktop-http-runtime.cjs');

const SEVEN_MODELS = [
  'MiniMax-H3',
  'MiniMax-H3-Lite',
  'MiniMax-H3-Highspeed',
  'MiniMax-H3-Max',
  'magi-2',
  'magi-2.5',
  'muse-video-2',
];

function makeSolidPng(width, height, rgb = [80, 140, 210]) {
  const crc32 = buf => {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      crc ^= buf[i];
      for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const kind = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([kind, data])), 0);
    return Buffer.concat([len, kind, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) { row[1 + x * 3] = rgb[0]; row[2 + x * 3] = rgb[1]; row[3 + x * 3] = rgb[2]; }
  const idat = zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function makeFakeMp4() {
  return fs.readFileSync(path.join(__dirname, 'fixtures', 'b2', 'valid-video.mp4'));
}

function makeSyntheticKey(tag) {
  return `syn-${tag}-${randomBytes(6).toString('hex')}`;
}

function fakeSafeStorage() {
  const key = createHash('sha256').update('synthetic-multi-proto-safe-storage').digest();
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

async function until(fn, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

test('7/7 authorized ToAPIs catalog via MCP and HTTP fallback: protocol-family rules, unknown model protection, pricing isolation, reference caps, and frozen v1 compatibility', async t => {
  const key = makeSyntheticKey('7of7');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toapis-7of7-'));
  const dbPath = path.join(directory, 'tasks.sqlite');
  const db = new Database(dbPath);
  await migrateDatabase({ db, dbPath });
  const vault = createCredentialVault({ db, safeStorage: fakeSafeStorage() });
  let mcpEnabled = true;

  const fetchImpl = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.toapis.cn');
    if (url.pathname === '/mcp') {
      if (!mcpEnabled) {
        return new Response(JSON.stringify({ error: { message: 'mcp disabled' } }), { status: 502, headers: { 'content-type': 'application/json' } });
      }
      const rpc = JSON.parse(String(init?.body || '{}'));
      if (rpc.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-7of7' },
        });
      }
      if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
      const args = rpc.params?.arguments || {};
      if (rpc.params?.name === 'list_models') {
        const models = args.type === 'video'
          ? [...SEVEN_MODELS, 'kling-v2-master'].map(id => ({ id, type: 'video', docs_available: true, prices: [] }))
          : [{ id: 'flux-2-pro', type: 'image', docs_available: true, prices: [] }];
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: { currency: 'USD', models, has_more: false } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    if (url.pathname === '/v1/models') {
      const type = url.searchParams.get('type');
      const data = type === 'video'
        ? [...SEVEN_MODELS, 'kling-v2-master'].map(id => ({ id, supported_endpoint_types: ['openai-video'] }))
        : [{ id: 'flux-2-pro', supported_endpoint_types: ['openai'] }];
      return new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 });
  };

  const service = createConnectionService({ db, vault, fetchImpl });
  t.after(() => { db.close(); cleanup(directory); });

  const conn = service.save({ provider: 'toapis', baseUrl: TOAPIS_URL, apiKey: key, displayName: 'ToAPIs 7 Models' });

  // 1. Check via MCP
  const mcpCheck = await service.check(conn.connectionId, { connectionVersionId: conn.connectionVersionId, force: true, reason: 'manual' });
  assert.equal(mcpCheck.catalogSource, 'mcp');
  const assertSevenOfEight = cat => {
    const byId = Object.fromEntries(cat.models.map(m => [m.model, m]));
    for (const modelName of SEVEN_MODELS) {
      assert.equal(byId[modelName]?.visibility, 'visible', `${modelName} must be visible`);
      assert.equal(byId[modelName]?.submissionEnabledByKind?.video, true, `${modelName} must be submission-enabled for video`);
      assert.equal(byId[modelName]?.authorizedCategories?.includes('video'), true, `${modelName} must be video-authorized`);
    }
    assert.equal(byId['kling-v2-master']?.visibility, 'visible');
    assert.equal(byId['kling-v2-master']?.submissionEnabledByKind?.video, false);
    assert.equal(byId['kling-v2-master']?.submissionReasonByKind?.video, 'protocol-unavailable');
    assert.equal(byId['flux-2-pro']?.submissionEnabledByKind?.image, false);
  };
  assertSevenOfEight(mcpCheck);

  // 2. Check protocol family mapping, per-model reference caps, OpenSosen untouched, and pricing isolation
  const scope = { provider: 'toapis', baseUrl: TOAPIS_URL, protocol: 'openai' };
  const rMax = videoRules.videoRule('MiniMax-H3-Max', scope);
  const rMagi2 = videoRules.videoRule('magi-2', scope);
  const rMagi25 = videoRules.videoRule('magi-2.5', scope);
  const rMuse = videoRules.videoRule('muse-video-2', scope);
  const rH3 = videoRules.videoRule('MiniMax-H3', scope);
  assert.equal(rMax.profile, videoRules.TOAPIS_H3_DRIVER);
  assert.equal(rMax.seedSupported, false);
  assert.equal(rMax.minSeconds, 5);
  assert.equal(rMax.maxSeconds, 15);
  assert.deepEqual(rMax.resolutions, ['480P', '768P', '1080P']);
  assert.equal(rMagi2.profile, videoRules.TOAPIS_MAGI_DRIVER);
  assert.deepEqual(videoRules.allowedResolutions(rMagi2, 'video.first_last_frame'), ['1080p']);
  assert.deepEqual(videoRules.allowedResolutions(rMagi2, 'video.single_reference'), ['540p', '720p', '1080p']);
  assert.equal(rMagi25.profile, videoRules.TOAPIS_MAGI_DRIVER);
  assert.deepEqual(videoRules.allowedResolutions(rMagi25, 'video.text'), ['1080p']);
  assert.equal(videoRules.allowedAspectRatios(rMagi25, 'video.single_reference').includes('21:9'), false);
  assert.equal(videoRules.allowedAspectRatios(rMagi25, 'video.first_last_frame').includes('21:9'), false);
  assert.equal(videoRules.allowedAspectRatios(rMagi25, 'video.multi_reference').includes('21:9'), true);
  assert.equal(rMuse.profile, videoRules.TOAPIS_MUSE_DRIVER);
  assert.equal(rMuse.seedSupported, false);
  assert.equal(rMuse.defaultSeconds, 10);
  assert.equal(videoRules.allowedAspectRatios(rMuse, 'video.first_last_frame').includes('5:4'), false);
  assert.equal(videoRules.allowedAspectRatios(rMuse, 'video.first_last_frame').includes('4:5'), false);
  assert.equal(videoRules.allowedAspectRatios(rMuse, 'video.multi_reference').includes('5:4'), true);

  // Per-protocol reference limits: OpenSosen stays 7, H3 stays 9, magi-2=10, muse-video-2=20, magi-2.5=32 (clamped from 50)
  assert.equal(MAX_VIDEO_REFERENCE_ASSETS, 7);
  assert.equal(maxVideoReferenceAssets('opensosen'), 7);
  assert.equal(maxVideoReferenceAssets('toapis', rH3), 9);
  assert.equal(maxVideoReferenceAssets('toapis', rMax), 9);
  assert.equal(maxVideoReferenceAssets('toapis', rMagi2), 10);
  assert.equal(maxVideoReferenceAssets('toapis', rMuse), 20);
  assert.equal(maxVideoReferenceAssets('toapis', rMagi25), 32);

  // Pricing isolation: new 4 models NEVER borrow H3 static CNY pricing; old 3 H3 retain theirs
  assert.equal(videoRules.estimateVideoPrice(rMax, { seconds: 5, resolution: '480P' }, 0), null);
  assert.equal(videoRules.estimateVideoPrice(rMagi2, { seconds: 5, resolution: '1080p' }, 0), null);
  assert.equal(videoRules.estimateVideoPrice(rMagi25, { seconds: 5, resolution: '1080p' }, 0), null);
  assert.equal(videoRules.estimateVideoPrice(rMuse, { seconds: 10, resolution: '720p' }, 0), null);
  assert.ok(videoRules.estimateVideoPrice(rH3, { seconds: 5, resolution: '768P' }, 0)?.display);

  // 3. Save purpose default to each new model (and reject unknown kling-v2-master!)
  let rev = 0;
  for (const modelName of ['MiniMax-H3-Max', 'magi-2', 'magi-2.5', 'muse-video-2']) {
    const saved = service.savePurposeDefaults({
      expectedRevision: rev,
      imageConnectionId: null,
      imageModel: null,
      videoConnectionId: conn.connectionId,
      videoModel: modelName,
    });
    assert.equal(saved.purposeDefaults.video.model, modelName);
    rev = saved.purposeDefaults.revision;
  }
  assert.throws(
    () => service.savePurposeDefaults({
      expectedRevision: rev,
      imageConnectionId: null,
      imageModel: null,
      videoConnectionId: conn.connectionId,
      videoModel: 'kling-v2-master',
    }),
    err => ['PURPOSE_DEFAULT_INVALID', 'MODEL_DISPLAY_INVALID'].includes(err.code),
  );

  // 4. Switch to HTTP fallback -> still 7/7 ready and unknown blocked!
  mcpEnabled = false;
  const httpCheck = await service.check(conn.connectionId, { connectionVersionId: conn.connectionVersionId, force: true, reason: 'manual' });
  assert.equal(httpCheck.catalogSource, 'http_fallback');
  assertSevenOfEight(httpCheck);

  // 5. Historical frozen v1 H3 capability snapshot remains valid under videoPolicy.frozenRule!
  const legacyV1Rule = {
    driver: 'toapis-video-h3-v1',
    profile: 'toapis-video-h3-v1',
    modes: ['video.text', 'video.single_reference', 'video.first_last_frame', 'video.multi_reference'],
    sendSize: false, sizeOptional: false, sizes: [], defaultSize: null, centsPerSecond: null,
    minSeconds: 4, maxSeconds: 15, defaultSeconds: 5,
    resolutions: ['768P', '2K'], defaultResolution: '768P', wireResolution: { '768P': '768p', '2K': '2K' },
    aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    multiReferenceAdaptive: true, defaultMultiAspectRatio: 'adaptive', defaultTextAspectRatio: '16:9',
    seedSupported: true, submissionEnabled: true,
    referenceLimits: {
      'video.text': { min: 0, max: 0 },
      'video.single_reference': { min: 1, max: 1 },
      'video.first_last_frame': { min: 2, max: 2 },
      'video.multi_reference': { min: 1, max: 9 },
    },
  };
  const frozenCap = {
    model: 'MiniMax-H3',
    mode: 'video.text',
    evidence_level: 'unverified',
    evidence_version: 'toapis-h3-20261229-v1',
    parameters_json: JSON.stringify(legacyV1Rule),
    evidence_json: JSON.stringify({ submissionPolicy: 'configured-video-profile-v1', configuredProtocol: 'toapis-video-h3-v1', submissionEnabled: true }),
  };
  assert.ok(videoPolicy.frozenRule(frozenCap), 'Historical v1 H3 snapshot must remain executable');
});

test('All 4 new ToAPIs models x 4 modes wire request bodies (including MAGI/Muse 16s 9:16 dual-ref) + zero-outbound rejection matrix', async t => {
  const key = makeSyntheticKey('4x4');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toapis-4x4-'));
  const mp4Bytes = makeFakeMp4();
  const submits = [];
  let uploadCount = 0;
  let submitCount = 0;
  const tasksMap = new Map();

  const cdnServer = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, undefined, 'CDN must never receive API key');
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(mp4Bytes.length) });
    res.end(mp4Bytes);
  });
  await new Promise(resolve => cdnServer.listen(0, '127.0.0.1', resolve));
  const cdnOrigin = 'http://127.0.0.1:' + cdnServer.address().port;

  const toapisServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'https://api.toapis.cn');
    if (req.headers.authorization !== 'Bearer ' + key) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'use http fallback' } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const type = url.searchParams.get('type');
      const data = type === 'video'
        ? [...SEVEN_MODELS, 'kling-v2-master'].map(id => ({ id, supported_endpoint_types: ['openai-video'] }))
        : [];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/uploads/images') {
      uploadCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { id: `u_${uploadCount}`, url: `https://files.toapis.cn/ref_${uploadCount}.png` } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/videos/generations') {
      submitCount++;
      const body = JSON.parse(raw.toString('utf8'));
      const id = `vid_mp_${submitCount}`;
      submits.push({ id, body });
      tasksMap.set(id, { id, model: body.model, client_business_id: body.client_business_id });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, object: 'generation.task', model: body.model, status: 'queued', progress: 0, created_at: Math.floor(Date.now() / 1000) }));
      return;
    }
    const pollMatch = /^\/v1\/videos\/generations\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && pollMatch) {
      const rec = tasksMap.get(decodeURIComponent(pollMatch[1]));
      if (!rec) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: rec.id,
        client_business_id: rec.client_business_id,
        object: 'generation.task',
        model: rec.model,
        status: 'completed',
        progress: 100,
        result: { data: [{ url: `https://cdn.toapis.invalid/${rec.id}.mp4` }] },
        billing: { status: 'settled', credits: '40', cost_usd: '0.2' },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => toapisServer.listen(0, '127.0.0.1', resolve));
  const toapisOrigin = 'http://127.0.0.1:' + toapisServer.address().port;

  const runtime = await start(directory, { toapisOrigin, toapisCdnOrigin: cdnOrigin, pollIntervalMs: 30 });
  t.after(async () => {
    await runtime.stop();
    toapisServer.closeAllConnections();
    cdnServer.closeAllConnections();
    await new Promise(resolve => toapisServer.close(resolve));
    await new Promise(resolve => cdnServer.close(resolve));
    cleanup(directory);
  });

  const conn = await runtime.saveConnection({ provider: 'toapis', displayName: 'ToAPIs 4x4', apiKey: key });
  const checked = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }),
  })).json();
  assert.equal(checked.connection.validationState, 'verified');

  const capFor = (model, mode) => checked.capabilities.find(c => c.model === model && c.mode === mode && c.configurationCurrent)?.capabilityVersionId;

  // Import 21 unique PNGs so we can test 10-ref (magi-2), 20-ref (muse-video-2), and >limit rejections
  const assets = [];
  for (let i = 0; i < 21; i++) {
    const imported = (await (await runtime.request('/api/nova/assets/import', {
      method: 'POST',
      headers: { 'content-type': 'image/png', 'x-nova-filename': `r-${i + 1}.png` },
      body: makeSolidPng(512, 512, [(i * 11) % 255, (50 + i * 9) % 255, (200 - i * 7) % 255]),
    })).json()).asset;
    assets.push(imported);
  }
  const refs = n => assets.slice(0, n).map((a, position) => ({ assetId: a.assetId, position, role: 'reference' }));

  async function submitAndWait({ model, mode, prompt, parameters, refCount }) {
    const createRes = await runtime.request('/api/nova/workbench/tasks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        localRequestId: randomUUID(),
        connectionVersionId: conn.connectionVersionId,
        capabilityVersionId: capFor(model, mode),
        mode, model, prompt, parameters, inputAssets: refs(refCount),
      }),
    });
    assert.equal(createRes.status, 202, `${model} ${mode} expected 202, got ${createRes.status}: ${await createRes.clone().text()}`);
    const taskId = (await createRes.json()).taskId;
    const done = await until(async () => {
      const tRes = (await (await runtime.request(`/api/nova/storage/tasks/${taskId}`)).json()).task;
      return tRes?.status === 'completed' ? tRes : null;
    });
    assert.equal(done.outputAssets.length, 1);
    return { task: done, body: submits.at(-1).body };
  }

  // === 1. MiniMax-H3-Max (4 modes) ===
  const h3MaxText = await submitAndWait({ model: 'MiniMax-H3-Max', mode: 'video.text', prompt: 'h3 max text', parameters: { seconds: 5, resolution: '1080P', aspectRatio: '9:16' }, refCount: 0 });
  assert.deepEqual(h3MaxText.body, { model: 'MiniMax-H3-Max', prompt: 'h3 max text', duration: 5, resolution: '1080P', aspect_ratio: '9:16', client_business_id: 'nova-' + h3MaxText.task.localTaskId });
  assert.equal(Object.hasOwn(h3MaxText.body, 'seed'), false);

  const h3MaxSingle = await submitAndWait({ model: 'MiniMax-H3-Max', mode: 'video.single_reference', prompt: 'h3 max single', parameters: { seconds: 6, resolution: '768P' }, refCount: 1 });
  assert.equal(h3MaxSingle.body.image_with_roles.length, 1);
  assert.equal(h3MaxSingle.body.image_with_roles[0].role, 'first_frame');
  assert.equal(Object.hasOwn(h3MaxSingle.body, 'aspect_ratio'), false);

  const h3MaxFL = await submitAndWait({ model: 'MiniMax-H3-Max', mode: 'video.first_last_frame', prompt: 'h3 max fl', parameters: { seconds: 7, resolution: '480P' }, refCount: 2 });
  assert.deepEqual(h3MaxFL.body.image_with_roles.map(r => r.role), ['first_frame', 'last_frame']);
  assert.equal(Object.hasOwn(h3MaxFL.body, 'aspect_ratio'), false);

  const h3MaxMulti = await submitAndWait({ model: 'MiniMax-H3-Max', mode: 'video.multi_reference', prompt: 'h3 max multi', parameters: { seconds: 15, resolution: '1080P', aspectRatio: '9:16' }, refCount: 2 });
  assert.deepEqual(h3MaxMulti.body.image_with_roles.map(r => r.role), ['reference_image', 'reference_image']);
  assert.equal(h3MaxMulti.body.aspect_ratio, '9:16');
  assert.equal(Object.hasOwn(h3MaxMulti.body, 'video_generation_mode'), false);
  assert.equal(Object.hasOwn(h3MaxMulti.body, 'video_mode'), false);

  // === 2. magi-2 (4 modes, including 16s 9:16 dual-ref & seed: 0) ===
  const magi2Text = await submitAndWait({ model: 'magi-2', mode: 'video.text', prompt: 'magi2 text', parameters: { seconds: 30, resolution: '540p', aspectRatio: '9:16', seed: 0 }, refCount: 0 });
  assert.equal(magi2Text.body.video_generation_mode, 'text_to_video');
  assert.equal(magi2Text.body.duration, 30);
  assert.equal(magi2Text.body.resolution, '540p');
  assert.equal(magi2Text.body.aspect_ratio, '9:16');
  assert.equal(magi2Text.body.seed, 0);
  assert.equal(Object.hasOwn(magi2Text.body, 'image_urls'), false);
  assert.equal(Object.hasOwn(magi2Text.body, 'image_with_roles'), false);

  const magi2Single = await submitAndWait({ model: 'magi-2', mode: 'video.single_reference', prompt: 'magi2 single', parameters: { seconds: 8, resolution: '720p', aspectRatio: '21:9' }, refCount: 1 });
  assert.equal(magi2Single.body.video_generation_mode, 'first_frame_image_to_video');
  assert.equal(magi2Single.body.image_urls.length, 1);
  assert.equal(Object.hasOwn(magi2Single.body, 'last_frame_url'), false);

  const magi2FL = await submitAndWait({ model: 'magi-2', mode: 'video.first_last_frame', prompt: 'magi2 fl', parameters: { seconds: 10, resolution: '1080p', aspectRatio: '16:9' }, refCount: 2 });
  assert.equal(magi2FL.body.video_generation_mode, 'first_frame_image_to_video');
  assert.equal(magi2FL.body.image_urls.length, 1);
  assert.equal(typeof magi2FL.body.last_frame_url, 'string');
  assert.notEqual(magi2FL.body.image_urls[0], magi2FL.body.last_frame_url);

  const magi2Multi = await submitAndWait({ model: 'magi-2', mode: 'video.multi_reference', prompt: 'magi2 16s 9:16 dual-ref', parameters: { seconds: 16, resolution: '1080p', aspectRatio: '9:16' }, refCount: 2 });
  assert.equal(magi2Multi.body.video_generation_mode, 'reference_to_video');
  assert.equal(magi2Multi.body.duration, 16);
  assert.equal(magi2Multi.body.aspect_ratio, '9:16');
  assert.equal(magi2Multi.body.image_urls.length, 2);
  assert.equal(Object.hasOwn(magi2Multi.body, 'last_frame_url'), false);
  assert.equal(Object.hasOwn(magi2Multi.body, 'image_with_roles'), false);

  // === 3. magi-2.5 (4 modes, including 16s 9:16 dual-ref & 1080p) ===
  const magi25Text = await submitAndWait({ model: 'magi-2.5', mode: 'video.text', prompt: 'magi25 text', parameters: { seconds: 4, resolution: '1080p', aspectRatio: '21:9' }, refCount: 0 });
  assert.equal(magi25Text.body.video_generation_mode, 'text_to_video');
  assert.equal(magi25Text.body.aspect_ratio, '21:9');

  const magi25Single = await submitAndWait({ model: 'magi-2.5', mode: 'video.single_reference', prompt: 'magi25 single', parameters: { seconds: 6, resolution: '1080p', aspectRatio: '9:16' }, refCount: 1 });
  assert.equal(magi25Single.body.video_generation_mode, 'first_frame_image_to_video');
  assert.equal(magi25Single.body.image_urls.length, 1);

  const magi25FL = await submitAndWait({ model: 'magi-2.5', mode: 'video.first_last_frame', prompt: 'magi25 fl', parameters: { seconds: 6, resolution: '1080p', aspectRatio: '9:16' }, refCount: 2 });
  assert.equal(magi25FL.body.video_generation_mode, 'first_frame_image_to_video');
  assert.equal(magi25FL.body.image_urls.length, 1);
  assert.equal(typeof magi25FL.body.last_frame_url, 'string');

  const magi25Multi = await submitAndWait({ model: 'magi-2.5', mode: 'video.multi_reference', prompt: 'magi25 16s 9:16 dual-ref', parameters: { seconds: 16, resolution: '1080p', aspectRatio: '9:16', seed: 42 }, refCount: 2 });
  assert.equal(magi25Multi.body.video_generation_mode, 'reference_to_video');
  assert.equal(magi25Multi.body.duration, 16);
  assert.equal(magi25Multi.body.aspect_ratio, '9:16');
  assert.equal(magi25Multi.body.seed, 42);
  assert.equal(magi25Multi.body.image_urls.length, 2);

  // === 4. muse-video-2 (4 modes, including 16s 9:16 dual-ref, NO video_mode, NO seed) ===
  const museText = await submitAndWait({ model: 'muse-video-2', mode: 'video.text', prompt: 'muse text', parameters: { seconds: 10, resolution: '720p', aspectRatio: '5:4' }, refCount: 0 });
  assert.equal(museText.body.duration, 10);
  assert.equal(museText.body.resolution, '720p');
  assert.equal(museText.body.aspect_ratio, '5:4');
  assert.equal(Object.hasOwn(museText.body, 'video_mode'), false);
  assert.equal(Object.hasOwn(museText.body, 'video_generation_mode'), false);
  assert.equal(Object.hasOwn(museText.body, 'seed'), false);

  const museSingle = await submitAndWait({ model: 'muse-video-2', mode: 'video.single_reference', prompt: 'muse single', parameters: { seconds: 8, resolution: '720p', aspectRatio: 'auto' }, refCount: 1 });
  assert.equal(typeof museSingle.body.first_frame_image, 'string');
  assert.equal(Object.hasOwn(museSingle.body, 'last_frame_image'), false);
  assert.equal(Object.hasOwn(museSingle.body, 'image_urls'), false);
  assert.equal(Object.hasOwn(museSingle.body, 'image_with_roles'), false);
  assert.equal(Object.hasOwn(museSingle.body, 'video_mode'), false);

  const museFL = await submitAndWait({ model: 'muse-video-2', mode: 'video.first_last_frame', prompt: 'muse fl', parameters: { seconds: 6, resolution: '720p', aspectRatio: '9:16' }, refCount: 2 });
  assert.equal(typeof museFL.body.first_frame_image, 'string');
  assert.equal(typeof museFL.body.last_frame_image, 'string');
  assert.notEqual(museFL.body.first_frame_image, museFL.body.last_frame_image);
  assert.equal(Object.hasOwn(museFL.body, 'image_urls'), false);
  assert.equal(Object.hasOwn(museFL.body, 'video_mode'), false);

  const museMulti = await submitAndWait({ model: 'muse-video-2', mode: 'video.multi_reference', prompt: 'muse 16s 9:16 dual-ref', parameters: { seconds: 16, resolution: '720p', aspectRatio: '9:16' }, refCount: 2 });
  assert.equal(museMulti.body.duration, 16);
  assert.equal(museMulti.body.resolution, '720p');
  assert.equal(museMulti.body.aspect_ratio, '9:16');
  assert.equal(museMulti.body.image_urls.length, 2);
  assert.equal(Object.hasOwn(museMulti.body, 'first_frame_image'), false);
  assert.equal(Object.hasOwn(museMulti.body, 'last_frame_image'), false);
  assert.equal(Object.hasOwn(museMulti.body, 'image_with_roles'), false);
  assert.equal(Object.hasOwn(museMulti.body, 'video_mode'), false);
  assert.equal(Object.hasOwn(museMulti.body, 'seed'), false);

  // === 5. Zero-outbound rejection matrix ===
  const uploadsBefore = uploadCount;
  const submitsBefore = submitCount;
  const rejections = [
    // H3-Max illegal 4s, illegal seed, illegal aspectRatio on single_reference, >9 refs
    { model: 'MiniMax-H3-Max', mode: 'video.text', parameters: { seconds: 4, resolution: '480P', aspectRatio: '16:9' }, refCount: 0 },
    { model: 'MiniMax-H3-Max', mode: 'video.text', parameters: { seconds: 5, resolution: '480P', aspectRatio: '16:9', seed: 123 }, refCount: 0 },
    { model: 'MiniMax-H3-Max', mode: 'video.single_reference', parameters: { seconds: 5, resolution: '480P', aspectRatio: '16:9' }, refCount: 1 },
    { model: 'MiniMax-H3-Max', mode: 'video.multi_reference', parameters: { seconds: 5, resolution: '480P', aspectRatio: '16:9' }, refCount: 10 },
    // magi-2 illegal 540p/720p on first_last_frame, >30s, >10 refs
    { model: 'magi-2', mode: 'video.first_last_frame', parameters: { seconds: 5, resolution: '720p', aspectRatio: '16:9' }, refCount: 2 },
    { model: 'magi-2', mode: 'video.first_last_frame', parameters: { seconds: 5, resolution: '540p', aspectRatio: '16:9' }, refCount: 2 },
    { model: 'magi-2', mode: 'video.text', parameters: { seconds: 31, resolution: '1080p', aspectRatio: '16:9' }, refCount: 0 },
    { model: 'magi-2', mode: 'video.multi_reference', parameters: { seconds: 5, resolution: '1080p', aspectRatio: '16:9' }, refCount: 11 },
    // magi-2.5 illegal 21:9 on single/first_last, illegal 720p
    { model: 'magi-2.5', mode: 'video.single_reference', parameters: { seconds: 5, resolution: '1080p', aspectRatio: '21:9' }, refCount: 1 },
    { model: 'magi-2.5', mode: 'video.first_last_frame', parameters: { seconds: 5, resolution: '1080p', aspectRatio: '21:9' }, refCount: 2 },
    { model: 'magi-2.5', mode: 'video.text', parameters: { seconds: 5, resolution: '720p', aspectRatio: '16:9' }, refCount: 0 },
    // muse-video-2 illegal 5:4 & 4:5 on single/first_last, illegal seed, illegal 1080p, >20 refs
    { model: 'muse-video-2', mode: 'video.single_reference', parameters: { seconds: 10, resolution: '720p', aspectRatio: '5:4' }, refCount: 1 },
    { model: 'muse-video-2', mode: 'video.first_last_frame', parameters: { seconds: 10, resolution: '720p', aspectRatio: '4:5' }, refCount: 2 },
    { model: 'muse-video-2', mode: 'video.text', parameters: { seconds: 10, resolution: '720p', aspectRatio: '16:9', seed: 1 }, refCount: 0 },
    { model: 'muse-video-2', mode: 'video.text', parameters: { seconds: 10, resolution: '1080p', aspectRatio: '16:9' }, refCount: 0 },
    { model: 'muse-video-2', mode: 'video.multi_reference', parameters: { seconds: 10, resolution: '720p', aspectRatio: '9:16' }, refCount: 21 },
    // Unknown unadapted model
    { model: 'kling-v2-master', mode: 'video.text', parameters: { seconds: 5, resolution: '720p', aspectRatio: '16:9' }, refCount: 0 },
  ];
  for (const bad of rejections) {
    const res = await runtime.request('/api/nova/workbench/tasks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        localRequestId: randomUUID(),
        connectionVersionId: conn.connectionVersionId,
        capabilityVersionId: capFor(bad.model, bad.mode) || randomUUID(),
        mode: bad.mode,
        model: bad.model,
        prompt: 'must reject before upload or submit',
        parameters: bad.parameters,
        inputAssets: refs(bad.refCount),
      }),
    });
    assert.ok(res.status >= 400 && res.status < 500, `Expected 4xx for ${JSON.stringify(bad)}, got ${res.status}`);
  }
  assert.equal(uploadCount, uploadsBefore, 'Rejected requests must trigger 0 uploads');
  assert.equal(submitCount, submitsBefore, 'Rejected requests must trigger 0 generation submits');

  // === 6. Official prompt length boundary tests (H3 7000 raw, MAGI-2 8000 trimmed, MAGI-2.5 15000 trimmed, Muse unspecified) ===
  const promptUploadsBefore = uploadCount;
  const promptSubmitsBefore = submitCount;
  const promptRejections = [
    { model: 'MiniMax-H3', mode: 'video.single_reference', prompt: 'a'.repeat(7001), parameters: { seconds: 5, resolution: '768P' }, refCount: 1 },
    { model: 'MiniMax-H3-Max', mode: 'video.single_reference', prompt: '  ' + 'a'.repeat(6999), parameters: { seconds: 5, resolution: '480P' }, refCount: 1 }, // H3 does NOT trim: 2 + 6999 = 7001 > 7000
    { model: 'magi-2', mode: 'video.single_reference', prompt: 'b'.repeat(8001), parameters: { seconds: 5, resolution: '1080p', aspectRatio: '16:9' }, refCount: 1 },
    { model: 'magi-2.5', mode: 'video.single_reference', prompt: 'c'.repeat(15001), parameters: { seconds: 5, resolution: '1080p', aspectRatio: '16:9' }, refCount: 1 },
  ];
  for (const bad of promptRejections) {
    const res = await runtime.request('/api/nova/workbench/tasks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        localRequestId: randomUUID(),
        connectionVersionId: conn.connectionVersionId,
        capabilityVersionId: capFor(bad.model, bad.mode),
        mode: bad.mode,
        model: bad.model,
        prompt: bad.prompt,
        parameters: bad.parameters,
        inputAssets: refs(bad.refCount),
      }),
    });
    assert.equal(res.status, 400, `Expected 400 prompt limit rejection for ${bad.model}, got ${res.status}`);
  }
  assert.equal(uploadCount, promptUploadsBefore, 'Over-limit prompts must trigger 0 uploads');
  assert.equal(submitCount, promptSubmitsBefore, 'Over-limit prompts must trigger 0 submits');

  // Exact boundaries MUST pass without truncation (including MAGI trimmed whitespace & Muse unspecified >15000)
  const h3Exact = await submitAndWait({ model: 'MiniMax-H3-Max', mode: 'video.text', prompt: 'a'.repeat(7000), parameters: { seconds: 5, resolution: '480P', aspectRatio: '16:9' }, refCount: 0 });
  assert.equal(h3Exact.body.prompt.length, 7000);
  const magi2Exact = await submitAndWait({ model: 'magi-2', mode: 'video.text', prompt: '  ' + 'b'.repeat(8000) + '  ', parameters: { seconds: 5, resolution: '1080p', aspectRatio: '16:9' }, refCount: 0 });
  assert.equal(magi2Exact.body.prompt.trim().length, 8000);
  const magi25Exact = await submitAndWait({ model: 'magi-2.5', mode: 'video.text', prompt: '\n' + 'c'.repeat(15000) + '\n', parameters: { seconds: 5, resolution: '1080p', aspectRatio: '16:9' }, refCount: 0 });
  assert.equal(magi25Exact.body.prompt.trim().length, 15000);
  const museLong = await submitAndWait({ model: 'muse-video-2', mode: 'video.text', prompt: 'm'.repeat(16000), parameters: { seconds: 10, resolution: '720p', aspectRatio: '16:9' }, refCount: 0 });
  assert.equal(museLong.body.prompt.length, 16000);
});
