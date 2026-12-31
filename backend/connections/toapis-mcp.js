'use strict';
const catalog = require('./model-catalog');
const { containsCredential } = require('./redaction');
const { normalizePriceEntry } = require('./toapis-pricing');

const TOAPIS_MCP_URL = 'https://api.toapis.cn/mcp';
const TOAPIS_API_BASE = 'https://api.toapis.cn/v1';
const MCP_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26']);
const ALLOWED_TOOLS = Object.freeze(['list_models', 'get_balance', 'get_usage', 'get_model_docs']);
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const MAX_DOCS_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_PAGES_PER_TYPE = 20;
const MAX_MODELS_TOTAL = 5000;
const MAX_MARKDOWN_CHARS = 120000;
const SAFE_LANGUAGE_TAG = /^(?:zh(?:-[A-Za-z]{2,4})?|en(?:-[A-Za-z]{2,4})?|ja(?:-[A-Za-z]{2,4})?|ko(?:-[A-Za-z]{2,4})?|fr(?:-[A-Za-z]{2,4})?|de(?:-[A-Za-z]{2,4})?|es(?:-[A-Za-z]{2,4})?|pt(?:-[A-Za-z]{2,4})?|ru(?:-[A-Za-z]{2,4})?)$/i;

function mcpError(code, message, statusCode = 502, extra = {}) {
  return Object.assign(new Error(message), { code, statusCode, mcpError: true, connectionError: true, ...extra });
}

function decodePercentLenient(text) {
  if (typeof text !== 'string' || !text.includes('%')) return text;
  return text.replace(/%([0-9A-Fa-f]{2})/g, (match, hex) => {
    const code = Number.parseInt(hex, 16);
    return Number.isFinite(code) ? String.fromCharCode(code) : match;
  });
}

function credentialVariants(apiKey) {
  if (typeof apiKey !== 'string' || !apiKey) return [];
  const b64 = Buffer.from(apiKey).toString('base64');
  const b64Unpadded = b64.replace(/=+$/, '');
  const b64Url = Buffer.from(apiKey).toString('base64url');
  const uriEnc = encodeURIComponent(apiKey);
  return [...new Set([apiKey, uriEnc, b64, b64Unpadded, b64Url].filter(v => v && v.length >= 4))];
}

function hasCredentialLeak(text, apiKey) {
  if (!apiKey || typeof text !== 'string' || !text) return false;
  if (containsCredential(text, apiKey)) return true;
  const decoded = decodePercentLenient(text);
  if (decoded !== text && containsCredential(decoded, apiKey)) return true;
  for (const variant of credentialVariants(apiKey)) {
    if (text.includes(variant) || (decoded !== text && decoded.includes(variant))) return true;
  }
  return false;
}

function objectHasCredentialLeak(value, apiKey, depth = 0) {
  if (!apiKey || value === null || value === undefined || depth > 8) return false;
  if (typeof value === 'string') return hasCredentialLeak(value, apiKey);
  if (typeof value === 'number' || typeof value === 'boolean') return false;
  if (Array.isArray(value)) return value.some(item => objectHasCredentialLeak(item, apiKey, depth + 1));
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (hasCredentialLeak(k, apiKey) || objectHasCredentialLeak(v, apiKey, depth + 1)) return true;
    }
  }
  return false;
}

function redactSecret(text, apiKey) {
  if (typeof text !== 'string' || !apiKey) return text;
  let out = text;
  for (const variant of credentialVariants(apiKey)) {
    if (variant.length >= 4 && out.includes(variant)) {
      out = out.split(variant).join('[REDACTED]');
    }
  }
  // Catch arbitrary partial or full percent-encoded occurrences (e.g. %73%79%6e...) before truncation.
  if (out.includes('%') && hasCredentialLeak(out, apiKey)) {
    // Build a case-insensitive regex matching each character of apiKey either literally or as %XX.
    const pattern = [...apiKey]
      .map(ch => {
        const hex = ch.charCodeAt(0).toString(16).padStart(2, '0');
        const escaped = ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return `(?:${escaped}|%${hex})`;
      })
      .join('');
    try {
      out = out.replace(new RegExp(pattern, 'gi'), '[REDACTED]');
    } catch {
      // Fallback: if still leaking after regex failure, refuse to return raw text.
    }
    if (hasCredentialLeak(out, apiKey)) {
      return '[REDACTED]';
    }
  }
  return out;
}

async function readBoundedBody(response, maxBytes) {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw mcpError('MCP_RESPONSE_TOO_LARGE', 'MCP 响应体超出大小限制。', 502);
    }
    return text;
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      try { await response.body.cancel(); } catch { /* ignore */ }
      throw mcpError('MCP_RESPONSE_TOO_LARGE', 'MCP 响应体超出大小限制。', 502);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseSseMessages(rawText) {
  const messages = [];
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split('\n\n');
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (!dataLines.length) continue;
    const data = dataLines.join('\n').trim();
    if (!data || data === '[DONE]') continue;
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) messages.push(parsed);
      else throw new Error('non-object');
    } catch {
      throw mcpError('MCP_PROTOCOL_ERROR', 'MCP SSE 响应包含无法解析的 JSON 数据。', 502);
    }
  }
  return messages;
}

function validRpcEnvelope(msg, expectedId) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false;
  if (msg.jsonrpc !== '2.0') return false;
  if (msg.id !== expectedId) return false;
  const hasResult = Object.hasOwn(msg, 'result');
  const hasError = Object.hasOwn(msg, 'error');
  if (hasResult === hasError) return false;
  return true;
}

function extractRpcMessage(contentType, rawText, expectedId) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    const messages = parseSseMessages(rawText);
    const matched = messages.find(msg => msg && msg.id === expectedId);
    if (!matched || !validRpcEnvelope(matched, expectedId)) {
      throw mcpError('MCP_PROTOCOL_ERROR', 'MCP SSE 响应缺少符合 JSON-RPC 2.0 规范的结果。', 502);
    }
    return matched;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw mcpError('MCP_PROTOCOL_ERROR', 'MCP 响应不是有效的 JSON。', 502);
  }
  const candidate = Array.isArray(parsed)
    ? parsed.find(msg => msg && typeof msg === 'object' && msg.id === expectedId)
    : parsed;
  if (!validRpcEnvelope(candidate, expectedId)) {
    throw mcpError('MCP_PROTOCOL_ERROR', 'MCP 响应不符合 JSON-RPC 2.0 规范或请求 ID 不匹配。', 502);
  }
  return candidate;
}

function extractToolPayload(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw mcpError('MCP_INVALID_PAYLOAD', 'MCP 工具响应缺少结果对象。', 502);
  }
  if (result.isError === true) {
    throw mcpError('MCP_TOOL_ERROR', 'MCP 工具返回执行错误。', 502);
  }
  if (result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)) {
    return result.structuredContent;
  }
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part && part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        try {
          const parsed = JSON.parse(part.text);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
          }
        } catch {
          // Try next content entry or fail below.
        }
      }
    }
  }
  throw mcpError('MCP_INVALID_PAYLOAD', 'MCP 工具响应缺少可解析的结构化数据。', 502);
}

function assertToapisAuth(auth) {
  if (!auth || auth.provider !== 'toapis' || auth.baseUrl !== TOAPIS_API_BASE) {
    throw mcpError('TOAPIS_ONLY_ENDPOINT', '仅 ToAPIs 国内预设连接支持只读 MCP 查询。', 400);
  }
  if (typeof auth.apiKey !== 'string' || !auth.apiKey.trim()) {
    throw mcpError('CREDENTIAL_REQUIRED', '缺少可用的 API Key。', 409);
  }
}

function formatLocalRfc3339(date) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMin);
  const oh = pad(Math.floor(absOffset / 60));
  const om = pad(absOffset % 60);
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}${sign}${oh}:${om}`;
}

function localDateKey(nowMs = Date.now()) {
  const date = new Date(nowMs);
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function todayUsageRange(nowMs = Date.now()) {
  const now = new Date(nowMs);
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  return {
    dateKey: localDateKey(nowMs),
    start: formatLocalRfc3339(startOfDay),
    end: formatLocalRfc3339(now),
  };
}

function createMcpSession(auth, { fetchImpl = (...args) => fetch(...args), timeoutMs = 10000, signal, verifyActive } = {}) {
  assertToapisAuth(auth);
  let sessionId = null;
  let initialized = false;
  let negotiatedProtocolVersion = MCP_PROTOCOL_VERSION;
  let nextId = 1;

  function checkStillActive() {
    if (signal?.aborted) {
      throw mcpError('MCP_ABORTED', 'MCP 请求已取消。', 499);
    }
    if (typeof verifyActive === 'function' && !verifyActive()) {
      throw mcpError('MCP_ABORTED', '连接版本或凭据已变更，已终止旧请求链。', 499);
    }
  }

  async function postRpc(body, { isNotification = false, maxBytes = MAX_BODY_BYTES } = {}) {
    checkStillActive();
    const headers = {
      Authorization: 'Bearer ' + auth.apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': negotiatedProtocolVersion,
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    let response;
    try {
      response = await fetchImpl(TOAPIS_MCP_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      });
    } catch (cause) {
      if (signal?.aborted || (typeof verifyActive === 'function' && !verifyActive())) {
        throw mcpError('MCP_ABORTED', 'MCP 请求已取消。', 499, { cause });
      }
      throw mcpError('MCP_UNAVAILABLE', '无法连接 ToAPIs 只读 MCP 服务。', 502, { cause });
    }

    if (response.status >= 300 && response.status < 400) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      throw mcpError('CONNECTION_REDIRECT_REJECTED', 'MCP 接口发生重定向，已拒绝请求。', 502, { httpStatus: response.status });
    }
    if (response.status === 401 || response.status === 403) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      throw mcpError('AUTH_REJECTED', 'ToAPIs 凭据鉴权被拒绝。', 401, { httpStatus: response.status });
    }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      throw mcpError('MCP_UNAVAILABLE', `ToAPIs MCP 返回 HTTP ${response.status}。`, 502, { httpStatus: response.status });
    }

    const incomingSession = response.headers?.get?.('mcp-session-id');
    if (
      incomingSession &&
      typeof incomingSession === 'string' &&
      incomingSession.length <= 512 &&
      !/[\p{Cc}\s]/u.test(incomingSession) &&
      !hasCredentialLeak(incomingSession, auth.apiKey)
    ) {
      sessionId = incomingSession;
    }

    if (isNotification || response.status === 202 || response.status === 204) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      return null;
    }

    const rawText = await readBoundedBody(response, maxBytes);
    const rpc = extractRpcMessage(response.headers?.get?.('content-type') || 'application/json', rawText, body.id);
    if (rpc.error) {
      throw mcpError('MCP_PROTOCOL_ERROR', 'MCP JSON-RPC 返回错误。', 502);
    }
    return rpc.result;
  }

  async function ensureInitialized() {
    if (initialized) return;
    checkStillActive();
    const initId = nextId++;
    const initResult = await postRpc({
      jsonrpc: '2.0',
      id: initId,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'nova-studio', version: '1.0.0' },
      },
    });
    if (!initResult || typeof initResult !== 'object' || Array.isArray(initResult)) {
      throw mcpError('MCP_PROTOCOL_ERROR', 'MCP 初始化响应无效。', 502);
    }
    const serverVersion = typeof initResult.protocolVersion === 'string' ? initResult.protocolVersion.trim() : '';
    if (!SUPPORTED_PROTOCOL_VERSIONS.has(serverVersion)) {
      throw mcpError('MCP_PROTOCOL_ERROR', 'MCP 服务端协商协议版本不受支持或缺失。', 502);
    }
    negotiatedProtocolVersion = serverVersion;
    checkStillActive();
    await postRpc({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }, { isNotification: true });
    initialized = true;
  }

  async function callTool(toolName, args = {}, { maxBytes = MAX_BODY_BYTES } = {}) {
    if (!ALLOWED_TOOLS.includes(toolName)) {
      throw mcpError('MCP_TOOL_FORBIDDEN', '仅允许调用受限只读 MCP 工具。', 403);
    }
    checkStillActive();
    await ensureInitialized();
    checkStillActive();
    const callId = nextId++;
    const result = await postRpc({
      jsonrpc: '2.0',
      id: callId,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }, { maxBytes });
    return extractToolPayload(result);
  }

  return {
    callTool,
    checkStillActive,
    getSessionId: () => sessionId,
  };
}

function finiteNumberOrNull(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function nonNegIntOrNull(v) {
  const n = finiteNumberOrNull(v);
  return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function sanitizePrices(rawPrices, apiKey) {
  if (!Array.isArray(rawPrices)) return [];
  const out = [];
  for (const raw of rawPrices) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      out.push({ polluted: false, unsupportedStructure: true, unsupportedConditions: true });
      continue;
    }
    // Check ALL keys and nested values BEFORE normalization or dropping!
    if (objectHasCredentialLeak(raw, apiKey)) {
      out.push({
        chargeType: null,
        unit: null,
        priceBasis: null,
        group: null,
        unitPrice: null,
        inputUnitPrice: null,
        inputImageUnitPrice: null,
        freeInputImageCount: null,
        conditions: null,
        unsupportedStructure: true,
        unsupportedConditions: true,
        polluted: true,
      });
      continue;
    }
    const normalized = normalizePriceEntry(raw);
    if (normalized) out.push(normalized);
  }
  return out;
}

function sanitizeCurrency(raw, apiKey) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  if (!/^[A-Z]{3,8}$/.test(trimmed)) return null;
  if (hasCredentialLeak(trimmed, apiKey)) return null;
  return trimmed;
}

async function listAllModels(auth, options = {}) {
  const session = options.session || createMcpSession(auth, options);
  const byModel = new Map();

  for (const mediaType of ['video', 'image']) {
    let after = undefined;
    const seenCursors = new Set();
    for (let page = 0; page < MAX_PAGES_PER_TYPE; page++) {
      session.checkStillActive?.();
      const args = { type: mediaType, limit: 100, ...(after ? { after } : {}) };
      const payload = await session.callTool('list_models', args);
      if (!Array.isArray(payload.models)) {
        throw mcpError('MCP_INVALID_PAYLOAD', 'MCP list_models 缺少 models 数组。', 502);
      }
      // Currency is scoped to THIS page and THIS mediaType (never overwritten by another page or defaulted to USD!).
      const pageCurrency = sanitizeCurrency(payload.currency, auth.apiKey);

      for (const raw of payload.models) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw mcpError('MCP_INVALID_PAYLOAD', 'MCP list_models 包含非法模型项。', 502);
        }
        const modelId = raw.id;
        if (typeof modelId !== 'string' || !catalog.ID.test(modelId)) {
          throw mcpError('MCP_INVALID_PAYLOAD', 'MCP list_models 返回非法模型标识。', 502);
        }
        if (hasCredentialLeak(modelId, auth.apiKey)) continue;
        // Strict upstream type fidelity: if raw.type is provided and contradicts the requested mediaType, do NOT expand authority!
        if (raw.type !== undefined && raw.type !== mediaType) {
          continue;
        }
        const prices = sanitizePrices(raw.prices, auth.apiKey);
        const existing = byModel.get(modelId);
        if (existing) {
          if (!existing.types.includes(mediaType)) existing.types.push(mediaType);
          if (raw.docs_available === true) existing.docsAvailable = true;
          const prevBucket = existing.pricingByType[mediaType];
          if (!prevBucket) {
            existing.pricingByType[mediaType] = { currency: pageCurrency, prices };
          } else {
            // Same media type repeated across pages: merge prices without silently discarding conflicts; conflicting currency invalidates currency!
            if (prevBucket.currency !== pageCurrency) {
              prevBucket.currency = null;
            }
            if (prices.length) {
              // Avoid exact duplicate entries from overlapping page boundaries, keep distinct/conflicting entries.
              const seen = new Set(prevBucket.prices.map(p => JSON.stringify(p)));
              for (const entry of prices) {
                const sig = JSON.stringify(entry);
                if (!seen.has(sig)) {
                  prevBucket.prices.push(entry);
                  seen.add(sig);
                }
              }
            }
          }
        } else {
          if (byModel.size >= MAX_MODELS_TOTAL) {
            throw mcpError('MCP_INVALID_PAYLOAD', 'MCP 返回模型总数超出安全上限。', 502);
          }
          byModel.set(modelId, {
            id: modelId,
            types: [mediaType],
            docsAvailable: raw.docs_available === true,
            pricingByType: {
              [mediaType]: { currency: pageCurrency, prices },
            },
          });
        }
      }
      const hasMore = payload.has_more === true;
      if (!hasMore) break;
      const nextAfter = payload.next_after;
      if (typeof nextAfter !== 'string' || !nextAfter.trim()) {
        throw mcpError('MCP_CURSOR_LOOP', 'MCP 分页缺少有效的 next_after 游标。', 502);
      }
      if (seenCursors.has(nextAfter) || nextAfter === after) {
        throw mcpError('MCP_CURSOR_LOOP', 'MCP 分页检测到重复游标，已终止分页。', 502);
      }
      if (page === MAX_PAGES_PER_TYPE - 1) {
        throw mcpError('MCP_PAGE_LIMIT_EXCEEDED', 'MCP 模型分页次数超过上限。', 502);
      }
      seenCursors.add(nextAfter);
      after = nextAfter;
    }
  }

  const visible = [];
  const modelsMeta = {};
  for (const entry of byModel.values()) {
    const endpointTypes = [];
    if (entry.types.includes('image')) endpointTypes.push('image-generation');
    if (entry.types.includes('video')) endpointTypes.push('video-generation');
    visible.push({ model: entry.id, endpointTypes });
    modelsMeta[entry.id] = {
      types: entry.types,
      docsAvailable: entry.docsAvailable,
      pricingByType: entry.pricingByType,
    };
  }

  return {
    visible,
    modelsMeta,
  };
}

async function getBalance(auth, options = {}) {
  const session = options.session || createMcpSession(auth, options);
  const payload = await session.callTool('get_balance', {});
  const rawAccount = payload.account && typeof payload.account === 'object' ? payload.account : {};
  const rawKey = payload.key && typeof payload.key === 'object' ? payload.key : {};
  const creditsPerUsd = finiteNumberOrNull(payload.credits_per_usd);
  return {
    creditsPerUsd: creditsPerUsd !== null && creditsPerUsd > 0 ? creditsPerUsd : null,
    account: {
      remainCredits: finiteNumberOrNull(rawAccount.remain_credits),
      usedCredits: finiteNumberOrNull(rawAccount.used_credits),
      remainBalance: finiteNumberOrNull(rawAccount.remain_balance),
      usedBalance: finiteNumberOrNull(rawAccount.used_balance),
    },
    key: {
      remainCredits: finiteNumberOrNull(rawKey.remain_credits),
      usedCredits: finiteNumberOrNull(rawKey.used_credits),
      unlimited: typeof rawKey.unlimited === 'boolean' ? rawKey.unlimited : null,
    },
  };
}

async function getUsage(auth, { start, end, nowMs, ...options } = {}) {
  const session = options.session || createMcpSession(auth, options);
  const range = start && end ? { start, end, dateKey: localDateKey(nowMs) } : todayUsageRange(nowMs);
  const payload = await session.callTool('get_usage', { start: range.start, end: range.end });
  const rawModels = Array.isArray(payload.models) ? payload.models : [];
  const models = rawModels
    .filter(item => item && typeof item === 'object' && typeof item.model === 'string' && catalog.ID.test(item.model) && !hasCredentialLeak(item.model, auth.apiKey))
    .slice(0, 200)
    .map(item => ({
      model: item.model,
      count: nonNegIntOrNull(item.count),
      credits: finiteNumberOrNull(item.credits),
      costUsd: finiteNumberOrNull(item.cost_usd),
    }));
  return {
    dateKey: range.dateKey,
    start: range.start,
    end: range.end,
    count: nonNegIntOrNull(payload.count),
    costUsd: finiteNumberOrNull(payload.cost_usd),
    credits: finiteNumberOrNull(payload.credits),
    models,
  };
}

function sanitizeSourceUrl(raw, apiKey) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) return null;
  if (hasCredentialLeak(raw, apiKey)) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    if (hasCredentialLeak(parsed.href, apiKey)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

async function getModelDocs(auth, { model: modelName, ...options } = {}) {
  if (typeof modelName !== 'string' || !catalog.ID.test(modelName)) {
    throw mcpError('CONNECTION_MODEL_INVALID', '模型名称无效。', 400);
  }
  const session = options.session || createMcpSession(auth, options);
  const payload = await session.callTool('get_model_docs', { model: modelName }, { maxBytes: MAX_DOCS_BODY_BYTES });
  // Detect & redact BEFORE truncating so a key split across the truncation boundary or percent-encoded can never survive!
  const rawMarkdown = typeof payload.markdown === 'string' ? payload.markdown : '';
  const redactedMarkdown = redactSecret(rawMarkdown, auth.apiKey);
  const truncated = redactedMarkdown.length > MAX_MARKDOWN_CHARS;
  const safeMarkdown = redactedMarkdown.slice(0, MAX_MARKDOWN_CHARS);

  const rawNotice = typeof payload.notice === 'string' && payload.notice.trim() ? payload.notice.trim() : null;
  const safeNotice = rawNotice ? redactSecret(rawNotice, auth.apiKey).slice(0, 2000) : null;

  const rawLang = typeof payload.language === 'string' ? payload.language.trim() : '';
  const safeLanguage = rawLang && !hasCredentialLeak(rawLang, auth.apiKey) && SAFE_LANGUAGE_TAG.test(rawLang)
    ? rawLang
    : null;

  const returnedModel = typeof payload.model === 'string' && catalog.ID.test(payload.model) && !hasCredentialLeak(payload.model, auth.apiKey)
    ? payload.model
    : modelName;

  return {
    model: returnedModel,
    sourceUrl: sanitizeSourceUrl(payload.source_url, auth.apiKey),
    language: safeLanguage,
    stale: payload.stale === true,
    notice: safeNotice,
    markdown: safeMarkdown,
    truncated,
  };
}

module.exports = {
  TOAPIS_MCP_URL,
  MCP_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  ALLOWED_TOOLS,
  MAX_BODY_BYTES,
  MAX_DOCS_BODY_BYTES,
  MAX_PAGES_PER_TYPE,
  MAX_MODELS_TOTAL,
  MAX_MARKDOWN_CHARS,
  mcpError,
  hasCredentialLeak,
  objectHasCredentialLeak,
  redactSecret,
  createMcpSession,
  listAllModels,
  getBalance,
  getUsage,
  getModelDocs,
  localDateKey,
  todayUsageRange,
  formatLocalRfc3339,
};
