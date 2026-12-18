// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { apiFetch } from '@/lib/api';
import { DEMO_MODE } from '@/lib/demo-mode';
import i18n from '@/lib/i18n';
import {
  classificationCheckForShare,
  sanitizeConversationIdForAPI,
  sanitizeShareIdForAPI,
} from '@/lib/classification-guard';

// ---------------------------------------------------------------------------
// share-utils
//
// Share API utilities for creating, revoking, and querying share links
// for conversations. Share links support expiry, optional password
// protection, and view-only permissions.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ShareExpiry = '1h' | '24h' | '7d' | '30d' | 'never';

export type SharePermission = 'view';

export interface ShareLink {
  id: string;
  conversation_id: string;
  url: string;
  expires_at: string | null;
  has_password: boolean;
  permission: SharePermission;
  created_at: string;
  view_count: number;
  /**
   * True when the URL points at a loopback address, so it opens only on this
   * computer. Computed by the server, which is the only party that knows the
   * host the link was built from. See P3-123.
   */
  local_only: boolean;
}

export interface CreateShareLinkRequest {
  expiry: ShareExpiry;
  password?: string;
  permission?: SharePermission;
}

export interface ShareStatus {
  is_shared: boolean;
  share_links: ShareLink[];
  /**
   * Whether a link generated right now would open only on this computer.
   * Answered before any link exists so the dialog can say where the URL
   * reaches before it auto-copies one to the clipboard. See P3-123.
   */
  local_only: boolean;
}

// ---------------------------------------------------------------------------
// Expiry label helper
// ---------------------------------------------------------------------------

export const EXPIRY_OPTIONS: { value: ShareExpiry; label: string }[] = [
  { value: '1h', label: '1 hour' },
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: 'never', label: 'Never expires' },
];

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------

// Re-export for use by share-dialog
export { classificationCheckForShare } from '@/lib/classification-guard';

// ---------------------------------------------------------------------------
// Whether this BUILD can share at all
// ---------------------------------------------------------------------------

/**
 * Thrown when this BUILD cannot share, as opposed to this share failing.
 *
 * The sibling of export-utils.ts's ExportUnavailableError, and deliberately a
 * distinct class: a caller that wants to tell "the product does not offer this
 * here" apart from "the server said no" must not have to read a message.
 */
export class ShareUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ShareUnavailableError';
  }
}

/**
 * Why this build cannot share, or null when it can.
 *
 * FINISH.md P0-155 -- share carried the same hole P0-149 found in export, from
 * the same two causes, and nobody had looked because the two features live in
 * different files.
 *
 * The demo build is a real deployment: .github/workflows/deploy-demo.yml
 * publishes it to GitHub Pages, and its entire backend is lib/
 * demo-fetch-interceptor.ts, an in-page fetch shim. That shim has no route for
 * /conversations/{id}/share in ANY method, so an unmatched request logs
 * "[demo] unmatched POST" and answers 404 -- which is the correct answer and
 * not the one a stranger saw.
 *
 * They never got that far. Demo conversations are seeded as demo-conv-1..8
 * (lib/demo-data.ts) and minted as `demo-${Date.now()}-${n}`
 * (lib/demo-conversation-manager.ts), and validateConversationId() accepts only
 * a UUID or conv_ + 16 hex. sanitizeConversationIdForAPI() throws ABOVE the
 * fetch in all three functions below, so in the published demo:
 *
 *   - OPENING the share dialog put `Invalid conversation ID format:
 *     "demo-conv-1". Expected UUID or conv_ prefix.` in its error slot, before
 *     a single control was touched. getShareStatus is called from the open
 *     effect, so this was not even a click away.
 *   - Generate Share Link then threw the same sentence again.
 *
 * A sentence about a regex, shown to somebody evaluating the product, for a
 * button that could never have worked.
 *
 * WHAT THIS FIX DELIBERATELY IS NOT (both copied from P0-149, both load-bearing)
 *
 *   NOT a widened id guard. validateConversationId() is the SIDE-H04
 *   path-traversal defence; these ids are interpolated into API URLs. Making
 *   the demo's ids acceptable would trade a dead button for a live hole in the
 *   shipped app, which is the worse of the two by a wide margin.
 *
 *   NOT a stubbed share route in the interceptor. A link minted in a page that
 *   is discarded on refresh addresses no server, cannot be opened by anybody,
 *   counts no views and cannot be revoked -- and share's whole promise is about
 *   who can reach the content and how you take it back. Forging one so the
 *   button lights up is exactly the fallback this repo forbids: a capability is
 *   proven by a completed round-trip or it is not offered.
 *
 * WHAT THE SENTENCE HAS TO DO
 *
 * Say what the demo is and what the real app does -- and NOT send the reader
 * off to a terminal or a website to find out. RigRun does not hand out
 * homework, so this names the capability and stops.
 *
 * This is deliberately NOT "the browser". Browser mode against a real backend
 * shares end to end; only the serverless build is out.
 */
export function shareUnavailableReason(): string | null {
  if (!DEMO_MODE) return null;
  // Wave 44 close. These two sentences arrived hardcoded and i18n-gate caught
  // them, which is a regression to convert rather than a baseline to absorb.
  // They resolve through the DEFAULT i18next instance rather than a hook
  // because this is a plain module -- the share dialog's open effect calls it
  // before any component of its own has mounted. `lib/i18n` is imported for
  // the same reason `lib/use-translation` imports it: `t` is unusable until
  // that module's `init` has run, and a key that resolves to itself renders,
  // typechecks and looks like a translation bug rather than a missing
  // bootstrap. Read at CALL time, so switching language re-reads it.
  return `${i18n.t('sidebar:share.demoUnavailable')} ${i18n.t('sidebar:share.demoInApp')}`;
}

/** Throw if this build cannot share. Called first by every function below. */
function assertShareAvailable(): void {
  const reason = shareUnavailableReason();
  if (reason) throw new ShareUnavailableError(reason);
}

/**
 * Create a new share link for a conversation.
 *
 * W5-ExportShare: SIDE-H04 fix -- validate conversationId as UUID v4.
 *
 * P0-108: the password is sent as the user typed it. SIDE-H05 used to replace
 * it here with `hashSharePassword(password, conversationId)` --
 * SHA-256(SHA-256(conversationId) + password) -- and the server bcrypted THAT.
 * Nothing else in the product ever computed that digest, so the value the
 * server would accept was never displayed, could not be typed, and could not be
 * derived by a recipient who does not know the conversation id. Verified live:
 * the typed password returned 401 from GET /share/{id} and only the hex digest
 * returned 200, which means ticking "Require password" produced a link with no
 * openable form.
 *
 * The pre-hash was defence in depth against nothing it could reach: the salt
 * was a public identifier, the transport is loopback, and the server hashes
 * with bcrypt on arrival either way. What it did reach was the one thing the
 * feature promises.
 */
export async function createShareLink(
  conversationId: string,
  req: CreateShareLinkRequest,
): Promise<ShareLink> {
  // P0-155. First, because a build with no server to serve or revoke a link
  // cannot share, and the refusal must not depend on the caller having read
  // shareUnavailableReason() or on how far the dialog got.
  assertShareAvailable();

  // SIDE-H04: Validate and sanitize conversationId
  const safeId = sanitizeConversationIdForAPI(conversationId);

  const body: CreateShareLinkRequest = { ...req };

  return apiFetch<ShareLink>(
    `/conversations/${safeId}/share`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  );
}

/**
 * Revoke (delete) an existing share link.
 *
 * W5-ExportShare: SIDE-H04 fix -- validate conversationId as UUID v4.
 */
export async function revokeShareLink(
  conversationId: string,
  shareLinkId: string,
): Promise<void> {
  // P0-155. A revoke that quietly "succeeds" with no server is worse than a
  // share that quietly fails: it tells the user a link is dead.
  assertShareAvailable();

  const safeConvId = sanitizeConversationIdForAPI(conversationId);
  const safeShareId = sanitizeShareIdForAPI(shareLinkId);
  return apiFetch<void>(
    `/conversations/${safeConvId}/share/${safeShareId}`,
    { method: 'DELETE' },
  );
}

/**
 * Get the current sharing status of a conversation.
 *
 * W5-ExportShare: SIDE-H04 fix -- validate conversationId as UUID v4.
 */
export async function getShareStatus(
  conversationId: string,
): Promise<ShareStatus> {
  // P0-155. It THROWS rather than answering `{ is_shared: false, local_only:
  // false }`, which is the tempting shape and the wrong one: that is a claim
  // about a server nobody asked, and `local_only: false` is the reading that
  // says a link WOULD leave this computer. A fabricated negative is still a
  // fabrication.
  assertShareAvailable();

  const safeId = sanitizeConversationIdForAPI(conversationId);
  return apiFetch<ShareStatus>(
    `/conversations/${safeId}/share`,
  );
}

/**
 * Copy text to the clipboard with a fallback for older browsers.
 *
 * FIX(T-42): The primary path uses the async Clipboard API which never
 * touches the DOM.  The textarea fallback is hardened with aria-hidden,
 * tabIndex=-1, and is removed immediately after the copy to minimise
 * content exposure.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  // Primary: async Clipboard API (no DOM exposure)
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to textarea fallback
    }
  }

  // Fallback for environments where clipboard API is unavailable
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    // Hide from layout, assistive tech, and tab order
    textarea.setAttribute('aria-hidden', 'true');
    textarea.setAttribute('tabindex', '-1');
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '-9999px';
    textarea.style.opacity = '0';
    textarea.style.width = '0';
    textarea.style.height = '0';
    textarea.style.overflow = 'hidden';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    document.body.removeChild(textarea);
    return true;
  } catch {
    return false;
  }
}
