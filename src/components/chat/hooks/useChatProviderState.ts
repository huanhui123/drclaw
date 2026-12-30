import { useCallback, useEffect, useRef, useState } from 'react';
import { authenticatedFetch } from '../../../utils/api';
import { getProviderSettingsKey } from '../utils/chatStorage';
import { CLAUDE_MODELS, CODEX_MODELS, CURSOR_MODELS, DEEPSEEK_MODELS, GEMINI_MODELS, LOCAL_MODELS, NANO_CLAUDE_CODE_MODELS, OPENROUTER_MODELS } from '../../../../shared/modelConstants';
import type { PendingPermissionRequest, PermissionMode, Provider } from '../types/types';
import type { ProjectSession, SessionProvider } from '../../../types/app';

interface UseChatProviderStateArgs {
  selectedSession: ProjectSession | null;
}

/**
 * A model id that can never belong to the slot it was saved in. A picker race
 * (since fixed in useHarnessModels) briefly let one provider's model be written
 * into another provider's storage key, e.g. `claude-model` = `gpt-5.6-sol`.
 * Such a value would send every new session straight into an error, so drop
 * it and fall back to the provider default instead of trusting storage.
 */
const FOREIGN_MODEL_PATTERNS: Partial<Record<string, RegExp>> = {
  claude: /^(gpt-|o\d)/i,
  codex: /^(claude-|sonnet|opus|haiku|default$)/i,
};

function readStoredModel(key: string, providerSlot: string, fallback: string): string {
  const stored = localStorage.getItem(key);
  if (!stored) return fallback;
  if (FOREIGN_MODEL_PATTERNS[providerSlot]?.test(stored)) {
    localStorage.removeItem(key);
    return fallback;
  }
  return stored;
}

/**
 * Settings → Permissions stores the per-provider default in `<provider>-settings`.
 * The composer keeps its own per-provider override
 * (`permissionMode-provider-<provider>`); when that is absent, honour the
 * Settings value instead of always falling back to `default`.
 */
function readStoredPermissionMode(provider: SessionProvider): string | null {
  try {
    const raw = localStorage.getItem(getProviderSettingsKey(provider));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return typeof parsed?.permissionMode === 'string' ? parsed.permissionMode : null;
  } catch {
    return null;
  }
}

export function useChatProviderState({ selectedSession }: UseChatProviderStateArgs) {
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('default');
  const [pendingPermissionRequests, setPendingPermissionRequests] = useState<PendingPermissionRequest[]>([]);
  const [provider, setProvider] = useState<SessionProvider>(() => {
    return (localStorage.getItem('selected-provider') as SessionProvider) || 'claude';
  });
  const [cursorModel, setCursorModel] = useState<string>(() => {
    return localStorage.getItem('cursor-model') || CURSOR_MODELS.DEFAULT;
  });
  const [claudeModel, setClaudeModel] = useState<string>(() => {
    return readStoredModel('claude-model', 'claude', CLAUDE_MODELS.DEFAULT);
  });
  const [codexModel, setCodexModel] = useState<string>(() => {
    return readStoredModel('codex-model', 'codex', CODEX_MODELS.DEFAULT);
  });
  const [geminiModel, setGeminiModel] = useState<string>(() => {
    return localStorage.getItem('gemini-model') || GEMINI_MODELS.DEFAULT;
  });
  const [openrouterModel, setOpenrouterModel] = useState<string>(() => {
    return localStorage.getItem('openrouter-model') || OPENROUTER_MODELS.DEFAULT;
  });
  const [deepseekModel, setDeepseekModel] = useState<string>(() => {
    return localStorage.getItem('deepseek-model') || DEEPSEEK_MODELS.DEFAULT;
  });
  const [localModel, setLocalModel] = useState<string>(() => {
    return localStorage.getItem('local-model') || LOCAL_MODELS.DEFAULT;
  });
  const [nanoModel, setNanoModel] = useState<string>(() => {
    return (
      localStorage.getItem('nano-claude-code-model') ||
      NANO_CLAUDE_CODE_MODELS.DEFAULT
    );
  });

  useEffect(() => {
    const syncLocalModel = () => setLocalModel(localStorage.getItem('local-model') || LOCAL_MODELS.DEFAULT);
    window.addEventListener('local-model-config-changed', syncLocalModel);
    return () => window.removeEventListener('local-model-config-changed', syncLocalModel);
  }, []);

  const lastProviderRef = useRef(provider);

  const getProviderPermissionModes = useCallback((p: SessionProvider): PermissionMode[] => {
    return p === 'codex'
      ? ['default', 'acceptEdits', 'bypassPermissions']
      : ['default', 'acceptEdits', 'bypassPermissions', 'plan'];
  }, []);

  const getProviderModeStorageKey = useCallback((p: SessionProvider) => `permissionMode-provider-${p}`, []);

  useEffect(() => {
    const validModes = getProviderPermissionModes(provider);
    const providerMode = localStorage.getItem(getProviderModeStorageKey(provider));
    const settingsMode = readStoredPermissionMode(provider);
    const defaultMode: PermissionMode = validModes.includes((providerMode as PermissionMode))
      ? (providerMode as PermissionMode)
      : validModes.includes((settingsMode as PermissionMode))
        ? (settingsMode as PermissionMode)
        : 'default';

    if (!selectedSession?.id) {
      setPermissionMode(defaultMode);
      return;
    }

    const savedMode = localStorage.getItem(`permissionMode-${selectedSession.id}`);
    if (savedMode && validModes.includes(savedMode as PermissionMode)) {
      setPermissionMode(savedMode as PermissionMode);
    } else {
      setPermissionMode(defaultMode);
    }
  }, [selectedSession?.id, provider, getProviderPermissionModes, getProviderModeStorageKey]);

  // Settings → Permissions saves into local storage; pick the change up without
  // requiring a reload. A composer-level override still wins.
  useEffect(() => {
    const syncFromSettings = () => {
      if (localStorage.getItem(getProviderModeStorageKey(provider))) return;
      const validModes = getProviderPermissionModes(provider);
      const settingsMode = readStoredPermissionMode(provider);
      if (settingsMode && validModes.includes(settingsMode as PermissionMode)) {
        setPermissionMode(settingsMode as PermissionMode);
        if (selectedSession?.id) {
          localStorage.setItem(`permissionMode-${selectedSession.id}`, settingsMode);
        }
      }
    };

    window.addEventListener('permission-settings-changed', syncFromSettings);
    return () => window.removeEventListener('permission-settings-changed', syncFromSettings);
  }, [provider, selectedSession?.id, getProviderPermissionModes, getProviderModeStorageKey]);

  useEffect(() => {
    if (!selectedSession?.__provider || selectedSession.__provider === provider) {
      return;
    }

    setProvider(selectedSession.__provider);
    localStorage.setItem('selected-provider', selectedSession.__provider);
  }, [provider, selectedSession]);

  useEffect(() => {
    if (lastProviderRef.current === provider) {
      return;
    }
    setPendingPermissionRequests([]);
    lastProviderRef.current = provider;
  }, [provider]);

  useEffect(() => {
    setPendingPermissionRequests((previous) =>
      previous.filter((request) => !request.sessionId || request.sessionId === selectedSession?.id),
    );
  }, [selectedSession?.id]);

  useEffect(() => {
    if (provider !== 'cursor') {
      return;
    }

    authenticatedFetch('/api/cursor/config')
      .then((response) => response.json())
      .then((data) => {
        if (!data.success || !data.config?.model?.modelId) {
          return;
        }

        const modelId = data.config.model.modelId as string;
        if (!localStorage.getItem('cursor-model')) {
          setCursorModel(modelId);
        }
      })
      .catch((error) => {
        console.error('Error loading Cursor config:', error);
      });
  }, [provider]);

  const cyclePermissionMode = useCallback(() => {
    const modes = getProviderPermissionModes(provider);

    const currentIndex = modes.indexOf(permissionMode);
    const nextIndex = (currentIndex + 1) % modes.length;
    const nextMode = modes[nextIndex];
    setPermissionMode(nextMode);
    localStorage.setItem(getProviderModeStorageKey(provider), nextMode);

    if (selectedSession?.id) {
      localStorage.setItem(`permissionMode-${selectedSession.id}`, nextMode);
    }
  }, [permissionMode, provider, selectedSession?.id, getProviderPermissionModes, getProviderModeStorageKey]);

  const changePermissionMode = useCallback((nextMode: PermissionMode) => {
    const validModes = getProviderPermissionModes(provider);
    if (!validModes.includes(nextMode)) return;
    setPermissionMode(nextMode);
    localStorage.setItem(getProviderModeStorageKey(provider), nextMode);
    if (selectedSession?.id) {
      localStorage.setItem(`permissionMode-${selectedSession.id}`, nextMode);
    }
  }, [provider, selectedSession?.id, getProviderPermissionModes, getProviderModeStorageKey]);

  return {
    provider,
    setProvider,
    cursorModel,
    setCursorModel,
    claudeModel,
    setClaudeModel,
    codexModel,
    setCodexModel,
    geminiModel,
    setGeminiModel,
    openrouterModel,
    setOpenrouterModel,
    deepseekModel,
    setDeepseekModel,
    localModel,
    setLocalModel,
    nanoModel,
    setNanoModel,
    permissionMode,
    setPermissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    cyclePermissionMode,
    changePermissionMode,
  };
}
