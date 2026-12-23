import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { authenticatedFetch } from '../../utils/api';
import { useSettingsDraft } from './SettingsDraftGuard';

async function callApi(path, options = {}) {
  const res = await authenticatedFetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function formatBytes(value) {
  const n = Number(value) || 0;
  if (n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let num = n;
  while (num >= 1024 && idx < units.length - 1) {
    num /= 1024;
    idx += 1;
  }
  return `${num >= 100 || idx === 0 ? Math.round(num) : num.toFixed(1)} ${units[idx]}`;
}

function formatSpeed(value) {
  return `${formatBytes(value)}/s`;
}

export default function HiddifySettingsContent() {
  const { t } = useTranslation('settings');
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [action, setAction] = useState('');
  const [error, setError] = useState('');

  const [nodesData, setNodesData] = useState({ group: null, current: null, nodes: [] });
  const [nodesLoading, setNodesLoading] = useState(false);
  const [delays, setDelays] = useState({});
  const [testingDelays, setTestingDelays] = useState(false);

  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState([]);
  const logsRef = useRef(null);

  const [addOpen, setAddOpen] = useState(false);
  const [addMode, setAddMode] = useState('paste');
  const [addName, setAddName] = useState('');
  const [addText, setAddText] = useState('');
  const [addFile, setAddFile] = useState(null);
  const [addFileName, setAddFileName] = useState('');
  const [addError, setAddError] = useState('');
  const [addBusy, setAddBusy] = useState(false);

  const loadedForRef = useRef(null);

  const refreshStatus = useCallback(async (silent = false) => {
    try {
      const data = await callApi('/api/hiddify/status');
      setStatus(data);
      if (!silent) setError('');
    } catch (err) {
      if (!silent) setError(err.message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    const timer = setInterval(() => { void refreshStatus(true); }, 2000);
    return () => clearInterval(timer);
  }, [refreshStatus]);

  const fetchNodes = useCallback(async () => {
    setNodesLoading(true);
    try {
      const data = await callApi('/api/hiddify/nodes');
      setNodesData({ group: data.group || null, current: data.current || null, nodes: data.nodes || [] });
    } catch {
      /* node list is best-effort while starting */
    } finally {
      setNodesLoading(false);
    }
  }, []);

  const running = Boolean(status?.running);
  const starting = Boolean(status?.starting);
  const activeProfileId = status?.activeProfileId || '';
  const profiles = status?.profiles || [];
  const activeProfile = profiles.find((p) => p.id === activeProfileId) || null;

  useEffect(() => {
    if (running && status?.currentProfileId) {
      if (loadedForRef.current !== status.currentProfileId) {
        loadedForRef.current = status.currentProfileId;
        setDelays({});
        void fetchNodes();
      }
    } else {
      loadedForRef.current = null;
      if (!running) {
        setNodesData({ group: null, current: null, nodes: [] });
        setDelays({});
      }
    }
  }, [running, status?.currentProfileId, fetchNodes]);

  const runAction = useCallback(async (key, fn) => {
    setAction(key);
    setError('');
    try {
      return await fn();
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setAction('');
    }
  }, []);

  const applyStatusPayload = data => {
    if (data?.status) setStatus(data.status);
  };

  const toggleConnection = () => runAction('toggle', async () => {
    const data = running || starting
      ? await callApi('/api/hiddify/disconnect', { method: 'POST' })
      : await callApi('/api/hiddify/connect', { method: 'POST' });
    applyStatusPayload(data);
    if (data?.status?.running) void fetchNodes();
  });

  const connectProfile = id => runAction(`connect-${id}`, async () => {
    const data = await callApi(`/api/hiddify/profiles/${encodeURIComponent(id)}/connect`, { method: 'POST' });
    applyStatusPayload(data);
    void fetchNodes();
  });

  const removeProfile = async id => {
    if (!window.confirm(t('hiddifySettings.confirmDelete'))) return;
    await runAction(`delete-${id}`, async () => {
      const data = await callApi(`/api/hiddify/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' });
      applyStatusPayload(data);
    });
  };

  const changeNode = async event => {
    const name = event.target.value;
    setError('');
    setAction('node');
    try {
      const data = await callApi('/api/hiddify/node', {
        method: 'PUT',
        body: JSON.stringify({ name }),
      });
      setNodesData({ group: data.group || null, current: data.current || null, nodes: data.nodes || [] });
    } catch (err) {
      setError(err.message);
    } finally {
      setAction('');
    }
  };

  const testAllDelays = async () => {
    if (!running || nodesData.nodes.length === 0 || testingDelays) return;
    setTestingDelays(true);
    setError('');
    try {
      const names = nodesData.nodes
        .filter((n) => n.type !== 'Balancer')
        .map((n) => n.rawName || n.name);
      const data = await callApi('/api/hiddify/nodes/test', {
        method: 'POST',
        body: JSON.stringify({ names }),
      });
      const next = {};
      for (const item of data.results || []) {
        next[item.rawName || item.name] = item;
      }
      setDelays(next);
      void fetchNodes();
    } catch (err) {
      setError(err.message);
    } finally {
      setTestingDelays(false);
    }
  };

  const openAdd = () => {
    setAddOpen(true);
    setAddMode('paste');
    setAddName('');
    setAddText('');
    setAddFile(null);
    setAddFileName('');
    setAddError('');
  };

  const closeAdd = () => {
    if (addBusy) return;
    setAddOpen(false);
    setAddError('');
  };

  const chooseFile = async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setAddError(t('hiddifySettings.fileTooLarge'));
      return;
    }
    try {
      const text = await file.text();
      setAddFile(text);
      setAddFileName(file.name);
      setAddError('');
    } catch (err) {
      setAddError(err.message);
    }
  };

  const readClipboard = async () => {
    try {
      if (!navigator.clipboard?.readText) throw new Error('unsupported');
      const text = await navigator.clipboard.readText();
      if (!text?.trim()) throw new Error('empty');
      setAddText(text.trim());
      setAddError('');
    } catch {
      setAddError(t('hiddifySettings.clipboardFailed'));
    }
  };

  const submitAdd = async event => {
    event.preventDefault();
    const content = addMode === 'file' ? (addFile || '') : addText.trim();
    if (!content) {
      setAddError(t('hiddifySettings.contentRequired'));
      return;
    }
    setAddBusy(true);
    setAddError('');
    setAction('add');
    try {
      const data = await callApi('/api/hiddify/profiles', {
        method: 'POST',
        body: JSON.stringify({
          name: addName.trim(),
          content,
          filename: addMode === 'file' ? addFileName : '',
        }),
      });
      applyStatusPayload(data);
      setAddOpen(false);
      setAddName('');
      setAddText('');
      setAddFile(null);
      setAddFileName('');
    } catch (err) {
      setAddError(err.message);
    } finally {
      setAddBusy(false);
      setAction('');
    }
  };

  useEffect(() => {
    if (!logsOpen) return undefined;
    let cancelled = false;
    const pull = async () => {
      try {
        const data = await callApi('/api/hiddify/logs');
        if (!cancelled) setLogs(data.logs || []);
      } catch { /* ignore log polling errors */ }
    };
    void pull();
    const timer = setInterval(pull, 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [logsOpen]);

  useEffect(() => {
    if (logsRef.current) logsRef.current.scrollTop = logsRef.current.scrollHeight;
  }, [logs]);

  useSettingsDraft(addOpen && (Boolean(addText) || Boolean(addFile) || Boolean(addName)), {
    busy: addBusy,
    discard: () => { closeAdd(); setAddName(''); setAddText(''); setAddFile(null); setAddFileName(''); },
  });

  const statusLabel = running
    ? t('hiddifySettings.statusConnected')
    : starting
      ? t('hiddifySettings.statusStarting')
      : t('hiddifySettings.statusDisconnected');
  const dotClass = running
    ? 'bg-green-500'
    : starting
      ? 'bg-amber-500 animate-pulse'
      : 'bg-muted-foreground/40';

  const effectiveNodes = nodesData.nodes;
  const currentRaw = nodesData.current || '';
  const nodeLabel = useCallback((n) => {
    if (!n) return '';
    const base = n.name === 'lowest'
      ? t('hiddifySettings.autoLowest')
      : n.name === 'balance'
        ? t('hiddifySettings.autoBalance')
        : (n.name || n.rawName);
    const info = delays[n.rawName || n.name];
    const delay = info?.delay ?? n.delay;
    return `${base}${delay ? ` · ${delay} ms` : ''}`;
  }, [delays, t]);
  const currentNodeObj = effectiveNodes.find((n) => (n.rawName || n.name) === currentRaw);
  const currentDisplay = currentNodeObj ? nodeLabel(currentNodeObj) : '';

  return (
    <div className="space-y-6" data-hiddify-settings>
      <div>
        <h3 className="text-lg font-medium">{t('hiddifySettings.title')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t('hiddifySettings.description')}</p>
      </div>

      {status && !status.available && (
        <div role="alert" className="rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
          {t('hiddifySettings.unavailable')}
        </div>
      )}
      {error && (
        <div role="alert" className="break-words rounded-md border border-red-300/60 bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-300">
          {error}
        </div>
      )}
      {status?.error && (
        <div role="alert" className="break-words rounded-md border border-red-300/60 bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-300">
          {status.error}
        </div>
      )}

      {/* Connection panel */}
      <section className="space-y-4 rounded-lg border border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
            <div className="min-w-0">
              <div className="text-sm font-medium">{statusLabel}</div>
              <div className="truncate text-xs text-muted-foreground">
                {activeProfile ? activeProfile.name : t('hiddifySettings.noProfileSelected')}
              </div>
            </div>
          </div>
          <Button
            type="button"
            variant={running || starting ? 'outline' : 'default'}
            onClick={toggleConnection}
            disabled={loading || Boolean(action) || !status?.available || (!running && !starting && !activeProfileId)}
            className="min-h-11"
          >
            {action === 'toggle'
              ? t('hiddifySettings.working')
              : running || starting
                ? t('hiddifySettings.disconnect')
                : t('hiddifySettings.connect')}
          </Button>
        </div>

        {running && (
          <div className="space-y-3 border-t border-border pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-muted-foreground">{t('hiddifySettings.node')}</span>
              {effectiveNodes.length > 0 ? (
                <select
                  aria-label={t('hiddifySettings.node')}
                  value={currentRaw}
                  onChange={changeNode}
                  disabled={Boolean(action) || nodesLoading}
                  className="min-h-10 min-w-0 flex-1 rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground md:max-w-md"
                >
                  {effectiveNodes.map((n) => {
                    const raw = n.rawName || n.name;
                    return <option key={raw} value={raw}>{nodeLabel(n)}</option>;
                  })}
                </select>
              ) : (
                <span className="text-sm text-muted-foreground">{nodesLoading ? t('hiddifySettings.loading') : '—'}</span>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={testAllDelays}
                disabled={Boolean(action) || testingDelays || effectiveNodes.length === 0}
                className="min-h-9"
              >
                {testingDelays ? t('hiddifySettings.testing') : t('hiddifySettings.testDelay')}
              </Button>
            </div>
            {currentDisplay && (
              <div className="text-xs text-muted-foreground">
                {t('hiddifySettings.currentNode', { name: currentDisplay })}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-border pt-3 text-sm">
              <span className="text-green-600 dark:text-green-400">
                ↑ {status?.traffic ? formatSpeed(status.traffic.up) : '0 B/s'}
              </span>
              <span className="text-sky-600 dark:text-sky-400">
                ↓ {status?.traffic ? formatSpeed(status.traffic.down) : '0 B/s'}
              </span>
              <span className="text-xs text-muted-foreground">
                {t('hiddifySettings.totalTraffic', {
                  up: formatBytes(status?.traffic?.upTotal),
                  down: formatBytes(status?.traffic?.downTotal),
                })}
              </span>
            </div>
          </div>
        )}
      </section>

      {/* Profiles */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-medium">{t('hiddifySettings.profilesTitle')}</h4>
          <Button type="button" variant="outline" size="sm" onClick={openAdd} disabled={Boolean(action) || !status?.available} className="min-h-9">
            {t('hiddifySettings.addProfile')}
          </Button>
        </div>

        {profiles.length === 0 && !addOpen && (
          <p className="rounded-md border border-dashed border-border px-3 py-4 text-sm text-muted-foreground">
            {t('hiddifySettings.noProfiles')}
          </p>
        )}

        {profiles.length > 0 && (
          <div className="space-y-2">
            {profiles.map((p) => {
              const isActive = p.id === activeProfileId;
              const isConnected = isActive && status?.currentProfileId === p.id && running;
              const kindLabel = p.kind === 'url'
                ? t('hiddifySettings.kindUrl')
                : p.kind === 'links'
                  ? t('hiddifySettings.kindLinks')
                  : t('hiddifySettings.kindConfig');
              const busy = Boolean(action);
              return (
                <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium">{p.name}</span>
                      <span className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">{kindLabel}</span>
                      {isConnected && (
                        <span className="rounded bg-green-500/15 px-1.5 py-0.5 text-[11px] text-green-600 dark:text-green-400">
                          {t('hiddifySettings.activeBadge')}
                        </span>
                      )}
                    </div>
                    {p.kind === 'url' && p.host && (
                      <div className="mt-0.5 truncate text-xs text-muted-foreground">{p.host}</div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={isConnected ? 'secondary' : 'outline'}
                      onClick={() => connectProfile(p.id)}
                      disabled={busy || !status?.available || isConnected}
                      className="min-h-9"
                    >
                      {isConnected ? t('hiddifySettings.connected') : t('hiddifySettings.useProfile')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => removeProfile(p.id)}
                      disabled={busy}
                      className="min-h-9"
                    >
                      {t('hiddifySettings.deleteProfile')}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {addOpen && (
          <form onSubmit={submitAdd} className="space-y-3 rounded-lg border border-border p-3">
            <div className="flex flex-wrap gap-2" role="tablist" aria-label={t('hiddifySettings.addProfile')}>
              {['paste', 'file', 'manual'].map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="tab"
                  aria-selected={addMode === mode}
                  onClick={() => { setAddMode(mode); setAddError(''); }}
                  disabled={addBusy}
                  className={`min-h-9 rounded-md border px-3 text-sm ${addMode === mode ? 'border-foreground bg-muted font-medium' : 'border-border text-muted-foreground hover:text-foreground'}`}
                >
                  {t(`hiddifySettings.mode.${mode}`)}
                </button>
              ))}
            </div>

            {addMode === 'paste' && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="hiddify-paste" className="text-sm">{t('hiddifySettings.pasteLabel')}</label>
                  <Button type="button" variant="outline" size="sm" onClick={readClipboard} disabled={addBusy} className="min-h-8">
                    {t('hiddifySettings.readClipboard')}
                  </Button>
                </div>
                <textarea
                  id="hiddify-paste"
                  value={addText}
                  onChange={(e) => { setAddText(e.target.value); setAddError(''); }}
                  placeholder={t('hiddifySettings.pastePlaceholder')}
                  rows={4}
                  spellCheck={false}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs text-foreground outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
            )}

            {addMode === 'file' && (
              <div className="space-y-2">
                <label htmlFor="hiddify-file" className="block text-sm">{t('hiddifySettings.fileLabel')}</label>
                <input
                  id="hiddify-file"
                  type="file"
                  accept=".json,.txt,.yaml,.yml,application/json,text/plain"
                  onChange={chooseFile}
                  disabled={addBusy}
                  className="block w-full text-sm text-muted-foreground file:mr-3 file:rounded-md file:border file:border-input file:bg-background file:px-3 file:py-1.5 file:text-sm file:text-foreground"
                />
                <p className="text-xs text-muted-foreground">{t('hiddifySettings.fileHint')}</p>
                {addFileName && (
                  <p className="break-all text-xs text-muted-foreground">
                    {t('hiddifySettings.fileSelected', { name: addFileName })}
                  </p>
                )}
              </div>
            )}

            {addMode === 'manual' && (
              <div className="space-y-2">
                <label htmlFor="hiddify-manual" className="block text-sm">{t('hiddifySettings.manualLabel')}</label>
                <textarea
                  id="hiddify-manual"
                  value={addText}
                  onChange={(e) => { setAddText(e.target.value); setAddError(''); }}
                  placeholder={t('hiddifySettings.manualPlaceholder')}
                  rows={5}
                  spellCheck={false}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs text-foreground outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
            )}

            <div>
              <label htmlFor="hiddify-name" className="mb-1 block text-sm">{t('hiddifySettings.nameLabel')}</label>
              <Input
                id="hiddify-name"
                type="text"
                value={addName}
                onChange={(e) => { setAddName(e.target.value); setAddError(''); }}
                placeholder={t('hiddifySettings.namePlaceholder')}
                disabled={addBusy}
                className="min-h-10"
              />
            </div>

            {addError && (
              <div role="alert" className="break-words rounded-md border border-red-300/60 bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-300">
                {addError}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" disabled={addBusy} className="min-h-10">
                {addBusy ? t('hiddifySettings.adding') : t('hiddifySettings.addSubmit')}
              </Button>
              <Button type="button" variant="outline" onClick={closeAdd} disabled={addBusy} className="min-h-10">
                {t('hiddifySettings.cancel')}
              </Button>
            </div>
          </form>
        )}
      </section>

      {/* Logs */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-medium">{t('hiddifySettings.logsTitle')}</h4>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setLogsOpen((v) => !v)}
            className="min-h-9"
          >
            {logsOpen ? t('hiddifySettings.hideLogs') : t('hiddifySettings.showLogs')}
          </Button>
        </div>
        {logsOpen && (
          <pre
            ref={logsRef}
            className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/30 p-3 text-xs leading-relaxed text-foreground"
          >
            {logs.length > 0 ? logs.join('\n') : t('hiddifySettings.noLogs')}
          </pre>
        )}
      </section>
    </div>
  );
}
