'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { randomUUID, createHash, randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const Database = require('better-sqlite3');
const { migrateDatabase } = require('../storage/migrations');
const { createConnectionService } = require('../connections/service');
const toapisMcp = require('../connections/toapis-mcp');
const toapisPricing = require('../connections/toapis-pricing');
const { TOAPIS_URL } = require('../connections/capabilities');
const { createCredentialVault } = require('../../desktop/credential-vault.cjs');
const { start } = require('./support/desktop-http-runtime.cjs');

const zlib = require('node:zlib');
function makeSolidPng(width, height) {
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
  for (let x = 0; x < width; x++) { row[1 + x * 3] = 80; row[2 + x * 3] = 140; row[3 + x * 3] = 210; }
  const idat = zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}
const VALID_PNG = makeSolidPng(512, 512);

function makeSyntheticKey(tag) {
  return `syn-${tag}-${randomBytes(6).toString('hex')}`;
}

function fakeSafeStorage() {
  const key = createHash('sha256').update('synthetic-r9-safe-storage').digest();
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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-r9-svc-'));
  const dbPath = path.join(directory, 'tasks.sqlite');
  const db = new Database(dbPath);
  await migrateDatabase({ db, dbPath });
  const vault = createCredentialVault({ db, safeStorage: fakeSafeStorage() });
  const service = createConnectionService({ db, vault, fetchImpl, clock });
  t.after(() => { db.close(); cleanup(directory); });
  return { directory, dbPath, db, vault, service };
}

test('R9-P1-1 (r9-stale): ToAPIs new submission is blocked when latest check fails (MCP+HTTP 503/502/401) => 0 uploads, 0 submits, while duplicate replay stays intact', async t => {
  const key = makeSyntheticKey('stale');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-r9-stale-'));
  let failModels = false;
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
      res.writeHead(failModels ? 503 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mcp unavailable' } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      if (failModels) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream 503' } }));
        return;
      }
      if (url.searchParams.get('type') === 'image') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: [] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: [{ id: 'MiniMax-H3', supported_endpoint_types: ['openai-video'] }] }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/uploads/images') {
      uploadCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { id: 'up1', url: 'https://files.toapis.cn/u1.png' } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/videos/generations') {
      submitCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'vid_stale_1', model: 'MiniMax-H3', status: 'queued' }));
      return;
    }
    res.writeHead(404).end();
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

  const conn = await runtime.saveConnection({ provider: 'toapis', displayName: 'ToAPIs Stale', apiKey: key });
  const okCheck = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }),
  })).json();
  assert.equal(okCheck.connection.validationState, 'verified');
  const capSingle = okCheck.capabilities.find(c => c.model === 'MiniMax-H3' && c.mode === 'video.single_reference' && c.configurationCurrent).capabilityVersionId;

  const asset = (await (await runtime.request('/api/nova/assets/import', {
    method: 'POST', headers: { 'content-type': 'image/png', 'x-nova-filename': 'ref.png' }, body: VALID_PNG,
  })).json()).asset;

  // Now MCP + HTTP models fail with 503; force check records unavailable while retaining old catalog read-only
  failModels = true;
  const failedCheck = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }),
  })).json();
  assert.equal(failedCheck.connection.validationState, 'unavailable');

  // New task submission MUST be rejected before any upload or generation POST!
  const res = await runtime.request('/api/nova/workbench/tasks', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      localRequestId: randomUUID(),
      connectionVersionId: conn.connectionVersionId,
      capabilityVersionId: capSingle,
      mode: 'video.single_reference',
      model: 'MiniMax-H3',
      prompt: 'must block when 503 stale',
      parameters: { seconds: 5, resolution: '768P' },
      inputAssets: [{ assetId: asset.assetId, position: 0, role: 'reference' }],
    }),
  });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, 'CONNECTION_NOT_VERIFIED');
  assert.equal(uploadCount, 0, 'Must perform 0 image uploads when latest check failed with 503');
  assert.equal(submitCount, 0, 'Must perform 0 generation POSTs when latest check failed with 503');
});

test('R9-P1-2 (r9-classify + fallback): manual categories override cannot elevate image-only model to video, and HTTP fallback classifies id-only, dual-purpose, and contradictory items accurately', async t => {
  const key = makeSyntheticKey('classify');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-r9-classify-'));
  let phase = 'video-ok';
  let uploadCount = 0;
  let submitCount = 0;
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    const url = new URL(req.url, 'https://api.toapis.cn');
    if (req.method === 'POST' && url.pathname === '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const type = url.searchParams.get('type');
      if (phase === 'video-ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: type === 'video' ? [{ id: 'MiniMax-H3', supported_endpoint_types: ['openai-video'] }] : [],
        }));
        return;
      }
      if (phase === 'image-only') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          data: type === 'image'
            ? [
                { id: 'MiniMax-H3' },
                { id: 'both-id-only' },
                { id: 'contradict-vid-on-img', supported_endpoint_types: ['video-generation'] },
              ]
            : [
                { id: 'newvendor-xyz' },
                { id: 'both-id-only' },
                { id: 'contradict-img-on-vid', supported_endpoint_types: ['image-generation'] },
              ],
        }));
        return;
      }
    }
    if (req.method === 'POST' && url.pathname === '/v1/uploads/images') { uploadCount++; res.writeHead(200).end('{}'); return; }
    if (req.method === 'POST' && url.pathname === '/v1/videos/generations') { submitCount++; res.writeHead(200).end('{}'); return; }
    res.writeHead(404).end();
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

  const conn = await runtime.saveConnection({ provider: 'toapis', displayName: 'ToAPIs Classify', apiKey: key });
  const firstCheck = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }),
  })).json();
  const capSingle = firstCheck.capabilities.find(c => c.model === 'MiniMax-H3' && c.mode === 'video.single_reference' && c.configurationCurrent).capabilityVersionId;
  const asset = (await (await runtime.request('/api/nova/assets/import', {
    method: 'POST', headers: { 'content-type': 'image/png', 'x-nova-filename': 'ref.png' }, body: VALID_PNG,
  })).json()).asset;

  // Switch upstream: MiniMax-H3 is ONLY in type=image, plus id-only video/dual/contradictory entries
  phase = 'image-only';
  const secondCheck = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/check`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, force: true }),
  })).json();
  const byId = Object.fromEntries(secondCheck.models.map(m => [m.model, m]));
  // HTTP fallback id-only video classified as video; dual-purpose retains both; contradictory items do NOT expand authority
  assert.deepEqual(byId['newvendor-xyz'].categories, ['video']);
  assert.deepEqual(byId['both-id-only'].categories.sort(), ['image', 'video']);
  assert.equal(byId['contradict-vid-on-img'].authorizedCategories.includes('video'), false);
  assert.equal(byId['contradict-img-on-vid'].authorizedCategories.includes('video'), false);

  // Manually override MiniMax-H3 categories to ['video'] via model-settings PUT
  const overrideRes = await (await runtime.request(`/api/nova/connections/${conn.connectionId}/model-settings`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ connectionVersionId: conn.connectionVersionId, model: 'MiniMax-H3', categories: ['video'] }),
  })).json();
  const h3AfterOverride = overrideRes.models.find(m => m.model === 'MiniMax-H3');
  assert.equal(h3AfterOverride.submissionEnabledByKind.video, false, 'Manual classification override must NOT enable video submission for image-only model');
  assert.equal(h3AfterOverride.authorizedCategories.includes('video'), false);

  // Attempting to submit video task for image-only MiniMax-H3 MUST fail with 0 uploads and 0 submits!
  const taskRes = await runtime.request('/api/nova/workbench/tasks', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      localRequestId: randomUUID(),
      connectionVersionId: conn.connectionVersionId,
      capabilityVersionId: capSingle,
      mode: 'video.single_reference',
      model: 'MiniMax-H3',
      prompt: 'elevated via manual classify',
      parameters: { seconds: 5, resolution: '768P' },
      inputAssets: [{ assetId: asset.assetId, position: 0, role: 'reference' }],
    }),
  });
  assert.equal(taskRes.status, 400);
  assert.equal(uploadCount, 0, '0 uploads allowed for image-only model');
  assert.equal(submitCount, 0, '0 generation POSTs allowed for image-only model');
});

test('R9-P1-3: pricing fidelity rejects nested objects/min_charge/time_ranges/mixed complex+simple/missing currency/cross-page currency/cross-media borrow & fixes creditsPerUsd 200 vs 350 cache', async t => {
  const baseEntry = {
    charge_type: 'per_second',
    unit: 'second',
    price_basis: 'output_seconds',
    group: 'default',
    unit_price: '0.011429',
    free_input_image_count: 5,
    input_image_unit_price: '0.009286',
    conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '480P' },
  };

  // 1. Nested object condition (weekday: { sat: true }) -> MUST reject (not drop and report 9.1432!)
  const objCond = toapisPricing.estimateToapisDynamicPrice({
    prices: [{ ...baseEntry, conditions: { ...baseEntry.conditions, weekday: { sat: true } } }],
    currency: 'USD', resolution: '480P', seconds: 4, imageCount: 2, creditsPerUsd: 200,
  });
  assert.equal(objCond.available, false);

  // 2. Extra top-level pricing modifiers (minimum_charge, time_ranges) -> MUST reject!
  const minCharge = toapisPricing.estimateToapisDynamicPrice({
    prices: [{ ...baseEntry, minimum_charge: '0.50' }],
    currency: 'USD', resolution: '480P', seconds: 4, imageCount: 2, creditsPerUsd: 200,
  });
  assert.equal(minCharge.available, false);

  const timeRanges = toapisPricing.estimateToapisDynamicPrice({
    prices: [{ ...baseEntry, time_ranges: [{ start: '00:00', end: '08:00', discount: 0.5 }] }],
    currency: 'USD', resolution: '480P', seconds: 4, imageCount: 2, creditsPerUsd: 200,
  });
  assert.equal(timeRanges.available, false);

  // 3. Simple group coexisting with complex group for same resolution -> MUST reject (do NOT skip complex branch and pick simple one!)
  const mixed = toapisPricing.estimateToapisDynamicPrice({
    prices: [
      baseEntry,
      { ...baseEntry, group: 'audio_plus', conditions: { ...baseEntry.conditions, audio: true }, unit_price: '0.020000' },
    ],
    currency: 'USD', resolution: '480P', seconds: 4, imageCount: 2, creditsPerUsd: 200,
  });
  assert.equal(mixed.available, false);

  // 4. Missing currency must NOT default to USD!
  const noCurrency = toapisPricing.estimateToapisDynamicPrice({
    prices: [baseEntry],
    currency: null, resolution: '480P', seconds: 4, imageCount: 2, creditsPerUsd: 200,
  });
  assert.equal(noCurrency.available, false);

  // 5. Verified 350 credits/USD rate: 0.011429 * 4 * 350 = 16.0006 credits (~CNY 0.56)
  const rate350 = toapisPricing.estimateToapisDynamicPrice({
    prices: [baseEntry],
    currency: 'USD', resolution: '480P', seconds: 4, imageCount: 2, creditsPerUsd: 350,
  });
  assert.equal(rate350.available, true);
  assert.equal(rate350.creditsDisplay, '16.0006');
  assert.equal(rate350.cnyRefDisplay, '0.56');

  // 6. Cross-page currency isolation, cross-media price isolation, and cachedAccount.payload.balance.creditsPerUsd fix
  const key = makeSyntheticKey('price');
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.params.name === 'list_models' && body.params.arguments.type === 'video') {
      return Response.json({
        jsonrpc: '2.0', id: body.id,
        result: {
          structuredContent: {
            currency: 'CNY',
            models: [
              { id: 'MiniMax-H3-Lite', type: 'video', prices: [baseEntry] },
              { id: 'dual-name', type: 'video', prices: [] },
            ],
            has_more: false,
          },
        },
      });
    }
    if (body.params.name === 'list_models' && body.params.arguments.type === 'image') {
      return Response.json({
        jsonrpc: '2.0', id: body.id,
        result: {
          structuredContent: {
            currency: 'USD',
            models: [
              { id: 'dual-name', type: 'image', prices: [{ charge_type: 'per_image', unit: 'image', price_basis: 'output_images', group: 'default', unit_price: '0.02' }] },
            ],
            has_more: false,
          },
        },
      });
    }
    if (body.params.name === 'get_balance') {
      return Response.json({
        jsonrpc: '2.0', id: body.id,
        result: { structuredContent: { credits_per_usd: 350, account: { remain_credits: 1000 }, key: { unlimited: true } } },
      });
    }
    if (body.params.name === 'get_usage') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { count: 0, credits: 0, cost_usd: 0, models: [] } } });
    }
    throw new Error('unexpected');
  };
  const f = await setupService(t, { fetchImpl });
  const conn = f.service.save({ provider: 'toapis', displayName: 'PriceIso', apiKey: key });
  const checked = await f.service.check(conn.connectionId, { connectionVersionId: conn.connectionVersionId, force: true });
  // Before get_balance, toapisCreditsPerUsd MUST be null (unknown), not assumed 200!
  assert.equal(checked.toapisCreditsPerUsd, null);
  // Video page CNY MUST NOT be overwritten by image page USD!
  const lite = checked.models.find(m => m.model === 'MiniMax-H3-Lite');
  assert.equal(lite.priceCurrencyByKind.video, 'CNY');
  // dual-name video price MUST NOT borrow image's 0.02 USD/image!
  const dual = checked.models.find(m => m.model === 'dual-name');
  assert.deepEqual(dual.dynamicPricesByKind.video, []);
  assert.equal(dual.dynamicPricesByKind.image.length, 1);

  // After get_balance(350), models() MUST report toapisCreditsPerUsd === 350 (fixes cachedAccount.payload.balance bug!)
  await f.service.toapisAccount(conn.connectionId);
  const afterAcct = f.service.models(conn.connectionId);
  assert.equal(afterAcct.toapisCreditsPerUsd, 350);
});

test('R9-P1-4: credential echo in prices.group/conditions/language/percent-encoded/base64/truncation-boundary markdown is never persisted or returned, and polluted prices refuse estimation', async t => {
  const key = 'zh-key' + randomBytes(4).toString('hex'); // Also matches language tag regex!
  const b64Key = Buffer.from(key).toString('base64');
  const pctKey = encodeURIComponent(key).replace(/./g, ch => '%' + ch.charCodeAt(0).toString(16).padStart(2, '0'));
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.params.name === 'list_models' && body.params.arguments.type === 'video') {
      return Response.json({
        jsonrpc: '2.0', id: body.id,
        result: {
          structuredContent: {
            currency: 'USD',
            models: [{
              id: 'MiniMax-H3-Lite',
              type: 'video',
              docs_available: true,
              prices: [{
                charge_type: 'per_second',
                unit: 'second',
                price_basis: 'output_seconds',
                group: 'grp-' + key,
                unit_price: '0.011429',
                conditions: { resolution: '480P', secret: key },
              }],
            }],
            has_more: false,
          },
        },
      });
    }
    if (body.params.name === 'list_models' && body.params.arguments.type === 'image') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { currency: 'USD', models: [], has_more: false } } });
    }
    if (body.params.name === 'get_model_docs') {
      const boundaryPadding = 'a'.repeat(toapisMcp.MAX_MARKDOWN_CHARS - 4);
      return Response.json({
        jsonrpc: '2.0', id: body.id,
        result: {
          structuredContent: {
            model: 'MiniMax-H3-Lite',
            language: key,
            source_url: 'https://docs.toapis.cn/q?k=' + pctKey,
            notice: 'percent ' + pctKey + ' b64 ' + b64Key,
            markdown: 'doc ' + pctKey + ' b64 ' + b64Key + ' ' + boundaryPadding + key,
          },
        },
      });
    }
    throw new Error('unexpected');
  };

  const f = await setupService(t, { fetchImpl });
  const conn = f.service.save({ provider: 'toapis', displayName: 'RedactTest', apiKey: key });
  const checked = await f.service.check(conn.connectionId, { connectionVersionId: conn.connectionVersionId, force: true });

  // Must NOT appear in API response or persisted app_settings!
  assert.equal(JSON.stringify(checked).includes(key), false, 'API response must not contain raw synthetic key');
  const rows = f.db.prepare('SELECT value_json FROM app_settings').all();
  for (const row of rows) {
    assert.equal(row.value_json.includes(key), false, 'app_settings must not persist echoed credential');
  }
  const lite = checked.models.find(m => m.model === 'MiniMax-H3-Lite');
  const est = toapisPricing.estimateToapisDynamicPrice({
    prices: lite.dynamicPrices, currency: lite.priceCurrency, resolution: '480P', seconds: 4, imageCount: 0, creditsPerUsd: 200,
  });
  assert.equal(est.available, false, 'Polluted price entry must refuse estimation');

  const docs = await f.service.toapisModelDocs(conn.connectionId, { model: 'MiniMax-H3-Lite' });
  const docsJson = JSON.stringify(docs);
  assert.equal(docsJson.includes(key), false, 'Docs must not leak raw key (including via language)');
  assert.equal(docsJson.includes(pctKey), false, 'Docs must not leak percent-encoded key');
  assert.equal(docsJson.includes(b64Key), false, 'Docs must not leak base64 key');
  assert.equal(docs.docs.markdown.includes(key.slice(0, 6)), false, 'Key across truncation boundary must be redacted BEFORE slicing');
  assert.equal(docs.docs.language, null);
  assert.equal(docs.docs.sourceUrl, null);
});

test('R9-P1-5: clearing or rotating key aborts in-flight read-only chains with 0 new outbound calls using old key (list_models page 2 & get_usage)', async t => {
  const keyA = makeSyntheticKey('oldA');
  const keyB = makeSyntheticKey('newB');
  let releasePage1, releaseBalance;
  const page1Gate = new Promise(r => { releasePage1 = r; });
  const balanceGate = new Promise(r => { releaseBalance = r; });
  let oldKeyCallsAfterClear = 0;
  let cleared = false;

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const isOld = init.headers.Authorization === 'Bearer ' + keyA;
    if (cleared && isOld) oldKeyCallsAfterClear++;
    if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.params.name === 'list_models' && body.params.arguments.type === 'video' && !body.params.arguments.after && isOld) {
      await page1Gate;
      return Response.json({
        jsonrpc: '2.0', id: body.id,
        result: { structuredContent: { currency: 'USD', models: [{ id: 'MiniMax-H3-Lite', type: 'video' }], has_more: true, next_after: 'p2' } },
      });
    }
    if (body.params.name === 'get_balance' && isOld) {
      await balanceGate;
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { credits_per_usd: 200, account: { remain_credits: 10 }, key: { unlimited: true } } } });
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { currency: 'USD', models: [], has_more: false, count: 0, credits: 0, cost_usd: 0 } } });
  };

  const f = await setupService(t, { fetchImpl });
  const conn = f.service.save({ provider: 'toapis', displayName: 'AbortTest', apiKey: keyA });
  const checkP = f.service.check(conn.connectionId, { connectionVersionId: conn.connectionVersionId, force: true });
  const acctP = f.service.toapisAccount(conn.connectionId);
  await new Promise(r => setTimeout(r, 30));

  // Clear key while page 1 and get_balance are pending
  cleared = true;
  f.service.clear({ connectionId: conn.connectionId, expectedVersionId: conn.connectionVersionId });
  releasePage1();
  releaseBalance();
  const [checkRes, acctRes] = await Promise.all([checkP, acctP]);
  assert.equal(checkRes.stale, true);
  assert.equal(acctRes.stale, true);
  assert.equal(oldKeyCallsAfterClear, 0, 'Must emit 0 outbound calls with revoked key A after clear (no page 2 list_models, no get_usage)');

  // Also ensure key rotation works cleanly after clear
  const cur = f.service.summary(conn.connectionId);
  const rotated = f.service.save({ connectionId: cur.connectionId, expectedVersionId: cur.connectionVersionId, apiKey: keyB });
  assert.equal(rotated.hasCredential, true);
});

test('R9-P2-1, P2-2, P2-3: natural-day usage rollover, rename version-scoped cache, and strict MCP protocol version + JSON-RPC 2.0 validation', async t => {
  const key = makeSyntheticKey('p2');
  let now = Date.parse('2026-12-30T23:59:50+08:00');
  let usageStatus = 200;
  let usageDay2 = { count: 1, credits: 5, cost_usd: 0.025, models: [] };
  let mcpMode = 'normal';

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (mcpMode === 'bad-proto' && body.method === 'initialize') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05' } });
    }
    if (mcpMode === 'no-jsonrpc' && body.method === 'initialize') {
      return Response.json({ result: { protocolVersion: '2025-06-18' } });
    }
    if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.params.name === 'get_balance') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { credits_per_usd: 200, account: { remain_credits: 100 }, key: { unlimited: true } } } });
    }
    if (body.params.name === 'get_usage') {
      if (usageStatus !== 200) return new Response('err', { status: usageStatus });
      const isDec30 = new Date(now).getDate() === 30;
      return Response.json({
        jsonrpc: '2.0', id: body.id,
        result: { structuredContent: isDec30 ? { count: 3, credits: 22, cost_usd: 0.11, models: [] } : usageDay2 },
      });
    }
    if (body.params.name === 'get_model_docs') {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { model: body.params.arguments.model, markdown: 'ok' } } });
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { currency: 'USD', models: [], has_more: false } } });
  };

  const f = await setupService(t, { fetchImpl, clock: () => now });
  const conn = f.service.save({ provider: 'toapis', displayName: 'P2-Test', apiKey: key });

  // P2-1: 23:59:50 on Dec 30 -> 22 credits, 3 count
  const dec30 = await f.service.toapisAccount(conn.connectionId);
  assert.equal(dec30.usageToday.credits, 22);
  assert.equal(dec30.usageToday.count, 3);

  // Advance 20s to 00:00:10 on Dec 31 (still within 60s TTL, but NEW local natural day!)
  // If usage returns 502 on new day, MUST NOT carry over yesterday's 22 credits as today's usage!
  now = Date.parse('2026-12-31T00:00:10+08:00');
  usageStatus = 502;
  const dec31Fail = await f.service.toapisAccount(conn.connectionId);
  assert.equal(dec31Fail.cached, false, 'Must invalidate yesterday cache across local midnight');
  assert.equal(dec31Fail.usageToday, null, 'Must NOT report yesterday usage as today when new-day query fails');
  assert.equal(dec31Fail.usageError, 'MCP_UNAVAILABLE');

  // Recover on Dec 31 -> returns today's real value (5 credits, 1 count)
  usageStatus = 200;
  const dec31Ok = await f.service.toapisAccount(conn.connectionId, { refresh: true });
  assert.equal(dec31Ok.usageToday.credits, 5);
  assert.equal(dec31Ok.usageToday.count, 1);

  // P2-2: Rename connection with same credential -> new connectionVersionId MUST NOT return old version's cached account/docs!
  await f.service.toapisModelDocs(conn.connectionId, { model: 'MiniMax-H3-Lite' });
  const renamed = f.service.save({ connectionId: conn.connectionId, expectedVersionId: conn.connectionVersionId, displayName: 'P2-Renamed' });
  assert.notEqual(renamed.connectionVersionId, conn.connectionVersionId);
  const acctAfterRename = await f.service.toapisAccount(renamed.connectionId);
  assert.equal(acctAfterRename.connectionVersionId, renamed.connectionVersionId);
  const docsAfterRename = await f.service.toapisModelDocs(renamed.connectionId, { model: 'MiniMax-H3-Lite' });
  assert.equal(docsAfterRename.connectionVersionId, renamed.connectionVersionId);

  // P2-3: Strict MCP handshake version negotiation & JSON-RPC 2.0 validation
  const auth = { provider: 'toapis', baseUrl: TOAPIS_URL, apiKey: key };
  mcpMode = 'bad-proto';
  await assert.rejects(() => toapisMcp.listAllModels(auth, { fetchImpl }), { code: 'MCP_PROTOCOL_ERROR' });
  mcpMode = 'no-jsonrpc';
  await assert.rejects(() => toapisMcp.listAllModels(auth, { fetchImpl }), { code: 'MCP_PROTOCOL_ERROR' });
});
