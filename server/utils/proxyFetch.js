/**
 * Outbound proxy support for agent tools that reach the public web.
 *
 * Node's built-in fetch is undici, and undici deliberately ignores the
 * HTTPS_PROXY family of environment variables. In a container behind a corporate
 * or self-hosted proxy every WebFetch/WebSearch call therefore fails with a bare
 * "fetch failed" even though `curl` works fine.
 *
 * Model calls keep the direct path on purpose: if the proxy is down, chatting
 * should still work, and China-hosted endpoints (DeepSeek) must not be routed
 * overseas by accident.
 */
import { ProxyAgent, fetch as undiciFetch } from 'undici';

const proxyUrl =
  process.env.HTTPS_PROXY || process.env.https_proxy ||
  process.env.HTTP_PROXY || process.env.http_proxy || '';

let dispatcher = null;

if (proxyUrl) {
  try {
    dispatcher = new ProxyAgent(proxyUrl);
    console.log(`[proxy] Web tools will use ${proxyUrl.replace(/\/\/[^@]*@/, '//***@')}`);
  } catch (error) {
    console.warn('[proxy] Ignoring invalid proxy URL:', error.message);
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
