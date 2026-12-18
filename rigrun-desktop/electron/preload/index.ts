// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('rigrun', {
  platform: process.platform,

  credentials: {
    store: (key: string, value: string) =>
      ipcRenderer.invoke('credentials:store', key, value),
    retrieve: (key: string) =>
      ipcRenderer.invoke('credentials:retrieve', key),
    delete: (key: string) =>
      ipcRenderer.invoke('credentials:delete', key),
    has: (key: string) =>
      ipcRenderer.invoke('credentials:has', key),
  },

  auth: {
    login: (email: string, password: string) =>
      ipcRenderer.invoke('auth:login', email, password),
    // Sign in as this machine's owner using the credential the server
    // provisions. Takes no arguments on purpose: the password stays in the
    // main process and never crosses into the renderer.
    loginLocal: () =>
      ipcRenderer.invoke('auth:login-local'),
    // P0-1761: what the credential file looks like, with no login attempted.
    // The renderer needs this because a credential the server cannot parse
    // kills the server, so the screen the user lands on is "the server is not
    // running" -- true, and no help at all.
    localCredentialStatus: () =>
      ipcRenderer.invoke('auth:local-credential-status'),
    reissueLocalCredential: () =>
      ipcRenderer.invoke('auth:reissue-local-credential'),
    // P0-1762: the supervisor restarted the server, so the session this window
    // is holding was signed with a key that no longer exists. No secret crosses
    // here -- just the fact and a generation number.
    onBackendRestarted: (callback: (event: { generation: number; reason: string }) => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: { generation: number; reason: string },
      ) => callback(payload);
      ipcRenderer.on('auth:backend-restarted', handler);
      return () => ipcRenderer.removeListener('auth:backend-restarted', handler);
    },
    verifyPassword: (password: string) =>
      ipcRenderer.invoke('auth:verify-password', password),
    verifyBiometric: (challengeToken: string) =>
      ipcRenderer.invoke('auth:verify-biometric', challengeToken),
    refreshToken: () =>
      ipcRenderer.invoke('auth:refresh'),
    getStoredTokens: () =>
      ipcRenderer.invoke('auth:get-stored-tokens'),
  },

  // THE ENTIRE `window` BRIDGE WAS HERE, AND IS DELETED — FINISH.md P0-208.
  //
  // `minimize`, `maximize`, `unmaximize`, `close`, `isMaximized` and `setTitle`
  // all worked (41E drove all six in the packaged app) and all had zero
  // renderer callers. `onMaximizeChange` had already gone with
  // `window:watchMaximize` in P0-204. The evidence for deleting rather than
  // wiring — no renderer names `rigrun.window`, no titlebar component exists,
  // no `-webkit-app-region` anywhere, and createMainWindow passes no `frame`
  // and no `titleBarStyle` — is recorded in electron/main/ipc/index.ts where
  // the handler registration used to be, and gated by
  // electron/main/__tests__/p0-208-window-bridge-is-deleted.test.ts.

  backend: {
    getHealth: () => ipcRenderer.invoke('backend:health'),
    // P0-161: what the Go server is doing right now — 'starting' with a named
    // phase, 'ready', 'unreachable' or 'gone'. The subscription is what lets the
    // app sign in the instant the server is ready instead of polling to a
    // deadline and giving up (which is what stranded users on a sign-in form).
    getReadiness: () => ipcRenderer.invoke('backend:readiness'),
    onReadinessChange: (callback: (readiness: unknown) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, readiness: unknown) =>
        callback(readiness);
      ipcRenderer.on('backend:readiness-changed', handler);
      return () => ipcRenderer.removeListener('backend:readiness-changed', handler);
    },
    testConnection: (url: string, token?: string) =>
      ipcRenderer.invoke('backend:testConnection', url, token),
    // F-43: Removed getBaseUrl - renderer should not know backend URL directly
  },

  updates: {
    checkForUpdates: () => ipcRenderer.invoke('updates:check'),
    downloadUpdate: () => ipcRenderer.invoke('updates:download'),
    installUpdate: () => ipcRenderer.invoke('updates:install'),
    onUpdateAvailable: (callback: (info: { version: string; releaseNotes?: string }) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, info: { version: string; releaseNotes?: string }) => callback(info);
      ipcRenderer.on('updates:available', handler);
      return () => ipcRenderer.removeListener('updates:available', handler);
    },
    onUpdateDownloaded: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('updates:downloaded', handler);
      return () => ipcRenderer.removeListener('updates:downloaded', handler);
    },
    onDownloadProgress: (callback: (progress: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, progress: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => callback(progress);
      ipcRenderer.on('updates:download-progress', handler);
      return () => ipcRenderer.removeListener('updates:download-progress', handler);
    },
    onUpdateError: (callback: (error: string) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, error: string) => callback(error);
      ipcRenderer.on('updates:error', handler);
      return () => ipcRenderer.removeListener('updates:error', handler);
    },
  },

  onDeepLink: (callback: (data: { path: string; params: Record<string, string> }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: { path: string; params: Record<string, string> }) =>
      callback(data);
    ipcRenderer.on('deeplink:navigate', handler);
    return () => ipcRenderer.removeListener('deeplink:navigate', handler);
  },

  oauth: {
    startFlow: (
      authorizationEndpoint: string,
      clientId: string,
      redirectUri: string,
      scope?: string,
    ) =>
      ipcRenderer.invoke(
        'oauth:start-flow',
        authorizationEndpoint,
        clientId,
        redirectUri,
        scope,
      ),
    exchangeToken: (
      tokenEndpoint: string,
      code: string,
      clientId: string,
      redirectUri: string,
    ) =>
      ipcRenderer.invoke(
        'oauth:exchange-token',
        tokenEndpoint,
        code,
        clientId,
        redirectUri,
      ),
    cancelFlow: () => ipcRenderer.invoke('oauth:cancel-flow'),
  },

  theme: {
    get: () => ipcRenderer.invoke('theme:get'),
    set: (theme: string) => ipcRenderer.invoke('theme:set', theme),
    onSystemThemeChange: (callback: (isDark: boolean) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, isDark: boolean) =>
        callback(isDark);
      ipcRenderer.on('theme:systemChanged', handler);
      return () => ipcRenderer.removeListener('theme:systemChanged', handler);
    },
  },

  file: {
    // P0-160: one channel for "save these bytes under this name". Replaced
    // `savePdf`, which no renderer ever called while every export format
    // silently wrote nothing through an <a download> the app:// shell drops.
    saveFile: (filename: string, data: Uint8Array) =>
      ipcRenderer.invoke('file:saveFile', filename, data),
    showInFolder: (filePath: string) =>
      ipcRenderer.invoke('file:showInFolder', filePath),
    saveProject: (defaultName: string, files: { path: string; content: string }[]) =>
      ipcRenderer.invoke('file:saveProject', defaultName, files),
    // P3-119: the Privacy tab answers "where is my data kept?" with the real
    // path, and opens it. Neither call takes an argument from the renderer.
    getDataDir: () => ipcRenderer.invoke('file:getDataDir'),
    openDataDir: () => ipcRenderer.invoke('file:openDataDir'),
    openLegalDoc: (name: 'licence' | 'notice' | 'thirdParty') =>
      ipcRenderer.invoke('file:openLegalDoc', name),
  },

  // STOR-F85: Secure preference storage via Electron safeStorage
  preferences: {
    get: (key: string) =>
      ipcRenderer.invoke('preferences:get', key),
    // FINISH.md P3-163. `get` answers null for ABSENT only and rejects when a
    // stored value cannot be read; this is the same read without the
    // exception, for callers that must branch on which of the three happened.
    getOutcome: (key: string) =>
      ipcRenderer.invoke('preferences:getOutcome', key),
    set: (key: string, value: string) =>
      ipcRenderer.invoke('preferences:set', key, value),
    delete: (key: string) =>
      ipcRenderer.invoke('preferences:delete', key),
    isAvailable: () =>
      ipcRenderer.invoke('preferences:isAvailable'),
  },

  // STOR-F80: Storage encryption key provider
  storageEncryption: {
    getKey: () =>
      ipcRenderer.invoke('storage-encryption:getKey'),
    isAvailable: () =>
      ipcRenderer.invoke('storage-encryption:isAvailable'),
  },

  // Menu events (triggered by native menu items)
  menu: {
    onToggleSidebar: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on('menu:toggleSidebar', handler);
      return () => ipcRenderer.removeListener('menu:toggleSidebar', handler);
    },
    /**
     * "Check for Updates..." — FINISH.md P0-1011.
     *
     * TWO ORIGINS, ONE INTENT. The caption exists on the application menu
     * (`menu.ts`) and on the tray menu (`tray.ts`), and main names the origin
     * in the channel so a log can tell them apart. The renderer does not care
     * which one the user clicked, and it reaches update checking through this
     * one API — so this API has to carry BOTH channels or the second control
     * is dead.
     *
     * It was dead. `tray.ts:59` sent `updates:check-from-tray` and nothing in
     * this file listened for it: two controls, one label, one working,
     * silently, with every IPC rule green. `p0-204-no-orphaned-ipc-channels`
     * asserts three of the four edges of the IPC square and not this one;
     * `p0-1011-every-channel-main-sends-is-heard` asserts the fourth.
     */
    onCheckForUpdates: (callback: () => void) => {
      const handler = () => callback();
      // Both channels written as LITERALS, deliberately. Every IPC gate in this
      // repository resolves channel names by scanning source for a string
      // literal; a loop over an array of names is invisible to all of them, so
      // hiding these behind a variable would trade a dead control for a blind
      // gate — the same exchange, one layer up.
      ipcRenderer.on('updates:check-from-menu', handler);
      ipcRenderer.on('updates:check-from-tray', handler);
      return () => {
        ipcRenderer.removeListener('updates:check-from-menu', handler);
        ipcRenderer.removeListener('updates:check-from-tray', handler);
      };
    },
  },

  // First-run setup wizard
  setup: {
    isFirstRun: () => ipcRenderer.invoke('setup:is-first-run'),
    complete: () => ipcRenderer.invoke('setup:complete'),
    reset: () => ipcRenderer.invoke('setup:reset'),
    checkOllama: () => ipcRenderer.invoke('setup:check-ollama'),
    ollamaStatus: () => ipcRenderer.invoke('setup:ollama-status'),
    startOllama: () => ipcRenderer.invoke('setup:start-ollama'),
    listModels: () => ipcRenderer.invoke('setup:list-models'),
    pullModel: (modelName: string) => ipcRenderer.invoke('setup:pull-model', modelName),
    installOllama: () => ipcRenderer.invoke('setup:install-ollama'),
    // P0-301: the two controls that make a 1.57 GB engine download honest —
    // what it costs, asked before it starts, and a way to stop it once it has.
    installPlan: () => ipcRenderer.invoke('setup:install-plan'),
    cancelInstall: () => ipcRenderer.invoke('setup:cancel-install'),
    gpuInfo: () => ipcRenderer.invoke('setup:gpu-info'),
    // P0-188: the two facts the download confirmation needs and the one
    // control that stops a pull once it has started.
    modelStore: () => ipcRenderer.invoke('setup:model-store'),
    cancelPull: () => ipcRenderer.invoke('setup:cancel-pull'),
    onPullProgress: (
      callback: (data: { status: string; completed: number; total: number; digest?: string }) => void,
    ) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        data: { status: string; completed: number; total: number; digest?: string },
      ) => callback(data);
      ipcRenderer.on('setup:pull-progress', handler);
      return () => ipcRenderer.removeListener('setup:pull-progress', handler);
    },
    /**
     * P0-301. `received`/`total` are optional because the `installing`,
     * `error` and `cancelled` frames carry neither, and `total` is `null`
     * whenever the server sent no `Content-Length` — a chunked transfer has no
     * denominator and the renderer must not manufacture one.
     */
    onInstallStatus: (
      callback: (data: { status: string; received?: number; total?: number | null }) => void,
    ) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        data: { status: string; received?: number; total?: number | null },
      ) => callback(data);
      ipcRenderer.on('setup:install-status', handler);
      return () => ipcRenderer.removeListener('setup:install-status', handler);
    },
  },
});
