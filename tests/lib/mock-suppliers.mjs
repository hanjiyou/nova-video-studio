import http from 'node:http';
import { createSyntheticPngBuffer, readSyntheticMp4Fixture, sha256Hex } from './synthetic-media.mjs';

function parseMultipartFile(rawBuffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  if (!match) return null;
  const boundary = match[1] || match[2];
  const sep = Buffer.from(`--${boundary}`);
  const first = rawBuffer.indexOf(sep);
  if (first < 0) return null;
  let pos = first + sep.length;
  while (pos < rawBuffer.length) {
    if (rawBuffer.subarray(pos, pos + 2).equals(Buffer.from('--'))) break;
    if (rawBuffer.subarray(pos, pos + 2).equals(Buffer.from('\r\n'))) pos += 2;
    const headerEnd = rawBuffer.indexOf(Buffer.from('\r\n\r\n'), pos);
    if (headerEnd < 0) break;
    const headersText = rawBuffer.subarray(pos, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const nextBoundary = rawBuffer.indexOf(Buffer.from(`\r\n--${boundary}`), bodyStart);
    if (nextBoundary < 0) break;
    const body = rawBuffer.subarray(bodyStart, nextBoundary);
    if (/name="file"/i.test(headersText)) {
      const filenameMatch = /filename="([^"]*)"/i.exec(headersText);
      return {
        filename: filenameMatch ? filenameMatch[1] : 'upload.bin',
        byteLength: body.length,
        sha256: sha256Hex(body),
      };
    }
    pos = nextBoundary + 2 + sep.length;
  }
  return null;
}

export async function startMockSuppliers({ openKey, toapisKey, openModels = null, toapisModels = null }) {
  const validMp4 = readSyntheticMp4Fixture();
  const validImagePng = createSyntheticPngBuffer({ width: 512, height: 512, rgb: [60, 140, 210] });

  // 1. Cross-origin CDN server (asserts ZERO Authorization header!)
  const cdnState = {
    calls: [],
    failMode: null, // null | 'http500' | 'expired410'
  };
  const cdnServer = http.createServer((req, res) => {
    const authHeader = req.headers.authorization || null;
    cdnState.calls.push({
      method: req.method,
      pathname: new URL(req.url, 'https://cdn.toapis.invalid').pathname,
      hasAuthHeader: authHeader !== null,
    });
    if (req.url.startsWith('/redirect/')) {
      res.writeHead(302, { location: 'https://cdn.toapis.invalid/video/final.mp4?sig=e2e-hop-token' });
      res.end();
      return;
    }
    if (cdnState.failMode === 'http404') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('temporary cdn unavailable');
      return;
    }
    if (cdnState.failMode === 'http500') {
      cdnState.failMode = null;
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('temporary cdn failure');
      return;
    }
    if (cdnState.failMode === 'expired410' && req.url.includes('expired=1')) {
      cdnState.failMode = null;
      res.writeHead(410, { 'content-type': 'text/plain' });
      res.end('expired signed link');
      return;
    }
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(validMp4.length) });
    res.end(validMp4);
  });
  await new Promise(resolve => cdnServer.listen(0, '127.0.0.1', resolve));
  const cdnOrigin = `http://127.0.0.1:${cdnServer.address().port}`;

  // 2. OpenSosen loopback mock server
  const openState = {
    calls: [],
    imageSubmitCount: 0,
    videoSubmitCount: 0,
    pricingHadAuth: false,
    models: openModels || [
      { id: 'gpt-image-2.5-flare', supported_endpoint_types: ['image-generation'] },
      { id: 'grok-imagine-video-1.5-6s', supported_endpoint_types: ['video-generation'] },
    ],
  };
  const openServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, 'https://newapi.opensosen.com');
    const authHeader = req.headers.authorization || null;
    openState.calls.push({
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      authorized: authHeader === `Bearer ${openKey}`,
      hadWrongKey: authHeader !== null && authHeader !== `Bearer ${openKey}`,
    });

    if (req.method === 'GET' && url.pathname === '/api/pricing') {
      if (authHeader) openState.pricingHadAuth = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        data: [{ model_name: 'gpt-image-2.5-flare', quota_type: 1, model_price: 1 }],
        group_ratio: { '【生图分组】image2超分': 0.12, '【生图分组】Image2-满参': 0.2 },
      }));
      return;
    }

    if (authHeader !== `Bearer ${openKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid OpenSosen key' } }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: openState.models,
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/images/generations') {
      openState.imageSubmitCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: validImagePng.toString('base64') }] }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/videos') {
      openState.videoSubmitCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `opensosen_vid_${openState.videoSubmitCount}`, status: 'queued' }));
      return;
    }

    if (req.method === 'GET' && /^\/v1\/videos\/[^/]+$/.test(url.pathname)) {
      const id = url.pathname.split('/').pop();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, status: 'completed', progress: 100 }));
      return;
    }

    if (req.method === 'GET' && /^\/v1\/videos\/[^/]+\/content$/.test(url.pathname)) {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(validMp4.length) });
      res.end(validMp4);
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise(resolve => openServer.listen(0, '127.0.0.1', resolve));
  const opensosenOrigin = `http://127.0.0.1:${openServer.address().port}`;

  // 3. ToAPIs loopback mock server
  const defaultLitePrices = [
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
  const toapisState = {
    calls: [],
    mcpCalls: [],
    rawUploadPostCount: 0,
    rawSubmitPostCount: 0,
    rawPollGetCount: 0,
    uploads: [],
    submits: [],
    polls: [],
    tasks: new Map(),
    byBizId: new Map(),
    failNextUpload: false,
    uploadHold: null,
    dropNextSubmitAfterCreate: false,
    expireFirstDownloadUrl: false,
    uploadCounter: 0,
    submitCounter: 0,
    modelsHttpStatus: 200,
    models: toapisModels || [
      { id: 'MiniMax-H3', supported_endpoint_types: ['openai-video'] },
      { id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] },
      { id: 'MiniMax-H3-Highspeed', supported_endpoint_types: ['openai-video'] },
      { id: 'MiniMax-H3-Max-Turbo', supported_endpoint_types: ['openai-video'] },
    ],
    mcp: {
      enabled: true,
      httpStatus: 200,
      useSse: false,
      pageSize: 100,
      currency: 'USD',
      imageModels: [],
      pricesByModel: {
        'MiniMax-H3-Lite': defaultLitePrices,
      },
      docsByModel: {
        'MiniMax-H3-Lite': {
          model: 'MiniMax-H3-Lite',
          source_url: 'https://docs.toapis.cn/models/minimax-h3',
          language: 'zh-CN',
          stale: false,
          notice: 'MiniMax H3 系列共用参数文档（离线合成夹具）。',
          markdown: '# MiniMax-H3-Lite 参数说明\n- 时长：4–15 秒\n- 分辨率：480P / 768P\n- 免费参考图：5 张，超出按单张加收。',
        },
      },
      balance: {
        credits_per_usd: 200,
        account: { remain_credits: 1200, used_credits: 80, remain_balance: 6, used_balance: 0.4 },
        key: { remain_credits: 0, used_credits: 0, unlimited: true },
      },
      usage: {
        count: 3,
        cost_usd: 0.09,
        credits: 18,
        models: [{ model: 'MiniMax-H3-Lite', count: 3, credits: 18, cost_usd: 0.09 }],
      },
      accountHttpStatus: 200,
      keyProfiles: null, // Optional Map<apiKey, { videoModels?, imageModels?, balance?, usage?, pricesByModel?, docsByModel? }>
    },
  };
  const toapisServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'https://api.toapis.cn');
    const authHeader = req.headers.authorization || null;
    const bearerKey = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
    const keyProfile = bearerKey && toapisState.mcp.keyProfiles instanceof Map ? toapisState.mcp.keyProfiles.get(bearerKey) || null : null;
    const isAuthorized = Boolean(authHeader === `Bearer ${toapisKey}` || keyProfile);
    if (req.method === 'POST' && url.pathname === '/v1/uploads/images') toapisState.rawUploadPostCount++;
    if (req.method === 'POST' && url.pathname === '/v1/videos/generations') toapisState.rawSubmitPostCount++;
    if (req.method === 'GET' && /^\/v1\/videos\/generations\/[^/]+$/.test(url.pathname)) toapisState.rawPollGetCount++;
    const callRecord = {
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      authorized: isAuthorized,
      hadWrongKey: authHeader !== null && !isAuthorized,
      responseStatus: 0,
    };
    toapisState.calls.push(callRecord);
    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = (statusCode, ...rest) => {
      callRecord.responseStatus = statusCode;
      return origWriteHead(statusCode, ...rest);
    };

    if (!isAuthorized) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'authentication_error', message: 'Invalid ToAPIs key' } }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/mcp') {
      const mcpCfg = toapisState.mcp;
      if (!mcpCfg.enabled) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mcp disabled in test' } }));
        return;
      }
      const rpcReq = JSON.parse(raw.toString('utf8') || '{}');
      const toolName = rpcReq.method === 'tools/call' ? rpcReq.params?.name : null;
      toapisState.mcpCalls.push({ method: rpcReq.method, tool: toolName, args: rpcReq.params?.arguments || null, key: bearerKey });

      const effectiveStatus = toapisState.modelsHttpStatus !== 200
        ? toapisState.modelsHttpStatus
        : (mcpCfg.httpStatus !== 200 ? mcpCfg.httpStatus : 200);
      if (effectiveStatus !== 200) {
        res.writeHead(effectiveStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `synthetic MCP HTTP ${effectiveStatus}` } }));
        return;
      }

      const sendRpc = (payload, status = 200, extraHeaders = {}) => {
        if (status === 202 || payload === null) {
          res.writeHead(202, extraHeaders);
          res.end();
          return;
        }
        if (mcpCfg.useSse) {
          res.writeHead(status, { 'content-type': 'text/event-stream', ...extraHeaders });
          res.end(`: keepalive\n\nevent: message\ndata: ${JSON.stringify(payload)}\n\n`);
          return;
        }
        res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
        res.end(JSON.stringify(payload));
      };

      if (rpcReq.method === 'initialize') {
        sendRpc({
          jsonrpc: '2.0',
          id: rpcReq.id,
          result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock-toapis-mcp', version: '1.0.0' } },
        }, 200, { 'mcp-session-id': 'mock-mcp-session-1' });
        return;
      }
      if (rpcReq.method === 'notifications/initialized') {
        sendRpc(null, 202);
        return;
      }
      if (rpcReq.method === 'tools/call') {
        const args = rpcReq.params?.arguments || {};
        if (toolName === 'list_models') {
          const mediaType = args.type;
          const pricesMap = { ...mcpCfg.pricesByModel, ...(keyProfile?.pricesByModel || {}) };
          const docsMap = { ...mcpCfg.docsByModel, ...(keyProfile?.docsByModel || {}) };
          const rawList = mediaType === 'image'
            ? (keyProfile?.imageModels ?? mcpCfg.imageModels ?? [])
            : (keyProfile?.videoModels ?? toapisState.models ?? []);
          const allModels = rawList.map(item => {
            const modelId = typeof item === 'string' ? item : item.id;
            return {
              id: modelId,
              type: mediaType,
              docs_available: Boolean(docsMap[modelId] || item.docs_available !== false),
              prices: item.prices ?? pricesMap[modelId] ?? [],
            };
          });
          const pageSize = Math.max(1, Math.min(Number(args.limit || 100), mcpCfg.pageSize || 100));
          const startIdx = args.after ? Math.max(0, Number(String(args.after).replace(/^idx:/, '')) || 0) : 0;
          const slice = allModels.slice(startIdx, startIdx + pageSize);
          const nextIdx = startIdx + slice.length;
          const hasMore = nextIdx < allModels.length;
          sendRpc({
            jsonrpc: '2.0',
            id: rpcReq.id,
            result: {
              structuredContent: {
                currency: mcpCfg.currency || 'USD',
                models: slice,
                has_more: hasMore,
                next_after: hasMore ? `idx:${nextIdx}` : null,
              },
            },
          });
          return;
        }
        if (toolName === 'get_balance' || toolName === 'get_usage') {
          if (mcpCfg.accountHttpStatus && mcpCfg.accountHttpStatus !== 200) {
            res.writeHead(mcpCfg.accountHttpStatus, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `synthetic account HTTP ${mcpCfg.accountHttpStatus}` } }));
            return;
          }
          const content = toolName === 'get_balance'
            ? (keyProfile?.balance ?? mcpCfg.balance)
            : (keyProfile?.usage ?? mcpCfg.usage);
          sendRpc({ jsonrpc: '2.0', id: rpcReq.id, result: { structuredContent: content } });
          return;
        }
        if (toolName === 'get_model_docs') {
          const modelId = String(args.model || '');
          const docsMap = { ...mcpCfg.docsByModel, ...(keyProfile?.docsByModel || {}) };
          const doc = docsMap[modelId] || {
            model: modelId,
            source_url: `https://docs.toapis.cn/models/${encodeURIComponent(modelId)}`,
            language: 'zh-CN',
            stale: false,
            notice: '离线合成参数文档（只读展示，不作为提交规则）。',
            markdown: `# ${modelId}\n该模型为动态发现条目，仅供参数查阅。`,
          };
          sendRpc({ jsonrpc: '2.0', id: rpcReq.id, result: { structuredContent: doc } });
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'unsupported tool' } }));
        return;
      }
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unsupported mcp method' } }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      if (toapisState.modelsHttpStatus && toapisState.modelsHttpStatus !== 200) {
        res.writeHead(toapisState.modelsHttpStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            code: toapisState.modelsHttpStatus === 401 ? 'authentication_error' : 'upstream_unavailable',
            message: `synthetic HTTP ${toapisState.modelsHttpStatus}`,
          },
        }));
        return;
      }
      const isImageReq = url.searchParams.get('type') === 'image';
      const list = isImageReq
        ? (keyProfile?.imageModels ?? toapisState.mcp.imageModels ?? []).map(item => (typeof item === 'string' ? { id: item, supported_endpoint_types: ['image-generation'] } : item))
        : (keyProfile?.videoModels ?? toapisState.models);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        object: 'list',
        data: list,
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/uploads/images') {
      if (toapisState.uploadHold) {
        await toapisState.uploadHold.promise;
      }
      if (toapisState.failNextUpload) {
        toapisState.failNextUpload = false;
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: 'synthetic upload storage error' }));
        return;
      }
      toapisState.uploadCounter++;
      const parsed = parseMultipartFile(raw, req.headers['content-type']);
      const uploadedUrl = `https://files.toapis.cn/uploads/e2e_u_${toapisState.uploadCounter}.png`;
      toapisState.uploads.push({
        index: toapisState.uploadCounter,
        url: uploadedUrl,
        byteLength: parsed?.byteLength ?? raw.length,
        sha256: parsed?.sha256 ?? null,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        data: { id: `up_${toapisState.uploadCounter}`, url: uploadedUrl, mime_type: 'image/png', size: parsed?.byteLength ?? raw.length },
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/videos/generations') {
      const body = JSON.parse(raw.toString('utf8'));
      toapisState.submitCounter++;
      const id = `vid_h3_e2e_${toapisState.submitCounter}`;
      const record = {
        id,
        client_business_id: body.client_business_id || null,
        model: body.model,
        duration: body.duration,
        resolution: body.resolution,
        aspect_ratio: body.aspect_ratio,
        seed: body.seed,
        image_with_roles: Array.isArray(body.image_with_roles)
          ? body.image_with_roles.map(item => ({ role: item.role, url: item.url }))
          : [],
        rawBody: body,
        polls: 0,
      };
      toapisState.submits.push(record);
      toapisState.tasks.set(id, record);
      if (record.client_business_id) toapisState.byBizId.set(record.client_business_id, record);

      if (toapisState.dropNextSubmitAfterCreate) {
        toapisState.dropNextSubmitAfterCreate = false;
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'synthetic gateway lost ack after task creation' } }));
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

    const pollMatch = /^\/v1\/videos\/generations\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && pollMatch) {
      const lookup = decodeURIComponent(pollMatch[1]);
      const record = toapisState.tasks.get(lookup) || toapisState.byBizId.get(lookup);
      toapisState.polls.push({ lookup, found: Boolean(record), viaBusinessId: toapisState.byBizId.has(lookup) });
      if (!record) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 404, message: 'task not found' } }));
        return;
      }
      record.polls++;
      if (record.polls === 1 && !toapisState.byBizId.has(lookup)) {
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
      const useExpired = toapisState.expireFirstDownloadUrl === 'always' || (toapisState.expireFirstDownloadUrl === true && record.polls === 2);
      if (useExpired && toapisState.expireFirstDownloadUrl === true) toapisState.expireFirstDownloadUrl = false;
      const videoUrl = useExpired
        ? `https://cdn.toapis.invalid/video/${record.id}.mp4?expired=1&sig=e2e-old-token`
        : `https://cdn.toapis.invalid/redirect/${record.id}.mp4?sig=e2e-fresh-token`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: record.id,
        client_business_id: record.client_business_id,
        object: 'generation.task',
        model: record.model,
        status: 'completed',
        progress: 100,
        result: { type: 'video', data: [{ url: videoUrl, format: 'mp4' }] },
        billing: { status: 'settled', credits: '100', cost_usd: '0.50' },
        usage: { charge_type: 'per_second', output_seconds: record.duration },
      }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise(resolve => toapisServer.listen(0, '127.0.0.1', resolve));
  const toapisOrigin = `http://127.0.0.1:${toapisServer.address().port}`;

  return {
    origins: { opensosenOrigin, toapisOrigin, toapisCdnOrigin: cdnOrigin },
    open: openState,
    toapis: toapisState,
    cdn: cdnState,
    holdToapisUploads() {
      let releaseFn;
      const promise = new Promise(resolve => { releaseFn = resolve; });
      const controller = {
        promise,
        release() {
          toapisState.uploadHold = null;
          releaseFn();
        },
      };
      toapisState.uploadHold = controller;
      return controller;
    },
    async close() {
      toapisState.uploadHold?.release();
      for (const srv of [toapisServer, openServer, cdnServer]) {
        srv.closeAllConnections();
        await new Promise(resolve => srv.close(resolve));
      }
    },
  };
}
