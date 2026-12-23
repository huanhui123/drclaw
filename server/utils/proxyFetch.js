/**
 * Outbound proxy dispatcher for agent tools that reach the public web.
 *
 * Node's built-in fetch is undici, and undici deliberately ignores the
 * HTTPS_PROXY family of environment variables. The embedded Hiddify core
 * exposes a local mixed inbound (127.0.0.1:12334); when it is connected the
 * Hiddify manager calls setOutboundProxy() and every WebFetch/WebSearch call
 * plus spawned helper processes (Bash tool, Python news scripts) are pointed
 * at it.
 *
 * Model calls keep the direct path on purpose: if the proxy is down, chatting
 * should still work, and China-hosted endpoints (DeepSeek) must not be routed
 * overseas by accident.
 */
import { ProxyAgent, fetch as undiciFetch } from 'undici';

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];

let dispatcher = null;
let activeUrl = '';

function normalizeUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid proxy URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// proxies are supported');
  }
  return raw;
}

function maskUrl(url) {
  return url.replace(/\/\/[^@]*@/, '//***@');
}

/**
 * Point outbound web tooling at `url` (usually the local Hiddify mixed port),
 * or pass null/'' to disable the proxy. The same value is exported to the
 * HTTP(S)_PROXY env vars so child processes inherit it.
 */
export function setOutboundProxy(url) {
  const normalized = normalizeUrl(url);
  let next = null;
  if (normalized) next = new ProxyAgent(normalized);
  dispatcher = next;
  activeUrl = normalized;
  for (const key of PROXY_ENV_KEYS) {
    if (normalized) process.env[key] = normalized;
    else delete process.env[key];
  }
  if (normalized) {
    console.log(`[proxy] Web tools will use ${maskUrl(normalized)}`);
  } else {
    console.log('[proxy] Outbound proxy disabled');
  }
  return getOutboundProxy();
}

export function getOutboundProxy() {
  return { active: Boolean(dispatcher), url: activeUrl };
}

export function proxyEnabled() {
  return Boolean(dispatcher);
}

export function proxyFetch(url, options = {}) {
  if (!dispatcher) {
    return fetch(url, options);
  }
  return undiciFetch(url, { ...options, dispatcher });
}

/**
 * Wraps a fetch failure into something the model can reason about. A bare
 * "fetch failed" makes the agent retry the same unreachable host forever;
 * naming the likely cause lets it fall back to what it already has.
 */
export function describeFetchError(url, error) {
  const reason = error?.cause?.code || error?.code || error?.message || 'unknown error';
  const hint = proxyEnabled()
    ? 'The configured proxy could not reach this host.'
    : 'The server may have no outbound access to this host (no proxy configured).';
  return `Failed to fetch ${url}: ${reason}. ${hint}`;
}
