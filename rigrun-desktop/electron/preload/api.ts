// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The three answers a secure-preference read can have.
 *
 * FINISH.md P3-163. This is declared HERE, in the IPC contract file, and
 * imported by the main-process implementation, so the shape crossing the
 * bridge has exactly one definition. It is a type, erased at compile time —
 * no main-process code is pulled into the preload bundle.
 *
 *  - `absent` : the preference has never been set.
 *  - `ok`     : it is set and this is its value.
 *  - `error`  : it IS set (or the key is not permitted) and could not be read.
 *
 * The third is the one that matters. Collapsing it into the first is how a
 * locked keychain came to look identical to a fresh install.
 */
/**
 * What the Go backend is doing, as the main process last observed it.
 *
 * FINISH.md P0-161. Declared here, in the IPC contract file, so the main
 * process (electron/main/backend-readiness.ts) and the renderer
 * (src/lib/backend-readiness.ts) read one definition -- both now re-export
 * this type rather than declaring their own.
 *
 * FINISH.md P0-2007: that sentence used to be FALSE. All three files declared
 * the shape independently, this one asserted it was the only one, and the
 * `offendingPort` field added by P3-279 reached two of the three. A comment
 * claiming a single definition is now checked against the tree by
 * electron/main/__tests__/p0-2007-backend-readiness-has-one-declaration.test.ts;
 * without that check it was a vacuous gate written in prose. The four states are not interchangeable and collapsing any two of
 * them is the defect this replaces:
 *
 *  - 'starting'    the server ANSWERED, with 503 and a named phase. It exists,
 *                  it is working, and it has said what it is working on.
 *  - 'ready'       the server answered 200: the API serves and the local-owner
 *                  credential exists, so an automatic sign-in can succeed.
 *  - 'unreachable' nothing has ever answered on that port.
 *  - 'gone'        it answered before and does not now.
 *
 * Before the server bound its port early, 'starting' and 'unreachable' were the
 * same failed fetch, and the app treated a server that was 47 seconds into a
 * 55-second startup exactly as it treated one that would never exist.
 */
export type BackendReadinessState = 'starting' | 'ready' | 'unreachable' | 'gone';

export type BackendReadiness = {
  state: BackendReadinessState;
  /** The state is the server's last statement, not its current one. */
  stale?: boolean;
  /** Milliseconds since the server last answered. Only set when stale. */
  staleForMs?: number;
  /** Machine-readable phase from the server, e.g. 'resolving-chat-backend'. */
  phase?: string;
  /** One sentence for a human, straight from the server. */
  detail?: string;
  /** Milliseconds the SERVER reports it has been starting. Its clock. */
  serverElapsedMs?: number;
  /** Milliseconds since the main process began watching. Ours. */
  watchedMs: number;
  /** The backend build, once it has said. */
  version?: string;
  /** The health URL being watched, so an error message can name it. */
  url: string;
  /**
   * The port VALUE a caller supplied that could not be used, when that is why
   * there is nothing to look at.
   *
   * FINISH.md P3-279, and P0-2007 is why it is HERE now. P3-279 added this
   * field to the main-process copy and to the renderer copy and NOT to this
   * one -- the copy whose own comment claimed to be the single definition. Two
   * of three carried it, so the claim in prose was false in exactly the way a
   * claim nothing checks always eventually is.
   *
   * `url` above is the address this watcher is POINTED at, and on the one path
   * where the backend never started that address is the DEFAULT -- 8787 --
   * because a failed port resolution leaves the default base URL in place. So
   * the screen said "nothing answered at http://localhost:8787/health" to a
   * user whose actual mistake was `RIGRUN_BACKEND_PORT=not-a-port`, and sent
   * them to investigate a port they had never mentioned.
   *
   * Present ONLY when a supplied value is the reason. Never derived from `url`,
   * because the whole defect was a value derived from the wrong place.
   */
  offendingPort?: string;
};

export type PreferenceReadOutcome =
  | { status: 'absent' }
  | { status: 'ok'; value: string }
  | { status: 'error'; reason: string };

/**
 * The four ways reading `<dataDir>/local-credential.json` can fail.
 *
 * FINISH.md P0-1760. Declared HERE, in the IPC contract file, and imported by
 * electron/main/local-credential.ts, for the same reason PreferenceReadOutcome
 * is: the shape crossing the bridge gets exactly one definition. A second copy
 * on the renderer side is how four reasons became one bit in the first place.
 *
 *  - `missing`    the server has not provisioned one. Waiting can fix it.
 *  - `unreadable` it is there and could not be read (permissions, a lock).
 *  - `malformed`  it is there and is not JSON. Waiting can NEVER fix it.
 *  - `incomplete` it parsed and carries no usable username/password pair.
 *
 * The last two are the ones that matter: they are the states in which every
 * retry is guaranteed to fail, and they are exactly the states go-server's
 * `localowner.Ensure` refuses to re-mint over.
 */
export type LocalCredentialFailure = 'missing' | 'unreadable' | 'malformed' | 'incomplete';

/**
 * Why the silent local-owner sign-in did not produce a session.
 *
 * FINISH.md P0-1760. A superset of LocalCredentialFailure, because reading the
 * credential is only the first half: the login itself can be REFUSED by the
 * server (`rejected`) or never answered at all (`timeout` / `unreachable`), and
 * those are three more states that used to render the sentence written for
 * `missing` -- "Trying again usually works once the server has finished
 * provisioning" -- which is false for every one of them.
 */
export type LocalSignInFailureReason =
  | LocalCredentialFailure
  /** The credential was read and the server would not accept it. */
  | 'rejected'
  /** The login request was abandoned after the budget ran out. Nothing was checked. */
  | 'timeout'
  /** Nothing answered on the backend's port. Nothing was checked. */
  | 'unreachable';

/**
 * Why an unlock attempt did not succeed.
 *
 * FINISH.md P3-1210 / [[P0-2007]]. Declared HERE, in the IPC contract file,
 * for the same reason `BackendReadiness` is: it used to be declared twice --
 * `electron/main/ipc/auth.ts` with six members and
 * `apps/desktop/src/hooks/useAuth.ts` with seven -- and nothing compared them.
 * That is precisely the shape that let `offendingPort` reach two of three
 * copies of the readiness type, and it had already happened here: the seventh
 * member exists on one side only.
 *
 * ONE UNION, TWO PRODUCERS, AND THE ASYMMETRY IS THE POINT rather than an
 * accident to be tidied away:
 *
 *   'incorrect-password'   the backend evaluated the password and said no
 *   'no-stored-session'    there is nothing to unlock
 *   'storage-unavailable'  the session store could not be read
 *   'timeout'              the request was abandoned; nothing was checked
 *   'unreachable'          nothing answered; nothing was checked
 *   'server-error'         the backend answered with a fault
 *   'service-unavailable'  produced ONLY by the renderer's own direct-HTTP
 *                          path (`useAuth.ts`), never by the IPC classifier in
 *                          electron/main/ipc/auth.ts. Listing it here is not a
 *                          claim that the main process can emit it; it is the
 *                          union a CONSUMER has to handle, and a consumer sees
 *                          both producers.
 *
 * `judged` remains the fact that matters (P0-162): whether anyone evaluated
 * the password at all. Only the first member means "you got it wrong".
 */
export type UnlockFailureReason =
  | 'incorrect-password'
  | 'no-stored-session'
  | 'storage-unavailable'
  | 'timeout'
  | 'unreachable'
  | 'server-error'
  | 'service-unavailable';

/**
 * What the main process can say about this machine's credential file WITHOUT
 * attempting a login. FINISH.md P0-1761.
 *
 * This exists because the screen a corrupt credential actually produces is the
 * one that says the SERVER is not running -- which is true, and useless. The
 * server cannot start: `localowner.Ensure` refuses to re-mint a file it cannot
 * parse, so `cmd/serve/main.go` log.Fatalf()s, the supervisor crash-loops and
 * gives up. Asking the file directly is the only way the renderer can tell that
 * wall apart from a missing binary or a taken port.
 */
export type LocalCredentialStatus =
  | { ok: true; path: string }
  | {
      ok: false;
      path: string;
      reason: LocalCredentialFailure;
      /** The full sentence, naming the path. Rendered verbatim. */
      message: string;
      /**
       * True only for the states where the file is definitively unusable and
       * re-issuing it is the cure -- `malformed` and `incomplete`. Never true
       * for `missing` (there is nothing to reissue) and never for `unreadable`
       * (the file may be perfectly good and merely locked, and quarantining a
       * VALID credential breaks a phone already paired with it).
       */
      reissuable: boolean;
    };

/** The outcome of pressing the reissue control. FINISH.md P0-1761. */
export type ReissueLocalCredentialResult =
  | { ok: true; quarantinedTo: string; backendRestarted: boolean }
  | { ok: false; error: string };

export interface RigrunElectronAPI {
  platform: NodeJS.Platform;

  auth: {
    login: (email: string, password: string) => Promise<{
      success: boolean;
      session?: { accessToken: string; refreshToken: string; userId: string; role: string; expiresAt: number; mfaRequired: boolean };
      error?: string;
    }>;
    /**
     * P0-1760: `reason` is the field this declaration used to be missing, and
     * its absence was the whole defect. The main-process handler has always
     * RETURNED a reason -- `auth:login-local` reads it off
     * `loadLocalCredential()` and `performLogin` adds its own -- and
     * `ipcRenderer.invoke` has always carried it across. Nothing declared it,
     * so `useAuth.loginLocal` collapsed the answer to a boolean and the screen
     * rendered the `missing` sentence for all of them. Same shape as `judged`
     * on verifyPassword below, and the same lesson: a caller that can only read
     * a sentence cannot tell "wait" from "this will never work".
     */
    loginLocal: () => Promise<{
      success: boolean;
      session?: { accessToken: string; refreshToken: string; userId: string; role: string; expiresAt: number; mfaRequired: boolean };
      reason?: LocalSignInFailureReason;
      error?: string;
    }>;
    /**
     * Ask the main process what this machine's credential file looks like right
     * now, without attempting a login. FINISH.md P0-1761.
     */
    localCredentialStatus: () => Promise<LocalCredentialStatus>;
    /**
     * Quarantine an unusable credential and restart the local server so it
     * issues a fresh one. FINISH.md P0-1761.
     *
     * Refuses unless the file is `malformed` or `incomplete`. RigRun does its
     * own setup; the alternative was a modal saying "The log has the reason."
     */
    reissueLocalCredential: () => Promise<ReissueLocalCredentialResult>;
    /**
     * The local server was restarted by THIS process, so every token signed by
     * the previous one is now unverifiable. FINISH.md P0-1762 / P0-1659.
     *
     * Carries no secret -- only a monotonic generation number, so the renderer
     * can tell a fresh restart from a replayed event. Returns an unsubscribe.
     */
    onBackendRestarted: (callback: (event: { generation: number; reason: string }) => void) => () => void;
    /**
     * P0-162: `judged` says whether the BACKEND evaluated the password, and it
     * is the field the lock screen needs. Without it a caller can only read a
     * sentence, and "the backend never answered" is indistinguishable from
     * "wrong password" -- which is how a slow backend came to sign users out.
     */
    verifyPassword: (password: string) => Promise<{
      success: boolean;
      judged?: boolean;
      reason?:
        | 'incorrect-password'
        | 'no-stored-session'
        | 'storage-unavailable'
        | 'timeout'
        | 'unreachable'
        | 'server-error';
      error?: string;
    }>;
    verifyBiometric: (challengeToken: string) => Promise<{ success: boolean; error?: string }>;
    refreshToken: () => Promise<{ success: boolean; accessToken?: string; refreshToken?: string; expiresAt?: number }>;
    getStoredTokens: () => Promise<{ accessToken: string; refreshToken: string; expiresAt: number } | null>;
  };

  credentials: {
    store: (key: string, value: string) => Promise<void>;
    retrieve: (key: string) => Promise<string | null>;
    delete: (key: string) => Promise<void>;
    has: (key: string) => Promise<boolean>;
  };

  // THE `window` NAMESPACE WAS HERE, AND IS DELETED — FINISH.md P0-208.
  //
  // Six declarations (`minimize`, `maximize`, `unmaximize`, `close`,
  // `isMaximized`, `setTitle`) whose handlers all worked and which no renderer
  // ever called; `onMaximizeChange` had already gone with P0-204. Deleted as
  // one change with the handlers and the preload block, because a type
  // declaration is the half that makes a dead surface look like an API. The
  // evidence is in electron/main/ipc/index.ts; the gate is
  // electron/main/__tests__/p0-208-window-bridge-is-deleted.test.ts.

  backend: {
    /**
     * What the Go server is doing right now (FINISH.md P0-161).
     *
     * Distinct from getHealth() and NOT a replacement for it. getHealth()
     * describes a server that is serving; this describes one that may not be
     * yet, which is a state the app previously could not represent at all — a
     * starting server and an absent one both produced a failed fetch.
     *
     * null means no watch has reported yet, which is not the same as
     * 'unreachable': nobody has looked.
     */
    getReadiness: () => Promise<BackendReadiness | null>;
    /** Subscribe to readiness changes. Returns an unsubscribe function. */
    onReadinessChange: (callback: (readiness: BackendReadiness) => void) => () => void;
    getHealth: () => Promise<{
      status: string;
      version: string;
      airGapped?: boolean;
      ollamaStatus: string;
      cloudStatus: string;
      cacheEnabled: boolean;
      /**
       * Whether the server says semantic memory PROCESSING is available.
       * Read verbatim from GET /health `memory_status`.
       *
       * FINISH.md P3-47/P3-22: this field was absent from both the main-process
       * sanitiser and this declaration, so `ok`, `unavailable` and
       * `not_configured` all reached the renderer as `unknown` and the sidebar
       * pill read green — the exact false "all systems connected" P3-22 was
       * written to eliminate. `unknown` is still a real answer (a backend
       * predating the field omits it) and must not be rendered as healthy.
       */
      memoryStatus: 'ok' | 'unavailable' | 'not_configured' | 'unknown';

      /**
       * FINISH.md P3-77. Everything below was emitted by GET /health and
       * dropped by the main-process allow-list, so it did not exist as far as
       * the packaged app was concerned -- and because this declaration named
       * exactly the five fields that survived, the loss was invisible to
       * TypeScript too. A type that only describes what already works cannot
       * report that something stopped working.
       *
       * All optional: a backend older than a given field omits it, and
       * `undefined` is the honest answer for "not measured". Do NOT default
       * these at the reading site -- 0 entries, a 0% hit rate and "not FIPS"
       * are real measurements, and rendering an unknown as one of them is the
       * P3-22 defect.
       */
      cacheEntries?: number;
      cacheHitRate?: number;
      /** SC-13. Whether the backend process runs in FIPS mode. */
      fipsMode?: boolean;
      fipsAvailable?: boolean;
      /**
       * Transcription subsystem. Absent means the server is not configured for
       * it -- a determinate no, not an unknown (P3-16). `status === 'enabled'`
       * is the one value that means it will transcribe.
       */
      whisper?: { status: string; model?: string; mode?: string; reason?: string };
      /**
       * P0-353. Whether the user's code ran inside a container or on their own
       * machine. Absent means the backend predates the field -- NOT that
       * execution was isolated.
       *
       * `isolated` is the single bit to branch on and it is carried, never
       * derived; undefined means the server did not say, which must not be
       * rendered as either answer. `hostExecution` keeps its EMPTY string as a
       * distinct third state: the policy could not be resolved, which is not
       * permission and not a refusal.
       *
       * The server measures availability once at start-up and does not
       * re-ping, so treat `isolated` as "true when this server booted" rather
       * than as a live fact.
       */
      sandbox?: {
        status: 'ok' | 'unavailable' | 'not_configured' | 'unknown';
        isolated?: boolean;
        hostExecution?: string;
        hostExecutionSource?: string;
        /**
         * Age of the availability reading. `isolated` is a claim about a
         * future execution taken at a known moment; past the server-side
         * horizon `status` is "unknown" and `isolated` is absent. Render
         * absent as "not known", never as "not isolated".
         */
        measuredAgeSeconds?: number;
        reason?: string;
      };
      /**
       * P3-82. Whether THIS backend process owns the rolling-memory alias
       * port. Absent means the backend predates the field; `bound: false` is a
       * positive claim that it does not, which is the case where a derived
       * alias URL that answers is answering from a DIFFERENT backend.
       */
      rollingAlias?: { port?: string; bound: boolean; reason?: string };
      // P0-174: which of four states the asynchronous chat-backend search is
      // in. Hand-typed from the same openapi.yaml list as the sanitiser, per
      // the note in ipc/backend.ts -- these two must move together.
      chatBackend?: {
        state: 'ready' | 'searching' | 'adopted' | 'none';
        elapsedMs?: number;
        baseUrl?: string;
        model?: string;
        /**
         * P0-185. The server's own sentence for a human, e.g. "no model server
         * answered; still checking every 30s". Present since P0-174 and dropped
         * by the sanitiser until P0-185; the renderer shows it verbatim beside
         * the sentence RigRun composes, so the user reads what the server
         * actually observed rather than a client-side guess about it.
         */
        detail?: string;
      };
    }>;
    // P3-307 deleted `getVersion`. It was the only bridge member RULE 8 found
    // where the field had NO PRODUCER EITHER: `minDesktopVersion` was declared
    // here, read by nobody, and never written by anything -- the
    // `backend:version` handler fetched /health (not /v1/version, which is
    // where min_desktop_version actually lives) and returned `{version}` alone.
    // So the contract advertised a compatibility floor the main process could
    // not produce and the renderer never asked for. The remaining half,
    // `version`, is already on `getHealth()` and is already rendered there by
    // features/sidebar/system-status-card.tsx. Restoring a version-floor check
    // means calling GET /v1/version, which this never did.
    /** Test an arbitrary backend URL from the main process (bypasses renderer CSP). */
    testConnection: (url: string, token?: string) => Promise<{ ok: boolean; message: string }>;
  };

  updates: {
    /**
     * [[P3-111]](4): this returned `Promise<void>` while the main-process
     * handler had always returned a verdict. The renderer therefore could not
     * read it even in principle, and guessed with a five-second timer instead.
     * `checked` is the could-not-check arm and is not the same as `!available`.
     */
    checkForUpdates: () => Promise<{
      checked: boolean;
      available: boolean;
      version?: string;
      reason?: string;
      error?: string;
    }>;
    downloadUpdate: () => Promise<void>;
    installUpdate: () => Promise<void>;
    onUpdateAvailable: (
      callback: (info: { version: string; releaseNotes?: string }) => void,
    ) => () => void;
    onUpdateDownloaded: (callback: () => void) => () => void;
    onDownloadProgress: (
      callback: (progress: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void,
    ) => () => void;
    onUpdateError: (callback: (error: string) => void) => () => void;
  };

  onDeepLink: (callback: (data: { path: string; params: Record<string, string> }) => void) => () => void;

  /**
   * OAuth PKCE flow (AUTH-C03, AUTH-M05).
   *
   * All sensitive values (code_verifier, state) are managed in the main process.
   * The renderer asks for a flow and gets nothing back but the fact that it
   * started; token exchange happens in the main process, so the code_verifier
   * never reaches this side.
   *
   * NOTHING CALLS THESE THREE METHODS, AND THAT IS NOW A DECISION RATHER THAN
   * A FINDING. FINISH.md P3-307 recorded it; P0-206 settled it.
   *
   * `startFlow`, `exchangeToken` and `cancelFlow` have no caller outside
   * electron/, and 41E proved in the packaged app that all three WORK. The
   * answer is not to delete them and not to invent a caller: OAuth is not a v1
   * feature, so the product does not OFFER it -- features/sidebar/
   * settings-connectors-tab.tsx now says "coming later" and its six built-ins
   * expose no control that could start a flow -- while the AUTH-C03 / AUTH-M05
   * remediation these channels carry stays exactly where it is. Deleting the
   * bridge would delete that remediation, and it is the remediation that caught
   * `authorizationUrl` handing the renderer the code_challenge and the state
   * nonce; deeplink.ts's `validateState` is the other half of the same flow and
   * IS reached today.
   *
   * The full record -- what is complete, what must be wired to enable it, and
   * in what order -- is the header of electron/main/ipc/oauth.ts. The
   * deliberate zero-caller state is asserted, in both directions, by
   * electron/main/__tests__/p0-206-oauth-is-deliberately-unreachable.test.ts:
   * remove a handler and it fails; start calling one without rewriting that
   * record and it fails too.
   *
   * (RULE 8 of the wiring gate could only ever see the ONE field of this bridge
   * that is both a return member and a name the renderer never utters. `state`
   * beside it was the identical defect and was invisible to that rule, because
   * hundreds of unrelated `state` identifiers exist. A zero-caller BRIDGE
   * METHOD is a rule that gate still does not have.)
   */
  oauth: {
    /**
     * Start a new OAuth authorization flow with PKCE.
     * Opens the authorization URL in the system default browser.
     *
     * P3-307: returns nothing. It used to resolve to
     * `{authorizationUrl, state}`, and the authorization URL carries the
     * `code_challenge` and the `state` nonce -- the two values AUTH-C03 and
     * AUTH-M05 exist to keep out of reach. The main process opens the browser
     * itself with shell.openExternal, so there was never anything for the
     * renderer to do with it, and no renderer code read it. A bridge that hands
     * back more than the caller needs is the same class of mistake as one that
     * hands back less; this one shipped for free because the type said it and
     * nobody checked whether anyone wanted it.
     */
    startFlow: (
      authorizationEndpoint: string,
      clientId: string,
      redirectUri: string,
      scope?: string,
    ) => Promise<void>;

    /**
     * Exchange an authorization code for tokens.
     * The code_verifier is included automatically by the main process.
     */
    exchangeToken: (
      tokenEndpoint: string,
      code: string,
      clientId: string,
      redirectUri: string,
    ) => Promise<{
      access_token?: string;
      refresh_token?: string;
      token_type?: string;
      expires_in?: number;
      scope?: string;
    }>;

    /**
     * Cancel the current OAuth flow and clear all stored PKCE/state values.
     */
    cancelFlow: () => Promise<void>;
  };

  theme: {
    get: () => Promise<'dark' | 'light' | 'system'>;
    set: (theme: 'dark' | 'light' | 'system') => Promise<void>;
    onSystemThemeChange: (callback: (isDark: boolean) => void) => () => void;
  };

  file: {
    /**
     * Save bytes to a user-chosen path via the native save dialog.
     *
     * P0-160. Three outcomes, never collapsed: `written` carries the real
     * path, `cancelled` means the user dismissed the dialog (not a success and
     * not an error), `failed` carries the reason. The renderer MUST branch on
     * `status` -- reporting success without one is the defect this replaced.
     */
    saveFile: (
      filename: string,
      data: Uint8Array,
    ) => Promise<
      | { status: 'written'; path: string }
      | { status: 'cancelled' }
      | { status: 'failed'; reason: string }
    >;
    /** Open a file's location in the system file explorer. */
    showInFolder: (filePath: string) => Promise<void>;
    /**
     * Where RigRun keeps this profile's data, and whether this run was pointed
     * somewhere other than the default (RIGRUN_DATA_DIR). FINISH.md P3-119.
     */
    getDataDir: () => Promise<{ path: string; redirected: boolean; envVar: string }>;
    /**
     * Open that directory in the system file browser. Takes no path: the main
     * process computes the only one it will open.
     */
    openDataDir: () => Promise<{ ok: boolean; error: string | null }>;
    /**
     * Open one of the packaged legal files (LICENSE.txt, NOTICE.txt, or
     * THIRD_PARTY_NOTICES.txt) from the install root. Closed name set only;
     * the renderer never sends a path.
     */
    openLegalDoc: (
      name: 'licence' | 'notice' | 'thirdParty',
    ) => Promise<{ ok: boolean; error: string | null }>;
    /**
     * Write a multi-file generated project to a user-chosen directory,
     * preserving its tree.
     *
     * P0-168. Three outcomes, never collapsed, matching `saveFile` above.
     * `written` carries the chosen root and the per-file results (including
     * refusals, which are reported and never silently dropped); `cancelled`
     * means the user dismissed the folder picker; `failed` carries the reason.
     *
     * The previous shape was `{ root: string | null; ... }`, where null meant
     * cancelled OR no window OR no files. It survived because nothing in the
     * renderer ever reached this channel — it was read from `window.electron`,
     * a bridge key this preload has never exposed.
     */
    saveProject: (
      defaultName: string,
      files: { path: string; content: string }[],
    ) => Promise<
      | {
          status: 'written';
          root: string;
          written: string[];
          rejected: { path: string; reason: string }[];
        }
      | { status: 'cancelled' }
      | { status: 'failed'; reason: string }
    >;
  };

  /**
   * STOR-F85: Secure preference storage via Electron safeStorage.
   * Used for sensitive preferences (model, tier, classification).
   */
  preferences: {
    /**
     * The stored value, or `null` when the preference has never been set.
     *
     * REJECTS when the preference IS set but could not be read (locked or
     * unavailable keychain, ciphertext that will not decrypt, a read before the
     * app was ready). FINISH.md P3-163: null used to mean both, so "unreadable"
     * arrived at every caller disguised as "unconfigured". Use `getOutcome` to
     * branch on which happened.
     */
    get: (key: string) => Promise<string | null>;
    /** The same read, reported as three explicit states instead of null-or-throw. */
    getOutcome: (key: string) => Promise<PreferenceReadOutcome>;
    set: (key: string, value: string) => Promise<void>;
    delete: (key: string) => Promise<void>;
    isAvailable: () => Promise<boolean>;
  };

  /**
   * STOR-F80: Storage encryption key provider.
   * Provides the AES-256 key for encrypting IndexedDB data at rest.
   */
  storageEncryption: {
    getKey: () => Promise<string>;
    isAvailable: () => Promise<boolean>;
  };

  /** Menu events (triggered by native menu items) */
  menu: {
    onToggleSidebar: (callback: () => void) => () => void;
    onCheckForUpdates: (callback: () => void) => () => void;
  };

  /** First-run setup wizard IPC */
  setup: {
    isFirstRun: () => Promise<boolean>;
    complete: () => Promise<boolean>;
    reset: () => Promise<boolean>;
    checkOllama: () => Promise<{ installed: boolean; path: string | null }>;
    /**
     * Is THE ENGINE up, and WHICH MACHINE is it on -- FINISH.md P0-213.
     *
     * This used to be a bare `{ running }` about `127.0.0.1:11434`, which on a
     * machine whose router adopted a remote model server was a health report
     * about a process nobody was talking to. `host` and `source` are what let a
     * screen say which machine is answering; `supervised` is whether this
     * desktop would start or stop it, which is false whenever it is elsewhere.
     */
    ollamaStatus: () => Promise<{
      running: boolean;
      url: string;
      host: string;
      source: 'router-adopted' | 'router-configured' | 'ollama-host-env' | 'assumed-local';
      onThisMachine: boolean;
      supervised: boolean;
    }>;
    startOllama: () => Promise<{ ready: boolean }>;
    listModels: () => Promise<{ models: Array<{ name: string; size: number }> }>;
    /**
     * Pull a model. P0-194: `reason` is Ollama's own words for a failure, so
     * the app can say what went wrong instead of one sentence for every cause;
     * `cancelled` separates "the user stopped it" from "it broke".
     */
    pullModel: (modelName: string) => Promise<{
      success: boolean;
      reason?: string;
      cancelled?: boolean;
    }>;
    // P3-307 deleted `systemInfo`. Zero renderer callers for the method, not
    // just for `backendReady` -- and all three of the values it aggregated are
    // already served by live bridge members the renderer does call:
    // `backend.getHealth()` carries `status` and `version`, `setup.ollamaStatus()`
    // carries the third. A second projection of one endpoint is how the two
    // drift, which is the defect electron/main/ipc/backend.ts's header
    // describes three times over (P3-22 -> P3-47 -> P3-77).
    /**
     * `cancelled` is set when the user stopped the download — P0-301. It is
     * NOT an error and the renderer must not render it as one.
     */
    installOllama: () => Promise<{ success: boolean; error?: string; cancelled?: boolean }>;
    /**
     * What an install would cost, before a byte of it moves — P0-301.
     *
     * `sizeBytes` is `null` when the server would not say how big the file is.
     * That is a third state, not a zero: the confirmation then names the
     * download without quoting a size rather than printing a number nobody
     * measured (P3-297).
     */
    /**
     * FINISH.md P3-2022, an out-of-scope finding of that row and the reason
     * it is fixed here: THIS UNION WAS ALREADY WRONG. `unreachable` has been
     * a fifth source since 51D -- `ipc/setup.ts` returns it, `onboarding.tsx`
     * declares it and renders a case for it -- and this declaration, the one
     * on the BRIDGE between them, never heard about it. Three hand-written
     * copies of one shape; the one in the middle was the stale one, and
     * nothing compares them.
     */
    installPlan: () => Promise<{
      source: 'bundled' | 'download' | 'blocked' | 'unreachable' | 'unsupported';
      sizeBytes: number | null;
      host: string | null;
      freeBytes: number | null;
      reason?: string;
  /**
   * WHO refused, for `unreachable`. FINISH.md P3-2022.
   *
   * `'proxy'` means this computer's network proxy did not answer, so the
   * request was never sent -- telling the user to check their connection
   * there names a party that is working and hides the one that is not.
   */
  refusedBy?: 'proxy' | 'network';
    }>;
    /** Abort the in-flight installer download. `cancelled: false` means there was none. */
    cancelInstall: () => Promise<{ cancelled: boolean }>;
    /**
     * Hardware facts from the backend's single detector (P0-134).
     *
     * `vramGB` is nullable and `vramKnown` says whether the number exists at
     * all. The old shape guaranteed a `vramGB: number`, so "could not detect"
     * arrived as 0 and every caller replaced the 0 with something plausible.
     */
    gpuInfo: () => Promise<{
      present: boolean;
      name: string | null;
      type: string;
      vramGB: number | null;
      vramKnown: boolean;
      vramSource: string | null;
      detectedAt: string | null;
      error: string | null;
    }>;
    /**
     * Where a pull lands and how much room is left there (P0-188).
     *
     * `confirmed: false` means the directory was not found — the path is the
     * NORMAL location, not a measured fact about this machine, and the caller
     * must say so. `freeBytes: null` means the volume could not be read; it is
     * not zero, because zero is a real and very different disk state.
     */
    modelStore: () => Promise<{
      path: string;
      confirmed: boolean;
      source: 'env' | 'home' | 'system' | 'remote';
      freeBytes: number | null;
      /**
       * P0-213. Present when the pull lands on ANOTHER machine's disk, which is
       * the case whenever the router adopted a remote model server. `path` is
       * then empty and `freeBytes` null, because neither is knowable from here
       * and a figure read off the wrong disk is worse than none.
       */
      engineHost?: string;
    }>;
    /** Abort the in-flight pull. `cancelled: false` means there was none. */
    cancelPull: () => Promise<{ cancelled: boolean }>;
    /**
     * Pull progress. `digest` names the LAYER the byte counts belong to and is
     * absent on the phases that carry none (manifest, verify). See P0-188 —
     * `completed`/`total` are per-layer and restart, so a consumer that treats
     * them as per-model reports 100% at the end of the first layer.
     */
    onPullProgress: (
      callback: (data: { status: string; completed: number; total: number; digest?: string }) => void,
    ) => () => void;
    /**
     * Installer progress — P0-301. `status` is one of `downloading`,
     * `installing`, `cancelled`, `error`; only `downloading` carries counts,
     * and `total` is `null` when the response declared no `Content-Length`.
     */
    onInstallStatus: (
      callback: (data: { status: string; received?: number; total?: number | null }) => void,
    ) => () => void;
  };
}

declare global {
  interface Window {
    rigrun: RigrunElectronAPI;
  }
}
