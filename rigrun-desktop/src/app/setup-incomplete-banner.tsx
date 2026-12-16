// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useState, useEffect, useCallback } from 'react';
import { useTranslation } from '@/lib/use-translation';
import {
  probeModelReadiness,
  liveSetupState,
  type LiveSetupState,
} from '@/features/chat/model-readiness';
import {
  readSetupIncomplete,
  clearSetupIncomplete,
  type SetupIncompleteReason,
} from '@/app/setup-status';

// ---------------------------------------------------------------------------
// SetupIncompleteBanner
//
// FINISH.md P3-39 built this notice. FINISH.md P0-184 is about what it said.
//
// WHAT 39D MEASURED IN THE PACKAGED APP
// -------------------------------------
//   three local models installed -> "No chat model was installed during setup."
//   no models installed at all   -> "A chat model is installed but did not
//                                    answer a test message."
//
// Each sentence is the truth of the OTHER case, which is why it survived a full
// packaged smoke test: a merely-wrong banner gets noticed, and one that is
// wrong in a plausible direction in every configuration does not.
//
// IT IS NOT A SIGN FLIP, AND INVERTING IT WOULD HAVE MADE IT WORSE
// ----------------------------------------------------------------
// Two independent defects whose wrong answers happened to be each other's right
// answer.
//
//   1. `handleModels` in go-server/internal/server/server.go advertises the
//      CONFIGURED default model name on /v1/models whether or not that model
//      exists -- "Report the backend's actual default; we deliberately do NOT
//      advertise the routing tiers or other discovered models". The wizard
//      derived `caps.hasChat` from that list, so with nothing installed
//      `hasChat` was still true, the one-token ping failed, and it recorded
//      `model-not-responding`. A claim about INSTALLATION derived entirely from
//      a claim about CONFIGURATION.
//
//   2. When that same /v1/models call failed for its own reasons -- a 401, a
//      5s timeout -- `hasChat` went false and the wizard recorded
//      `no-chat-model`, on a machine with three models on disk. The wizard's
//      own status card already distinguishes those cases
//      (`ready.modelsUnreachable`, `ready.modelsPresentUnservable`);
//      `handleGetStarted` re-derived a coarser reason from `caps.hasChat`
//      alone and threw the distinction away.
//
// AND UNDERNEATH BOTH: IT WAS A SNAPSHOT
// --------------------------------------
// Whatever the wizard concluded, it wrote to localStorage once and this
// component read it forever. Install a model afterwards and the banner keeps
// the old complaint; stop Ollama afterwards and the banner keeps the old
// reassurance. A notice about whether the app can answer you has to be about
// NOW, so it measures now: `probeModelReadiness()` reads the four-state chat
// backend the server reports on /health, plus the two Ollama facts that license
// a claim about what is installed (binary present; API answered and listed N).
//
// The recorded marker is still consulted, in exactly one circumstance: when
// nothing could be measured at all (no preload bridge, or a backend too old to
// report `chat_backend`). Then what the wizard saw is the only evidence there
// is. Everywhere else the live answer wins, including the case where it says
// the install is fine -- in which case the stale marker is cleared rather than
// left to reappear on the next launch.
//
// Dismiss is per-session and deliberately does NOT clear the marker: the
// install is still incomplete after the user waves the banner away, and a
// notice that erases itself on one click is how the 6px amber dot happened.
// ---------------------------------------------------------------------------

/** Everything this banner can say. The union of live findings and the marker. */
type BannerReason = Exclude<LiveSetupState, 'ok' | 'pending' | 'unknown'> | SetupIncompleteReason;

function setupReasonText(t: (key: string) => string, reason: BannerReason): string {
  switch (reason) {
    case 'backend-unreachable': return t('setup.incomplete.backendUnreachable');
    case 'no-chat-model': return t('setup.incomplete.noChatModel');
    case 'model-not-responding': return t('setup.incomplete.modelNotResponding');
    case 'no-model-server': return t('setup.incomplete.noModelServer');
    case 'setup-crashed': return t('setup.incomplete.setupCrashed');
  }
}

/**
 * Exported for src/app/__tests__/setup-incomplete-banner.test.tsx. Its one
 * production caller is AuthenticatedShellInner in src/app/page.tsx, beside
 * <OfflineBanner />. Reaching it through <Home /> would mean standing up an
 * authenticated session first, which tests the auth machine, not this notice.
 */
export function SetupIncompleteBanner() {
  const { t } = useTranslation('common');
  // Starts empty and stays empty until something has been MEASURED. The old
  // version seeded itself from localStorage during render, which is how a
  // stale claim got on screen in the first place; there is no first paint here
  // in which the banner asserts anything nobody checked.
  const [reason, setReason] = useState<BannerReason | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let alive = true;
    void probeModelReadiness().then((readiness) => {
      if (!alive) return;
      const live = liveSetupState(readiness);
      if (live === 'ok') {
        // The machine can answer right now. Clear the marker rather than merely
        // hide the banner: a stale reminder over a working install is its own
        // defect, and leaving it means saying this again at the next launch.
        clearSetupIncomplete();
        setReason(null);
        return;
      }
      if (live === 'pending') {
        // The server is still sweeping for a model server. Say nothing -- and
        // do NOT clear the marker, because "still looking" is not a finding
        // that the install works. Erasing a true complaint on every backend
        // restart would be the P3-39 amber dot again, self-inflicted.
        setReason(null);
        return;
      }
      if (live === 'unknown') {
        // Nothing measurable. The wizard's record is the only evidence that
        // exists, so it is used -- and only here.
        setReason(readSetupIncomplete());
        return;
      }
      setReason(live);
    });
    return () => { alive = false; };
  }, []);

  const finishSetup = useCallback(async () => {
    // Re-arm the wizard on BOTH flags page.tsx's own checkOnboarding consults,
    // then reload into it. `setup.reset` has been on the preload bridge since
    // the wizard was written and had no caller anywhere in the app -- this is
    // its first one, which is why it is used rather than a new IPC.
    if (typeof window !== 'undefined' && 'rigrun' in window) {
      try { await window.rigrun!.preferences.delete('onboarding_completed'); } catch { /* fall through */ }
      try { await window.rigrun!.setup?.reset?.(); } catch { /* fall through */ }
    }
    try { localStorage.removeItem('rigrun_onboarding_completed'); } catch { /* fall through */ }
    // The marker itself is left alone: the wizard clears it if it succeeds and
    // rewrites it if it does not. Clearing it here would erase the reason while
    // the install is still broken.
    window.location.reload();
  }, []);

  if (!reason || dismissed) return null;

  return (
    <div
      className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 px-3 py-1.5 text-xs shrink-0"
      style={{ backgroundColor: 'var(--c-warning)', color: 'var(--c-bg-primary)' }}
      role="alert"
    >
      <span className="font-semibold">{t('setup.incompleteTitle')}</span>
      <span>{setupReasonText(t, reason)}</span>
      <button
        type="button"
        onClick={finishSetup}
        className="rounded px-2 py-0.5 font-semibold underline"
        style={{ color: 'var(--c-bg-primary)' }}
      >
        {t('setup.finish')}
      </button>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        className="rounded px-2 py-0.5 font-medium underline"
        style={{ color: 'var(--c-bg-primary)' }}
      >
        {t('setup.dismiss')}
      </button>
    </div>
  );
}
