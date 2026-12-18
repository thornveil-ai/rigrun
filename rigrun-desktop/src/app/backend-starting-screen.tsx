// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

// ---------------------------------------------------------------------------
// What the app shows while its own server is starting.
//
// FINISH.md P0-161. Before this, a launch where the server took longer than the
// desktop's 30-second budget ended on an email/password form — for a server on
// the user's own computer, whose only account is `local-owner` with a 47-random-
// character password in a JSON file, with no "create account" and no "continue
// as the owner of this machine". There was nothing to type. The only recovery
// anyone found was reloading the window; a full app restart did not clear it.
//
// The rule this encodes: A SIGN-IN FORM IS NEVER SHOWN FOR A SERVER THAT IS
// STILL STARTING. Not "shown with a warning" — not shown. It is not a thing the
// user can act on, and putting it in front of them says the app needs a
// credential from them when it does not.
//
// What is shown instead is the server's own account of itself: the phase it is
// in, in its words, and how long it has been in it. That is not decoration. A
// stranger waiting 55 seconds at a blank screen concludes the app is broken; a
// stranger watching "Looking for a model server that answers — 23s" concludes
// the app is working and something on their machine is slow, which is both true
// and actionable.
//
// Its own module rather than a component inside page.tsx: Next's App Router
// forbids arbitrary named exports from app/page.tsx, so a component living there
// cannot be imported by its own test (the same reason SetupIncompleteBanner is
// its own file, FINISH.md P3-39).
// ---------------------------------------------------------------------------

import type { BackendReadiness } from '@/lib/backend-readiness';
import { useTranslation } from '@/lib/use-translation';

/**
 * A phase identifier the server emits, turned into a sentence.
 *
 * The server already sends a `detail` written for a human, and that is what is
 * rendered. This map is the HEADLINE — four words, not a sentence — and an
 * unknown phase falls through to the server's own detail rather than to a
 * hardcoded guess, so a phase added on the server side degrades to something
 * true instead of something stale.
 */
/**
 * Every key is a LITERAL argument to t(), deliberately, rather than a lookup
 * table of key strings. A `Record<string, string>` of keys indexed by phase is
 * tidier to read and invisible to a static scanner: i18n-gate found six keys
 * that no t() call referenced and correctly refused them, because that is
 * indistinguishable from the orphan-key rot it exists to catch. A switch keeps
 * the keys greppable from both directions -- source to locale and back.
 *
 * The default arm preserves the behaviour this screen was written with: a phase
 * the server adds later degrades to the generic headline, and the server's own
 * `detail` string is rendered separately below it, so a new phase shows
 * something true rather than something stale.
 */
function phaseHeadline(phase: string | undefined, t: (key: string) => string): string {
  switch (phase) {
    case 'resolving-chat-backend':
      return t('backendStarting.phaseResolvingChatBackend');
    case 'opening-stores':
      return t('backendStarting.phaseOpeningStores');
    case 'probing-sandbox':
      return t('backendStarting.phaseProbingSandbox');
    case 'building-routes':
      return t('backendStarting.phaseBuildingRoutes');
    case 'provisioning-credential':
      return t('backendStarting.phaseProvisioningCredential');
    case 'ready':
      return t('backendStarting.phaseReady');
    default:
      return t('backendStarting.headline');
  }
}

function seconds(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  return `${Math.floor(ms / 1000)}s`;
}

/**
 * readiness is null for the moment between the window opening and the main
 * process delivering its first observation. That is a real state and it is
 * rendered as one — headline only, no elapsed counter, because there is no
 * measurement to show and inventing a zero would be a claim.
 */
export function BackendStartingScreen({ readiness }: { readiness: BackendReadiness | null }) {
  const { t } = useTranslation('common');
  const headline =
    phaseHeadline(readiness?.phase, t);
  const elapsed = readiness ? seconds(readiness.serverElapsedMs ?? readiness.watchedMs) : '';

  return (
    <div
      className="flex h-screen w-screen items-center justify-center"
      style={{ backgroundColor: 'var(--c-bg-primary)' }}
      role="status"
      aria-live="polite"
      data-testid="backend-starting-screen"
    >
      <div className="flex flex-col items-center gap-4 px-8 text-center" style={{ maxWidth: '34rem' }}>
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
            aria-hidden="true"
          >
            <path d="M12 2L2 7l10 5 10-5-10-5Z" />
            <path d="M2 17l10 5 10-5" />
            <path d="M2 12l10 5 10-5" />
          </svg>
        </div>

        <div className="flex items-baseline gap-2">
          <span className="text-base font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {headline}
          </span>
          {elapsed && (
            <span
              className="text-sm tabular-nums"
              style={{ color: 'var(--c-text-secondary)' }}
              data-testid="backend-starting-elapsed"
            >
              {elapsed}
            </span>
          )}
        </div>

        {/* The server's own sentence, verbatim. Rendering our paraphrase of it
            would be a second copy of a fact that already has an owner. */}
        {readiness?.detail && (
          <p className="text-sm" style={{ color: 'var(--c-text-secondary)' }}>
            {readiness.detail}
          </p>
        )}

        <p className="text-xs" style={{ color: 'var(--c-text-tertiary, var(--c-text-secondary))' }}>
          {t('backendStarting.noSignInNeeded')}
        </p>
      </div>
    </div>
  );
}
