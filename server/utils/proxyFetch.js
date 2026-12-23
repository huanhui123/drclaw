/**
 * Outbound proxy support for agent tools that reach the public web.
 *
 * Node's built-in fetch is undici, and undici deliberately ignores the
 * HTTPS_PROXY family of environment variables. In a container behind a corporate
 * or self-hosted proxy every WebFetch/WebSearch call therefore fails with a bare
 * "fetch failed" even though `curl` works fine.
 *
 * The proxy is configured at runtime from Settings → Hiddify (persisted in
 * app_settings) and can be changed without restarting the container. When the
 * setting is updated, the same URL is also written to the HTTP(S)_PROXY env
 * vars of the server process so spawned helpers (Bash tool, Python news
 * scripts) inherit it too. Environment is only a fallback for deployments that
 * predate the setting.
 *
 * Model calls keep the direct path on purpose: if the proxy is down, chatting
 * should still work, and China-hosted endpoints (DeepSeek) must not be routed
 * overseas by accident.
 */
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { appSettingsDb } from '../database/db.js';

const ENABLED_KEY = 'hiddify_proxy_enabled';
const URL_KEY = 'hiddify_proxy_url';
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
const TEST_URL = 'https://www.google.com/generate_204';

let dispatcher = null;
let state = { enabled: false, url: '', source: 'none' };

function envProxyUrl() {
  return process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy || '';
}

function setEnvProxy(url) {
  for (const key of PROXY_ENV_KEYS) {
    if (url) process.env[key] = url;
    else delete process.env[key];
  }
}

export function validateProxyUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) throw new Error('Proxy URL is required');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid proxy URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// proxies are supported (SOCKS is not supported)');
  }
  return raw;
}

function maskUrl(url) {
  return url.replace(/\/\/[^@]*@/, '//***@');
}

function applyProxy({ enabled, url, source }) {
  const rawUrl = typeof url === 'string' ? url.trim() : '';
  const normalized = rawUrl ? validateProxyUrl(rawUrl) : '';
  if (enabled && !normalized) throw new Error('Proxy URL is required');
  const next = enabled ? new ProxyAgent(normalized) : null;
  dispatcher = next;
  state = { enabled: Boolean(enabled), url: normalized, source };
  setEnvProxy(enabled ? normalized : '');
  if (enabled) {
    console.log(`[proxy] Web tools will use ${maskUrl(normalized)} (${source})`);
  } else {
    console.log('[proxy] Outbound proxy disabled');
  }
}

export function getProxySettings() {
  return { ...state, active: Boolean(dispatcher) };
}

export function initProxySettings() {
  let storedEnabled = null;
  let storedUrl = '';
  try {
    storedEnabled = appSettingsDb.get(ENABLED_KEY);
    storedUrl = appSettingsDb.get(URL_KEY) || '';
  } catch (error) {
    console.warn('[proxy] Could not read saved proxy settings:', error.message);
  }

  const envUrl = envProxyUrl();
  if (storedEnabled !== null && storedEnabled !== undefined) {
    const enabled = storedEnabled === 'true' || storedEnabled === '1';
    try {
      applyProxy({ enabled, url: storedUrl || envUrl, source: 'settings' });
      return;
    } catch (error) {
      console.warn('[proxy] Saved proxy setting is invalid, falling back:', error.message);
    }
  }

  if (envUrl) {
    try {
      applyProxy({ enabled: true, url: envUrl, source: 'env' });
      return;
    } catch (error) {
      console.warn('[proxy] Ignoring invalid proxy URL:', error.message);
    }
  }

  dispatcher = null;
  state = { enabled: false, url: '', source: 'none' };
  setEnvProxy('');
}

export function updateProxySettings({ enabled, url }) {
  const nextEnabled = Boolean(enabled);
  const rawUrl = typeof url === 'string' ? url.trim() : '';
  const normalized = (nextEnabled || rawUrl) ? validateProxyUrl(rawUrl) : '';

  applyProxy({ enabled: nextEnabled, url: normalized, source: 'settings' });
  appSettingsDb.set(ENABLED_KEY, nextEnabled ? 'true' : 'false');
  appSettingsDb.set(URL_KEY, normalized);
  return getProxySettings();
}

export async function testProxyConnection(inputUrl) {
  const url = validateProxyUrl(inputUrl);
  const agent = new ProxyAgent(url);
  try {
    const response = await undiciFetch(TEST_URL, {
      dispatcher: agent,
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
    });
    await response.arrayBuffer().catch(() => {});
    if (response.status >= 200 && response.status < 400) {
      return { ok: true, status: response.status };
    }
    return { ok: false, status: response.status, detail: `HTTP ${response.status}` };
  } catch (error) {
    const detail = error?.cause?.code || error?.cause?.message || error?.message || 'request failed';
    return { ok: false, detail: String(detail) };
  } finally {
    try { await agent.close(); } catch {}
  }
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
