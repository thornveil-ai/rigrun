// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { Message } from '@rigrun/chat-engine';
import { ChatLayout } from '@/features/chat/components/chat-layout';
import { DRAFT_BUILD_ID } from '@/features/chat/components/content-panel-build';
import { useBuildRunStore } from '@/stores/buildRunStore';
import { Sidebar } from '@/features/sidebar/sidebar';
import { LoginForm } from '@/components/auth/LoginForm';
import { ForgotPasswordForm } from '@/components/auth/ForgotPasswordForm';
import { ResetPasswordForm } from '@/components/auth/ResetPasswordForm';
import { LockScreen } from '@/components/auth/LockScreen';
import {
  resolveLockedIdentity,
  UNKNOWN_LOCKED_IDENTITY,
  type CredentialReader,
} from '@/lib/locked-identity';
import { useAuth } from '@/hooks/useAuth';
import { applyChatWidth, storedChatWidth } from '@/lib/chat-width';
import { applyChatFont, storedChatFont } from '@/lib/chat-font';
import {
  useInactivity,
  armedAutoLockDelayMs,
  readAutoLockSetting,
  AUTO_LOCK_NEVER_MS,
} from '@/hooks/useInactivity';
import { useConversationStore } from '@/stores';
import {
  SendMessageProvider,
  useSendMessageContext,
  buildProvisionalTitle,
  markProvisionalTitle,
} from '@/hooks/SendMessageContext';
import { ContentPanel } from '@/features/chat/components/content-panel';
import { useContentPanelStore } from '@/stores/contentPanelStore';
import { Onboarding } from '@/app/onboarding';
import { ErrorBoundary } from '@/components/error-boundary';
import { ToastContainer } from '@/components/Toast';
import { useToastStore } from '@/stores/toastStore';
import { getBackendUrl, getBearerToken } from '@/lib/api';
import { conversationIdFromPath, isHomePath } from '@/lib/url-utils';
import { DEMO_MODE } from '@/lib/demo-mode';
import type { SendMetadata } from '@/features/chat/types';
import { routingOverrideMessage } from '@/lib/routing-reasons';
import { UpdateNotification } from '@/features/settings/update-notification';
import { useShareDialogStore } from '@/features/sidebar/shareDialogStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import { ProjectDashboard } from '@/features/projects/project-dashboard';
import { ArtifactsGallery, openArtifactInChat } from '@/features/artifacts/artifacts-gallery';
import { useTranslation } from '@/lib/use-translation';
import { markSetupIncomplete } from '@/app/setup-status';
import { DevAuthBypassBanner, isDevBrowserBypass } from '@/app/dev-auth-bypass-banner';
// FINISH.md P3-39. Its own module rather than a named export from this file:
// Next's App Router types forbid arbitrary named exports from app/page.tsx
// (its generated OmitWithTag type must resolve to an empty index signature),
// so a component living here could not be imported by its test at all.
import { SetupIncompleteBanner } from '@/app/setup-incomplete-banner';
import { BackendStartingScreen } from '@/app/backend-starting-screen';
import { LocalOwnerGateScreen, type LocalOwnerGateReason } from '@/app/local-owner-gate-screen';
// FINISH.md P0-1760 / P0-1761. Type-only, from the IPC contract file, for the
// reason stated there: the reason names get ONE definition. `src/types/global.d.ts`
// already imports from the same module, so this is the established direction.
import type {
  LocalCredentialStatus,
  LocalSignInFailureReason,
} from '../../electron/preload/api';
import { useBackendReadiness, hasBackendReadinessBridge } from '@/lib/backend-readiness';
import {
  resolveInstallMode,
  UNRESOLVED_INSTALL_MODE,
  type InstallModeFacts,
} from '@/lib/install-mode';
// FINISH.md P0-1200. The durable half of "Sign out means something". Its own
// module, beside the bridge call it makes and with its own test, for the same
// reason `@/lib/locked-identity` is: a rule about what a user chose is not a
// rule you can keep in a render path. It crosses exactly where
// `-> @/hooks/useAuth` above already does, to the same tree, for the same
// session — and useAuth is the module that WRITES what this one reads.
import {
  readDeliberateSignOut,
  type DeliberateSignOut,
} from '@/lib/local-owner-signout';

// ---------------------------------------------------------------------------
// Wave 3E: Offline banner — shows when navigator.onLine is false
// ---------------------------------------------------------------------------
function OfflineBanner() {
  const [isOffline, setIsOffline] = useState(
    typeof navigator !== 'undefined' ? !navigator.onLine : false,
  );

  useEffect(() => {
    const goOffline = () => setIsOffline(true);
    const goOnline = () => setIsOffline(false);
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);
    return () => {
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
    };
  }, []);

  if (!isOffline) return null;

  return (
    <div
      className="flex items-center justify-center gap-2 py-1 text-xs font-medium shrink-0"
      style={{
        backgroundColor: 'var(--c-warning)',
        color: 'var(--c-bg-primary)',
      }}
      role="alert"
    >
      <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M18.364 5.636a9 9 0 010 12.728M5.636 18.364a9 9 0 010-12.728M12 12h.01M8.464 8.464a5 5 0 000 7.072M15.536 8.464a5 5 0 010 7.072" />
      </svg>
      You are offline — cloud models and research unavailable
    </div>
  );
}

/**
 * What the backend has actually told us about authentication.
 *
 * FINISH.md P0-71. This used to be a single boolean whose failure value was
 * `false` -- "authentication is not required" -- reached by the SAME path as
 * every unknown. A 401 is not `ok`, so a server that requires auth and said so
 * landed on the cheerful default; `skipAuth` then made the LoginForm branch
 * unreachable, and a remote operator-run server -- the deployment this app's
 * own wizard recommends -- rendered a dead shell with no way to sign in short
 * of editing localStorage.
 *
 * Three outcomes, and they are not interchangeable:
 *
 *  - 'refused'   The backend answered 401/403.
 *
 *                FINISH.md P3-1961 CORRECTS THIS COMMENT. It used to read
 *                that `/v1/desktop/config` is NOT in the server's
 *                `publicPaths`, so a refusal was the answer. The Go source
 *                says the opposite: auth_middleware.go lists
 *                `"/v1/desktop/config": true`, moved there by P3-163 so a
 *                capability probe can be made before you have a credential.
 *                Measured against the shipped binary with auth ON: no token
 *                -> 200, bad token -> 200, control /api/v1/conversations with
 *                no token -> 401.
 *
 *                So against THIS server the branch is unreachable, and the
 *                probe rests entirely on `auth_enabled` in the 200 body. It
 *                still answers correctly, because a missing field defaults to
 *                required -- but it was answering correctly for a reason the
 *                code denied, which is how the next reader changes the wrong
 *                thing. The branch is KEPT: an intermediary (a reverse proxy,
 *                an SSO gateway) can refuse before the server is reached, and
 *                treating that as `unreachable` would be the P0-71 defect
 *                again in the other direction.
 *  - 'declared'  The backend answered 200 and told us `auth_enabled`.
 *  - unreachable Nothing answered. That is UNKNOWN, and the one thing it must
 *                not be rendered as is either of the two above.
 */
type AuthProbe =
  | { status: 'probing' }
  | { status: 'required'; because: 'refused' | 'declared' }
  | { status: 'not-required' }
  | { status: 'unreachable'; url: string };

/**
 * One question to the backend: is authentication on?
 *
 * MODULE SCOPE, not a closure inside the probe effect where it used to live.
 * P0-175's "Check again" button needs to ask exactly this question, once, on
 * demand — and a button that ran a second, separately written probe would be
 * two implementations of the same request, free to disagree about what a 403
 * or an unreadable 200 means. Pulled out rather than copied.
 *
 * `null` is "still unknown": a transport failure, or an answer that is not a
 * statement about authentication. Callers retry or report; nobody may read it
 * as either a refusal or a permission.
 */
async function probeAuthConfigOnce(url: string): Promise<AuthProbe | null> {
  // The probe carries a token when one exists. With a token it can read
  // `auth_enabled` off a 200; without one the 401 is just as informative.
  const headers: Record<string, string> = {};
  try {
    const token = await getBearerToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
  } catch { /* no token available - the 401 branch below still answers */ }

  let resp: Response;
  try {
    resp = await fetch(`${url}/v1/desktop/config`, {
      headers,
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    return null; // transport failure - genuinely unknown, retry
  }

  if (resp.status === 401 || resp.status === 403) {
    return { status: 'required', because: 'refused' };
  }
  if (resp.ok) {
    try {
      const config = await resp.json();
      return config?.auth_enabled === false
        ? { status: 'not-required' }
        : { status: 'required', because: 'declared' };
    } catch {
      // 200 with a body we cannot read is not a statement about auth.
      return null;
    }
  }
  return null; // 5xx and friends - the server is up but not answering yet
}

/**
 * How long the window keeps trying to re-establish the session a backend
 * restart destroyed. FINISH.md P0-2520.
 *
 * NOT A GUESS, and deliberately the same number as `BIND_DEADLINE_MS` in
 * electron/main/backend-readiness.ts, which cannot be imported here (main
 * process). That number is 15.4 seconds -- measured on this workstation between
 * spawn and the server's first line of stdout, with Defender reading a 26 MB
 * unsigned executable from a new path -- multiplied by four for a slower disk
 * and a more aggressive scanner. The supervisor itself waits 2 seconds before
 * respawning, so anything short of that measured cold-start budget gives up on
 * exactly the machine this matters most on.
 */
const RESTART_REESTABLISH_BUDGET_MS = 60_000;

/**
 * How often to ask again while the replacement is coming up. One second: the
 * attempt is a loopback POST that fails on connect in microseconds while
 * nothing is listening, and a second is below the threshold at which a person
 * typing a message would notice the gap.
 */
const RESTART_REESTABLISH_INTERVAL_MS = 1_000;

// ---------------------------------------------------------------------------
// Home
//
// Root page component. Gates on onboarding, then auth state:
//   - onboarding not completed -> Onboarding flow
//   - unauthenticated / authenticating / mfa_required -> LoginForm
//   - locked -> LockScreen
//   - authenticated -> Sidebar + ChatLayout
// ---------------------------------------------------------------------------

export default function Home() {
  const { t } = useTranslation('common');

  // What the local server is doing, pushed from the main process (P0-161).
  // Null outside Electron, and null before the first observation — neither of
  // which is a claim that a server is absent.
  const backendReadiness = useBackendReadiness();
  // Whether a backend is being watched at all. Constant for the life of the
  // window, unlike the state above, which is null until the first push lands.
  const watchingBackend = hasBackendReadinessBridge();
  const { state, session, error, login, loginLocal, logout, submitMFA, unlock, biometricUnlock, lock } =
    useAuth();

  // Sign in as the owner of this machine, without asking.
  //
  // The server provisions a credential on first run and the main process uses
  // it to log in, so a local install never sees a sign-in form for a server on
  // its own computer. That friction is exactly why authentication shipped
  // switched off, and why an unauthenticated caller could read real chat
  // history.
  //
  // Attempted once. A failure here means there is no local credential -- a
  // server started with -no-auth, or a remote one -- which is an ordinary
  // state, so the ordinary sign-in form is what the user gets. Retrying would
  // spin against a server that will never have one.
  // Apply the saved chat width before anything renders wide.
  //
  // Done here rather than in the settings dialog because a preference that only
  // takes effect once you open settings is not a preference -- which is exactly
  // how the theme preference in this app behaves today.
  //
  // P3-115: the chat FONT had the same defect one layer down — the selector
  // applied it on click and nothing restored it at launch, so a restart put the
  // page back on the default face while the settings card still showed the
  // chosen one ringed in accent. Both preferences are applied here now.
  useEffect(() => {
    applyChatWidth(storedChatWidth());
    applyChatFont(storedChatFont());
  }, []);

  // Auto-lock: enforce the Privacy → Auto-lock timeout.
  //
  // P0-97. This block used to parse the stored value itself — `raw === 'never'`
  // and `parseInt(raw, 10)` — against a key the Privacy tab wrote through
  // JSON.stringify. It therefore read '"5"', got NaN, and disabled auto-lock on
  // every install where the user had ever touched the control. The encoding now
  // lives in exactly one module with the timer, and both ends call it.
  //
  // Only armed while a session exists, so it never soft-locks a no-auth user.
  // Takes effect on app load.
  //
  // P0-162: `armedAutoLockDelayMs`, not `autoLockDelayMs(...value)`. The
  // difference is the `unset` case -- a five-minute lock nobody opted into,
  // behind a password the user has never seen. The reasoning is in
  // useInactivity.ts next to the function.
  //
  // P0-171: AND NOT ARMED AT ALL FOR A SESSION WHOSE PASSWORD NOBODY KNOWS.
  //
  // `unlock` verifies by re-running `/v1/auth/login` with the STORED USERNAME
  // and whatever was typed (electron/main/ipc/auth.ts). For a session the app
  // established for itself, that username is `local-owner` and that password is
  // the 47-character random string in local-credential.json. So on a local
  // install the lock screen has no input that can ever succeed, and its only
  // other exit — Sign out — used to land on the same credential form. Both ways
  // out were closed.
  //
  // And it was never a security boundary to begin with: the auth machine is
  // constructed 'unauthenticated' on every module load, so reloading the window
  // clears the locked state and the automatic local-owner sign-in puts the user
  // straight back into the app with no password at all. A lock that a reload
  // opens protects nobody; it only traps the person who does not know that.
  //
  // So it is not armed here, rather than being made escapable on the lock
  // screen itself — an "unlock as owner" button WOULD be a bypass, and for a
  // password-backed session it would be a real one. This changes nothing for
  // the deployments where the lock works: an operator's install signs in with a
  // password its user chose and keeps its timeout exactly as configured.
  //
  // Owed follow-up, not silently swallowed: Settings → Privacy → Auto-lock
  // still offers the control on a local install, where it now has no effect.
  // That surface is settings-privacy-tab.tsx and belongs to another lane this
  // wave; it needs to say why the control is unavailable here.
  const [sessionIsLocalOwner, setSessionIsLocalOwner] = useState(false);
  const autoLockMs = useMemo(() => armedAutoLockDelayMs(readAutoLockSetting()), []);
  useInactivity(session && !sessionIsLocalOwner ? autoLockMs : AUTO_LOCK_NEVER_MS, lock);

  // ---------------------------------------------------------------------------
  // Password reset flow state
  // ---------------------------------------------------------------------------
  const [authView, setAuthView] = useState<'login' | 'forgot-password' | 'reset-password'>('login');
  const [resetToken, setResetToken] = useState<string | null>(null);

  // Check for reset token in URL on mount (e.g. ?reset_token=abc123)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const token = params.get('reset_token');
    if (token) {
      setResetToken(token);
      setAuthView('reset-password');
      // Clean up URL
      const url = new URL(window.location.href);
      url.searchParams.delete('reset_token');
      window.history.replaceState({}, '', url.toString());
    }
  }, []);

  // ---------------------------------------------------------------------------
  // Lock screen state: capture userName/email from session and persist
  // the time the session was locked so the "locked X ago" timer is accurate.
  // ---------------------------------------------------------------------------
  const [lockedSince, setLockedSince] = useState<Date>(new Date());
  const [lockedUserName, setLockedUserName] = useState('User');
  const [lockedUserEmail, setLockedUserEmail] = useState('');
  const prevStateRef = useRef(state);

  //
  // P0-162: who the lock screen says you are.
  //
  // This used to be `session?.userId`, which is the server's UUID. The packaged
  // app therefore greeted its owner with `7deefca9-...` as a name and the
  // single character `7` as an avatar -- the first letter of a primary key.
  //
  // The username IS known: the main process stores it under the allowlisted
  // 'username' credential key on every successful sign-in, including the silent
  // local-owner one. It is read here through the existing bridge rather than
  // derived from the UUID, because there is no derivation -- a UUID does not
  // contain a name, and the old code was not shortening one, it was displaying
  // an identifier in a slot labelled for a person.
  //
  // NO FALLBACK TO THE UUID. If the username cannot be read, the screen says
  // the generic 'User' rather than showing a database key: a name it does not
  // have is better rendered as a placeholder than as a confident wrong answer.
  useEffect(() => {
    if (state === 'session_locked' && prevStateRef.current !== 'session_locked') {
      setLockedSince(new Date());
      setLockedUserName(UNKNOWN_LOCKED_IDENTITY.name);
      setLockedUserEmail(UNKNOWN_LOCKED_IDENTITY.email);

      let cancelled = false;
      const bridge = (window as unknown as {
        rigrun?: { credentials?: CredentialReader };
      }).rigrun;
      void resolveLockedIdentity(bridge?.credentials).then((identity) => {
        if (cancelled) return;
        setLockedUserName(identity.name);
        setLockedUserEmail(identity.email);
      });
      prevStateRef.current = state;
      return () => {
        cancelled = true;
      };
    }
    prevStateRef.current = state;
  }, [state, session]);

  // ---------------------------------------------------------------------------
  // Auth token wiring lives in `src/app/api-init.tsx` -- FINISH.md P3-37
  // ---------------------------------------------------------------------------
  // A near-identical copy of setTokenAccessor / setOnUnauthorized /
  // setTokenRefresh used to sit here, writing the same three module-level
  // globals ApiInit writes. Which one won was decided by effect ordering
  // between a layout sibling and its child, and ApiInit's copy read a session
  // from a state machine that never logged in -- so the arrangement was one
  // render-order change away from installing `() => null` as the app's token
  // accessor. ApiInit is now the single writer: layout.tsx renders it on every
  // route, including `/artifacts`, which this component never mounts for.

  // Re-attach to a build that is still running.
  //
  // `restoreLastBuild` re-subscribes to the run's event stream, and the server
  // replays everything it already emitted, so a refresh mid-run picks the feed
  // back up where it left off. Its only caller used to be BuildRunCard — the
  // pinned card that no longer renders — so after that moved into the message
  // card this never ran at all: the run kept going on the server while the UI
  // sat there showing one stale event.
  useEffect(() => {
    void useBuildRunStore.getState().restoreLastBuild();
  }, []);

  // Planning opens the panel on the draft, so the plan appears where the run
  // will appear. Before this, review was a block above the composer and the
  // run was a card on the right — one feature wearing two faces.
  const buildPhase = useBuildRunStore((s) => s.phase);
  const liveBuildId = useBuildRunStore((s) => s.buildId);
  const buildConversationId = useBuildRunStore((s) => s.conversationId);
  const activeConversationId = useConversationStore((s) => s.activeConversationId);
  useEffect(() => {
    // A build belongs to the conversation that asked for it.
    //
    // The build store is global — one run at a time, across the whole app —
    // while the panel is part of a conversation's view. Without this check the
    // panel followed the RUN rather than the CHAT: switching to another
    // conversation, or opening a fresh one, left somebody else's build sitting
    // in the side panel. setActiveConversation closes it correctly on the way
    // out, and this effect immediately reopened it, because from its point of
    // view a build was still running and the panel was not showing it.
    //
    // Scoping is the fix rather than removing the reopen: while you ARE in the
    // build's conversation, the panel following the run is exactly right.
    const belongsHere =
      !buildConversationId || buildConversationId === activeConversationId;
    if (!belongsHere) return;

    if (buildPhase === 'planning' || buildPhase === 'review') {
      useContentPanelStore.getState().open('build', { buildId: DRAFT_BUILD_ID });
      return;
    }
    // A run in flight takes the panel over from the draft.
    //
    // Without this the panel keeps showing the draft sentinel after the plan is
    // approved: the build is executing, its id is known and remembered, and the
    // panel renders an empty shell until the user thinks to click the card. The
    // one moment the live view matters most is the one it was not shown.
    if (buildPhase === 'running' && liveBuildId) {
      useContentPanelStore.getState().open('build', { buildId: liveBuildId });
    }
  }, [buildPhase, liveBuildId, buildConversationId, activeConversationId]);

  // Leaving a build's conversation takes its panel with it.
  //
  // The conversation store already closes the panel when switching, but a build
  // panel can also be opened by clicking a card, and nothing tied that to the
  // conversation it came from. Closing on the way out means the panel is never
  // showing a build from a chat you are not looking at.
  useEffect(() => {
    if (!buildConversationId || !activeConversationId) return;
    if (buildConversationId === activeConversationId) return;
    const panel = useContentPanelStore.getState();
    if (panel.contentType === 'build') panel.close();
  }, [buildConversationId, activeConversationId]);

  // A started build becomes an assistant message carrying metadata.build, so
  // the card renders inside that bubble and stays in the conversation forever —
  // the same shape research uses. Registered here because the build store must
  // not import the conversation store.
  useEffect(() => {
    useBuildRunStore.getState().setOnBuildStarted((id, goal) => {
      void useConversationStore.getState().addMessage({
        role: 'assistant',
        content: { type: 'text', text: '' },
        metadata: { build: { id, goal } },
        // Hang the build off the message that asked for it.
        //
        // Without this both messages are roots, and the transcript renders the
        // branch containing one of them — which is why the goal you typed
        // vanished and only the card came back. A build is a reply; it has to
        // be shaped like one.
        parent_id: buildParentRef.current ?? undefined,
      });
    });
    return () => useBuildRunStore.getState().setOnBuildStarted(null);
  }, []);

  // A failed plan is also a reply. Without one the user's message sits in the
  // transcript with nothing under it, and every retry forks another empty
  // branch beside it — which is exactly how a running build ended up on branch
  // 4 of 4 while the user watched branch 2 and saw nothing at all.
  useEffect(() => {
    useBuildRunStore.getState().setOnPlanFailed((_goal, error) => {
      void useConversationStore.getState().addMessage({
        role: 'assistant',
        content: {
          type: 'text',
          text: `The architect could not turn this into a plan.

${error}`,
        },
        parent_id: buildParentRef.current ?? undefined,
      });
    });
    return () => useBuildRunStore.getState().setOnPlanFailed(null);
  }, []);

  // ---------------------------------------------------------------------------
  // Onboarding gate
  // ---------------------------------------------------------------------------
  const [onboardingChecked, setOnboardingChecked] = useState(false);
  const [onboardingCompleted, setOnboardingCompleted] = useState(false);

  useEffect(() => {
    async function checkOnboarding() {
      // Demo mode: onboarding is always complete
      if (DEMO_MODE) {
        setOnboardingCompleted(true);
        setOnboardingChecked(true);
        return;
      }
      // Try Electron IPC first, then always fall back to localStorage.
      // This handles: real Electron, dev-mode IPC mock (non-persistent),
      // and plain browser environments.
      let completed = false;

      if (typeof window !== 'undefined' && 'rigrun' in window) {
        // Check encrypted preference (primary flag)
        try {
          const value = await window.rigrun!.preferences.get('onboarding_completed');
          if (value === 'true') completed = true;
        } catch {
          // safeStorage unavailable or keychain reset — fall through
        }

        // Fallback: check electron-store setupComplete flag.
        // This survives keychain resets where the encrypted preference is lost.
        if (!completed && typeof window.rigrun!.setup?.isFirstRun === 'function') {
          try {
            const isFirst = await window.rigrun!.setup.isFirstRun();
            if (!isFirst) completed = true;
          } catch {
            // IPC unavailable — fall through to localStorage
          }
        }
      }

      if (!completed && typeof localStorage !== 'undefined') {
        completed = localStorage.getItem('rigrun_onboarding_completed') === 'true';
      }

      setOnboardingCompleted(completed);
      setOnboardingChecked(true);
    }
    checkOnboarding();
  }, []);

  const handleOnboardingComplete = useCallback(() => {
    setOnboardingCompleted(true);
  }, []);

  /** P3-43: skipping a CRASHED wizard has to persist, and has to say so. */
  const handleSkipCrashedSetup = useCallback(async () => {
    markSetupIncomplete('setup-crashed');
    if (typeof window !== 'undefined' && 'rigrun' in window) {
      try { await window.rigrun!.preferences.set('onboarding_completed', 'true'); } catch { /* fall through */ }
      try { await window.rigrun!.setup?.complete?.(); } catch { /* fall through */ }
    }
    try { localStorage.setItem('rigrun_onboarding_completed', 'true'); } catch { /* fall through */ }
    setOnboardingCompleted(true);
  }, []);

  // ---------------------------------------------------------------------------
  // Backend auth check — skip login when backend runs with -no-auth
  // ---------------------------------------------------------------------------
  /** The `AuthProbe` union and its single-question probe are at module scope. */
  const [authProbe, setAuthProbe] = useState<AuthProbe>({ status: 'probing' });

  useEffect(() => {
    let cancelled = false;

    // Fast phase covers a backend that is still starting; the slow phase keeps
    // a late arrival from stranding the user on the banner forever.
    const FAST_ATTEMPTS = 5;
    const FAST_DELAY_MS = 1_000;
    const SLOW_ATTEMPTS = 24;
    const SLOW_DELAY_MS = 5_000;

    const probeOnce = probeAuthConfigOnce;

    async function checkAuthConfig() {
      // Demo mode: no backend, skip auth entirely
      if (DEMO_MODE) {
        setAuthProbe({ status: 'not-required' });
        return;
      }
      const url = getBackendUrl();

      for (let attempt = 0; attempt < FAST_ATTEMPTS + SLOW_ATTEMPTS; attempt++) {
        if (cancelled) return;
        const result = await probeOnce(url);
        if (cancelled) return;
        if (result) {
          setAuthProbe(result);
          return;
        }
        if (attempt === FAST_ATTEMPTS - 1) {
          // Say so, rather than defaulting to "no authentication required".
          // The user keeps the sign-in form and gets told why it may not work.
          setAuthProbe({ status: 'unreachable', url });
        }
        await new Promise((r) =>
          setTimeout(r, attempt < FAST_ATTEMPTS ? FAST_DELAY_MS : SLOW_DELAY_MS),
        );
      }
    }
    checkAuthConfig();
    return () => { cancelled = true; };
  }, []);

  // Sign in as the owner of this machine, without asking.
  //
  // ATTEMPTED MORE THAN ONCE, and that is the point (FINISH.md P0-112). The
  // credential is written by the local server during its own startup, and
  // index.ts waits for /health before showing a window -- so on a normal launch
  // it is already there when this first runs. But that wait times out after
  // BACKEND_HEALTH_TIMEOUT_MS, a limit whose own comment says it exists "to
  // accommodate slow laptops on first run". A machine that crosses it gets the
  // window anyway; a single attempt then fires against a server that has not
  // provisioned yet, and the user is left looking at a sign-in form for a
  // server on their own computer, with no account to type into it, until they
  // restart the app. That is precisely the experience authentication was
  // switched off to avoid.
  //
  // The retry is bounded and is NOT a poll. It is driven by "authProbe.status",
  // so the second attempt happens when the backend has actually told us
  // authentication is required -- which it can only do once it is up, which is
  // when the credential exists. A server that will never have one (a remote
  // one, or one running -no-auth) answers 'not-required', or stays unreachable,
  // and is never retried.
  //
  // This effect lives HERE, below the probe, rather than beside the other
  // startup effects, because it reads "authProbe". Deriving the retry from a
  // value that already exists costs nothing; signalling it with a second piece
  // of state set from inside an effect would add a cascading render.
  //
  // P0-161 REPLACED THE CAP WITH A SIGNAL. The two-attempt budget above was
  // derived from a probe that itself gives up: five attempts a second apart and
  // twenty-four five seconds apart is about 125 seconds, after which authProbe
  // stays 'unreachable' forever and the second attempt is never spent. A cold
  // start measured at 175 seconds outlives that, so the app never tried again
  // and the user sat on a sign-in form until they reloaded the window. A full
  // app restart did not clear it.
  //
  // The backend now says when it is ready, over IPC, with no budget on either
  // end. So the retry is driven by that transition:
  //
  //	readiness 'ready'   the server has provisioned the credential. Sign in.
  //	readiness anything  do not attempt; there is nothing to sign in to yet,
  //	                    and a failed attempt is what the cap existed to limit.
  //
  // In-flight de-duplication is by 'signingInLocally', not by a count, because
  // the thing being prevented is two CONCURRENT attempts, not a third one. A
  // third attempt after two failures is exactly what a user who waited out a
  // slow start needs, and counting is what denied it to them.
  //
  // The authProbe path is kept for the deployments that have no readiness
  // signal at all — a browser, or a remote server this app did not start —
  // where 'required' is still the best evidence that a credential might exist.
  const signingInLocally = useRef(false);
  // FINISH.md P0-1200. WITHIN this renderer only. It stops a SECOND automatic
  // attempt in the same session and it dies with the renderer, which is why the
  // comment on `attemptLocalSignIn` below ("must not run again after a
  // success") was a property this file could not hold on its own: a reload, a
  // navigation or a restart reset it to false and signed the user back in. The
  // half that outlives the process is `deliberateSignOut` underneath.
  const localOwnerSignedIn = useRef(false);
  const localLoginAttempts = useRef(0);

  /**
   * THE DURABLE HALF — what the last deliberate choice was, read from disk.
   *
   * FINISH.md P0-1200. 'resolving' until the preference store answers, and the
   * automatic sign-in does not fire while it is resolving: firing first and
   * reading afterwards would sign the user in and then discover they had asked
   * not to be, which is the defect with an extra step.
   *
   *	resolving       the store has not answered yet
   *	signed-out      a person chose it; the automatic path stays shut
   *	not-signed-out  no record. Signing itself in is the FEATURE
   *	unreadable      the record is set and would not decrypt (P3-163)
   *
   * 'unreadable' is treated as 'signed-out' at the two decisions below, and the
   * reasoning is asymmetric on purpose. Reading it the other way would silently
   * undo a sign-out on the profiles least able to notice — a locked keychain, a
   * profile copied between machines. Reading it this way costs one press of a
   * button that is already on the screen.
   */
  const [deliberateSignOut, setDeliberateSignOut] = useState<
    'resolving' | DeliberateSignOut
  >('resolving');
  useEffect(() => {
    let cancelled = false;
    void readDeliberateSignOut().then((fact) => {
      if (!cancelled) setDeliberateSignOut(fact);
    });
    return () => { cancelled = true; };
  }, []);
  /** The record stands, so the automatic path must not run. */
  const signedOutOnThisMachine =
    deliberateSignOut === 'signed-out' || deliberateSignOut === 'unreadable';

  /**
   * What the silent local-owner sign-in has established, as RENDERABLE state.
   *
   * FINISH.md P0-171. The refs above are enough to decide whether to fire
   * another attempt and are invisible to the render, so the outcome of the one
   * that matters -- "it succeeded once, and the user has since signed out" --
   * could not be shown to anybody. That is why signing out landed on a
   * credential form: the app knew it had a machine credential and had no way to
   * say so on screen.
   *
   *	idle           nothing attempted yet
   *	in-flight      an attempt is running
   *	succeeded      a machine credential exists and worked at least once
   *	no-credential  the server answered and has no credential for this machine
   *
   * NOT RESET BY SIGNING OUT, deliberately. 'succeeded' plus an unauthenticated
   * machine is exactly the P0-171 state, and forgetting it is what made that
   * state indistinguishable from a first run.
   */
  const [localSignIn, setLocalSignIn] = useState<
    'idle' | 'in-flight' | 'succeeded' | 'no-credential'
  >('idle');

  /**
   * WHY the last attempt failed, and the sentence the main process wrote.
   *
   * FINISH.md P0-1760. `localSignIn` above has exactly one failure value, which
   * was the entire problem: `auth:login-local` distinguishes seven failures,
   * `describeLocalCredentialFailure()` writes a correct sentence for four of
   * them, and every one of them arrived here as `'no-credential'` and rendered
   * the sentence for a MISSING credential -- "Trying again usually works once
   * the server has finished provisioning". For a malformed credential that is
   * false, and the Try again button beside it can never work: go-server's
   * `localowner.Ensure` deliberately refuses to re-mint over a file it cannot
   * parse, so no amount of waiting changes anything.
   *
   * Kept beside `localSignIn` rather than folded into it so the existing state
   * machine -- and the 'succeeded' value that must survive a sign-out (P0-171)
   * -- is not disturbed.
   */
  const [localSignInFailure, setLocalSignInFailure] = useState<{
    reason?: LocalSignInFailureReason;
    message?: string;
  } | null>(null);

  /**
   * What the main process says about this machine's credential FILE, asked
   * directly rather than inferred from a sign-in that never ran.
   *
   * FINISH.md P0-1761. A credential the desktop cannot parse is one the SERVER
   * cannot parse, and the server's response to that is to refuse to start:
   * `localowner.Ensure` returns an error, `cmd/serve/main.go` log.Fatalf()s,
   * the supervisor crash-loops three times and gives up. So the screen the user
   * actually lands on is 'server-absent' -- "RigRun's server is not running...
   * RigRun keeps watching, and this screen clears by itself the moment it comes
   * up" -- beside a Check again button that cannot ever clear it, because the
   * product has already stopped trying. That is a promise this app has abandoned.
   *
   * Asking the file is the only way to tell that wall apart from a missing
   * binary or a port that could not be taken, and it is cheap: one read, no
   * login, through the same reader the sign-in uses.
   */
  const [credentialStatus, setCredentialStatus] = useState<LocalCredentialStatus | null>(null);

  /**
   * Perform the sign-in. Guards only against two CONCURRENT attempts.
   *
   * Split from `attemptLocalSignIn` below because the automatic path and the
   * user pressing a button are different questions. The automatic path must not
   * run again after a success -- that is what makes Sign out mean something --
   * and a person who has pressed "Sign back in on this computer" is not the
   * automatic path.
   */
  const runLocalSignIn = useCallback(async (): Promise<boolean> => {
    if (signingInLocally.current) return false;
    signingInLocally.current = true;
    setLocalSignIn('in-flight');
    try {
      const outcome = await loginLocal();
      const ok = outcome.ok;
      // P0-1760: recorded BEFORE the branch, so a failure always replaces the
      // previous explanation rather than leaving a stale one on screen, and a
      // success clears it.
      setLocalSignInFailure(
        outcome.ok ? null : { reason: outcome.reason, message: outcome.message },
      );
      if (ok) {
        localOwnerSignedIn.current = true;
        // Marks THIS session as machine-credentialled, which is what the
        // auto-lock arming above reads. Cleared on sign-out by the effect
        // below, so a later password sign-in through "Sign in to a server you
        // run" is locked exactly as an operator's session should be.
        setSessionIsLocalOwner(true);
      }
      setLocalSignIn(ok ? 'succeeded' : 'no-credential');
      return ok;
    } finally {
      signingInLocally.current = false;
    }
  }, [loginLocal]);

  /**
   * An automatic attempt that the durable record's read pushed past, and that
   * the app therefore OWES. FINISH.md P0-1200; see `attemptLocalSignIn`.
   */
  const automaticAttemptDeferred = useRef(false);

  /**
   * The automatic path, and every reason it may not run. Returns whether an
   * attempt was actually started.
   *
   * FINISH.md P0-1200. It reports rather than returning void because the probe
   * branch below budgets ATTEMPTS, and a refusal is not one: an early return
   * that still spent budget would silently cost the retry P0-112 exists to
   * provide. Two of the three reasons are new:
   *
   *	the ref            already signed in during THIS renderer
   *	signed out         a person chose this, and it outlives the process
   *	'resolving'        the durable record has not answered yet. NOT a delay to
   *	                   race: signing in first and reading the record afterwards
   *	                   is the defect with an extra step
   *
   * AND THE THIRD ONE HAS TO BE PAID BACK. Measured, not assumed: the probe
   * path's two chances are the 'probing' pass at mount and the pass when the
   * probe reaches 'required'. React batches the record's resolution together
   * with the probe's, so on a build where both answer in one tick the two
   * passes collapse into one and the app gets a single chance where it used to
   * get two — a regression in the slow-credential case P0-112 was filed for,
   * caused entirely by this item's read.
   *
   * So a deferral is remembered, and exactly one extra attempt is made if the
   * attempt that DID run came back empty-handed. It repays what this change
   * took and no more: when the record answers before the probe concludes —
   * the ordinary case, where a real socket is slower than a keychain read —
   * nothing is deferred, nothing is owed, and the behaviour is unchanged.
   * The ref is cleared as it is repaid, so it cannot become a retry loop.
   */
  const attemptLocalSignIn = useCallback((): boolean => {
    if (localOwnerSignedIn.current) return false;
    if (signedOutOnThisMachine) return false;
    if (deliberateSignOut === 'resolving') {
      automaticAttemptDeferred.current = true;
      return false;
    }
    void runLocalSignIn().then((ok) => {
      if (ok || !automaticAttemptDeferred.current) return;
      automaticAttemptDeferred.current = false;
      void runLocalSignIn();
    });
    return true;
  }, [runLocalSignIn, deliberateSignOut, signedOutOnThisMachine]);

  // A session that has ended is no longer a local-owner one. Kept separate from
  // `localSignIn`, which deliberately REMEMBERS that a machine credential
  // exists across the sign-out — that memory is what lets the screen below
  // offer a button instead of a password field.
  useEffect(() => {
    if (state === 'unauthenticated') setSessionIsLocalOwner(false);
  }, [state]);

  useEffect(() => {
    if (state !== 'unauthenticated') return;

    if (watchingBackend) {
      // An Electron install with a watched server. Its word is authoritative
      // and nothing else is consulted — INCLUDING while it has not spoken yet.
      // Treating "no state observed" as "go ahead" is what made the very first
      // render fire a sign-in into a server that had not started, which is the
      // failure this whole item is about, reintroduced one layer up.
      if (backendReadiness?.state === 'ready') attemptLocalSignIn();
      return;
    }

    // No readiness signal: fall back to what the renderer can observe itself.
    // 'probing' is the mount case; 'required' means a server answered and said
    // authentication is on. 'not-required' and 'unreachable' are not statements
    // that a credential should exist.
    if (authProbe.status !== 'probing' && authProbe.status !== 'required') return;
    if (localLoginAttempts.current >= 2) return;
    // P0-1200: the budget is spent only when an attempt actually starts.
    // Incrementing first — as this did — meant the two passes where the durable
    // sign-out record had not yet answered consumed the entire budget, and the
    // retry P0-112 exists to provide never happened.
    if (attemptLocalSignIn()) localLoginAttempts.current += 1;
  }, [
    state,
    attemptLocalSignIn,
    authProbe.status,
    backendReadiness,
    watchingBackend,
    // P0-1200: the record resolving is what RELEASES this effect on a machine
    // that has not signed out, so it has to be a dependency or the first pass
    // (always 'resolving') would be the only one.
    deliberateSignOut,
    signedOutOnThisMachine,
  ]);

  // ---------------------------------------------------------------------------
  // THE SESSION THE APP ITSELF DESTROYED (FINISH.md P0-1762 / P0-1659)
  // ---------------------------------------------------------------------------
  //
  // The desktop supervises its own backend and restarts it on any crash. The
  // backend mints a fresh RSA signing key on every start, so every access token
  // the previous process signed is unverifiable -- and the refresh path cannot
  // rescue the session either. NOT for the reason this comment used to give.
  // Measured against two real processes, 66C: a refresh token is an OPAQUE
  // random string (`auth.GenerateRefreshToken`, `rrt_` + 32 bytes), carries no
  // signature at all, and dies because `auth.NewRefreshTokenStore()` is an
  // in-memory map with no persistence -- the new process answers
  // `refresh_expired`, i.e. "never heard of it". The distinction is load-bearing
  // for P0-1659's Option 1: a durable signing key on disk would restore the
  // access token and NOT the refresh token, so it would postpone this sign-out
  // by one access-token TTL rather than remove it.
  //
  // Measured on the packaged app, 63D: `/health` answered again from the new
  // process and `main.log` contained NO second `auth:login-local`. The window
  // kept showing the composer with no gate, the next message 401'd, the app
  // fell to "Signed out on this computer", and the typed message was LOST.
  //
  // The main process is the only party that knows the restart happened, so it
  // now says so, and this is the other half: the window re-establishes the
  // local-owner session through the ordinary round trip, BEFORE the user spends
  // a message on a dead one.
  //
  // WHY IT IS NOT `attemptLocalSignIn`. That path is guarded by
  // `localOwnerSignedIn`, which is what makes Sign out mean something -- and it
  // is TRUE here, because this window did sign in successfully, moments ago,
  // with the credential that still works. A restart is not a sign-out and must
  // not be treated as one. What it does respect is the durable record: a person
  // who chose Sign out is not signed back in by a crash.
  const restartInvalidatedSession = useRef(false);
  const [restartGeneration, setRestartGeneration] = useState(0);
  useEffect(() => {
    const auth = (window as unknown as {
      rigrun?: {
        auth?: {
          onBackendRestarted?: (
            cb: (event: { generation: number; reason: string }) => void,
          ) => () => void;
        };
      };
    }).rigrun?.auth;
    if (!auth?.onBackendRestarted) return;
    return auth.onBackendRestarted((event) => {
      restartInvalidatedSession.current = true;
      setRestartGeneration(event.generation);
    });
  }, []);

  // WHY THIS RETRIES INSTEAD OF WAITING FOR READINESS. FINISH.md P0-2520.
  //
  // This effect used to be gated on `backendReadiness?.state === 'ready'`, on
  // the reasoning that "the new process has to be answering before there is
  // anything to sign in to". The requirement is right. The gate could not
  // enforce it, and both halves of why are measured:
  //
  //   the value is always stale here   `announceRestart` runs SYNCHRONOUSLY
  //       inside the child's exit handler, and readiness only ever changes on a
  //       PROBE whose cadence at 'ready' is 10 seconds. So no probe can have run
  //       between the death and the notice, and the state read here is the dead
  //       process's last word: 'ready'. Measured against a real server in
  //       electron/main/__tests__/p0-2520-the-gate-the-restart-notice-has-to-pass.test.ts.
  //       The gate passed, the one-shot flag was cleared, and the single
  //       re-establishment was spent on a socket the supervisor had not even
  //       respawned yet (RESTART_DELAY_MS). Nothing retried: `attemptLocalSignIn`
  //       is guarded by `localOwnerSignedIn`, which is true.
  //
  //   waiting for a transition would hang   `publish()` in backend-readiness.ts
  //       drops any statement that did not CHANGE. A crash whose replacement is
  //       up before the next 10-second probe produces no readiness event at all,
  //       so an effect that waited for one would wait forever.
  //
  // The honest signal that the new process is answering is a login that
  // succeeds, so that is what is asked, repeatedly, until it does. The budget is
  // BIND_DEADLINE_MS from backend-readiness.ts and is the same number for the
  // same reason: 15.4 seconds was measured between spawn and the server's first
  // stdout on this workstation with Defender reading a 26 MB unsigned binary,
  // and the watcher's own deadline is that multiplied by four. A shorter budget
  // here would give up on precisely the slow, cold machine this matters most on.
  //
  // The flag is cleared on SUCCESS, or when the budget is spent -- never merely
  // because an attempt was made.
  useEffect(() => {
    if (restartGeneration === 0) return;
    if (!restartInvalidatedSession.current) return;
    // A person who signed out deliberately stays signed out. Clear the flag so
    // a later legitimate restart is still handled.
    if (signedOutOnThisMachine) {
      restartInvalidatedSession.current = false;
      return;
    }
    // Only a machine-credentialled session can be re-established without asking
    // anybody anything. An operator's typed session cannot, and inventing one
    // here would be the sign-in form appearing out of nowhere.
    if (!sessionIsLocalOwner) return;

    let cancelled = false;
    const deadline = Date.now() + RESTART_REESTABLISH_BUDGET_MS;
    void (async () => {
      for (;;) {
        const ok = await runLocalSignIn();
        // A newer restart, or an unmount, supersedes this one. Leaving the flag
        // set hands the attempt to the effect that replaced this one.
        if (cancelled) return;
        if (ok) {
          restartInvalidatedSession.current = false;
          return;
        }
        if (Date.now() >= deadline) {
          restartInvalidatedSession.current = false;
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, RESTART_REESTABLISH_INTERVAL_MS));
        if (cancelled) return;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [restartGeneration, signedOutOnThisMachine, sessionIsLocalOwner, runLocalSignIn]);

  // ---------------------------------------------------------------------------
  // Which kind of install this is (FINISH.md P0-175 / P0-171)
  // ---------------------------------------------------------------------------
  //
  // 'resolving' until the preference store answers, and until then this app
  // behaves exactly as it did before -- `installMode` starts at the operator
  // value, so nothing about the P0-71 sign-in path changes while the question
  // is open. The reasoning for why this is asked over IPC rather than read out
  // of localStorage is in lib/install-mode.ts; the short version is that the
  // localStorage mirror is DELETED on every successful encrypted write, so a
  // synchronous read would classify every operator install as local.
  const [installMode, setInstallMode] = useState<InstallModeFacts>(UNRESOLVED_INSTALL_MODE);
  useEffect(() => {
    let cancelled = false;
    const prefs = (window as unknown as {
      rigrun?: { preferences?: { get: (k: string) => Promise<string | null> } };
    }).rigrun?.preferences;
    void resolveInstallMode(prefs).then((facts) => {
      if (!cancelled) setInstallMode(facts);
    });
    return () => { cancelled = true; };
  }, []);

  /**
   * Ask the main process about the credential file whenever the app is about to
   * show a wall a corrupt credential could be causing. FINISH.md P0-1761.
   *
   * TWO TRIGGERS, because a corrupt credential produces two completely
   * different screens depending on WHEN it went bad:
   *
   *   the server never started   `Ensure` refused to re-mint over it and
   *                              main.go died, so nothing is listening and the
   *                              gate says 'server-absent'
   *   the file went bad later    the server is up with the account already
   *                              registered in memory, the sign-in reads the
   *                              file and fails, and the gate says
   *                              'no-credential'
   *
   * Only in local-owner mode. On an operator's install there is no local server
   * and no credential to ask about, and asking would invite a screen about a
   * file that has nothing to do with their deployment.
   */
  const credentialWallPossible =
    installMode.status === 'local-owner' &&
    (localSignIn === 'no-credential' ||
      backendReadiness?.state === 'unreachable' ||
      backendReadiness?.state === 'gone');
  useEffect(() => {
    if (!credentialWallPossible) return;
    let cancelled = false;
    const auth = (window as unknown as {
      rigrun?: { auth?: { localCredentialStatus?: () => Promise<LocalCredentialStatus> } };
    }).rigrun?.auth;
    // No bridge, or a build older than this change. Leaving the state null is
    // the honest answer: the screen then behaves exactly as it did before, and
    // does not claim anything about a file it could not read.
    if (!auth?.localCredentialStatus) return;
    void auth
      .localCredentialStatus()
      .then((status) => {
        if (!cancelled) setCredentialStatus(status);
      })
      .catch(() => {
        if (!cancelled) setCredentialStatus(null);
      });
    return () => {
      cancelled = true;
    };
    // `restartGeneration` is a dependency, not decoration. The reissue control
    // restarts the server, the supervisor announces that restart (P0-1762), and
    // the credential on disk is exactly the thing that just changed -- so the
    // classification held here is stale from that instant. Without this, a
    // reissue that did not take leaves the user on a screen describing the file
    // that is no longer there, with no way to ask again.
  }, [credentialWallPossible, restartGeneration]);

  /** A press of the gate's primary action is running. */
  const [gateBusy, setGateBusy] = useState(false);
  /** The last press of it changed nothing, and the screen says so. */
  const [gateUnchanged, setGateUnchanged] = useState(false);
  /**
   * The user asked for the ordinary sign-in form from the local-mode gate.
   *
   * One-way, for the life of the window. Mode detection reads a preference and
   * preferences can be absent, stale or mid-migration; if this app ever decides
   * an operator's install is a local one, that operator must not be locked out
   * by the fix for P0-175. This is the escape hatch, and P0-71's deployment
   * stays reachable through it.
   */
  const [operatorSignInRequested, setOperatorSignInRequested] = useState(false);

  /**
   * "Check again" — one real request to the backend, now.
   *
   * Not a fake: `probeAuthConfigOnce` is the same function the startup probe
   * uses. If something answers, the answer is recorded and the watcher (which
   * never stopped) clears the screen within its next tick. If nothing answers,
   * the screen says so rather than pretending the press did something.
   */
  const recheckBackend = useCallback(async () => {
    if (gateBusy) return;
    setGateBusy(true);
    setGateUnchanged(false);
    let result: AuthProbe | null = null;
    try {
      result = await probeAuthConfigOnce(getBackendUrl());
    } catch {
      result = null;
    }
    if (result) setAuthProbe(result);
    else setGateUnchanged(true);
    setGateBusy(false);
  }, [gateBusy]);

  /**
   * "Sign back in on this computer" — the P0-171 action.
   *
   * NOT an automatic sign-in and NOT an unlock bypass. It runs only because a
   * person pressed it, after they chose Sign out; the automatic path stays shut
   * by `localOwnerSignedIn`, so Sign out still means something. What it removes
   * is the credential form that used to stand in for this button, asking for a
   * 47-character random string out of local-credential.json.
   */
  const signInOnThisMachine = useCallback(async () => {
    if (gateBusy || signingInLocally.current) return;
    // Pressing it from 'no-credential' and landing back on 'no-credential'
    // changes nothing on screen, and a button that silently does nothing is
    // indistinguishable from a broken one — the same reason onboarding's
    // hardware re-check has a 'still-unknown' state (P0-163).
    const alreadyRefused = localSignIn === 'no-credential';
    setGateBusy(true);
    setGateUnchanged(false);
    const ok = await runLocalSignIn();
    setGateBusy(false);
    if (!ok && alreadyRefused) setGateUnchanged(true);
  }, [gateBusy, localSignIn, runLocalSignIn]);

  /**
   * "Have RigRun issue a new one" -- the P0-1761 action.
   *
   * The cure this product already knew and would not perform. go-server's own
   * error line states it -- "exists but could not be read (delete it to
   * reissue)" -- and the modal beside it said "The log has the reason. Restart
   * RigRun to try again.", which is homework, and homework that does not even
   * work: restarting leaves the same unparseable file in the same place for the
   * same `Ensure` to refuse again.
   *
   * The main process moves the file aside (never deletes it: it is a secret the
   * user may have copied, and go-server warns that a phone may be paired with
   * it) and restarts the server, which then mints a fresh credential on the
   * ENOENT path. The window's ordinary sign-in follows as soon as the new
   * server reports ready, exactly as it does on any first run.
   */
  const reissueLocalCredential = useCallback(async () => {
    if (gateBusy) return;
    setGateBusy(true);
    setGateUnchanged(false);
    const auth = (window as unknown as {
      rigrun?: {
        auth?: {
          reissueLocalCredential?: () => Promise<{ ok: boolean; error?: string }>;
        };
      };
    }).rigrun?.auth;
    let result: { ok: boolean; error?: string } | null = null;
    try {
      result = (await auth?.reissueLocalCredential?.()) ?? null;
    } catch {
      result = null;
    }
    setGateBusy(false);
    if (!result || !result.ok) {
      // Nothing changed, and the screen says so rather than leaving the user to
      // guess whether the press did anything -- the same rule the Check again
      // button follows.
      setGateUnchanged(true);
      return;
    }
    // The file is gone and a new server is starting. Forget the stale
    // classification so the screen follows the new server rather than the old
    // file, and re-ask once it answers.
    setCredentialStatus(null);
    setLocalSignInFailure(null);
    setLocalSignIn('idle');
  }, [gateBusy]);

  // Wait until onboarding status is resolved before rendering.
  // Show a branded loading state to prevent a flash of white content.
  if (!onboardingChecked) {
    return (
      <div className="flex h-screen w-screen items-center justify-center" style={{ backgroundColor: 'var(--c-bg-primary)' }}>
        <div className="flex flex-col items-center gap-3 speculative-text">
          <div
            className="flex h-14 w-14 items-center justify-center rounded-2xl"
            style={{ backgroundColor: 'color-mix(in srgb, var(--c-accent) 10%, transparent)' }}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              className="h-8 w-8"
              style={{ color: 'var(--c-accent)' }}
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 2L2 7l10 5 10-5-10-5Z" />
              <path d="M2 17l10 5 10-5" />
              <path d="M2 12l10 5 10-5" />
            </svg>
          </div>
          <span className="text-sm font-medium" style={{ color: 'var(--c-text-secondary)' }}>Loading...</span>
        </div>
      </div>
    );
  }

  if (!onboardingCompleted) {
    return (
      <ErrorBoundary
        onError={(error) => {
          console.error('[RigRun] Onboarding error boundary caught:', error);
        }}
        fallback={(error, reset) => (
          <div
            style={{
              display: 'flex', flexDirection: 'column', alignItems: 'center',
              justifyContent: 'center', height: '100dvh', gap: '16px',
              backgroundColor: 'var(--c-bg-surface)', color: 'var(--c-text-primary)',
              fontFamily: 'var(--font-inter), system-ui, sans-serif',
            }}
            role="alert"
          >
            <p style={{ fontSize: '16px', fontWeight: 600, margin: 0 }}>Setup encountered an error</p>
            <p style={{ fontSize: '13px', color: 'var(--c-text-secondary)', margin: 0, maxWidth: '400px', textAlign: 'center' }}>
              {error.message || 'An unexpected error occurred during setup.'}
            </p>
            <div style={{ display: 'flex', gap: '8px', marginTop: '8px' }}>
              <button type="button" onClick={reset} style={{
                padding: '8px 24px', borderRadius: '8px', border: '1px solid var(--c-border)',
                backgroundColor: 'transparent', color: 'var(--c-accent)', fontSize: '14px',
                fontWeight: 500, cursor: 'pointer',
              }}>Retry</button>
              {/* FINISH.md P3-43. This called handleOnboardingComplete, which
                  sets React state and NOTHING ELSE -- no preference, no
                  electron-store flag. So a user whose onboarding crashed got
                  past it once and then met the same crash on every subsequent
                  launch, forever, with the same button that had already failed
                  to help. It writes the flag now, and records WHY, so the
                  banner above the chat says the install was never configured
                  rather than letting it look finished. */}
              <button type="button" onClick={handleSkipCrashedSetup} style={{
                padding: '8px 24px', borderRadius: '8px', border: '1px solid var(--c-border)',
                backgroundColor: 'transparent', color: 'var(--c-text-secondary)', fontSize: '14px',
                fontWeight: 500, cursor: 'pointer',
              }}>Skip Setup</button>
            </div>
          </div>
        )}
      >
        <div className="fade-in">
          <Onboarding onComplete={handleOnboardingComplete} />
        </div>
      </ErrorBoundary>
    );
  }

  // ---------------------------------------------------------------------------
  // Auth-gated rendering
  // ---------------------------------------------------------------------------

  // Skip auth when: (a) dev browser without Electron IPC, or
  // (b) backend is running with -no-auth (auth_enabled === false in config).
  //
  // FINISH.md P0-1640. The predicate moved into dev-auth-bypass-banner.tsx and
  // is CALLED from here rather than restated, so the branch that bypasses the
  // gate and the banner that admits it cannot drift into two predicates that
  // disagree. Skipping the gate is not passing it, and until this wave the
  // resulting screen was a complete, unmarked RigRun while every API call 401ed.
  const isDevBrowser = isDevBrowserBypass();

  // P0-71: ONLY an explicit "auth_enabled: false" from the backend skips the
  // sign-in form. 'probing' and 'unreachable' do not, because neither is a
  // statement that authentication is off -- and treating them as one is what
  // produced a shell with no way to sign in.
  const skipAuth = isDevBrowser || authProbe.status === 'not-required';

  // A SIGN-IN FORM IS NEVER SHOWN FOR A SERVER THAT IS STILL STARTING.
  //
  // FINISH.md P0-161. This is the branch the user actually landed on: the
  // desktop gave up waiting after 30 seconds against a 47-to-175-second cold
  // start, the automatic local-owner sign-in fired against a server that was
  // not listening, and the app rendered an EMAIL AND PASSWORD form — for a
  // server on the user's own computer, whose only account is 'local-owner' with
  // a 47-character random password in a JSON file, with no "create account" and
  // no "continue as the owner of this machine". There was nothing to type.
  //
  // Keyed on 'starting' and nothing else, deliberately. 'starting' is a
  // POSITIVE STATEMENT from the server: it bound its port, it answered, and it
  // named the phase it is in. 'unreachable' and 'gone' are not that — they may
  // be a remote operator-run server that is down, which is the deployment P0-71
  // fixed by making sure the sign-in form IS reachable. Suppressing the form for
  // those would re-break it in the other direction.
  //
  // No timeout on this screen, for the same reason the main process has none: a
  // server reporting its phase second by second is not stuck, and abandoning it
  // on a deadline is the defect being repaired. It clears when the server says
  // 'ready', which is also when the effect above signs the user in.
  //
  // The null case is included, and it is not a detail: between the window
  // opening and the main process's first push there is a window of a few
  // hundred milliseconds in which this app knows a server is being watched and
  // does not yet know anything about it. Rendering a sign-in form there is the
  // same wall arriving a moment earlier.
  const backendNotYetUsable =
    watchingBackend && (backendReadiness === null || backendReadiness.state === 'starting');

  if (!skipAuth && backendNotYetUsable && state !== 'authenticated') {
    return <BackendStartingScreen readiness={backendReadiness} />;
  }

  // ---------------------------------------------------------------------------
  // ...AND A LOCAL INSTALL IS NEVER ASKED FOR CREDENTIALS THAT DO NOT EXIST.
  //
  // FINISH.md P0-175 and P0-171. The branch above closed the 'starting' case.
  // Three ways to the same wall survived it, all of them ending on an email and
  // password form for `local-owner` — an account whose password is 47 random
  // characters in local-credential.json:
  //
  //	the server is not running at all   P0-175
  //	the silent sign-in is still in flight
  //	the server has no credential for this machine
  //	the user signed out                P0-171
  //
  // DISTINGUISHED BY MODE, NOT BY DELETING THE FORM. An operator pointing this
  // app at a server they run must keep the sign-in form when that server is
  // down — that is P0-71, and `installMode` starts at the operator value and
  // only moves once the preference store has said otherwise, so nothing here
  // can take it away by defaulting. The gate screen itself also carries a link
  // straight back to the form, from every one of its states.
  //
  // WHICH SIGNAL SAYS "ABSENT". When this app is watching a server it started,
  // the watcher's word is the answer and the renderer's probe is not consulted
  // — the same precedence the automatic sign-in above uses. The probe's own
  // budget runs out after about 125 seconds and it then says 'unreachable'
  // forever, so a server that came up late would otherwise keep this screen on
  // screen while the watcher was reporting 'ready'.
  const serverAbsent =
    watchingBackend && backendReadiness
      ? backendReadiness.state === 'unreachable' || backendReadiness.state === 'gone'
      : authProbe.status === 'unreachable';

  /**
   * A credential the server itself cannot parse, confirmed by reading the file.
   *
   * FINISH.md P0-1761. This OUTRANKS `serverAbsent`, and that ordering is the
   * fix. Both facts are true at once -- the server is not running BECAUSE the
   * credential is unusable -- and the one the app was showing was the one the
   * user can do nothing with. `reissuable` is the main process's judgement, and
   * it is true only for `malformed` and `incomplete`: the two states where the
   * file has actually been read and is known to be unusable by anything.
   */
  const credentialIsUnusable =
    credentialStatus !== null && !credentialStatus.ok && credentialStatus.reissuable;

  /**
   * FINISH.md P0-1760. Seven failures, mapped to the four things a person can
   * actually DO about them, rather than to the one word they all used to become.
   *
   *	missing              wait; the server may still be provisioning
   *	unreadable           the file is there and could not be read
   *	malformed/incomplete nothing will ever work until it is re-issued
   *	rejected             the server refused the credential it was given
   *	timeout/unreachable  nothing was checked at all
   *
   * `undefined` falls to 'no-credential', the pre-existing behaviour, because a
   * build that did not say must not be reported as if it had.
   */
  const signInFailureGateReason = (): LocalOwnerGateReason => {
    switch (localSignInFailure?.reason) {
      case 'unreadable':
        return 'credential-unreadable';
      case 'malformed':
      case 'incomplete':
        return 'credential-unusable';
      case 'rejected':
        return 'credential-refused';
      case 'timeout':
      case 'unreachable':
        return 'server-silent';
      case 'missing':
      default:
        return 'no-credential';
    }
  };

  const localOwnerGateReason: LocalOwnerGateReason | null =
    installMode.status !== 'local-owner' || operatorSignInRequested
      ? null
      : credentialIsUnusable
        ? 'credential-unusable'
        : serverAbsent
        ? 'server-absent'
        : localSignIn === 'succeeded'
          ? 'signed-out'
          : localSignIn === 'no-credential'
            ? signInFailureGateReason()
            : // FINISH.md P0-1200. Nothing has happened in THIS renderer, and
              // the durable record says the owner signed out. Without this the
              // screen after a restart is the 'signing-in' spinner, describing
              // an attempt that is deliberately never going to be made.
              //
              // LAST among the three, so a live `no-credential` from a press of
              // the button still wins: the record is about a past choice, and
              // the thing that just happened outranks it.
              signedOutOnThisMachine
              ? 'signed-out'
              : 'signing-in';

  if (
    !skipAuth &&
    localOwnerGateReason !== null &&
    (state === 'unauthenticated' || state === 'authenticating')
  ) {
    return (
      <LocalOwnerGateScreen
        reason={localOwnerGateReason}
        url={serverAbsent && authProbe.status === 'unreachable' ? authProbe.url : backendReadiness?.url}
        // FINISH.md P3-279. The value the USER supplied that could not be used,
        // when there is one. It outranks `url` inside the screen, because `url`
        // on this path is whichever address the probe happened to settle on
        // after the failure — 8787, or the port the auth probe was pointed at —
        // and neither is the thing that went wrong.
        offendingPort={serverAbsent ? backendReadiness?.offendingPort : undefined}
        // FINISH.md P0-1760/P0-1761. The sentence comes from whichever layer
        // OBSERVED the failure, verbatim, and the credential's own sentence
        // wins: it names the file, the reason and (when it is in play) the
        // RIGRUN_DATA_DIR that chose the path, where the readiness detail on
        // this path only says the server is not answering.
        detail={
          credentialIsUnusable && credentialStatus && !credentialStatus.ok
            ? credentialStatus.message
            : localSignInFailure?.message ??
              (serverAbsent ? backendReadiness?.detail : undefined)
        }
        bundledServerDisabled={installMode.bundledServerDisabled}
        busy={gateBusy}
        retriedWithoutChange={gateUnchanged}
        onPrimaryAction={
          localOwnerGateReason === 'credential-unusable'
            ? () => void reissueLocalCredential()
            : localOwnerGateReason === 'server-absent'
              ? () => void recheckBackend()
              : () => void signInOnThisMachine()
        }
        onUseAnotherServer={() => setOperatorSignInRequested(true)}
      />
    );
  }

  if (!skipAuth && (state === 'unauthenticated' || state === 'authenticating' || state === 'mfa_required')) {
    if (authView === 'forgot-password') {
      return (
        <div className="fade-in">
          <ForgotPasswordForm onBack={() => setAuthView('login')} />
        </div>
      );
    }

    if (authView === 'reset-password' && resetToken) {
      return (
        <div className="fade-in">
          <ResetPasswordForm
            token={resetToken}
            onComplete={() => {
              setResetToken(null);
              setAuthView('login');
            }}
            onBack={() => {
              setResetToken(null);
              setAuthView('login');
            }}
          />
        </div>
      );
    }

    return (
      <div className="fade-in">
        {/*
          P0-71: name the failure the user is actually having. Without this the
          two states are indistinguishable on screen -- a wrong password and a
          backend that never answered both render as a sign-in form -- and the
          old code did not even get that far, because an unreachable backend was
          read as "no authentication required" and this form never rendered.
        */}
        {authProbe.status === 'unreachable' && (
          <div
            role="status"
            className="mx-auto mb-4 max-w-md rounded-lg px-4 py-3 text-sm"
            style={{
              border: '1px solid color-mix(in srgb, var(--c-warning) 40%, transparent)',
              backgroundColor: 'color-mix(in srgb, var(--c-warning) 10%, transparent)',
              color: 'var(--c-text-primary)',
            }}
          >
            {authProbe.url
              ? t('auth.backendUnreachableAt', { url: authProbe.url })
              : t('auth.backendUnreachable')}
          </div>
        )}
        <LoginForm
          authState={state}
          error={error}
          onLogin={login}
          onMFASubmit={submitMFA}
          // FINISH.md P3-1829, owner decision 2026-09-21: the recovery link is
          // withheld on a local-owner install. `ForgotPasswordForm`'s only input
          // is type="email" and `local-owner` has no address and no mailbox, so
          // the form under the link is a second dead end for the same person --
          // the P0-161 / P0-171 / P0-175 family, one widget over from P0-1629.
          //
          // The test is `=== 'local-owner'` rather than `!== 'operator'`
          // deliberately: UNRESOLVED_INSTALL_MODE is 'operator', so while the
          // preference store is still answering the link behaves exactly as it
          // did before, and only a POSITIVE identification of a local install
          // removes it. Not knowing is never grounds for taking a door away.
          onForgotPassword={
            installMode.status === 'local-owner'
              ? undefined
              : () => setAuthView('forgot-password')
          }
        />
      </div>
    );
  }

  if (state === 'session_locked') {
    return (
      <LockScreen
        userName={lockedUserName}
        userEmail={lockedUserEmail}
        lockedSince={lockedSince}
        biometricAvailable={false}
        biometricType="none"
        error={error}
        onUnlock={unlock}
        onBiometricUnlock={biometricUnlock}
        onSignOut={logout}
      />
    );
  }

  // state === 'authenticated'
  return (
    <ErrorBoundary
      onError={(error) => {
        console.error('[RigRun] App-level error boundary caught:', error);
      }}
      fallback={(error, reset) => (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100dvh',
            gap: '16px',
            backgroundColor: 'var(--c-bg-surface)',
            color: 'var(--c-text-primary)',
            fontFamily: 'var(--font-inter), system-ui, sans-serif',
          }}
          role="alert"
        >
          <svg
            width="48"
            height="48"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--c-accent)"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <p style={{ fontSize: '16px', fontWeight: 600, margin: 0 }}>
            Something went wrong
          </p>
          <p style={{ fontSize: '13px', color: 'var(--c-text-secondary)', margin: 0, maxWidth: '400px', textAlign: 'center' }}>
            {error.message || 'An unexpected rendering error occurred.'}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              marginTop: '8px',
              padding: '8px 24px',
              borderRadius: '8px',
              border: '1px solid var(--c-border)',
              backgroundColor: 'transparent',
              color: 'var(--c-accent)',
              fontSize: '14px',
              fontWeight: 500,
              cursor: 'pointer',
            }}
          >
            Reload
          </button>
        </div>
      )}
    >
      {/* FINISH.md P0-1640. Renders ONLY on the dev-browser bypass, and only
          while no session exists. Fixed and pointer-events:none, so it shifts
          no layout and intercepts no click -- the DOM a harness queries is
          byte-for-byte what it was, and the only thing that changes is that a
          person, or a judgement lane looking at a screenshot, can now tell
          this surface apart from the product. */}
      <DevAuthBypassBanner authState={state} />
      <AuthenticatedShell />
    </ErrorBoundary>
  );
}

// ---------------------------------------------------------------------------
// AuthenticatedShell
//
// Separated into its own component so that hooks that depend on an active
// session (useSendMessage, conversation fetching) are only called when the
// user is authenticated.
// ---------------------------------------------------------------------------

function AuthenticatedShell() {
  // BUG-015 FIX: Wrap the shell in SendMessageProvider so a single
  // useSendMessage instance is shared across the entire component tree.
  // This prevents MessageBubble components from owning their own streaming
  // infrastructure that gets destroyed when bubbles unmount during regeneration.
  return (
    <SendMessageProvider>
      <AuthenticatedShellInner />
    </SendMessageProvider>
  );
}

// ---------------------------------------------------------------------------
// useIsMobile — returns true when viewport is below 768px
// ---------------------------------------------------------------------------

const MOBILE_BREAKPOINT = 768;

// The user message a build is answering.
//
// Module scope rather than a ref because the two halves live in different
// components: the submit handler that writes the question, and the
// build-started callback that writes the reply. There is one shell on screen,
// so one slot is the whole state this handoff needs.
const buildParentRef: { current: string | null } = { current: null };

function useIsMobile() {
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`);
    setIsMobile(mql.matches);
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, []);
  return isMobile;
}

function AuthenticatedShellInner() {
  const messages = useConversationStore((s) => s.messages);
  const isLoading = useConversationStore((s) => s.isLoading);
  const createConversation = useConversationStore((s) => s.createConversation);
  const activeConversation = useConversationStore((s) => s.activeConversation);
  // P3-149: opens the ONE ShareDialog, the instance the sidebar mounts.
  const openShareDialog = useShareDialogStore((st) => st.open);
  // PARITY 5.1. The Projects nav lives in the sidebar and the Projects
  // PAGE lives here; the store is the only channel between them.
  const projectsOpen = useSidebarStore((s) => s.projectsOpen);
  const closeProjects = useSidebarStore((s) => s.closeProjects);
  const artifactsOpen = useSidebarStore((s) => s.artifactsOpen);
  const closeArtifacts = useSidebarStore((s) => s.closeArtifacts);
  const setActiveConversation = useConversationStore((s) => s.setActiveConversation);

  // URL ⇄ active-conversation sync (dumb-user audit A3).
  // On mount + browser back/forward (popstate), pull the conversation id
  // from the pathname (`/c/{id}`) and load it. setActiveConversation pushes
  // the URL the other direction; this closes the loop.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncFromUrl = () => {
      const urlId = conversationIdFromPath(window.location.pathname);
      if (urlId) {
        if (urlId !== useConversationStore.getState().activeConversationId) {
          setActiveConversation(urlId).catch(() => {
            // Conversation may have been deleted; ignore — empty state will show.
          });
        }
      } else if (isHomePath(window.location.pathname) &&
                 useConversationStore.getState().activeConversationId) {
        // User navigated back to home (← Chat button, browser back, etc.).
        // Route through the store action — a raw setState here wiped the
        // streaming-message cache snapshot and research state, so a
        // mid-stream reply vanished if the user bounced home and forward
        // (PR#46 review). URL is already home; nothing to repair.
        useConversationStore.getState().clearActiveConversation();
      }
    };
    syncFromUrl();
    window.addEventListener('popstate', syncFromUrl);
    return () => window.removeEventListener('popstate', syncFromUrl);
  }, [setActiveConversation]);

  // User display name for greeting personalization. Prefer "call name" (first
  // word of full name, e.g. "Jesse") over the full display name for the more
  // natural greeting form. Settings (settings-dialog.tsx) writes both keys and
  // auto-derives callName from displayName on first save.
  const [username, setUsername] = useState<string | undefined>();
  useEffect(() => {
    const readName = () => {
      const call = localStorage.getItem('rigrun:user:callName');
      const full = localStorage.getItem('rigrun:user:displayName');
      setUsername(call || full || undefined);
    };
    readName();
    // Cross-tab updates fire the native `storage` event; same-window updates
    // from Settings fire our CustomEvent. Listen to both.
    window.addEventListener('storage', readName);
    window.addEventListener('rigrun:user:displayName-changed', readName);
    return () => {
      window.removeEventListener('storage', readName);
      window.removeEventListener('rigrun:user:displayName-changed', readName);
    };
  }, []);

  // Bridge HTML preview events from CodeBlock to content panel store
  useEffect(() => {
    function handlePreviewHtml(e: Event) {
      const detail = (e as CustomEvent<{ html: string }>).detail;
      if (detail?.html) {
        useContentPanelStore.getState().open('html', { html: detail.html });
      }
    }
    window.addEventListener('rigrun:preview-html', handlePreviewHtml);
    return () => window.removeEventListener('rigrun:preview-html', handlePreviewHtml);
  }, []);

  // ---------------------------------------------------------------------------
  // Mobile responsive: show sidebar OR chat, not both
  // ---------------------------------------------------------------------------
  const isMobile = useIsMobile();
  const [mobileShowChat, setMobileShowChat] = useState(false);
  const prevActiveIdRef = useRef<string | undefined>(undefined);

  // When activeConversation.id changes to a new non-null value on mobile, show chat
  useEffect(() => {
    if (!isMobile) return;
    const currentId = activeConversation?.id;
    if (currentId && currentId !== prevActiveIdRef.current) {
      setMobileShowChat(true);
    }
    if (!currentId) {
      setMobileShowChat(false);
    }
    prevActiveIdRef.current = currentId;
  }, [isMobile, activeConversation?.id]);

  const handleMobileBack = useCallback(() => {
    setMobileShowChat(false);
    // Reset ref so re-selecting the same conversation works
    prevActiveIdRef.current = undefined;
  }, []);

  const { sendMessage, regenerateResponse, isStreaming: isStreamingAny, streamingConvId, cancel, lastRoutingInfo } = useSendMessageContext();
  // Only lock input for the conversation that's actually streaming (not all conversations).
  const isStreaming = isStreamingAny && streamingConvId === activeConversation?.id;

  // Derive the streaming message ID from the messages array so the MessageList
  // can mark the correct bubble as streaming (shows cursor + typing indicator).
  const streamingMsgId = useMemo(() => {
    if (!isStreaming) return null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as Message;
      if (m.id.startsWith('streaming-') && m.role === 'assistant') {
        return m.id;
      }
    }
    return null;
  }, [isStreaming, messages]);

  // Routing override toast
  const [routingToast, setRoutingToast] = useState<string | null>(null);
  useEffect(() => {
    if (!lastRoutingInfo) return;
    if (lastRoutingInfo.override) {
      // P0-90: name the reason that actually fired. This used to say
      // "Cloud unavailable, using local model" for three of the four tokens
      // the server emits -- including paranoid_mode, which is the user's own
      // setting working, and audit_unavailable, which is a compliance refusal.
      // The mapping lives in @/lib/routing-reasons so the per-message routing
      // badge cannot word the same decision differently.
      setRoutingToast(routingOverrideMessage(lastRoutingInfo.reason, lastRoutingInfo.tier));
      const timer = setTimeout(() => setRoutingToast(null), 4000);
      return () => clearTimeout(timer);
    }
    // Always show tier info briefly
    setRoutingToast(null);
  }, [lastRoutingInfo]);

  // Fetch conversations once on mount
  const hasFetched = useRef(false);
  useEffect(() => {
    if (!hasFetched.current) {
      hasFetched.current = true;
      useConversationStore.getState().fetchConversations();
    }
  }, []);

  // Create a new conversation (with default classification from privacy settings)
  const handleNewChat = useCallback(() => {
    let classification: 'UNCLASSIFIED' | 'CUI' | 'FOUO' | undefined;
    try {
      const stored = localStorage.getItem('rigrun:privacy:defaultClassification');
      if (stored) {
        const val = JSON.parse(stored) as string;
        if (val === 'UNCLASSIFIED' || val === 'CUI' || val === 'FOUO') {
          classification = val;
        }
      }
    } catch { /* ignore */ }
    createConversation({
      title: 'New Chat',
      model: useConversationStore.getState().pendingModel || 'auto',
      ...(classification ? { classification } : {}),
    }).catch(() => {
      // Error captured in store
    });
  }, [createConversation]);

  // Send a message, creating a conversation first if none is active.
  // The LLM-based auto-titler in useSendMessage will generate a real title
  // after the first assistant response completes.
  const handleSend = useCallback(
    async (text: string, fileIds?: string[], metadata?: SendMetadata) => {
      // Build mode takes over the send entirely: the goal goes to the agentic
      // stack, which reports through BuildRunCard rather than the message
      // stream. Returning early keeps it out of the conversation transcript,
      // because a run is not a chat turn and persisting it as one would put
      // unverified code into the model's future context as if it were an
      // accepted answer.
      if (metadata?.buildMode && text.trim()) {
        // A build must have a conversation to live in — that IS where it
        // renders and how the user returns to it. Starting one from a fresh
        // page used to skip conversation creation entirely and produce a build
        // with no home, visible nowhere.
        let buildConvId = useConversationStore.getState().activeConversationId;
        if (!buildConvId) {
          try {
            const conv = await createConversation({
              title: text.trim().slice(0, 60),
              model: useConversationStore.getState().pendingModel || 'auto',
            });
            buildConvId = conv.id;
          } catch {
            useToastStore
              .getState()
              .addToast('error', 'Could not create a conversation for this build.');
            return;
          }
        }
        buildParentRef.current = null;
        try {
          const asked = await useConversationStore
            .getState()
            .addMessage({ role: 'user', content: { type: 'text', text: text.trim() } });
          buildParentRef.current = asked.id;
        } catch {
          // The plan still runs; the transcript entry is not worth blocking on.
        }
        void useBuildRunStore
          .getState()
          .startPlan(text.trim(), buildConvId ?? undefined, undefined, metadata.repoRoot);
        return;
      }

      // Note: there is no composer scoping. The assistant reaches into the
      // build with tools (BuildStatus / BuildReadFile / BuildTest), so a
      // question about a build is an ordinary chat turn and nothing has to
      // decide, invisibly, where the message should go.

      const store = useConversationStore.getState();
      let convId = store.activeConversationId;
      if (!convId) {
        const model = store.pendingModel || 'auto';
        let classification: 'UNCLASSIFIED' | 'CUI' | 'FOUO' | undefined;
        try {
          const stored = localStorage.getItem('rigrun:privacy:defaultClassification');
          if (stored) {
            const val = JSON.parse(stored) as string;
            if (val === 'UNCLASSIFIED' || val === 'CUI' || val === 'FOUO') {
              classification = val;
            }
          }
        } catch { /* ignore */ }
        try {
          const provisionalTitle = buildProvisionalTitle(text);
          const conv = await createConversation({
            title: provisionalTitle || 'New Chat',
            model,
            ...(classification ? { classification } : {}),
          });
          if (provisionalTitle) {
            markProvisionalTitle(conv.id, provisionalTitle);
          }
          convId = conv.id;
        } catch {
          useToastStore.getState().addToast('error', 'Could not connect to backend. Please check that the server is running.');
          return;
        }
      }
      await sendMessage(text, undefined, fileIds, metadata);
    },
    [createConversation, sendMessage],
  );

  // T5-F1: Re-fire a failed assistant response. The error bubble lives in the
  // slot the assistant message would have occupied — `errorId` points at it
  // (it's the failed assistant message's id). We walk back to find the user
  // turn that prompted it, then call regenerateResponse so the backend
  // re-generates an assistant reply WITHOUT creating a duplicate user
  // message. If we can't pin the prompt down by errorId (orphan failure),
  // we fall back to the most recent user message in the conversation.
  const handleRetry = useCallback(
    (errorId?: string) => {
      let userMsg: Message | undefined;
      if (errorId) {
        const idx = messages.findIndex((m) => m.id === errorId);
        if (idx > 0) {
          for (let i = idx - 1; i >= 0; i--) {
            if (messages[i].role === 'user') {
              userMsg = messages[i];
              break;
            }
          }
        }
      }
      if (!userMsg) {
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role === 'user') {
            userMsg = messages[i];
            break;
          }
        }
      }
      if (!userMsg) return;
      void regenerateResponse(userMsg.id, {});
    },
    [messages, regenerateResponse],
  );

  const toastStyle: CSSProperties = {
    position: 'fixed',
    bottom: '5rem',
    left: '50%',
    transform: `translateX(-50%) translateY(${routingToast ? '0' : '1rem'})`,
    opacity: routingToast ? 1 : 0,
    transition: 'all 300ms ease-out',
    pointerEvents: 'none',
    zIndex: 50,
    backgroundColor: 'var(--c-bg-surface)',
    border: '1px solid var(--c-border)',
    borderRadius: '0.75rem',
    padding: '0.5rem 1rem',
    color: 'var(--c-accent)',
    fontSize: '0.75rem',
    fontWeight: 500,
    display: 'flex',
    alignItems: 'center',
    gap: '0.5rem',
    boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
  };

  // On mobile: hide sidebar when viewing chat, hide chat when viewing sidebar
  const sidebarStyle: CSSProperties | undefined = useMemo(() => {
    if (!isMobile) return undefined;
    if (mobileShowChat) return { display: 'none' };
    // Mobile sidebar: wrapper fills screen width; CSS class forces aside to match
    return { width: '100%', minWidth: '100%', maxWidth: '100%' } as CSSProperties;
  }, [isMobile, mobileShowChat]);

  const mainStyle: CSSProperties | undefined = useMemo(() => {
    if (!isMobile) return undefined;
    if (!mobileShowChat) return { display: 'none' };
    return undefined;
  }, [isMobile, mobileShowChat]);

  return (
    <div className="flex flex-col h-dvh w-screen overflow-hidden" style={{ height: '100dvh', backgroundColor: 'var(--c-bg-primary)' }}>
      {/* Wave 3E: Global offline banner */}
      <OfflineBanner />
      {/* P3-39: an incomplete setup is visible in the app. */}
      <SetupIncompleteBanner />
      {/* Auto-updater notification banner */}
      <UpdateNotification />
      <div className="flex flex-1 min-h-0">
      <div style={sidebarStyle} className={isMobile && !mobileShowChat ? 'mobile-sidebar-full' : ''}>
        <Sidebar />
      </div>
      <main id="main-content" className="flex flex-1 flex-col min-w-0 h-full" style={mainStyle}>
        {/* PARITY 5.1. Projects is a full-pane view and used to be
            mounted inside the sidebar, where its card grid had 170px to
            work with and the main pane never changed. The sidebar stays
            put, so the nav is still there to leave by.

            PARITY 6.8: the Artifacts gallery renders here too now. It used
            to be the exception this comment pointed at -- a hard navigation
            to /artifacts that took the whole shell with it. */}
        {projectsOpen ? (
          <ProjectDashboard onClose={closeProjects} />
        ) : artifactsOpen ? (
          <ArtifactsGallery
            embedded
            onLeave={closeArtifacts}
            onOpenConversation={(convId, artifactId) => {
              closeArtifacts();
              void openArtifactInChat(convId, artifactId);
            }}
          />
        ) : (
        <ChatLayout
          messages={messages}
          isLoading={isLoading}
          isStreaming={isStreaming}
          streamingMessageId={streamingMsgId}
          username={username}
          conversationId={activeConversation?.id}
          conversationTitle={activeConversation?.title}
          conversationModel={activeConversation?.model}
          conversationClassification={activeConversation?.classification}
          /* P3-149: the chat header declares a Share button and a Share menu
             item, both rendered only when `onShareConversation` is defined,
             and this -- the only caller ChatLayout has ever had -- did not
             pass it. Share was therefore invisible in the chat view, leaving
             the sidebar right-click menu as the sole entry point, which a
             keyboard-only user cannot reach: the ContextMenu key opens that
             menu but leaves focus on the row, and Tab walks past without
             entering. The header control is an ordinary button in the tab
             order. */
          onShareConversation={
            activeConversation
              ? () => openShareDialog(activeConversation.id, activeConversation.title)
              : undefined
          }
          onSend={handleSend}
          onStop={cancel}
          onRetry={handleRetry}
          onNewChat={handleNewChat}
          onBack={isMobile ? handleMobileBack : undefined}
        />
        )}
      </main>
      {!isMobile && <ContentPanel />}

      {/* Routing override toast */}
      <div style={toastStyle} role="status" aria-live="polite">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </svg>
        {routingToast}
      </div>

      {/* Global toast notifications */}
      <ToastContainer />
      </div>
    </div>
  );
}
