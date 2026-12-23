/**
 * Embedded Hiddify core manager.
 *
 * Profile handling (subscription URL, share links, JSON config) lives here and
 * the official `hiddify-core` binary runs as a child process inside the server
 * container. It exposes:
 *   - a local mixed inbound on 127.0.0.1:HIDDIFY_MIXED_PORT (12334)
 *   - the Clash API on 127.0.0.1:HIDDIFY_API_PORT (6756)
 * which this manager wires into proxyFetch and the Settings → Hiddify UI.
 */
import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { setOutboundProxy } from '../utils/proxyFetch.js';

const BIN = process.env.HIDDIFY_CORE_BIN || '/usr/local/bin/hiddify-core';
const MIXED_PORT = Number(process.env.HIDDIFY_MIXED_PORT || 12334);
const API_PORT = Number(process.env.HIDDIFY_API_PORT || 6756);
const TEST_URL = 'https://www.gstatic.com/generate_204';
const MAX_LOG_LINES = 300;

const DATA_ROOT = process.env.DR_CLAW_DATA_DIR
  ? path.resolve(process.env.DR_CLAW_DATA_DIR)
  : process.env.DATABASE_PATH
    ? path.resolve(path.dirname(process.env.DATABASE_PATH), '..')
    : path.join(process.cwd(), 'data');
const BASE_DIR = path.join(DATA_ROOT, 'hiddify');
const RUNTIME_DIR = path.join(BASE_DIR, 'runtime');
const META_FILE = path.join(BASE_DIR, 'profiles.json');

let metaLoaded = false;
let meta = { profiles: [], activeId: null, enabled: false };

let child = null;
let running = false;
let starting = false;
let stopping = false;
let apiSecret = '';
let currentProfileId = null;
let lastError = null;
let coreVersion = '';
let nodeGroup = '';
let currentNode = null;
let nodeCount = 0;
let logRing = [];
let trafficSample = { time: 0, upTotal: 0, downTotal: 0, up: 0, down: 0 };
let opQueue = Promise.resolve();

function withLock(fn) {
  const next = opQueue.then(fn, fn);
  opQueue = next.catch(() => {});
  return next;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function binaryAvailable() {
  try {
    fsSync.accessSync(BIN, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pushLog(line) {
  const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
  if (!clean) return;
  logRing.push(clean);
  if (logRing.length > MAX_LOG_LINES) logRing = logRing.slice(-MAX_LOG_LINES);
}

function attachLogs(proc) {
  const onData = (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) pushLog(line);
  };
  proc.stdout?.on('data', onData);
  proc.stderr?.on('data', onData);
}

async function ensureDirs() {
  await fs.mkdir(RUNTIME_DIR, { recursive: true });
}

async function loadMeta() {
  if (metaLoaded) return meta;
  await ensureDirs();
  try {
    const raw = await fs.readFile(META_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    meta = {
      profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
      activeId: parsed.activeId || null,
      enabled: Boolean(parsed.enabled),
    };
  } catch {
    meta = { profiles: [], activeId: null, enabled: false };
  }
  metaLoaded = true;
  return meta;
}

async function saveMeta() {
  await ensureDirs();
  const tmp = `${META_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(meta, null, 2), 'utf8');
  await fs.rename(tmp, META_FILE);
}

function ensureAvailable() {
  if (!binaryAvailable()) {
    throw new Error('Hiddify 内核不可用：当前镜像未内置 hiddify-core');
  }
}

function rawNameFromTag(tag) {
  return String(tag || '').replace(/\s*§\s*\d+$/, '').trim();
}

function classifyContent(raw) {
  let text = String(raw ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('内容不能为空');

  if (/^https?:\/\/\S+$/i.test(text)) {
    let host = '';
    try { host = new URL(text).host; } catch { host = ''; }
    return { kind: 'url', url: text, defaultName: host || '订阅配置' };
  }

  if (!text.includes('://')) {
    const compact = text.replace(/\s+/g, '');
    if (/^[A-Za-z0-9+/=_-]+$/.test(compact)) {
      try {
        const decoded = Buffer.from(compact, 'base64').toString('utf8').trim();
        if (decoded.includes('://')) text = decoded;
      } catch { /* not base64 */ }
    }
  }

  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('bad');
    } catch {
      throw new Error('JSON 配置格式不正确');
    }
    return { kind: 'config', content: text, defaultName: '配置文件' };
  }

  if (/^[a-z0-9+.-]+:\/\//im.test(text)) {
    const firstLink = text.split(/\r?\n/).find((l) => l.includes('://')) || '';
    let defaultName = '节点配置';
    if (/^vless:/i.test(firstLink) || /^trojan:/i.test(firstLink) || /^ss:/i.test(firstLink)) {
      const hash = firstLink.split('#')[1];
      if (hash) {
        try { defaultName = decodeURIComponent(hash).trim() || defaultName; } catch { /* ignore */ }
      }
    }
    return { kind: 'links', links: text, defaultName };
  }

  throw new Error('无法识别的内容：请粘贴订阅 URL、分享链接，或上传 JSON 配置');
}

function parseLinksToConfig(linksText, tempPath) {
  ensureAvailable();
  fsSync.writeFileSync(tempPath, linksText, 'utf8');
  const res = spawnSync(BIN, ['parse', tempPath], {
    encoding: 'utf8',
    timeout: 30000,
    cwd: RUNTIME_DIR,
  });
  try { fsSync.unlinkSync(tempPath); } catch { /* ignore */ }
  if (res.error) throw new Error(`解析链接失败：${res.error.message}`);
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || '').trim().split('\n').pop() || '解析失败';
    throw new Error(`解析链接失败：${msg}`);
  }
  const out = res.stdout || '';
  let parsed;
  try {
    const start = out.indexOf('{');
    parsed = JSON.parse(start >= 0 ? out.slice(start) : out);
  } catch {
    throw new Error('解析链接失败：内核返回内容无法识别');
  }
  if (!Array.isArray(parsed.outbounds) || parsed.outbounds.length === 0) {
    throw new Error('解析链接失败：未找到可用节点');
  }
  return parsed;
}

function validateConfigFile(configPath) {
  ensureAvailable();
  const tmpOut = path.join(RUNTIME_DIR, `.validate-${Date.now()}.json`);
  const res = spawnSync(BIN, ['build', '-c', configPath, '-o', tmpOut], {
    encoding: 'utf8',
    timeout: 30000,
    cwd: RUNTIME_DIR,
  });
  try { fsSync.unlinkSync(tmpOut); } catch { /* ignore */ }
  if (res.error) throw new Error(`配置校验失败：${res.error.message}`);
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || '').trim().split('\n').pop() || '配置无法解析';
    throw new Error(`配置无法解析：${msg}`);
  }
}

function publicProfile(p) {
  return {
    id: p.id,
    name: p.name,
    kind: p.kind,
    host: p.host || '',
    createdAt: p.createdAt,
  };
}

export async function listProfiles() {
  const m = await loadMeta();
  return m.profiles.map(publicProfile);
}

export async function addProfile({ name, content, filename } = {}) {
  return withLock(async () => {
    await loadMeta();
    ensureAvailable();
    const parsed = classifyContent(content);
    const id = crypto.randomBytes(6).toString('hex');
    const baseName = typeof name === 'string' ? name.trim() : '';
    const fileBase = typeof filename === 'string' ? filename.replace(/\.[a-z0-9]+$/i, '').trim() : '';
    const displayName = (baseName || fileBase || parsed.defaultName || '配置').slice(0, 80);

    const profile = {
      id,
      name: displayName,
      kind: parsed.kind,
      createdAt: new Date().toISOString(),
      file: null,
      source: null,
      host: '',
    };

    if (parsed.kind === 'url') {
      profile.source = parsed.url;
      profile.host = new URL(parsed.url).host;
    } else {
      const fileName = `profile-${id}.json`;
      const filePath = path.join(BASE_DIR, fileName);
      if (parsed.kind === 'links') {
        const tempLinks = path.join(RUNTIME_DIR, `.links-${id}.txt`);
        const config = parseLinksToConfig(parsed.links, tempLinks);
        await fs.writeFile(filePath, JSON.stringify(config), 'utf8');
      } else {
        await fs.writeFile(filePath, parsed.content, 'utf8');
        try {
          validateConfigFile(filePath);
        } catch (error) {
          await fs.unlink(filePath).catch(() => {});
          throw error;
        }
      }
      profile.file = fileName;
    }

    meta.profiles.push(profile);
    if (!meta.activeId) meta.activeId = profile.id;
    await saveMeta();
    return publicProfile(profile);
  });
}

export async function deleteProfile(id) {
  return withLock(async () => {
    await loadMeta();
    const idx = meta.profiles.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error('配置不存在');
    const target = meta.profiles[idx];
    if (currentProfileId === id || (starting && meta.activeId === id)) {
      await stopProcess();
    }
    meta.profiles.splice(idx, 1);
    if (target.file) {
      await fs.unlink(path.join(BASE_DIR, target.file)).catch(() => {});
    }
    if (meta.activeId === id) {
      meta.activeId = meta.profiles[0]?.id || null;
      meta.enabled = false;
    }
    await saveMeta();
  });
}

async function clashApi(pathname, { method = 'GET', body, timeout = 5000 } = {}) {
  const headers = { Authorization: `Bearer ${apiSecret}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${API_PORT}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!res.ok) {
    const message = typeof data === 'object' && data?.message ? data.message : `HTTP ${res.status}`;
    throw new Error(message);
  }
  return data;
}

function pickGroup(proxies) {
  const isSelector = (p) => p && p.type === 'Selector' && Array.isArray(p.all) && p.all.length > 0;
  if (isSelector(proxies.select)) return proxies.select;
  return Object.values(proxies).find((p) => p && p.name !== 'GLOBAL' && isSelector(p)) || null;
}

function delayFromProxy(proxy) {
  const history = Array.isArray(proxy?.history) ? proxy.history : [];
  for (let i = history.length - 1; i >= 0; i--) {
    const d = history[i]?.delay;
    if (typeof d === 'number' && d > 0 && d < 65535) return d;
  }
  return null;
}

export async function getNodes() {
  if (!running) throw new Error('Hiddify 未连接');
  const data = await clashApi('/proxies');
  const proxies = data?.proxies || {};
  const group = pickGroup(proxies);
  if (!group) {
    nodeGroup = '';
    currentNode = null;
    nodeCount = 0;
    return { group: null, current: null, nodes: [] };
  }
  nodeGroup = group.name;
  currentNode = group.now || currentNode;
  const nodes = (group.all || [])
    .filter((name) => typeof name === 'string' && !name.includes('§hide§'))
    .map((name) => ({
      name: rawNameFromTag(name),
      rawName: name,
      type: proxies[name]?.type || '',
      delay: delayFromProxy(proxies[name]),
      selected: name === group.now,
    }));
  nodeCount = nodes.length;
  return { group: group.name, current: group.now || null, nodes };
}

export async function setNode(name) {
  if (!running) throw new Error('Hiddify 未连接');
  if (!name || typeof name !== 'string') throw new Error('节点名不能为空');
  const { group, nodes } = await getNodes();
  if (!group) throw new Error('未找到节点选择组');
  const target = nodes.find((n) => n.rawName === name || n.name === name);
  if (!target) throw new Error('节点不存在');
  await clashApi(`/proxies/${encodeURIComponent(group)}`, { method: 'PUT', body: { name: target.rawName } });
  currentNode = target.rawName;
  return getNodes();
}

export async function testNodes(names) {
  if (!running) throw new Error('Hiddify 未连接');
  let targets = Array.isArray(names) ? names.filter((n) => typeof n === 'string' && n.trim()) : [];
  if (targets.length === 0) {
    const { nodes } = await getNodes();
    targets = nodes.map((n) => n.rawName);
  }
  const unique = [...new Set(targets)].slice(0, 60);
  const results = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < unique.length) {
      const name = unique[cursor++];
      try {
        const r = await clashApi(
          `/proxies/${encodeURIComponent(name)}/delay?timeout=${5000}&url=${encodeURIComponent(TEST_URL)}`,
          { timeout: 7000 },
        );
        results.push({ name: rawNameFromTag(name), rawName: name, delay: typeof r?.delay === 'number' ? r.delay : null });
      } catch (error) {
        results.push({ name: rawNameFromTag(name), rawName: name, delay: null, error: error.message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, unique.length) }, () => worker()));
  return results;
}

async function getTraffic() {
  if (!running) return null;
  try {
    const data = await clashApi('/connections', { timeout: 2500 });
    const now = Date.now();
    const upTotal = Number(data?.uploadTotal) || 0;
    const downTotal = Number(data?.downloadTotal) || 0;
    let up = 0;
    let down = 0;
    if (trafficSample.time && now > trafficSample.time) {
      const dt = (now - trafficSample.time) / 1000;
      up = Math.max(0, Math.round((upTotal - trafficSample.upTotal) / dt));
      down = Math.max(0, Math.round((downTotal - trafficSample.downTotal) / dt));
    }
    trafficSample = { time: now, upTotal, downTotal, up, down };
    return { up, down, upTotal, downTotal, connections: Array.isArray(data?.connections) ? data.connections.length : 0 };
  } catch {
    return null;
  }
}

function stopProcess() {
  const proc = child;
  if (!proc) {
    running = false;
    starting = false;
    currentProfileId = null;
    setOutboundProxy(null);
    return Promise.resolve();
  }
  stopping = true;
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child === proc) child = null;
      stopping = false;
      running = false;
      starting = false;
      currentProfileId = null;
      apiSecret = '';
      setOutboundProxy(null);
      resolve();
    };
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      finish();
    }, 4000);
    proc.once('exit', finish);
    try { proc.kill('SIGTERM'); } catch { finish(); }
  });
}

async function waitForApi(proc, secret, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error('Hiddify 内核启动失败（进程已退出）');
    }
    try {
      const res = await fetch(`http://127.0.0.1:${API_PORT}/version`, {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        coreVersion = body?.version || '';
        return;
      }
    } catch { /* not ready yet */ }
    await sleep(300);
  }
  const tail = logRing.slice(-2).join(' | ');
  throw new Error(`Hiddify 内核启动超时${tail ? `：${tail}` : ''}`);
}

async function startProfile(profile) {
  ensureAvailable();
  await ensureDirs();
  if (child) await stopProcess();

  const source = profile.kind === 'url' ? profile.source : path.join(BASE_DIR, profile.file);
  if (profile.kind !== 'url' && !fsSync.existsSync(source)) {
    throw new Error('配置文件丢失，请重新添加');
  }

  logRing = [];
  lastError = null;
  starting = true;
  currentProfileId = null;
  nodeGroup = '';
  currentNode = null;
  nodeCount = 0;
  trafficSample = { time: 0, upTotal: 0, downTotal: 0, up: 0, down: 0 };
  const secret = crypto.randomBytes(16).toString('hex');
  apiSecret = secret;

  pushLog(`[manager] 启动配置：${profile.name}`);
  const env = { ...process.env };
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy']) {
    delete env[key];
  }
  const args = [
    'run',
    '-c', source,
    '--in-proxy-port', String(MIXED_PORT),
    '--web-port', String(API_PORT),
    '--web-secret', secret,
    '--listen', '127.0.0.1:0',
    '--log-level', 'warn',
  ];
  const proc = spawn(BIN, args, { cwd: RUNTIME_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child = proc;
  attachLogs(proc);

  let exitedEarly = false;
  proc.once('exit', (code, signal) => {
    if (child !== proc) return;
    exitedEarly = true;
    child = null;
    const wasExpected = stopping;
    const wasActive = running || starting;
    running = false;
    starting = false;
    currentProfileId = null;
    apiSecret = '';
    setOutboundProxy(null);
    if (!wasExpected && wasActive) {
      const detail = logRing.slice(-3).join(' | ');
      lastError = `Hiddify 内核已退出（${signal || `code ${code}`}）${detail ? `：${detail}` : ''}`;
      meta.enabled = false;
      saveMeta().catch(() => {});
    }
  });

  try {
    await waitForApi(proc, secret);
    if (exitedEarly || child !== proc) {
      throw new Error(lastError || 'Hiddify 内核启动失败');
    }
    running = true;
    starting = false;
    currentProfileId = profile.id;
    setOutboundProxy(`http://127.0.0.1:${MIXED_PORT}`);
    pushLog(`[manager] 已连接，本地混合端口 ${MIXED_PORT}`);
    try {
      await getNodes();
    } catch { /* node list is best-effort */ }
  } catch (error) {
    lastError = error.message;
    try { if (proc.exitCode === null) proc.kill('SIGKILL'); } catch { /* ignore */ }
    if (child === proc) child = null;
    running = false;
    starting = false;
    currentProfileId = null;
    apiSecret = '';
    meta.enabled = false;
    await saveMeta().catch(() => {});
    setOutboundProxy(null);
    throw error;
  }
}

export async function connectProfile(id) {
  return withLock(async () => {
    await loadMeta();
    ensureAvailable();
    const profile = meta.profiles.find((p) => p.id === id);
    if (!profile) throw new Error('配置不存在');
    meta.activeId = id;
    meta.enabled = true;
    await saveMeta();
    await startProfile(profile);
    return getStatus();
  });
}

export async function connectActive() {
  return withLock(async () => {
    await loadMeta();
    if (!meta.activeId) throw new Error('请先添加并选择配置文件');
    const profile = meta.profiles.find((p) => p.id === meta.activeId);
    if (!profile) throw new Error('配置不存在');
    meta.enabled = true;
    await saveMeta();
    await startProfile(profile);
    return getStatus();
  });
}

export async function disconnectHiddify() {
  return withLock(async () => {
    await loadMeta();
    meta.enabled = false;
    await saveMeta();
    await stopProcess();
    lastError = null;
    return getStatus();
  });
}

export async function getLogs() {
  return { logs: [...logRing], running, starting };
}

export async function getStatus() {
  const m = await loadMeta();
  const traffic = running ? await getTraffic() : null;
  return {
    available: binaryAvailable(),
    running,
    starting,
    enabled: m.enabled,
    activeProfileId: m.activeId,
    currentProfileId,
    profiles: m.profiles.map(publicProfile),
    node: running
      ? {
          group: nodeGroup,
          current: currentNode,
          currentNodeName: currentNode ? rawNameFromTag(currentNode) : null,
          count: nodeCount,
        }
      : null,
    traffic,
    error: lastError,
    coreVersion,
    mixedPort: MIXED_PORT,
  };
}

export async function initHiddify() {
  await loadMeta();
  // Legacy host-proxy env injection is no longer used: outbound proxy is only
  // enabled while the embedded Hiddify core is connected.
  setOutboundProxy(null);
  if (meta.enabled && meta.activeId && binaryAvailable()) {
    const profile = meta.profiles.find((p) => p.id === meta.activeId);
    if (profile) {
      withLock(() => startProfile(profile)).catch((error) => {
        console.warn('[hiddify] auto-connect failed:', error.message);
      });
    }
  } else if (meta.enabled && !binaryAvailable()) {
    lastError = 'Hiddify 内核不可用：当前镜像未内置 hiddify-core';
  }
}

export function shutdownHiddify() {
  try {
    if (child && child.exitCode === null) child.kill('SIGTERM');
  } catch { /* ignore */ }
}
