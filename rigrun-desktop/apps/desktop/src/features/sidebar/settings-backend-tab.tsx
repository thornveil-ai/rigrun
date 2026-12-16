// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { refreshBackendUrlCache, DEFAULT_BACKEND_URL } from '@/lib/api';
import { useTranslation } from '@/lib/use-translation';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import { FeatureTierTag } from '@/components/feature-tier-tag';
// FINISH.md P0-129. This file's own prefGet/prefSet/prefDelete were a
// line-for-line second copy of the wizard's, including the empty catch that
// wrote `backend_bearer_token` to plaintext localStorage whenever the OS
// secure store refused it. One policy about credentials, one implementation.
import {
  readPreference as prefGet,
  writePreference,
  deletePreference as prefDelete,
  isElectronAvailable,
  SecretStorageUnavailableError,
  SECRET_STORAGE_REFUSAL_REMEDY,
} from '@/lib/preference-store';

// ---------------------------------------------------------------------------
// Settings > Backend
//
// Post-onboarding panel for switching backend mode, URL, and bearer token
// without re-running setup. Also exposes the package-deal component toggles
// (Pyros Engine, RigRun Server, Ollama) and a "Reset Onboarding" action
// that clears the completion flag so the wizard appears on next launch —
// the primary recovery path for the "wizard never shows" case.
//
// All preferences round-trip through window.rigrun.preferences (encrypted
// safeStorage) with a localStorage fallback for dev-browser mode.
// ---------------------------------------------------------------------------

type BackendMode = 'local' | 'remote' | 'shared';
type RollingMemoryMode = 'auto' | 'custom' | 'off';
type TestStatus = 'idle' | 'testing' | 'success' | 'error';
type UpdateCheckState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'airGapped' }
  | { kind: 'upToDate' }
  | { kind: 'available'; version?: string }
  | { kind: 'couldNotCheck'; reason: string }
  | { kind: 'failed'; error: string }
  | { kind: 'unavailable' };

/**
 * FINISH.md P0-129 / P3-206.
 *
 * P3-35 fixed the cleartext-mirror shape in src/app/onboarding.tsx and left
 * the copy here untouched. P0-129 then found the failure half in BOTH copies:
 * an empty catch around `window.rigrun.preferences.set` falling through to
 * `localStorage.setItem`, so an unavailable keychain silently downgraded
 * `backend_bearer_token` to cleartext. Both copies are gone; `prefGet`,
 * `prefSet` and `prefDelete` are now names for the shared implementation in
 * @/lib/preference-store, which refuses to write a credential in the clear.
 *
 * `prefSet` keeps the void shape for the dozen non-secret call sites in
 * handleSave; a refused CREDENTIAL throws out of it and handleSave catches.
 */
async function prefSet(key: string, value: string): Promise<void> {
  await writePreference(key, value);
}

/**
 * Is this URL a loopback address? FINISH.md P3-316(3).
 *
 * Used to decide whether the stored `backend_url` describes the LOCAL backend.
 * The preference is shared by all three modes, so in remote/shared mode it
 * holds somebody else's server, and describing Local mode with that address
 * would be a worse lie than the hardcoded port it replaces.
 *
 * Returns false rather than throwing on an unparseable value: a malformed
 * preference means "we do not know where the local backend is", which is the
 * same answer as "this is not loopback" for the one decision this feeds.
 */
function isLoopbackUrl(raw: string): boolean {
  try {
    const { protocol, hostname } = new URL(raw);
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
  } catch {
    return false;
  }
}

/**
 * Does this address send the user's conversations over the network in the
 * clear? FINISH.md P3-1950.
 *
 * The residual [[P0-1680]] names and deliberately does not fix in the CSP.
 * `readBackendOriginsFromPrefs` calls `addOrigin(readPreferenceSafe('backend_url'))`,
 * which accepts any `http:` URL, and this tab saved it with NO validation at
 * all -- so Remote or Shared configured as `http://<lan-host>:8787` produced a
 * production `connect-src` permitting cleartext to ANOTHER MACHINE, a case the
 * Go server's loopback TLS posture ([[P0-5]]) explicitly does not cover.
 *
 * TIGHTENING THE CSP WOULD BE THE WRONG FIX and is not what this is. The policy
 * is DERIVED from the user's own configuration, so refusing there is a
 * console-only block and an app that silently will not talk to a backend its
 * own Settings accepted. The refusal belongs where it can say why, which is
 * here.
 *
 * A WARNING RATHER THAN A REFUSAL, and the reason matters: `http://` to a LAN
 * box is a legitimate thing to want on an air-gapped network, which this
 * product is built for. Refusing it outright would send the user to a config
 * file -- the homework this project does not hand out. So: say plainly what it
 * costs, and let them proceed.
 *
 * Loopback is NOT warned about. It is the same cleartext the local backend has
 * always used and never leaves the machine.
 */
export function isCleartextRemoteUrl(raw: string): boolean {
  if (!raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:') return false;
    return !isLoopbackUrl(raw.trim());
  } catch {
    // Unparseable is not the same as cleartext. Saying so here would be a
    // warning about the wrong thing.
    return false;
  }
}

export function SettingsBackendTab() {
  const { t } = useTranslation('settings');
  const [showExperimental] = useShowExperimentalFeatures();
  const [mode, setMode] = useState<BackendMode>('local');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [pyrosEnabled, setPyrosEnabled] = useState(true);
  const [serverEnabled, setServerEnabled] = useState(true);
  // FINISH.md P3-81 (2). `useState(true)` here, and `savedOllama !== 'false'`
  // below, put this panel in disagreement with the process that actually
  // starts the component: electron/main/index.ts reads the same preference as
  // `=== 'true'` and says why in its own comment — Ollama is an OPT-IN local
  // fallback, off unless asked for.
  //
  // On a fresh install the preference is unset, so the two answered
  // differently at exactly the moment a new user arrives: Ollama was not
  // started, this toggle showed it ENABLED so the user had no reason to touch
  // it, and the sidebar said "Local engine not running". The row's own label,
  // three hundred lines down, already reads "Disabled by default" — the copy
  // was right and the state was wrong.
  //
  // `component_server_enabled` and `component_pyros_enabled` use one predicate
  // on both sides and agree; Ollama was the odd one out, which is what makes
  // this drift rather than design.
  const [ollamaEnabled, setOllamaEnabled] = useState(false);
  // S12: Opt-in only — mirrors electron/main/updater.ts (`=== 'true'`).
  const [autoUpdateCheck, setAutoUpdateCheck] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckState>({ kind: 'idle' });
  // Rolling Memory — ENABLED BY DEFAULT for virtually-unlimited context.
  // 'auto' derives the URL from backend_url (port → 8096).
  const [rollingMemoryMode, setRollingMemoryMode] = useState<RollingMemoryMode>('auto');
  const [rollingMemoryUrl, setRollingMemoryUrl] = useState('');
  const [certPins, setCertPins] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [testStatus, setTestStatus] = useState<TestStatus>('idle');
  const [testMessage, setTestMessage] = useState('');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  /**
   * FINISH.md P0-129. Set when the OS secure store REFUSED the bearer token.
   * Non-empty means the credential was not saved anywhere -- not encrypted,
   * and deliberately not in cleartext either. Rendered next to the Save
   * button; a state that is set and never read is the P3-151 defect.
   */
  const [secretStoreError, setSecretStoreError] = useState('');
  // P3-1950. Shown after a save that stored a cleartext non-loopback address.
  const [cleartextWarning, setCleartextWarning] = useState(false);
  const [resetState, setResetState] = useState<'idle' | 'confirming' | 'done'>('idle');
  /**
   * The address the LOCAL backend is actually on. FINISH.md P3-316(3).
   *
   * This panel used to say `localhost:8787` in three places -- the Local
   * radio's description, the URL placeholder, and the default it writes when
   * you switch to Local -- as a literal. The port is not a constant.
   * electron/main/backend-port.ts moves the backend to 8800-8809 when 8787 is
   * taken (P5-24: "no SILENT degradation ... moving to another port without the
   * user being able to find out is not fine"), and electron/main/index.ts then
   * rewrites the `backend_url` preference to the port it actually got. So the
   * one screen in the app whose job is to tell you where the backend is was
   * asserting a port the app was not serving on -- the same hardcoded
   * assumption P0-189 removed from the Go server, surviving in copy.
   *
   * Seeded from that preference on mount. DEFAULT_BACKEND_URL is used only
   * until the preference has been read, and it is imported rather than retyped
   * so the renderer keeps ONE literal for this address.
   */
  const [localBackendUrl, setLocalBackendUrl] = useState(DEFAULT_BACKEND_URL);

  /**
   * `host:port` of the local backend, for prose. P3-316(3).
   *
   * Falls back to the whole URL if it will not parse — naming something the
   * user can act on beats naming nothing.
   */
  const localBackendOrigin = useMemo(() => {
    try {
      return new URL(localBackendUrl).host;
    } catch {
      return localBackendUrl;
    }
  }, [localBackendUrl]);

  // Load current values on mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [
        savedMode, savedUrl, savedToken,
        savedPyros, savedServer, savedOllama,
        savedRollingMode, savedRollingUrl, savedPins, savedAutoUpdates,
      ] = await Promise.all([
        prefGet('backend_mode'),
        prefGet('backend_url'),
        prefGet('backend_bearer_token'),
        prefGet('component_pyros_enabled'),
        prefGet('component_server_enabled'),
        prefGet('component_ollama_enabled'),
        prefGet('rolling_memory_mode'),
        prefGet('rolling_memory_url'),
        prefGet('cert_pins'),
        prefGet('updates_auto_check'),
      ]);
      if (cancelled) return;
      if (savedMode === 'local' || savedMode === 'remote' || savedMode === 'shared') {
        setMode(savedMode);
      }
      if (savedUrl) setUrl(savedUrl);
      // P3-316(3). `backend_url` is what electron/main/index.ts rewrites when
      // startBackend() had to move ports, so it is the only thing in the
      // renderer that knows where the local server really is. Adopted only when
      // it IS a loopback address: in remote/shared mode this preference holds
      // somebody's server and describing Local mode with it would be worse than
      // the literal it replaces.
      if (savedUrl && isLoopbackUrl(savedUrl)) setLocalBackendUrl(savedUrl);
      if (savedToken) setToken(savedToken);
      setPyrosEnabled(savedPyros !== 'false');
      setServerEnabled(savedServer !== 'false');
      // P3-81(2): `=== 'true'`, the same rule electron/main/index.ts applies.
      setOllamaEnabled(savedOllama === 'true');
      // S12: `=== 'true'`, matching electron/main/updater.ts (off by default).
      setAutoUpdateCheck(savedAutoUpdates === 'true');
      if (savedRollingMode === 'auto' || savedRollingMode === 'custom' || savedRollingMode === 'off') {
        setRollingMemoryMode(savedRollingMode);
      }
      if (savedRollingUrl) setRollingMemoryUrl(savedRollingUrl);
      if (savedPins) setCertPins(savedPins);
      // Open advanced section when user has customised anything there
      if (savedRollingMode === 'custom' || savedRollingMode === 'off' || savedRollingUrl || savedPins) {
        setAdvancedOpen(true);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Default URL per mode
  const defaultUrlForMode = useCallback((m: BackendMode): string => {
    if (m === 'local') return localBackendUrl;
    return ''; // remote/shared require user input
  }, [localBackendUrl]);

  const handleModeChange = useCallback((next: BackendMode) => {
    setMode(next);
    if (next === 'local') {
      setUrl(defaultUrlForMode('local'));
      setToken('');
    } else if (!url) {
      setUrl('');
    }
    setTestStatus('idle');
  }, [defaultUrlForMode, url]);

  const handleTest = useCallback(async () => {
    const target = (url || defaultUrlForMode(mode)).replace(/\/+$/, '');
    if (!target) {
      setTestStatus('error');
      setTestMessage('Enter a URL first');
      return;
    }
    setTestStatus('testing');
    setTestMessage('');
    try {
      // Route through Electron main process to bypass renderer CSP.
      // In browser dev mode (no Electron), fall back to direct fetch.
      if (isElectronAvailable()) {
        const result = await window.rigrun!.backend.testConnection(
          target,
          token.trim() || undefined,
        );
        setTestStatus(result.ok ? 'success' : 'error');
        setTestMessage(result.ok ? `OK — ${result.message}` : result.message);
      } else {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const headers: HeadersInit = {};
        if (token) headers.Authorization = `Bearer ${token.trim()}`;
        const resp = await fetch(`${target}/health`, { headers, signal: controller.signal });
        clearTimeout(timer);
        if (resp.ok) {
          const data = await resp.json().catch(() => ({}));
          setTestStatus('success');
          setTestMessage(
            data && typeof data === 'object' && 'version' in data
              ? `Connected (backend v${String((data as Record<string, unknown>).version)})`
              : 'Connected',
          );
        } else if (resp.status === 401) {
          setTestStatus('error');
          setTestMessage('Authentication failed — check bearer token');
        } else {
          setTestStatus('error');
          setTestMessage(`Backend responded ${resp.status}`);
        }
      }
    } catch (err) {
      setTestStatus('error');
      const msg = err instanceof Error ? err.message : 'Network error';
      setTestMessage(msg.includes('abort') ? 'Timed out after 5s' : msg);
    }
  }, [url, token, mode, defaultUrlForMode]);

  const handleSave = useCallback(async () => {
    setSaveState('saving');
    setSecretStoreError('');
    setCleartextWarning(isCleartextRemoteUrl(url));
    try {
    await prefSet('backend_mode', mode);
    const trimmedUrl = url.trim();
    if (trimmedUrl) {
      await prefSet('backend_url', trimmedUrl);
    } else {
      await prefDelete('backend_url');
    }
    if (mode === 'remote' && token.trim()) {
      await prefSet('backend_bearer_token', token.trim());
    } else if (mode !== 'remote') {
      await prefDelete('backend_bearer_token');
    }
    await prefSet('component_pyros_enabled', pyrosEnabled ? 'true' : 'false');
    await prefSet('component_server_enabled', serverEnabled ? 'true' : 'false');
    await prefSet('component_ollama_enabled', ollamaEnabled ? 'true' : 'false');
    await prefSet('updates_auto_check', autoUpdateCheck ? 'true' : 'false');
    // Rolling Memory — on by default ('auto'), can be overridden or off
    await prefSet('rolling_memory_mode', rollingMemoryMode);
    if (rollingMemoryMode === 'custom' && rollingMemoryUrl.trim()) {
      await prefSet('rolling_memory_url', rollingMemoryUrl.trim());
    } else if (rollingMemoryMode !== 'custom') {
      await prefDelete('rolling_memory_url');
    }
    // Cert pins (remote mode / Tailscale self-signed certs)
    if (certPins.trim()) {
      await prefSet('cert_pins', certPins.trim());
    } else {
      await prefDelete('cert_pins');
    }
    // Refresh the module-level backend URL cache so subsequent apiFetch
    // calls target the newly-saved URL without a reload.
    await refreshBackendUrlCache();
    setSaveState('saved');

    // Chromium stamps CSP at document load. The main process rebuilds
    // `currentCspPolicy` immediately, but chat streaming fetch() calls
    // from the renderer are still under the old policy. Reload so the
    // new connect-src allowlist takes effect for chat. (Test Connection
    // is unaffected — it routes through IPC in the main process.)
    setTimeout(() => {
      if (typeof window !== 'undefined') window.location.reload();
    }, 800);
    } catch (err) {
      // FINISH.md P0-129. The bearer token could not be sealed, so it was not
      // stored at all. Do NOT report "Saved ✓", and do NOT reload the window --
      // a reload here would wipe the field the user is looking at and leave
      // them believing the token round-tripped. The non-secret preferences
      // written above this point stand; only the credential did not.
      if (err instanceof SecretStorageUnavailableError) {
        setSecretStoreError(`${err.message}. ${SECRET_STORAGE_REFUSAL_REMEDY}`);
        setSaveState('idle');
        return;
      }
      throw err;
    }
  }, [mode, url, token, pyrosEnabled, serverEnabled, ollamaEnabled, autoUpdateCheck,
      rollingMemoryMode, rollingMemoryUrl, certPins]);

  /**
   * FINISH.md P3-35. "Reset onboarding" deleted `onboarding_completed` and
   * nothing else, so the backend URL, the pre-shared bearer token and the
   * OpenRouter key all survived. Re-running the wizard then started pre-filled
   * from the configuration the user had just asked to discard -- and any
   * plaintext copy an older build mirrored into localStorage sat there through
   * a reset whose whole purpose is to clear what onboarding set up.
   *
   * The list below is exactly what onboarding writes (`prefSet` call sites in
   * src/app/onboarding.tsx). The localStorage sweep covers profiles created
   * before prefSet stopped mirroring; on a current profile those keys are
   * already absent and removing them is a no-op.
   */
  const ONBOARDING_WRITTEN_KEYS = [
    'onboarding_completed',
    'backend_mode',
    'backend_url',
    'backend_bearer_token',
    'model_preference',
    'openrouter_api_key',
    'component_ollama_enabled',
  ] as const;

  const handleResetOnboarding = useCallback(async () => {
    if (resetState !== 'confirming') {
      setResetState('confirming');
      return;
    }
    for (const key of ONBOARDING_WRITTEN_KEYS) {
      await prefDelete(key);
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(`rigrun_${key}`);
      }
    }
    setResetState('done');
  }, [resetState]);

  const handleCheckForUpdates = useCallback(async () => {
    const sanitizeUpdateError = (raw: string): string =>
      (raw.split(/\r?\n/, 1)[0] ?? raw)
        .replace(/^(?:Error:\s*)+/i, '')
        .replace(/'?[A-Za-z]:\\[^\s'"]+'?/g, '<local path>')
        .replace(/'?\/(?:Users|home|var|tmp|opt|etc|private)\/[^\s'"]+'?/g, '<local path>')
        .trim();

    const checker = typeof window !== 'undefined' ? window.rigrun?.updates?.checkForUpdates : undefined;
    if (!checker) {
      setUpdateCheck({ kind: 'unavailable' });
      return;
    }
    setUpdateCheck({ kind: 'checking' });
    try {
      const res = await checker();
      if (res.checked) {
        if (res.available) {
          setUpdateCheck({ kind: 'available', version: res.version });
        } else {
          setUpdateCheck({ kind: 'upToDate' });
        }
        return;
      }
      const combinedReason = `${res.reason ?? ''} ${res.error ?? ''}`;
      if (res.reason && /air-gapped/i.test(res.reason)) {
        setUpdateCheck({ kind: 'airGapped' });
        return;
      }
      if (
        /\b(?:dev-)?app-update\.yml\b|\bERR_UPDATER_CHANNEL_FILE_NOT_FOUND\b|does not include an update feed/i.test(
          combinedReason,
        )
      ) {
        setUpdateCheck({ kind: 'couldNotCheck', reason: t('backend.updates.noUpdateFeed') });
        return;
      }
      if (/no published release is available yet/i.test(combinedReason)) {
        setUpdateCheck({ kind: 'couldNotCheck', reason: t('backend.updates.noPublishedRelease') });
        return;
      }
      const isOfflineUpdateError = (msg: string): boolean =>
        /could not reach the update server|\bnet::ERR_(?:NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION_REFUSED|CONNECTION_TIMED_OUT|CONNECTION_RESET|CONNECTION_ABORTED|ADDRESS_UNREACHABLE|TIMED_OUT|PROXY_CONNECTION_FAILED|FAILED)\b|\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|ECONNRESET)\b/i.test(
          msg,
        );
      if (isOfflineUpdateError(combinedReason)) {
        setUpdateCheck({ kind: 'couldNotCheck', reason: t('backend.updates.offline') });
        return;
      }
      if (res.reason) {
        setUpdateCheck({ kind: 'couldNotCheck', reason: sanitizeUpdateError(res.reason) });
        return;
      }
      if (res.error) {
        setUpdateCheck({ kind: 'failed', error: sanitizeUpdateError(res.error) });
        return;
      }
      setUpdateCheck({ kind: 'unavailable' });
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      if (/\b(?:dev-)?app-update\.yml\b|\bERR_UPDATER_CHANNEL_FILE_NOT_FOUND\b/i.test(raw)) {
        setUpdateCheck({ kind: 'couldNotCheck', reason: t('backend.updates.noUpdateFeed') });
        return;
      }
      if (
        /could not reach the update server|\bnet::ERR_(?:NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION_REFUSED|CONNECTION_TIMED_OUT|CONNECTION_RESET|CONNECTION_ABORTED|ADDRESS_UNREACHABLE|TIMED_OUT|PROXY_CONNECTION_FAILED|FAILED)\b|\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|ECONNRESET)\b/i.test(
          raw,
        )
      ) {
        setUpdateCheck({ kind: 'couldNotCheck', reason: t('backend.updates.offline') });
        return;
      }
      setUpdateCheck({
        kind: 'failed',
        error: sanitizeUpdateError(raw),
      });
    }
  }, [t]);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h3 className="mb-1 text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
          Backend Connection
        </h3>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
          Point the desktop app at a local, remote, or shared RigRun server. Changes take effect
          immediately — no restart needed for remote/shared. Switching to Local mode requires a restart
          so the bundled server can spawn.
        </p>
      </div>

      {/* Mode selection */}
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>Mode</legend>
        {(
          [
            // P3-316(3): the address, not a guess at it. `localBackendUrl` is
            // the port the backend actually got.
            ['local', 'Local', `Run the bundled Go backend on this machine (${localBackendOrigin}).`],
            ['remote', 'Remote', 'Connect to an operator-owned server (HTTPS + bearer token).'],
            ['shared', 'Shared', 'Connect to a RigRun server on your LAN (no token needed).'],
          ] as const
        ).filter(([value]) => showExperimental || value === 'local').map(([value, label, hint]) => (
          <label
            key={value}
            className="flex cursor-pointer items-start gap-3 rounded-lg p-3"
            style={{
              border: `1px solid ${mode === value ? 'var(--c-accent)' : 'var(--c-border)'}`,
              backgroundColor: mode === value ? 'color-mix(in srgb, var(--c-accent) 8%, transparent)' : 'transparent',
            }}
          >
            <input
              type="radio"
              name="backend-mode"
              value={value}
              checked={mode === value}
              onChange={() => handleModeChange(value)}
              className="mt-0.5"
            />
            <div className="flex flex-col">
              <span className="flex items-center gap-2 text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
                {label}
                {value !== 'local' && <FeatureTierTag featureId="remote-shared-modes" />}
              </span>
              <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>{hint}</span>
            </div>
          </label>
        ))}
      </fieldset>

      {/* URL + token */}
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>Backend URL</span>
          <input
            type="text"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder={mode === 'local' ? localBackendUrl : 'https://rigrun.example.com:4443'}
            className="rounded-md px-3 py-2 text-sm"
            style={{
              backgroundColor: 'var(--c-bg-surface)',
              border: '1px solid var(--c-border)',
              color: 'var(--c-text-primary)',
            }}
          />
        </label>

        {mode === 'remote' && (
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>Bearer Token</span>
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Pre-shared token from the server operator"
              autoComplete="off"
              className="rounded-md px-3 py-2 text-sm"
              style={{
                backgroundColor: 'var(--c-bg-surface)',
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
            />
          </label>
        )}

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleTest}
            disabled={testStatus === 'testing' || !url}
            className="rounded-md px-4 py-2 text-xs font-medium"
            style={{
              backgroundColor: 'transparent',
              border: '1px solid var(--c-border)',
              color: 'var(--c-text-primary)',
              opacity: testStatus === 'testing' || !url ? 0.5 : 1,
              cursor: testStatus === 'testing' || !url ? 'not-allowed' : 'pointer',
            }}
          >
            {testStatus === 'testing' ? 'Testing…' : 'Test Connection'}
          </button>

          {testStatus !== 'idle' && (
            <span
              className="text-xs"
              style={{
                color:
                  testStatus === 'success' ? 'var(--c-success, #22c55e)' :
                  testStatus === 'error' ? 'var(--c-danger, #ef4444)' :
                  'var(--c-text-secondary)',
              }}
              role="status"
              aria-live="polite"
            >
              {testStatus === 'success' ? 'OK — ' : testStatus === 'error' ? 'Failed — ' : ''}
              {testMessage}
            </span>
          )}
        </div>
      </div>

      {/* Component toggles (package deal) */}
      <div
        className="flex flex-col gap-3 rounded-lg p-4"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'color-mix(in srgb, var(--c-bg-surface) 50%, transparent)' }}
      >
        <div>
          <h3 className="mb-1 text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
            What starts with RigRun
          </h3>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
            Choose what RigRun starts when it opens. A change takes effect the next time you open the app,
            and only when RigRun runs on this PC.
          </p>
        </div>

        {(
          [
            ['server', 'RigRun Server', "RigRun's own service. Chat does not work without it.", serverEnabled, setServerEnabled],
            ['ollama', 'Ollama (runs your models)', 'The program that runs AI models on this PC. Setup turns this on.', ollamaEnabled, setOllamaEnabled],
          ] as const
        ).map(([key, label, hint, checked, setter]) => (
          <label key={key} className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={checked}
              onChange={(e) => setter(e.target.checked)}
              className="mt-0.5"
            />
            <div className="flex flex-col">
              <span className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>{label}</span>
              <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>{hint}</span>
            </div>
          </label>
        ))}
      </div>

      {/* Conversation Memory — always visible */}
      <div
        className="rounded-lg p-4"
        style={{
          border: `1px solid ${rollingMemoryMode !== 'off' ? 'var(--c-accent)' : 'var(--c-border)'}`,
          backgroundColor: rollingMemoryMode !== 'off'
            ? 'color-mix(in srgb, var(--c-accent) 6%, transparent)'
            : 'transparent',
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-col">
            <span className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
              Conversation Memory {rollingMemoryMode !== 'off' && <span style={{ color: 'var(--c-accent)' }}>— ON</span>}
            </span>
            <span className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
              Keeps a running summary of long chats so earlier parts are not lost as quickly.
              Very long chats can still lose detail. On by default.
            </span>
          </div>
          <label className="flex items-center gap-2 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            <input
              type="checkbox"
              aria-label="Conversation Memory"
              checked={rollingMemoryMode !== 'off'}
              onChange={(e) => setRollingMemoryMode(e.target.checked ? 'auto' : 'off')}
            />
            Enabled
          </label>
        </div>
      </div>

      {/* Advanced — collapsible */}
      <div className="flex flex-col gap-3">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="flex items-center gap-1 self-start text-xs font-medium"
          style={{ color: 'var(--c-text-secondary)' }}
          aria-expanded={advancedOpen}
        >
          <svg
            className="h-3 w-3 transition-transform"
            style={{ transform: advancedOpen ? 'rotate(90deg)' : 'rotate(0deg)' }}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
          Advanced
        </button>

        {advancedOpen && (
          <div
            className="flex flex-col gap-4 rounded-lg p-4"
            style={{ border: '1px solid var(--c-border)', backgroundColor: 'color-mix(in srgb, var(--c-bg-surface) 40%, transparent)' }}
          >
            {/* Rolling memory override */}
            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>Conversation Memory URL</span>
              <div className="flex flex-col gap-1">
                {(
                  [
                    ['auto', 'Auto-derive from backend URL (recommended)'],
                    ['custom', 'Use an explicit URL'],
                    ['off', 'Disable — chat routes to backend directly'],
                  ] as const
                ).filter(([value]) => showExperimental || value !== 'custom').map(([value, label]) => (
                  <label key={value} className="flex items-center gap-2 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                    <input
                      type="radio"
                      name="rolling-memory-mode"
                      value={value}
                      checked={rollingMemoryMode === value}
                      onChange={() => setRollingMemoryMode(value)}
                    />
                    {label}
                    {value === 'custom' && <FeatureTierTag featureId="custom-rolling-memory" />}
                  </label>
                ))}
              </div>
              {showExperimental && rollingMemoryMode === 'custom' && (
                <input
                  type="text"
                  value={rollingMemoryUrl}
                  onChange={(e) => setRollingMemoryUrl(e.target.value)}
                  /* P0-74: was a real host on the developer's own Tailnet, shipped
                     as example copy. RFC 5737 documentation address instead; it is
                     reserved for documentation and cannot route anywhere. */
                  placeholder="http://192.0.2.10:8096"
                  className="rounded-md px-3 py-2 text-sm"
                  style={{
                    backgroundColor: 'var(--c-bg-surface)',
                    border: '1px solid var(--c-border)',
                    color: 'var(--c-text-primary)',
                  }}
                />
              )}
            </div>

            {/* Cert pins */}
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>TLS Certificate Pins</span>
              <span className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
                Comma-separated <code>sha256/…</code> pins for the remote backend. Run
                {' '}<code>node scripts/extract-cert-pins.mjs &lt;url&gt;</code> to generate.
              </span>
              <textarea
                value={certPins}
                onChange={(e) => setCertPins(e.target.value)}
                placeholder="sha256/abcd…,sha256/ef01…"
                rows={2}
                className="rounded-md px-3 py-2 text-xs font-mono"
                style={{
                  backgroundColor: 'var(--c-bg-surface)',
                  border: '1px solid var(--c-border)',
                  color: 'var(--c-text-primary)',
                  resize: 'vertical',
                }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Updates — package-deal note */}
      <div
        className="flex flex-col gap-2 rounded-lg p-3 text-xs leading-relaxed"
        style={{
          border: '1px solid var(--c-border)',
          backgroundColor: 'color-mix(in srgb, var(--c-bg-surface) 30%, transparent)',
          color: 'var(--c-text-secondary)',
        }}
      >
        <div>
          <strong style={{ color: 'var(--c-text-primary)' }}>Updates</strong>.{' '}
          {t('backend.updates.defaultOffDescription')}
        </div>
        {showExperimental && (
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-2 text-xs" style={{ color: 'var(--c-text-primary)' }}>
              <input
                type="checkbox"
                checked={autoUpdateCheck}
                onChange={(e) => {
                  const next = e.target.checked;
                  setAutoUpdateCheck(next);
                  void prefSet('updates_auto_check', next ? 'true' : 'false');
                }}
              />
              Check for updates automatically
            </label>
            <FeatureTierTag featureId="automatic-updates" />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            type="button"
            onClick={handleCheckForUpdates}
            disabled={updateCheck.kind === 'checking'}
            className="rounded-md px-3 py-1.5 text-xs font-medium"
            style={{
              backgroundColor: 'transparent',
              border: '1px solid var(--c-border)',
              color: 'var(--c-text-primary)',
              opacity: updateCheck.kind === 'checking' ? 0.6 : 1,
              cursor: updateCheck.kind === 'checking' ? 'not-allowed' : 'pointer',
            }}
          >
            {updateCheck.kind === 'checking'
              ? t('backend.updates.checking')
              : t('backend.updates.checkNow')}
          </button>
          {updateCheck.kind !== 'idle' && updateCheck.kind !== 'checking' && (
            <span
              role="status"
              aria-live="polite"
              className="text-xs"
              style={{
                color:
                  updateCheck.kind === 'failed'
                    ? 'var(--c-danger, #ef4444)'
                    : updateCheck.kind === 'available'
                      ? 'var(--c-accent)'
                      : 'var(--c-text-secondary)',
              }}
            >
              {updateCheck.kind === 'airGapped' && t('backend.updates.airGapped')}
              {updateCheck.kind === 'upToDate' && t('backend.updates.upToDate')}
              {updateCheck.kind === 'available' &&
                (updateCheck.version
                  ? t('backend.updates.available', { version: updateCheck.version })
                  : t('backend.updates.availableGeneric'))}
              {updateCheck.kind === 'couldNotCheck' &&
                t('backend.updates.couldNotCheck', { reason: updateCheck.reason })}
              {updateCheck.kind === 'failed' &&
                t('backend.updates.failed', { error: updateCheck.error })}
              {updateCheck.kind === 'unavailable' && t('backend.updates.unavailable')}
            </span>
          )}
        </div>
      </div>

      {/* Save + reset */}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={handleSave}
          disabled={saveState === 'saving'}
          className="rounded-md px-4 py-2 text-xs font-semibold"
          style={{
            backgroundColor: 'var(--c-accent)',
            color: 'var(--c-bg-primary)',
            opacity: saveState === 'saving' ? 0.6 : 1,
          }}
        >
          {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Saved ✓' : 'Save changes'}
        </button>

        <button
          type="button"
          onClick={handleResetOnboarding}
          className="rounded-md px-4 py-2 text-xs font-medium"
          style={{
            backgroundColor: 'transparent',
            border: '1px solid var(--c-border)',
            color: resetState === 'confirming' ? 'var(--c-danger, #ef4444)' : 'var(--c-text-secondary)',
          }}
        >
          {resetState === 'confirming'
            ? 'Click again to confirm — wizard shows on next launch'
            : resetState === 'done'
            ? 'Done — restart the app'
            : 'Re-run onboarding wizard'}
        </button>
      </div>

      {/* P0-129. The refusal, said out loud. Its sentence comes from the error
          object and from SECRET_STORAGE_REFUSAL_REMEDY rather than from a
          literal here: this file is not on i18n-gate's I18N_CONVERTED list, so
          new hardcoded English in its JSX grows its baseline entry. When the
          tab is converted, the constant moves to t() with the rest of it. */}
      {cleartextWarning && (
        <p
          role="alert"
          data-testid="backend-cleartext-warning"
          className="mt-2 text-xs"
          style={{ color: 'var(--c-warning, #d9a05c)' }}
        >
          {t('backend.cleartextWarning')}
        </p>
      )}
      {secretStoreError && (
        <p role="alert" className="mt-3 text-xs" style={{ color: 'var(--c-danger)' }}>
          {secretStoreError}
        </p>
      )}
    </div>
  );
}
