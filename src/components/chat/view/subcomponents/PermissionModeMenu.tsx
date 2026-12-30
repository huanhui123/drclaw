import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown } from 'lucide-react';
import type { PermissionMode, Provider } from '../../types/types';

interface PermissionModeMenuProps {
  provider: Provider | string;
  permissionMode: PermissionMode | string;
  onModeChange?: (mode: PermissionMode) => void;
  /** Auto-research sessions are locked to bypassPermissions. */
  locked?: boolean;
}

const MODE_STYLES: Record<string, { dot: string; button: string }> = {
  default: {
    dot: 'bg-muted-foreground',
    button: 'bg-muted/50 text-muted-foreground border-border/60 hover:bg-muted',
  },
  acceptEdits: {
    dot: 'bg-green-500',
    button: 'bg-green-50 dark:bg-green-900/15 text-green-700 dark:text-green-300 border-green-300/60 dark:border-green-600/40 hover:bg-green-100 dark:hover:bg-green-900/25',
  },
  bypassPermissions: {
    dot: 'bg-orange-500',
    button: 'bg-orange-50 dark:bg-orange-900/15 text-orange-700 dark:text-orange-300 border-orange-300/60 dark:border-orange-600/40 hover:bg-orange-100 dark:hover:bg-orange-900/25',
  },
  plan: {
    dot: 'bg-primary',
    button: 'bg-primary/5 text-primary border-primary/20 hover:bg-primary/10',
  },
};

export default function PermissionModeMenu({
  provider,
  permissionMode,
  onModeChange,
  locked = false,
}: PermissionModeMenuProps) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const modes: PermissionMode[] =
    provider === 'codex'
      ? ['default', 'acceptEdits', 'bypassPermissions']
      : ['default', 'acceptEdits', 'bypassPermissions', 'plan'];

  const current = (typeof permissionMode === 'string' ? permissionMode : 'default') as PermissionMode;
  const styles = MODE_STYLES[current] || MODE_STYLES.default;
  const disabled = locked || !onModeChange;

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        close();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, close]);

  const handleSelect = (mode: PermissionMode) => {
    if (mode !== current) onModeChange?.(mode);
    close();
  };

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => !disabled && setOpen((value) => !value)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`chat-composer-model border text-xs font-medium ${styles.button} ${disabled ? 'cursor-not-allowed opacity-80' : ''}`}
        title={locked ? t('permissionModes.locked') : t('permissionModes.hint')}
      >
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${styles.dot}`} />
        <span className="truncate">{t(`permissionModes.${current}.label`, { defaultValue: current })}</span>
        <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      </button>

      {open && !disabled && (
        <div
          role="listbox"
          aria-label={t('permissionModes.title')}
          className="absolute bottom-[calc(100%+8px)] left-0 z-50 w-[min(20rem,calc(100vw-1.5rem))] rounded-xl border border-border bg-popover p-1 shadow-lg"
        >
          {modes.map((mode) => {
            const modeStyles = MODE_STYLES[mode] || MODE_STYLES.default;
            const active = mode === current;
            return (
              <button
                key={mode}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => handleSelect(mode)}
                className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-accent/60 ${active ? 'bg-accent/40' : ''}`}
              >
                <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${modeStyles.dot}`} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                    {t(`permissionModes.${mode}.label`, { defaultValue: mode })}
                    {active && <Check aria-hidden="true" className="h-3.5 w-3.5 text-primary" />}
                  </span>
                  <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">
                    {t(`permissionModes.${mode}.desc`, { defaultValue: '' })}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
