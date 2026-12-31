'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createHash, randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const Database = require('better-sqlite3');
const { migrateDatabase } = require('../storage/migrations');
const { createConnectionService } = require('../connections/service');
const { createConnectionHttp } = require('../connections/http');
const toapisMcp = require('../connections/toapis-mcp');
const toapisPricing = require('../connections/toapis-pricing');
const { TOAPIS_URL } = require('../connections/capabilities');
const { createCredentialVault } = require('../../desktop/credential-vault.cjs');

const KEY_A = 'synthetic-toapis-mcp-key-A1';
const KEY_B = 'synthetic-toapis-mcp-key-B2';

const LITE_PRICES = [
  {
    charge_type: 'per_second',
    unit: 'second',
    price_basis: 'output_seconds',
    group: 'default',
    unit_price: '0.011429',
    input_unit_price: '0.011429',
    free_input_image_count: 5,
    input_image_unit_price: '0.009286',
    conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '480P' },
  },
  {
    charge_type: 'per_second',
    unit: 'second',
    price_basis: 'output_seconds',
    group: 'default',
    unit_price: '0.018571',
    input_unit_price: '0.018571',
    free_input_image_count: 5,
    input_image_unit_price: '0.009286',
    conditions: { duration: 5, input_image_count: 0, input_video_duration_seconds: 0, resolution: '768P' },
  },
];

function fakeSafeStorage() {
  const key = createHash('sha256').update('synthetic-toapis-mcp-safe-storage').digest();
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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-toapis-mcp-'));
  const dbPath = path.join(directory, 'tasks.sqlite');
  const db = new Database(dbPath);
  await migrateDatabase({ db, dbPath });
  const vault = createCredentialVault({ db, safeStorage: fakeSafeStorage() });
  const service = createConnectionService({ db, vault, fetchImpl, clock });
  t.after(() => { db.close(); cleanup(directory); });
  return { directory, dbPath, db, vault, service };
}

test('fixed-point structured pricing matches exact verified Lite 480P 4s 2-image = 9.1432 credits (~CNY 0.32) and rejects missing/complex/ambiguous cases', () => {
  // Verified real example: Lite 480P, 4s, 2 images (within 5 free) -> 9.1432 credits, ~CNY 0.32
  const lite480 = toapisPricing.estimateToapisDynamicPrice({
    prices: LITE_PRICES,
    currency: 'USD',
    resolution: '480P',
    seconds: 4,
    imageCount: 2,
    creditsPerUsd: 200,
  });
  assert.equal(lite480.available, true);
  assert.equal(lite480.creditsDisplay, '9.1432');
  assert.equal(lite480.cnyRefDisplay, '0.32');
  assert.equal(lite480.extraImages, 0);
  assert.equal(lite480.perSecondCreditsDisplay, '2.2858');

  // Re-normalizing already-normalized MCP sanitized entries must stay idempotent and keep exact Lite 480P/768P quotes & summary
  const renorm = LITE_PRICES.map(toapisPricing.normalizePriceEntry).map(toapisPricing.normalizePriceEntry);
  assert.deepEqual(renorm, LITE_PRICES.map(toapisPricing.normalizePriceEntry));
  const lite768Renorm = toapisPricing.estimateToapisDynamicPrice({
    prices: renorm,
    currency: 'USD',
    resolution: '768P',
    seconds: 5,
    imageCount: 0,
    creditsPerUsd: 200,
  });
  assert.equal(lite768Renorm.available, true);
  assert.equal(lite768Renorm.creditsDisplay, '18.571');
  assert.equal(lite768Renorm.cnyRefDisplay, '0.65');
  assert.equal(toapisPricing.summarizeToapisPrices(renorm, 'USD', 200).text, '480P 2.2858 积分/秒 · 768P 3.7142 积分/秒');
  assert.equal(toapisPricing.summarizeToapisPrices(renorm, 'USD', null).text, '480P 0.011429 USD/秒 · 768P 0.018571 USD/秒');

  // Extra reference images (7 images -> 2 extra beyond 5 free)
  const lite480Extra = toapisPricing.estimateToapisDynamicPrice({
    prices: LITE_PRICES,
    currency: 'USD',
    resolution: '480P',
    seconds: 4,
    imageCount: 7,
    creditsPerUsd: 200,
  });
  assert.equal(lite480Extra.available, true);
  assert.equal(lite480Extra.extraImages, 2);
  assert.equal(lite480Extra.creditsDisplay, '12.8576');
  assert.equal(lite480Extra.cnyRefDisplay, '0.45');

  // 768P 5s 0-image -> 18.571 credits, ~CNY 0.65
  const lite768 = toapisPricing.estimateToapisDynamicPrice({
    prices: LITE_PRICES,
    currency: 'USD',
    resolution: '768P',
    seconds: 5,
    imageCount: 0,
    creditsPerUsd: 200,
  });
  assert.equal(lite768.available, true);
  assert.equal(lite768.creditsDisplay, '18.571');
  assert.equal(lite768.cnyRefDisplay, '0.65');

  // Missing price -> unavailable (never fake 0)
  assert.deepEqual(
    toapisPricing.estimateToapisDynamicPrice({ prices: [], currency: 'USD', resolution: '480P', seconds: 4 }),
    { available: false, reason: 'missing' },
  );

  // Unmatched resolution -> unavailable
  assert.deepEqual(
    toapisPricing.estimateToapisDynamicPrice({ prices: LITE_PRICES, currency: 'USD', resolution: '2K', seconds: 4, creditsPerUsd: 200 }),
    { available: false, reason: 'no_matching_resolution' },
  );

  // Ambiguous multi-group pricing -> unavailable (never guess group)
  const ambiguous = [
    ...LITE_PRICES,
    { ...LITE_PRICES[0], group: 'vip', unit_price: '0.009000' },
  ];
  assert.deepEqual(
    toapisPricing.estimateToapisDynamicPrice({ prices: ambiguous, currency: 'USD', resolution: '480P', seconds: 4, creditsPerUsd: 200 }),
    { available: false, reason: 'ambiguous_group' },
  );

  // Complex unknown conditions -> unavailable
  const complex = [{
    ...LITE_PRICES[0],
    conditions: { resolution: '480P', input_video_duration_seconds: 0, audio: true, tier: 'pro' },
  }];
  assert.deepEqual(
    toapisPricing.estimateToapisDynamicPrice({ prices: complex, currency: 'USD', resolution: '480P', seconds: 4, creditsPerUsd: 200 }),
    { available: false, reason: 'complex_conditions' },
  );

  // Missing extra image price when imageCount > free_input_image_count -> unavailable
  const missingExtra = [{ ...LITE_PRICES[0], input_image_unit_price: null }];
  assert.deepEqual(
    toapisPricing.estimateToapisDynamicPrice({ prices: missingExtra, currency: 'USD', resolution: '480P', seconds: 4, imageCount: 6, creditsPerUsd: 200 }),
    { available: false, reason: 'missing_extra_image_price' },
  );

  // Summary helper
  const summary = toapisPricing.summarizeToapisPrices(LITE_PRICES, 'USD', 200);
  assert.equal(summary.available, true);
  assert.equal(summary.text, '480P 2.2858 积分/秒 · 768P 3.7142 积分/秒');
});

test('MCP client enforces 2025-06-18 handshake, SSE & JSON, session header, allowlisted tools, redirects, size cap, and cursor loop protection', async () => {
  const auth = { provider: 'toapis', baseUrl: TOAPIS_URL, apiKey: KEY_A };
  const requests = [];

  // 1. Forbidden tool rejected locally without outbound call
  const sessionNoCall = toapisMcp.createMcpSession(auth, {
    fetchImpl: async () => { throw new Error('should not call network'); },
  });
  await assert.rejects(() => sessionNoCall.callTool('generate_video', {}), { code: 'MCP_TOOL_FORBIDDEN' });
  await assert.rejects(() => sessionNoCall.callTool('get_task', { id: 'x' }), { code: 'MCP_TOOL_FORBIDDEN' });

  // 2. Non-ToAPIs auth rejected
  assert.throws(() => toapisMcp.createMcpSession({ provider: 'opensosen', baseUrl: 'https://newapi.opensosen.com/v1', apiKey: KEY_A }), { code: 'TOAPIS_ONLY_ENDPOINT' });

  // 3. Full SSE + JSON + session header + pagination + text-content fallback
  const fetchImpl = async (url, init) => {
    assert.equal(String(url), 'https://api.toapis.cn/mcp');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.Authorization, 'Bearer ' + KEY_A);
    assert.equal(init.headers['MCP-Protocol-Version'], '2025-06-18');
    const body = JSON.parse(init.body);
    requests.push({ method: body.method, params: body.params, session: init.headers['Mcp-Session-Id'] || null });

    if (body.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-abc-123' },
      });
    }
    if (body.method === 'notifications/initialized') {
      assert.equal(init.headers['Mcp-Session-Id'], 'sess-abc-123');
      return new Response(null, { status: 202 });
    }
    assert.equal(init.headers['Mcp-Session-Id'], 'sess-abc-123');
    if (body.params.name === 'list_models' && body.params.arguments.type === 'video' && !body.params.arguments.after) {
      // Return SSE stream with comment + structuredContent
      const sse = `: keepalive\n\nevent: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            currency: 'USD',
            models: [{ id: 'MiniMax-H3-Lite', type: 'video', docs_available: true, prices: LITE_PRICES }],
            has_more: true,
            next_after: 'cursor-page-2',
          },
        },
      })}\n\n`;
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (body.params.name === 'list_models' && body.params.arguments.type === 'video' && body.params.arguments.after === 'cursor-page-2') {
      // Return JSON text fallback content[] + duplicate MiniMax-H3-Lite to verify dedup
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              currency: 'USD',
              models: [
                { id: 'MiniMax-H3-Lite', type: 'video', docs_available: true, prices: LITE_PRICES },
                { id: 'kling-v2-master', type: 'video', docs_available: true, prices: [] },
              ],
              has_more: false,
              next_after: null,
            }),
          }],
        },
      });
    }
    if (body.params.name === 'list_models' && body.params.arguments.type === 'image') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            currency: 'USD',
            models: [{
              id: 'flux-2-pro',
              type: 'image',
              docs_available: true,
              prices: [{ charge_type: 'per_image', unit: 'image', price_basis: 'output_images', group: 'default', unit_price: '0.05' }],
            }],
            has_more: false,
          },
        },
      });
    }
    throw new Error('unexpected call: ' + JSON.stringify(body));
  };

  const result = await toapisMcp.listAllModels(auth, { fetchImpl });
  assert.equal(requests[0].method, 'initialize');
  assert.equal(requests[1].method, 'notifications/initialized');
  assert.equal(result.visible.length, 3);
  assert.deepEqual(result.visible.map(v => v.model), ['MiniMax-H3-Lite', 'kling-v2-master', 'flux-2-pro']);
  assert.deepEqual(result.modelsMeta['MiniMax-H3-Lite'].types, ['video']);
  assert.deepEqual(result.modelsMeta['flux-2-pro'].types, ['image']);

  // 4. Reject 3xx redirect
  await assert.rejects(() => toapisMcp.listAllModels(auth, {
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://evil.invalid/mcp' } }),
  }), { code: 'CONNECTION_REDIRECT_REJECTED' });

  // 5. Reject repeating cursor loop
  await assert.rejects(() => toapisMcp.listAllModels(auth, {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { structuredContent: { currency: 'USD', models: [{ id: 'MiniMax-H3-Lite', type: 'video' }], has_more: true, next_after: 'same-cursor' } },
      });
    },
  }), { code: 'MCP_CURSOR_LOOP' });

  // 6. Reject oversized response body
  await assert.rejects(() => toapisMcp.getBalance(auth, {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return new Response('x'.repeat(toapisMcp.MAX_BODY_BYTES + 16), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  }), { code: 'MCP_RESPONSE_TOO_LARGE' });

  // 7. Distinguish isError from empty list
  await assert.rejects(() => toapisMcp.listAllModels(auth, {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: 'upstream tool error' }] } });
    },
  }), { code: 'MCP_TOOL_ERROR' });
});

test('ToAPIs dynamic catalog shows ONLY Lite for Lite-only key, isolates keys, handles MCP->HTTP fallback, and preserves auth rejection & historical defaults', async t => {
  let mode = 'lite-only';
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    const key = init?.headers?.Authorization;
    if (parsed.pathname === '/mcp') {
      if (mode === 'auth-401') return new Response('Unauthorized', { status: 401 });
      if (mode === 'mcp-502') return new Response('Bad Gateway', { status: 502 });
      const body = JSON.parse(init.body);
      if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.params.name === 'list_models') {
        if (key === 'Bearer ' + KEY_A && mode === 'lite-only') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              structuredContent: {
                currency: 'USD',
                models: body.params.arguments.type === 'video'
                  ? [{ id: 'MiniMax-H3-Lite', type: 'video', docs_available: true, prices: LITE_PRICES }]
                  : [],
                has_more: false,
              },
            },
          });
        }
        if (key === 'Bearer ' + KEY_B) {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              structuredContent: {
                currency: 'USD',
                models: body.params.arguments.type === 'video'
                  ? [
                      { id: 'MiniMax-H3', type: 'video', docs_available: true, prices: [] },
                      { id: 'MiniMax-H3-Lite', type: 'video', docs_available: true, prices: LITE_PRICES },
                      { id: 'veo-3-pro', type: 'video', docs_available: true, prices: [] },
                    ]
                  : [{ id: 'flux-2-pro', type: 'image', docs_available: true, prices: [{ charge_type: 'per_image', unit: 'image', unit_price: '0.04' }] }],
                has_more: false,
              },
            },
          });
        }
      }
      if (body.params.name === 'get_balance') {
        if (mode === 'aux-fail') return new Response('Service Unavailable', { status: 503 });
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            structuredContent: key === 'Bearer ' + KEY_A
              ? { credits_per_usd: 200, account: { remain_credits: 1200, used_credits: 80, remain_balance: 6, used_balance: 0.4 }, key: { remain_credits: 0, used_credits: 0, unlimited: true } }
              : { credits_per_usd: 200, account: { remain_credits: 500, used_credits: 100, remain_balance: 2.5, used_balance: 0.5 }, key: { remain_credits: 0, used_credits: 50, unlimited: false } },
          },
        });
      }
      if (body.params.name === 'get_usage') {
        if (mode === 'aux-fail') return new Response('Service Unavailable', { status: 503 });
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            structuredContent: { count: 3, cost_usd: 0.09, credits: 18, models: [{ model: 'MiniMax-H3-Lite', count: 3, credits: 18, cost_usd: 0.09 }] },
          },
        });
      }
      if (body.params.name === 'get_model_docs') {
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            structuredContent: {
              model: body.params.arguments.model,
              source_url: 'https://docs.toapis.cn/models/minimax-h3',
              language: 'zh-CN',
              stale: false,
              notice: '家族共用文档，包含 Key 回显测试：' + KEY_A,
              markdown: '# 参数说明\n支持 480P / 768P，不包含密钥：' + KEY_A,
            },
          },
        });
      }
    }
    if (parsed.pathname === '/v1/models') {
      if (mode === 'auth-401') throw new Error('HTTP must NOT be called after MCP 401');
      if (parsed.search === '?type=video') {
        return Response.json({ success: true, data: [{ id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] }] });
      }
      if (parsed.search === '?type=image') {
        return Response.json({ success: true, data: [] });
      }
    }
    return new Response('Not Found', { status: 404 });
  };

  let now = Date.parse('2026-12-30T10:00:00+08:00');
  const f = await setupService(t, { fetchImpl, clock: () => now });
  const conn = f.service.save({ provider: 'toapis', displayName: 'ToAPIs 测试', apiKey: KEY_A });

  // Before first check: NO static presets leaked into live list!
  const beforeCheck = f.service.models(conn.connectionId);
  assert.deepEqual(beforeCheck.models, []);
  assert.deepEqual(beforeCheck.displaySettings.videoModels, []);

  // First check with Lite-only Key A: ONLY MiniMax-H3-Lite appears (NO H3 / Highspeed!)
  const checkedA = await f.service.check(conn.connectionId, { connectionVersionId: conn.connectionVersionId, force: true });
  assert.equal(checkedA.connection.validationState, 'verified');
  assert.equal(checkedA.catalogSource, 'mcp');
  assert.deepEqual(checkedA.models.map(m => m.model), ['MiniMax-H3-Lite']);
  assert.equal(checkedA.models[0].docsAvailable, true);
  assert.equal(checkedA.models[0].dynamicPrices.length, 2);
  assert.deepEqual(checkedA.displaySettings.videoModels, ['MiniMax-H3-Lite']);

  // Balance & usage & docs (with credential redaction!)
  const acctA = await f.service.toapisAccount(conn.connectionId);
  assert.equal(acctA.stale, false);
  assert.equal(acctA.balance.creditsPerUsd, 200);
  assert.equal(acctA.balance.account.remainCredits, 1200);
  assert.equal(acctA.balance.key.unlimited, true);
  assert.equal(acctA.usageToday.count, 3);
  assert.equal(acctA.usageToday.credits, 18);

  const docs = await f.service.toapisModelDocs(conn.connectionId, { model: 'MiniMax-H3-Lite' });
  assert.equal(docs.stale, false);
  assert.equal(docs.docs.sourceUrl, 'https://docs.toapis.cn/models/minimax-h3');
  assert.equal(docs.docs.markdown.includes(KEY_A), false);
  assert.equal(docs.docs.notice.includes(KEY_A), false);
  assert.ok(docs.docs.markdown.includes('[REDACTED]'));

  // Save purpose default Lite
  f.service.savePurposeDefaults({
    expectedRevision: 0,
    imageConnectionId: null,
    imageModel: null,
    videoConnectionId: conn.connectionId,
    videoModel: 'MiniMax-H3-Lite',
  });

  // Auxiliary balance/usage failure MUST NOT wipe catalog or defaults!
  mode = 'aux-fail';
  now += 120000;
  const acctFail = await f.service.toapisAccount(conn.connectionId, { refresh: true });
  assert.equal(acctFail.balanceError, 'MCP_UNAVAILABLE');
  assert.equal(f.service.models(conn.connectionId).models.map(m => m.model).join(','), 'MiniMax-H3-Lite');
  assert.equal(f.service.purposeDefaults().video.model, 'MiniMax-H3-Lite');

  // MCP 502 degrades safely to HTTP /v1/models
  mode = 'mcp-502';
  const fallbackRes = await f.service.check(conn.connectionId, { connectionVersionId: conn.connectionVersionId, force: true });
  assert.equal(fallbackRes.connection.validationState, 'verified');
  assert.equal(fallbackRes.catalogSource, 'http_fallback');
  assert.equal(fallbackRes.mcpCatalogError, 'MCP_UNAVAILABLE');
  assert.deepEqual(fallbackRes.models.map(m => m.model), ['MiniMax-H3-Lite']);

  // MCP 401 MUST reject auth immediately (no HTTP bypass!)
  mode = 'auth-401';
  const authFail = await f.service.check(conn.connectionId, { connectionVersionId: conn.connectionVersionId, force: true });
  assert.equal(authFail.connection.validationState, 'auth_rejected');
  assert.equal(authFail.connection.errorCode, 'AUTH_REJECTED');

  // Switch to Key B: isolated catalog, discovers non-H3 video (veo-3-pro) + image (flux-2-pro), key.remainCredits === 0 & unlimited === false!
  mode = 'key-b';
  const connB = f.service.save({ connectionId: conn.connectionId, expectedVersionId: conn.connectionVersionId, apiKey: KEY_B });
  const checkedB = await f.service.check(connB.connectionId, { connectionVersionId: connB.connectionVersionId, force: true });
  assert.deepEqual(checkedB.models.map(m => m.model), ['MiniMax-H3', 'MiniMax-H3-Lite', 'veo-3-pro', 'flux-2-pro']);
  const veo = checkedB.models.find(m => m.model === 'veo-3-pro');
  const flux = checkedB.models.find(m => m.model === 'flux-2-pro');
  assert.deepEqual(veo.categories, ['video']);
  assert.equal(veo.submissionEnabledByKind.video, false);
  assert.deepEqual(flux.categories, ['image']);
  assert.equal(flux.submissionEnabledByKind.image, false);
  // Cannot set unadapted video or image model as default
  assert.throws(() => f.service.savePurposeDefaults({
    expectedRevision: 1,
    imageConnectionId: null,
    imageModel: null,
    videoConnectionId: connB.connectionId,
    videoModel: 'veo-3-pro',
  }), { code: 'PURPOSE_DEFAULT_INVALID' });
  const acctB = await f.service.toapisAccount(connB.connectionId);
  assert.equal(acctB.balance.account.remainCredits, 500);
  assert.equal(acctB.balance.key.unlimited, false);
  assert.equal(acctB.balance.key.remainCredits, 0);

  // HTTP route boundaries: GET allowed, POST/arbitrary tool path rejected (405)
  const handler = createConnectionHttp({
    getService: () => f.service,
    readJsonBody: async () => ({}),
    sendJson: (res, status, payload) => { res.status = status; res.payload = payload; },
  });
  const okRes = {};
  await handler({ method: 'GET', url: `/api/nova/connections/${connB.connectionId}/toapis/account` }, okRes, `/api/nova/connections/${connB.connectionId}/toapis/account`);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.payload.balance.key.remainCredits, 0);

  const badMethod = {};
  await handler({ method: 'POST', url: `/api/nova/connections/${connB.connectionId}/toapis/account` }, badMethod, `/api/nova/connections/${connB.connectionId}/toapis/account`);
  assert.equal(badMethod.status, 405);

  const arbitraryPath = {};
  await handler({ method: 'GET', url: `/api/nova/connections/${connB.connectionId}/toapis/generate_video` }, arbitraryPath, `/api/nova/connections/${connB.connectionId}/toapis/generate_video`);
  assert.equal(arbitraryPath.status, 405);
});

test('in-flight account/docs requests reject stale late results after credential clear or key switch', async t => {
  let releaseBalance;
  const balanceGate = new Promise(resolve => { releaseBalance = resolve; });
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.params.name === 'get_balance') {
      await balanceGate;
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { structuredContent: { credits_per_usd: 200, account: { remain_credits: 999 }, key: { unlimited: true } } },
      });
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { count: 0, credits: 0, cost_usd: 0, models: [] } } });
  };

  const f = await setupService(t, { fetchImpl });
  const conn = f.service.save({ provider: 'toapis', displayName: 'ToAPIs 并发隔离', apiKey: KEY_A });
  const inflight = f.service.toapisAccount(conn.connectionId);
  // Clear credential while get_balance is in flight
  f.service.clear({ connectionId: conn.connectionId, expectedVersionId: conn.connectionVersionId });
  releaseBalance();
  const res = await inflight;
  assert.equal(res.stale, true);
  assert.equal(res.balance, null);
});
