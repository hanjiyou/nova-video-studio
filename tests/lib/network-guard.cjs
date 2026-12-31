'use strict';
const { URL } = require('node:url');

function parseLoopbackOrigin(raw, name) {
  if (!raw) return null;
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${name} must be an exact http://127.0.0.1:<port> loopback origin`);
  }
  return parsed;
}

function createNetworkGuard({ opensosenOrigin, toapisOrigin, toapisCdnOrigin, getBackendPort = () => null, onBlocked = () => {} } = {}) {
  const originMap = new Map();
  const allowedSyntheticOrigins = [];
  const allowedMockPorts = new Set();

  const register = (raw, name, syntheticOrigins) => {
    const dest = parseLoopbackOrigin(raw, name);
    if (!dest) return;
    allowedMockPorts.add(dest.port);
    for (const orig of syntheticOrigins) {
      originMap.set(orig, dest);
      allowedSyntheticOrigins.push(orig);
    }
  };

  register(opensosenOrigin, 'NOVA_E2E_OPENSOSEN_ORIGIN', ['https://newapi.opensosen.com', 'https://newapi.opensosen.cn']);
  register(toapisOrigin, 'NOVA_E2E_TOAPIS_ORIGIN', ['https://api.toapis.cn']);
  register(toapisCdnOrigin, 'NOVA_E2E_TOAPIS_CDN_ORIGIN', ['https://cdn.toapis.invalid']);

  function blockedError(host, reason = 'E2E_EXTERNAL_NETWORK_BLOCKED') {
    onBlocked({ type: 'external_network_blocked', host: String(host || ''), reason });
    const error = new Error(`${reason}: ${host}`);
    error.code = reason;
    return error;
  }

  function resolveMappedUrl(rawUrl) {
    const inputStr = typeof rawUrl === 'string' || rawUrl instanceof URL ? rawUrl.toString() : rawUrl?.url;
    const target = new URL(inputStr);

    // 1. Direct loopback: ONLY allow 127.0.0.1 on the app's own backend port or registered mock ports.
    if (target.protocol === 'http:' && target.hostname === '127.0.0.1') {
      const backendPort = getBackendPort() ? String(getBackendPort()) : null;
      if (target.port && (target.port === backendPort || allowedMockPorts.has(target.port))) {
        return { mappedUrl: target.toString(), logicalOrigin: target.origin, isMappedSynthetic: false };
      }
      throw blockedError(target.host, 'E2E_UNREGISTERED_LOOPBACK_PORT');
    }

    // 2. Registered synthetic upstream origin: copy dest.origin and assign pathname & search separately
    //    (prevents protocol-relative '//outside.invalid' bypasses!).
    const dest = originMap.get(target.origin);
    if (dest) {
      const mapped = new URL(dest.origin);
      mapped.pathname = target.pathname;
      mapped.search = target.search;
      if (mapped.protocol !== 'http:' || mapped.hostname !== '127.0.0.1' || mapped.port !== dest.port) {
        throw blockedError(target.host, 'E2E_MAPPED_ORIGIN_MISMATCH');
      }
      return { mappedUrl: mapped.toString(), logicalOrigin: target.origin, isMappedSynthetic: true };
    }

    throw blockedError(target.host, 'E2E_EXTERNAL_NETWORK_BLOCKED');
  }

  async function guardedFetch(baseFetch, input, init = {}) {
    const maxHops = 5;
    let currentInput = input;
    let currentInit = { ...init };
    const requestedRedirect = currentInit.redirect || (typeof input === 'object' && input && 'redirect' in input ? input.redirect : 'follow');

    for (let hop = 0; hop <= maxHops; hop++) {
      const { mappedUrl, logicalOrigin } = resolveMappedUrl(currentInput);
      const hopInit = { ...currentInit, redirect: 'manual' };
      const response = (typeof currentInput === 'string' || currentInput instanceof URL)
        ? await baseFetch(mappedUrl, hopInit)
        : await baseFetch(new Request(mappedUrl, currentInput), hopInit);

      const isRedirect = response.status >= 300 && response.status < 400 && response.headers?.get('location');
      if (!isRedirect || requestedRedirect === 'manual') {
        return response;
      }
      if (requestedRedirect === 'error' || hop === maxHops) {
        await response.body?.cancel?.();
        throw blockedError('redirect-limit', 'E2E_REDIRECT_BLOCKED');
      }
      const location = response.headers.get('location');
      await response.body?.cancel?.();
      const nextUrl = new URL(location, typeof currentInput === 'string' || currentInput instanceof URL ? currentInput.toString() : currentInput.url);
      // Validate next hop before following; strip Authorization across logical origins.
      const nextResolved = resolveMappedUrl(nextUrl);
      const nextHeaders = new Headers(currentInit.headers || (typeof currentInput === 'object' && currentInput?.headers) || {});
      if (nextResolved.logicalOrigin !== logicalOrigin) {
        nextHeaders.delete('authorization');
      }
      currentInput = nextUrl.toString();
      currentInit = { ...currentInit, headers: nextHeaders };
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && String(currentInit.method || 'GET').toUpperCase() === 'POST')) {
        currentInit.method = 'GET';
        delete currentInit.body;
      }
    }
    throw blockedError('redirect-loop', 'E2E_REDIRECT_BLOCKED');
  }

  return {
    allowedSyntheticOrigins,
    allowedMockPorts,
    resolveMappedUrl,
    guardedFetch,
  };
}

module.exports = { createNetworkGuard, parseLoopbackOrigin };
