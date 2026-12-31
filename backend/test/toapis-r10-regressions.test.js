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
const toapisPricing = require('../connections/toapis-pricing');
const { TOAPIS_URL } = require('../connections/capabilities');
const { createCredentialVault } = require('../../desktop/credential-vault.cjs');
const { start } = require('./support/desktop-http-runtime.cjs');

function makeSolidPng(width, height, rgb = [90, 150, 220]) {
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
const VALID_PNG = makeSolidPng(512, 512);

function makeSyntheticKey(tag) {
  return `syn-${tag}-${randomBytes(6).toString('hex')}`;
}

function fakeSafeStorage() {
  const key = createHash('sha256').update('synthetic-r10-safe-storage').digest();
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

async function setupService(t, { fetchImpl, clock } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-r10-svc-'));
  const dbPath = path.join(directory, 'tasks.sqlite');
  const db = new Database(dbPath);
  await migrateDatabase({ db, dbPath });
  const vault = createCredentialVault({ db, safeStorage: fakeSafeStorage() });
  const service = createConnectionService({ db, vault, fetchImpl, clock });
  t.after(() => { db.close(); cleanup(directory); });
  return { directory, dbPath, db, vault, service };
}

for (const scenario of [
  { name: '503', expectedCode: 'CONNECTION_NOT_VERIFIED' },
  { name: '401', expectedCode: 'AUTH_REJECTED' },
  { name: 'image-only', expectedCode: 'MODEL_UNAVAILABLE' },
]) {
  test(`R10-P1-A (${scenario.name}): 3-image upload rechecks auth/catalog before every image => total uploads === 1, submit === 0, duplicate replay intact`, async t => {
    const key = makeSyntheticKey(`mid-${scenario.name}`);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `nova-r10-mid-${scenario.name}-`));
    let mode = 'ok';
    let uploadCount = 0;
    let submitCount = 0;
    let releaseUpload1 = null;
    let upload1Started = null;
    const upload1Arrived = new Promise(resolve => { upload1Started = resolve; });

    const server = http.createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      const url = new URL(req.url, 'https://api.toapis.cn');
      if (mode === '401' || req.headers.authorization !== 'Bearer ' + key) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/mcp') {
        res.writeHead(mode === '503' ? 503 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mcp unavailable' } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        if (mode === '503') {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'upstream 503' } }));
          return;
        }
        const type = url.searchParams.get('type');
        if (mode === 'image-only') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            data: type === 'image' ? [{ id: 'MiniMax-H3', supported_endpoint_types: ['openai'] }] : [],
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: type === 'video' ? [{ id: 'MiniMax-H3', supported_endpoint_types: ['openai-video'] }] : [],
        }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/uploads/images') {
        uploadCount++;
        if (uploadCount === 1) {
          upload1Started();
          await new Promise(resolve => { releaseUpload1 = resolve; });
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { id: `up-${uploadCount}`, url: `https://files.toapis.cn/u${uploadCount}.png` } }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/videos/generations') {
        submitCount++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'vid_unexpected', status: 'queued' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const runtime = await start(directory, { toapisOrigin: origin, pollIntervalMs: 50 });
    t.after(async () => {
      if (releaseUpload1) releaseUpload1();
      await runtime.stop();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      cleanup(directory);
    });

    const conn = await runtime.saveConnection({ provider: 'toapis', displayName: 'ToAPIs Mid', apiKey: key });
    const okCheck = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }),
    })).json();
    assert.equal(okCheck.connection.validationState, 'verified');
    const capMulti = okCheck.capabilities.find(c => c.model === 'MiniMax-H3' && c.mode === 'video.multi_reference' && c.configurationCurrent).capabilityVersionId;

    const inputAssets = [];
    for (let i = 0; i < 3; i++) {
      const imported = (await (await runtime.request('/api/nova/assets/import', {
        method: 'POST', headers: { 'content-type': 'image/png', 'x-nova-filename': `ref-${i + 1}.png` }, body: makeSolidPng(512, 512, [40 + i * 50, 120, 200]),
      })).json()).asset;
      inputAssets.push({ assetId: imported.assetId, position: i, role: 'reference' });
    }

    const reqId = randomUUID();
    const createPayload = {
      localRequestId: reqId,
      connectionVersionId: conn.connectionVersionId,
      capabilityVersionId: capMulti,
      mode: 'video.multi_reference',
      model: 'MiniMax-H3',
      prompt: '三图在途失效测试',
      parameters: { seconds: 5, resolution: '768P', aspectRatio: '16:9' },
      inputAssets,
    };
    const createRes = await runtime.request('/api/nova/workbench/tasks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createPayload),
    });
    assert.equal(createRes.status, 202);
    const taskId = (await createRes.json()).taskId;
    assert.ok(taskId, 'Expected taskId from task creation');

    // Wait until image #1 upload is in flight, invalidate connection via check, then release image #1
    await upload1Arrived;
    mode = scenario.name;
    await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }),
    });
    releaseUpload1();

    // Poll until task reaches terminal failed state
    const deadline = Date.now() + 8000;
    let finalTask = null;
    while (Date.now() < deadline) {
      finalTask = (await (await runtime.request(`/api/nova/storage/tasks/${taskId}`)).json()).task;
      if (finalTask && (finalTask.status === 'failed' || finalTask.status === 'completed')) break;
      await new Promise(r => setTimeout(r, 40));
    }

    assert.equal(finalTask.status, 'failed');
    assert.equal(finalTask.taskError?.code, scenario.expectedCode);
    assert.equal(uploadCount, 1, `Expected only 1 upload before mid-flight ${scenario.name} stop, got ${uploadCount}`);
    assert.equal(submitCount, 0, `Expected 0 submits after mid-flight ${scenario.name} stop, got ${submitCount}`);
    const db = new Database(path.join(directory, 'tasks.sqlite'), { readonly: true });
    const row = db.prepare('SELECT dispatch_started_at, upstream_task_id, billing_json FROM tasks WHERE id=?').get(taskId);
    db.close();
    assert.equal(row.dispatch_started_at, null);
    assert.equal(row.upstream_task_id, null);
    assert.equal(row.billing_json, null);

    // Duplicate localRequestId replay still returns original task with 0 extra network calls
    const replayRes = await runtime.request('/api/nova/workbench/tasks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createPayload),
    });
    assert.equal(replayRes.status, 202);
    const replay = await replayRes.json();
    assert.equal(replay.taskId, taskId);
    assert.equal(uploadCount, 1);
    assert.equal(submitCount, 0);
  });
}

test('R10-P1-A2: HTTP fallback rejects explicit contradicting rawItem.type (image on ?type=video) while preserving pure id-only items', async t => {
  const key = makeSyntheticKey('http-contradict');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-r10-http-contradict-'));
  let uploadCount = 0;
  let submitCount = 0;
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    const url = new URL(req.url, 'https://api.toapis.cn');
    if (req.headers.authorization !== 'Bearer ' + key) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mcp unavailable' } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const type = url.searchParams.get('type');
      if (type === 'video') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: [
            { id: 'MiniMax-H3', type: 'image' }, // explicit contradiction without supported_endpoint_types!
            { id: 'newvendor-xyz' }, // genuine id-only item
          ],
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        data: [
          { id: 'MiniMax-H3-Lite', type: 'video' }, // explicit contradiction on image endpoint!
          { id: 'img-only-pure' },
        ],
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/uploads/images') { uploadCount++; res.writeHead(500); res.end(); return; }
    if (req.method === 'POST' && url.pathname === '/v1/videos/generations') { submitCount++; res.writeHead(500); res.end(); return; }
    res.writeHead(404); res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const runtime = await start(directory, { toapisOrigin: origin, pollIntervalMs: 50 });
  t.after(async () => {
    await runtime.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    cleanup(directory);
  });

  const conn = await runtime.saveConnection({ provider: 'toapis', displayName: 'ToAPIs Fallback', apiKey: key });
  const checked = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }),
  })).json();
  assert.equal(checked.catalogSource, 'http_fallback');

  const h3 = checked.models.find(m => m.model === 'MiniMax-H3');
  const lite = checked.models.find(m => m.model === 'MiniMax-H3-Lite');
  const pureVideo = checked.models.find(m => m.model === 'newvendor-xyz');
  const pureImage = checked.models.find(m => m.model === 'img-only-pure');

  assert.ok(!h3 || !h3.authorizedCategories.includes('video'), 'Contradicting type=image on ?type=video must NOT grant video authority');
  assert.ok(!lite || !lite.authorizedCategories.includes('image'), 'Contradicting type=video on ?type=image must NOT grant image authority');
  assert.deepEqual(pureVideo?.authorizedCategories, ['video']);
  assert.deepEqual(pureImage?.authorizedCategories, ['image']);

  // Submitting MiniMax-H3 as video must fail with 0 uploads & 0 submits
  const capText = checked.capabilities.find(c => c.model === 'MiniMax-H3' && c.mode === 'video.text' && c.configurationCurrent)?.capabilityVersionId || 'cap-missing';
  const submitRes = await runtime.request('/api/nova/workbench/tasks', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      localRequestId: randomUUID(),
      connectionVersionId: conn.connectionVersionId,
      capabilityVersionId: capText,
      mode: 'video.text',
      model: 'MiniMax-H3',
      prompt: '冲突类型禁止提交',
      parameters: { seconds: 4, resolution: '480P', aspectRatio: '16:9' },
      inputAssets: [],
    }),
  });
  assert.ok(submitRes.status >= 400 && submitRes.status < 500, `Expected 4xx rejection, got ${submitRes.status}`);
  assert.equal(uploadCount, 0);
  assert.equal(submitCount, 0);
});

test('R10-P1-B & R10-P2-1: toapis-pricing strictly converts integer string "5", rejects objects/arrays/floats/negatives, and never mislabels unknown charge_type/unit as 按次', () => {
  const baseEntry = {
    charge_type: 'per_second',
    unit: 'second',
    price_basis: 'output_seconds',
    unit_price: '0.011429',
    conditions: { resolution: '480P' },
    free_input_image_count: '5',
    input_image_unit_price: '0.009286',
  };

  // Valid integer string "5" preserves exact 2-image (9.1432) and 7-image (12.8576) quotes
  const normValid = [toapisPricing.normalizePriceEntry(baseEntry)];
  assert.equal(normValid[0].freeInputImageCount, 5);
  assert.equal(Boolean(normValid[0].unsupportedStructure), false);
  const est2 = toapisPricing.estimateToapisDynamicPrice({ prices: normValid, currency: 'USD', resolution: '480P', seconds: 4, imageCount: 2, creditsPerUsd: 200 });
  assert.equal(est2.available, true);
  assert.equal(est2.creditsDisplay, '9.1432');
  const est7 = toapisPricing.estimateToapisDynamicPrice({ prices: normValid, currency: 'USD', resolution: '480P', seconds: 4, imageCount: 7, creditsPerUsd: 200 });
  assert.equal(est7.available, true);
  assert.equal(est7.creditsDisplay, '12.8576');

  // Present-but-invalid fields MUST mark unsupportedStructure and refuse deterministic quotes!
  const invalidCases = [
    { ...baseEntry, free_input_image_count: {} },
    { ...baseEntry, free_input_image_count: [] },
    { ...baseEntry, free_input_image_count: '-1' },
    { ...baseEntry, free_input_image_count: '5.5' },
    { ...baseEntry, free_input_image_count: 'five' },
    { ...baseEntry, input_image_unit_price: {} },
    { ...baseEntry, input_image_unit_price: ['0.01'] },
    { ...baseEntry, group: {} },
    { ...baseEntry, unit_price: [] },
    { ...baseEntry, input_unit_price: '0.01' },
    { ...baseEntry, input_unit_price: {} },
  ];
  for (const bad of invalidCases) {
    const normalized = [toapisPricing.normalizePriceEntry(bad)];
    assert.equal(normalized[0].unsupportedStructure, true, `Expected unsupportedStructure=true for ${JSON.stringify(bad)}`);
    const est = toapisPricing.estimateToapisDynamicPrice({ prices: normalized, currency: 'USD', resolution: '480P', seconds: 4, imageCount: 2, creditsPerUsd: 200 });
    assert.equal(est.available, false, `Expected unavailable quote for ${JSON.stringify(bad)}`);
  }

  // Unknown charge_type + unit must NOT be mislabeled as 按次
  const tokenNorm = [toapisPricing.normalizePriceEntry({ charge_type: 'per_token', unit: 'token', unit_price: '0.002' })];
  const tokenSummary = toapisPricing.summarizeToapisPrices(tokenNorm, 'USD', 200);
  assert.equal(tokenSummary.available, false);
  assert.equal(tokenSummary.text, '按条件计费（暂不估算）');
  assert.ok(!tokenSummary.text.includes('按次'));
});

test('R10-pricing-real-lite: allows valid non-zero input_unit_price ONLY for output_seconds per_second entries with explicit input_video_duration_seconds=0, preserves exact Lite quotes across MCP re-normalize, and still rejects invalid/ambiguous input_unit_price', async t => {
  const realLitePrices = [
    {
      charge_type: 'per_second',
      conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '480P' },
      free_input_image_count: 5,
      group: 'default',
      input_image_unit_price: '0.009286',
      input_unit_price: '0.011429',
      price_basis: 'output_seconds',
      unit: 'second',
      unit_price: '0.011429',
    },
    {
      charge_type: 'per_second',
      conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '768P' },
      free_input_image_count: 5,
      group: 'default',
      input_image_unit_price: '0.009286',
      input_unit_price: '0.018571',
      price_basis: 'output_seconds',
      unit: 'second',
      unit_price: '0.018571',
    },
  ];

  // 1. Direct normalize + double-normalize idempotency
  const once = realLitePrices.map(toapisPricing.normalizePriceEntry);
  const twice = once.map(toapisPricing.normalizePriceEntry);
  assert.deepEqual(twice, once);
  assert.equal(Boolean(once[0].unsupportedStructure), false);
  assert.equal(Boolean(once[1].unsupportedStructure), false);
  assert.equal(once[0].inputUnitPrice, '0.011429');
  assert.equal(once[1].inputUnitPrice, '0.018571');

  // 2. Settings summary & exact H3 generation quotes (input_unit_price is NOT charged as image fee!)
  assert.deepEqual(toapisPricing.summarizeToapisPrices(twice, 'USD', 200), {
    available: true,
    text: '480P 2.2858 积分/秒 · 768P 3.7142 积分/秒',
  });
  assert.deepEqual(toapisPricing.summarizeToapisPrices(twice, 'USD', null), {
    available: true,
    text: '480P 0.011429 USD/秒 · 768P 0.018571 USD/秒',
  });

  const q480_2img = toapisPricing.estimateToapisDynamicPrice({ prices: twice, currency: 'USD', resolution: '480P', seconds: 4, imageCount: 2, creditsPerUsd: 200 });
  assert.equal(q480_2img.available, true);
  assert.equal(q480_2img.creditsDisplay, '9.1432');
  assert.equal(q480_2img.cnyRefDisplay, '0.32');
  assert.equal(q480_2img.extraImages, 0);

  const q480_7img = toapisPricing.estimateToapisDynamicPrice({ prices: twice, currency: 'USD', resolution: '480P', seconds: 4, imageCount: 7, creditsPerUsd: 200 });
  assert.equal(q480_7img.available, true);
  assert.equal(q480_7img.creditsDisplay, '12.8576');
  assert.equal(q480_7img.cnyRefDisplay, '0.45');
  assert.equal(q480_7img.extraImages, 2);

  const q768_5s = toapisPricing.estimateToapisDynamicPrice({ prices: twice, currency: 'USD', resolution: '768P', seconds: 5, imageCount: 0, creditsPerUsd: 200 });
  assert.equal(q768_5s.available, true);
  assert.equal(q768_5s.creditsDisplay, '18.571');
  assert.equal(q768_5s.cnyRefDisplay, '0.65');

  // If a caller ever requests non-zero inputVideoDurationSeconds, estimation must refuse!
  const qWithInputVideo = toapisPricing.estimateToapisDynamicPrice({ prices: twice, currency: 'USD', resolution: '480P', seconds: 4, imageCount: 0, inputVideoDurationSeconds: 3, creditsPerUsd: 200 });
  assert.equal(qWithInputVideo.available, false);
  assert.equal(qWithInputVideo.reason, 'unsupported_input_video');

  // 3. Full MCP list_models sanitization -> SQLite cache -> service.models() -> re-normalize roundtrip
  const key = makeSyntheticKey('real-lite-mcp');
  const fetchImpl = async (_input, init) => {
    const rpc = JSON.parse(String(init?.body || '{}'));
    if (rpc.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'real-lite-sess' },
      });
    }
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const args = rpc.params?.arguments || {};
    if (rpc.params?.name === 'list_models') {
      const models = args.type === 'video' ? [{ id: 'MiniMax-H3-Lite', type: 'video', docs_available: true, prices: realLitePrices }] : [];
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: { currency: 'USD', models, has_more: false } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 });
  };
  const { service } = await setupService(t, { fetchImpl });
  const conn = service.save({ provider: 'toapis', baseUrl: TOAPIS_URL, apiKey: key, displayName: 'ToAPIs Real Lite' });
  await service.check(conn.connectionId, { connectionVersionId: conn.connectionVersionId, force: true, reason: 'manual' });
  const cat = service.models(conn.connectionId);
  const liteItem = cat.models.find(m => m.model === 'MiniMax-H3-Lite');
  assert.ok(liteItem, 'MiniMax-H3-Lite must be present');
  const roundTripQuote = toapisPricing.estimateToapisDynamicPrice({
    prices: liteItem.dynamicPricesByKind.video,
    currency: liteItem.priceCurrencyByKind.video,
    resolution: '480P',
    seconds: 4,
    imageCount: 2,
    creditsPerUsd: 200,
  });
  assert.equal(roundTripQuote.available, true);
  assert.equal(roundTripQuote.creditsDisplay, '9.1432');
  assert.equal(toapisPricing.summarizeToapisPrices(liteItem.dynamicPricesByKind.video, liteItem.priceCurrencyByKind.video, 200).text, '480P 2.2858 积分/秒 · 768P 3.7142 积分/秒');

  // 4. Negative gates: NEVER globally ignore non-zero or invalid input_unit_price!
  const rejectedInputUnitCases = [
    // Missing input_video_duration_seconds
    { ...realLitePrices[0], conditions: { duration: 5, input_image_count: 0, resolution: '480P' } },
    // Non-zero or invalid-typed input_video_duration_seconds
    { ...realLitePrices[0], conditions: { ...realLitePrices[0].conditions, input_video_duration_seconds: 5 } },
    { ...realLitePrices[0], conditions: { ...realLitePrices[0].conditions, input_video_duration_seconds: false } },
    { ...realLitePrices[0], conditions: { ...realLitePrices[0].conditions, input_video_duration_seconds: '' } },
    // Wrong charge_type / unit / price_basis
    { ...realLitePrices[0], charge_type: 'per_call', unit: 'call', price_basis: 'output_videos' },
    { ...realLitePrices[0], charge_type: 'per_image', unit: 'image', price_basis: 'output_images' },
    { ...realLitePrices[0], price_basis: 'input_seconds' },
    // Invalid input_unit_price value even when input_video_duration_seconds === 0
    { ...realLitePrices[0], input_unit_price: {} },
    { ...realLitePrices[0], input_unit_price: [] },
    { ...realLitePrices[0], input_unit_price: '-0.011429' },
    { ...realLitePrices[0], input_unit_price: 'not-a-number' },
  ];
  for (const bad of rejectedInputUnitCases) {
    const norm = [toapisPricing.normalizePriceEntry(bad)];
    const est = toapisPricing.estimateToapisDynamicPrice({ prices: norm, currency: 'USD', resolution: '480P', seconds: 4, imageCount: 2, creditsPerUsd: 200 });
    assert.equal(est.available, false, `Expected estimation refusal for ${JSON.stringify(bad)}`);
    const sum = toapisPricing.summarizeToapisPrices(norm, 'USD', 200);
    assert.equal(sum.available, false, `Expected summary refusal for ${JSON.stringify(bad)}`);
  }
});

test('R10-P2-2: in-flight get_usage crossing local midnight is discarded and does NOT poison next-day cache', async t => {
  const key = makeSyntheticKey('midnight');
  // Local 2026-12-30 23:59:59
  let nowMs = new Date(2026, 11, 30, 23, 59, 59, 0).getTime();
  let usageCallCount = 0;
  const usageStarts = [];
  let releaseFirstUsage = null;
  let firstUsageStarted = null;
  const firstUsageArrived = new Promise(resolve => { firstUsageStarted = resolve; });

  const fetchImpl = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.toapis.cn');
    assert.equal(url.pathname, '/mcp');
    const rpc = JSON.parse(String(init.body || '{}'));
    if (rpc.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'mid-sess' },
      });
    }
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const tool = rpc.params?.name;
    const args = rpc.params?.arguments || {};
    if (tool === 'get_balance') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          structuredContent: {
            credits_per_usd: 200,
            account: { remain_credits: 1000, used_credits: 20 },
            key: { remain_credits: 500, used_credits: 10, unlimited: false },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (tool === 'get_usage') {
      usageCallCount++;
      usageStarts.push(args.start);
      if (usageCallCount === 1) {
        firstUsageStarted();
        await new Promise(resolve => { releaseFirstUsage = resolve; });
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { structuredContent: { start: args.start, end: args.end, count: 3, cost_usd: 0.09, credits: 18 } },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { structuredContent: { start: args.start, end: args.end, count: 1, cost_usd: 0.025, credits: 5 } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
  };

  const { service } = await setupService(t, { fetchImpl, clock: () => nowMs });
  const conn = service.save({ provider: 'toapis', baseUrl: TOAPIS_URL, apiKey: key, displayName: 'ToAPIs Midnight' });

  const firstPromise = service.toapisAccount(conn.connectionId, { refresh: false });
  await firstUsageArrived;
  // Cross local midnight before get_usage resolves!
  nowMs = new Date(2026, 11, 31, 0, 0, 1, 0).getTime();
  releaseFirstUsage();
  const firstResult = await firstPromise;

  assert.equal(firstResult.usageToday, null, 'Yesterday in-flight usage must be discarded after midnight');
  assert.equal(firstResult.usageError, 'USAGE_DATE_ROLLOVER');
  assert.equal(firstResult.usageRolledOver, true);
  assert.equal(firstResult.usageDateKey, '2026-12-31');
  assert.ok(String(usageStarts[0]).startsWith('2026-12-30'), `Expected 12-30 start, got ${usageStarts[0]}`);

  // Immediate next non-forced read on 2026-12-31 must NOT hit rolled-over cache and must fetch 2026-12-31!
  const secondResult = await service.toapisAccount(conn.connectionId, { refresh: false });
  assert.equal(secondResult.cached, false);
  assert.equal(usageCallCount, 2);
  assert.ok(String(usageStarts[1]).startsWith('2026-12-31'), `Expected 12-31 start, got ${usageStarts[1]}`);
  assert.equal(secondResult.usageToday?.credits, 5);
  assert.equal(secondResult.usageToday?.count, 1);
  assert.equal(secondResult.usageRolledOver, false);
});

test('R10-P2-3: legacy unversioned :toapis-catalog cache row is sanitized and overwritten on read without touching credentials', async t => {
  const key = makeSyntheticKey('legacy-cache');
  const { db, vault, service } = await setupService(t);
  const conn = service.save({ provider: 'toapis', baseUrl: TOAPIS_URL, apiKey: key, displayName: 'ToAPIs Legacy' });

  const versionRow = db.prepare('SELECT id, connection_id, provider, base_url, credential_ref FROM connection_versions WHERE id=?').get(conn.connectionVersionId);
  const settingsKey = 'model-settings:' + createHash('sha256').update(JSON.stringify([versionRow.connection_id, versionRow.provider, versionRow.base_url, versionRow.credential_ref])).digest('hex') + ':toapis-catalog';
  const legacyUnversioned = {
    source: 'mcp',
    mcpError: `legacy echo ${key}`,
    fetchedAt: '2026-12-29T00:00:00Z',
    models: {
      'MiniMax-H3-Lite': {
        types: ['video'],
        docsAvailable: true,
        pricingByType: {
          video: {
            currency: 'USD',
            prices: [{ chargeType: 'per_second', unitPrice: '0.01', rawEcho: `Bearer ${key}` }],
          },
        },
      },
    },
  };
  db.prepare('INSERT OR REPLACE INTO app_settings VALUES(?,?,1,?)').run(
    settingsKey,
    JSON.stringify(legacyUnversioned),
    new Date().toISOString(),
  );

  // Reading models() must strip legacy unversioned prices and overwrite only that derived cache row
  const catalogRes = service.models(conn.connectionId);
  assert.ok(!JSON.stringify(catalogRes).includes(key), 'models() output must never leak synthetic key');
  const afterRow = db.prepare('SELECT value_json FROM app_settings WHERE key=?').get(settingsKey);
  assert.ok(!afterRow.value_json.includes(key), 'Sanitized :toapis-catalog row in SQLite must have 0 hits of synthetic key');
  const parsed = JSON.parse(afterRow.value_json);
  assert.equal(parsed.schemaVersion, 2);
  assert.deepEqual(parsed.models['MiniMax-H3-Lite'].pricingByType, {});

  // Credential vault untouched and still readable
  assert.equal(vault.state(versionRow.credential_ref), 'ready');
  assert.equal(vault.read(versionRow.credential_ref), key);
});
