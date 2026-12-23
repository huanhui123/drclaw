import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { useSettingsDraft } from './SettingsDraftGuard';
import SettingsFeedback from './SettingsFeedback';
import { settingsRequest, useSettingsRequest } from './useSettingsRequest';

export default function HiddifySettingsContent() {
  const { t } = useTranslation('settings');
  const [enabled, setEnabled] = useState(false);
  const [url, setUrl] = useState('');
  const [saved, setSaved] = useState({ enabled: false, url: '' });
  const [source, setSource] = useState('none');
  const [loaded, setLoaded] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const { states, run, clear } = useSettingsRequest();

  const applyProxy = useCallback(proxy => {
    setEnabled(Boolean(proxy?.enabled));
    setUrl(proxy?.url || '');
    setSaved({ enabled: Boolean(proxy?.enabled), url: proxy?.url || '' });
    setSource(proxy?.source || 'none');
    setLoaded(true);
  }, []);

  const load = useCallback(() => run('load', () => settingsRequest('/api/settings/hiddify'), data => {
    applyProxy(data.proxy);
  }), [run, applyProxy]);

  useEffect(() => { void load(); }, [load]);

  const normalizedUrl = url.trim();
  const dirty = loaded && (enabled !== saved.enabled || normalizedUrl !== saved.url);
  const busy = Boolean(states.save?.pending || states.load?.pending);
  useSettingsDraft(dirty, {
    busy,
    discard: () => {
      setEnabled(saved.enabled);
      setUrl(saved.url);
      setTestResult(null);
    },
  });

  const onToggle = () => {
    setEnabled(value => !value);
    setTestResult(null);
    clear('save');
    clear('test');
  };

  const test = async () => {
    if (!normalizedUrl) return;
    setTestResult(null);
    await run('test', () => settingsRequest('/api/settings/hiddify/test', {
      method: 'POST',
      body: JSON.stringify({ url: normalizedUrl }),
    }), data => {
      setTestResult(data);
    });
  };

  const save = event => {
    event.preventDefault();
    if (enabled && !normalizedUrl) return;
    void run('save', () => settingsRequest('/api/settings/hiddify', {
      method: 'PUT',
      body: JSON.stringify({ enabled, url: normalizedUrl }),
    }), data => {
      applyProxy(data.proxy);
      setTestResult(null);
    });
  };

  const toggleClass = enabled
    ? 'border-primary bg-primary text-primary-foreground'
    : 'border-input bg-background text-muted-foreground';
  const testPending = Boolean(states.test?.pending);

  return (
    <div className="space-y-5" data-hiddify-settings>
      <div>
        <h3 className="text-lg font-medium">{t('hiddifySettings.title')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t('hiddifySettings.description')}</p>
      </div>

      <SettingsFeedback state={states.load} onRetry={load} saved={false} />

      <form onSubmit={save} className="space-y-4">
        <fieldset disabled={!loaded || states.load?.pending} className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              onClick={onToggle}
              className={`inline-flex min-h-11 min-w-20 shrink-0 items-center justify-center gap-2 rounded-md border px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${toggleClass}`}
            >
              <span aria-hidden="true" className={`h-2 w-2 rounded-full ${enabled ? 'bg-current' : 'border border-current'}`} />
              {t(enabled ? 'hiddifySettings.enabled' : 'hiddifySettings.disabled')}
            </button>
            <span className="text-sm text-muted-foreground">{t('hiddifySettings.enableLabel')}</span>
          </div>

          <div>
            <label htmlFor="hiddify-proxy-url" className="mb-2 block text-sm">
              {t('hiddifySettings.urlLabel')}
            </label>
            <Input
              id="hiddify-proxy-url"
              type="url"
              inputMode="url"
              spellCheck={false}
              autoComplete="off"
              value={url}
              onChange={event => { setUrl(event.target.value); setTestResult(null); clear('save'); }}
              placeholder={t('hiddifySettings.urlPlaceholder')}
              className="min-h-11 text-base md:text-sm"
              aria-describedby="hiddify-proxy-url-help"
            />
            <p id="hiddify-proxy-url-help" className="mt-2 text-xs leading-relaxed text-muted-foreground">
              {t('hiddifySettings.urlHelp')}
            </p>
            {source === 'env' && (
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{t('hiddifySettings.envNote')}</p>
            )}
            {!enabled && (
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{t('hiddifySettings.disabledNote')}</p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={busy || testPending || (enabled && !normalizedUrl)} className="min-h-11">
              {t('hiddifySettings.save')}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={test}
              disabled={!loaded || busy || testPending || !normalizedUrl}
              className="min-h-11"
            >
              {t('hiddifySettings.test')}
            </Button>
          </div>

          <div aria-live="polite">
            {testPending && <p role="status" className="text-sm text-muted-foreground">{t('hiddifySettings.testing')}</p>}
            {!testPending && testResult?.ok && (
              <p role="status" className="text-sm text-green-600 dark:text-green-400">
                {t('hiddifySettings.testSuccess', { status: testResult.status })}
              </p>
            )}
            {!testPending && testResult && !testResult.ok && (
              <p role="alert" className="break-words text-sm text-destructive">
                {t('hiddifySettings.testFailed')}
                {testResult.detail ? `: ${testResult.detail}` : ''}
              </p>
            )}
          </div>
        </fieldset>
      </form>

      <SettingsFeedback state={states.test?.error ? states.test : states.save} />
    </div>
  );
}
