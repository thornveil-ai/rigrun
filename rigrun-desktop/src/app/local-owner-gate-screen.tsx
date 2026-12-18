// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

// ---------------------------------------------------------------------------
// What a LOCAL install shows instead of a sign-in form.
//
// FINISH.md P0-175 and P0-171, which are one screen because they are one
// journey. P0-161 removed the credential form for a server that is STILL
// STARTING. Three ways to reach the same wall survived it, and all three end
// with a person looking at an email and password field for `local-owner` — an
// account whose password is 47 random characters in local-credential.json,
// which they have never seen and cannot be told:
//
//   server-absent   Nothing is listening. The bundled binary is missing, the
//                   port could not be taken, or the server is switched off.
//                   P0-175: an operator whose remote server is down still gets
//                   the form, correctly. A local install gets this instead.
//   signing-in      The server is up and RigRun is signing itself in. A few
//                   hundred milliseconds, during which the form used to flash.
//   no-credential   The server answered but has not provisioned this machine's
//                   credential, so the silent sign-in failed.
//   signed-out      P0-171. Sign out is the only escape from the lock screen,
//                   and `localOwnerSignedIn` suppresses the silent sign-in
//                   after the first success — so the user landed on the form
//                   for a password that does not exist in any human's hands.
//
// THE RULE. Every one of these renders a NEXT ACTION, and never only a
// spinner. "Waiting forever" is the failure being repaired, so a screen with
// nothing to press is the same defect wearing a different label.
//
// AND THE SIGN-IN FORM IS STILL ONE CLICK AWAY, from every reason, through
// `onUseAnotherServer`. That is not a hedge. Mode detection reads a preference
// and preferences can be missing, corrupt or mid-migration; if this screen ever
// appears on an operator's install, the deployment P0-71 was filed for must not
// be locked out by the fix for P0-175. A wrong guess costs a click here. It
// used to cost the whole app.
//
// Its own module rather than a component inside page.tsx: Next's App Router
// forbids arbitrary named exports from app/page.tsx, so a component living
// there cannot be imported by its own test — the same reason
// backend-starting-screen.tsx and setup-incomplete-banner.tsx are separate.
// ---------------------------------------------------------------------------

import { useTranslation } from '@/lib/use-translation';

// FOUR OF THESE ARE NEW, AND THEY REPLACE ONE — FINISH.md P0-1760.
//
// `no-credential` used to stand for every way the silent sign-in could fail.
// The main process distinguishes seven and writes a correct sentence for four
// of them; all seven arrived here as one word and rendered the sentence written
// for a MISSING credential: "Trying again usually works once the server has
// finished provisioning." Measured in the packaged app against a malformed
// credential, that sentence is false and the Try again button beside it can
// never succeed -- four presses changed nothing -- because go-server's
// `localowner.Ensure` deliberately refuses to re-mint over a file it cannot
// parse.
//
// The split is by WHAT THE PERSON CAN DO, which is the only thing a screen is
// for, and no two of these five share an answer:
//
//	no-credential          wait. The server may still be provisioning.
//	credential-unreadable  the file is there and could not be read. Waiting MAY
//	                       help (a transient lock); nothing else here can.
//	credential-unusable    the file is there and is not usable. Waiting can
//	                       never help. RigRun re-issues it, in the app.
//	credential-refused     the server was handed the credential and said no.
//	server-silent          nothing answered, so nothing was checked at all.
export type LocalOwnerGateReason =
  | 'server-absent'
  | 'signing-in'
  | 'no-credential'
  | 'credential-unreadable'
  | 'credential-unusable'
  | 'credential-refused'
  | 'server-silent'
  | 'signed-out';

export interface LocalOwnerGateScreenProps {
  reason: LocalOwnerGateReason;
  /** The address nothing answered at. Omitted when it is not known. */
  url?: string;
  /**
   * The port VALUE the user supplied that could not be used — `not-a-port`,
   * `9999`, or the list of ports that were tried and found busy.
   *
   * FINISH.md P3-279, and it takes precedence over `url` wherever both exist.
   *
   * 39D checked this screen in the packaged app with RIGRUN_BACKEND_PORT set to
   * `not-a-port` and found it naming `http://localhost:8787/health` first, then
   * a randomly allocated port, and never `not-a-port`. Both numbers were real
   * and neither was the user's: 8787 is the DEFAULT the base URL falls back to
   * when port resolution fails, so the screen was reporting its own fallback as
   * the fault and sending the reader to investigate a port they had never typed.
   *
   * Naming a port the user did not supply, in an error about a port, is worse
   * than naming none — a person who checks 8787 finds nothing wrong with it and
   * has learned nothing, whereas a person told only "the server did not start"
   * at least goes looking in the right place. So when this is present the screen
   * leads with it and does NOT render the address: there is nothing informative
   * about an address that was never tried.
   */
  offendingPort?: string;
  /** The server's own last sentence about itself, verbatim, when there is one. */
  detail?: string;
  /** Local mode with the bundled server explicitly switched off in this profile. */
  bundledServerDisabled?: boolean;
  /** The primary action is in flight. */
  busy?: boolean;
  /** A previous press of the primary action changed nothing. Say so. */
  retriedWithoutChange?: boolean;
  onPrimaryAction: () => void;
  /** Reveal the ordinary sign-in form. The P0-71 path, kept reachable. */
  onUseAnotherServer: () => void;
}

/**
 * Every key below is a LITERAL argument to t(), and the three functions are a
 * switch rather than one `Record<LocalOwnerGateReason, string>` of key strings.
 * A lookup table reads tidier and is invisible to a static scanner: i18n-gate
 * refuses keys that no t() call references, because an orphan key and a key
 * reached only through a variable are the same thing to it — which is how the
 * locale scaffold rotted the first time. backend-starting-screen.tsx says the
 * same beside its own switch; this file learned it the same way, by failing the
 * gate on its first run.
 */
type T = (key: string, vars?: Record<string, unknown>) => string;

function titleFor(reason: LocalOwnerGateReason, t: T): string {
  switch (reason) {
    case 'server-absent':
      return t('localGate.titleServerAbsent');
    case 'signing-in':
      return t('localGate.titleSigningIn');
    case 'no-credential':
      return t('localGate.titleNoCredential');
    case 'credential-unreadable':
      return t('localGate.titleCredentialUnreadable');
    case 'credential-unusable':
      return t('localGate.titleCredentialUnusable');
    case 'credential-refused':
      return t('localGate.titleCredentialRefused');
    case 'server-silent':
      return t('localGate.titleServerSilent');
    case 'signed-out':
    default:
      return t('localGate.titleSignedOut');
  }
}

function bodyFor(
  reason: LocalOwnerGateReason,
  url: string | undefined,
  offendingPort: string | undefined,
  t: T,
): string {
  switch (reason) {
    case 'server-absent':
      // THREE keys, in strict precedence, and the order is the fix (P3-279).
      //
      //   the value that failed   the user typed it; it is the whole answer
      //   the address probed      nothing was supplied, so where we looked is
      //                           the most useful fact available
      //   neither                 say so plainly rather than "at undefined"
      //
      // The failing value wins over the address because they are not two views
      // of one fact. When a supplied port is rejected, no address was ever
      // tried: `url` on that path is the DEFAULT the base URL fell back to, and
      // printing it invites the reader to go and investigate a port that is not
      // involved. Separate keys rather than one interpolated string for the same
      // reason as before — an absent value must not be able to render as the
      // word "undefined" inside a sentence about ports.
      if (offendingPort) return t('localGate.bodyPortRefused', { port: offendingPort });
      return url
        ? t('localGate.bodyServerAbsentAt', { url })
        : t('localGate.bodyServerAbsent');
    case 'signing-in':
      return t('localGate.bodySigningIn');
    case 'no-credential':
      return t('localGate.bodyNoCredential');
    case 'credential-unreadable':
      return t('localGate.bodyCredentialUnreadable');
    case 'credential-unusable':
      return t('localGate.bodyCredentialUnusable');
    case 'credential-refused':
      return t('localGate.bodyCredentialRefused');
    case 'server-silent':
      return t('localGate.bodyServerSilent');
    case 'signed-out':
    default:
      return t('localGate.bodySignedOut');
  }
}

/**
 * The primary button's verb, or null when the state has no primary action.
 *
 * 'signing-in' is the only null, and it is bounded: it ends when the sign-in
 * resolves, either into the app or into 'no-credential', which has a button.
 * It is still not a dead end while it lasts, because the sign-in-elsewhere
 * escape below renders under every reason including this one.
 */
function actionFor(reason: LocalOwnerGateReason, t: T): string | null {
  switch (reason) {
    case 'server-absent':
      return t('localGate.actionCheckAgain');
    case 'no-credential':
    case 'credential-unreadable':
    case 'credential-refused':
    case 'server-silent':
      // Try again is honest for these four and ONLY these four, because in each
      // of them something could genuinely have changed since the last attempt:
      // the server may have finished provisioning; the lock on the file may
      // have gone; a server that has just restarted re-registers the account
      // from the same file, so a refusal during that window clears by itself;
      // a silent server may have answered.
      return t('localGate.actionTryAgain');
    case 'credential-unusable':
      // NOT Try again, and this is the point of the whole split. FINISH.md
      // P0-1761: the file will not become parseable by being read a second
      // time, and `localowner.Ensure` refuses it every time -- so the retry
      // this screen used to offer could not have worked on any press. The cure
      // is the one the server's own log names, performed here, in the app,
      // because RigRun does its own setup.
      return t('localGate.actionReissueCredential');
    case 'signed-out':
      return t('localGate.actionSignBackIn');
    case 'signing-in':
    default:
      return null;
  }
}

export function LocalOwnerGateScreen({
  reason,
  url,
  offendingPort,
  detail,
  bundledServerDisabled = false,
  busy = false,
  retriedWithoutChange = false,
  onPrimaryAction,
  onUseAnotherServer,
}: LocalOwnerGateScreenProps) {
  const { t } = useTranslation('common');
  const title = titleFor(reason, t);
  const body = bodyFor(reason, url, offendingPort, t);
  const action = actionFor(reason, t);

  return (
    <div
      className="flex h-screen w-screen items-center justify-center"
      style={{ backgroundColor: 'var(--c-bg-primary)' }}
      role="status"
      aria-live="polite"
      data-testid="local-owner-gate"
      data-reason={reason}
      {...(offendingPort ? { 'data-offending-port': offendingPort } : {})}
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

        <span className="text-base font-medium" style={{ color: 'var(--c-text-primary)' }}>
          {title}
        </span>

        <p className="text-sm" style={{ color: 'var(--c-text-secondary)' }}>
          {body}
        </p>

        {bundledServerDisabled && (
          <p className="text-sm" style={{ color: 'var(--c-text-secondary)' }}>
            {t('localGate.bundledServerDisabled')}
          </p>
        )}

        {/* The server's own sentence, verbatim, when it managed to say one
            before it stopped answering. Our paraphrase of a fact that already
            has an owner would be a second copy free to disagree with it. */}
        {detail && (
          <p className="text-xs" style={{ color: 'var(--c-text-tertiary, var(--c-text-secondary))' }}>
            {detail}
          </p>
        )}

        {retriedWithoutChange && (
          <p
            className="text-xs"
            style={{ color: 'var(--c-text-tertiary, var(--c-text-secondary))' }}
            data-testid="local-owner-gate-still-failing"
          >
            {t('localGate.stillNothing')}
          </p>
        )}

        {action && (
          <button
            type="button"
            onClick={onPrimaryAction}
            disabled={busy}
            data-testid="local-owner-gate-primary"
            className="rounded-md px-4 py-2 text-sm font-semibold"
            style={{
              border: '1px solid color-mix(in srgb, var(--c-accent) 40%, transparent)',
              color: 'var(--c-accent)',
              backgroundColor: 'transparent',
              cursor: busy ? 'default' : 'pointer',
              opacity: busy ? 0.6 : 1,
            }}
          >
            {busy ? t('localGate.actionWorking') : action}
          </button>
        )}

        {/* P0-71 stays reachable from every one of these states. */}
        <button
          type="button"
          onClick={onUseAnotherServer}
          data-testid="local-owner-gate-use-another-server"
          className="text-xs"
          style={{
            background: 'none',
            border: 'none',
            padding: 0,
            color: 'var(--c-text-secondary)',
            textDecoration: 'underline',
            cursor: 'pointer',
          }}
        >
          {t('localGate.useAnotherServer')}
        </button>
      </div>
    </div>
  );
}
