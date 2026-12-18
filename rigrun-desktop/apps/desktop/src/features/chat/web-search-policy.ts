// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Web search egress policy (FINISH.md P0-94, P3-64, P3-134)
//
// One place that answers "will this send reach an external search engine?".
//
// Three things were true at once before this existed:
//
//   1. Web search was on by default and the CLOSED composer said nothing about
//      it, in a product whose landing screen reads "Local-First AI Assistant".
//   2. The CUI footer promised "Stays on this device -- never sent to the
//      cloud" on the same screen as a control that contradicted it.
//   3. Air-gapped mode really did refuse the search server-side
//      (WEB_SEARCH_BLOCKED | reason=paranoid_mode) while the + menu went on
//      showing Web search checked and enabled -- the control and the
//      enforcement disagreed, and the UI sided with the control.
//
// The rules below are the CLIENT statement of what the server already
// enforces, so that the composer can only ever be more conservative than the
// backend, never less:
//
//   - go-server webSearchEgressAllowed(): anything above UNCLASSIFIED is
//     refused (NIST AC-4). ParseClassification maps FOUO -> CUI, so "not
//     UNCLASSIFIED" is exactly the server's ceiling.
//   - go-server performWebSearch(): paranoid/offline mode refuses (SC-7).
//
// This is a display and request-shaping layer, NOT the enforcement. The server
// gate stays where it is; if the two ever disagree the server wins, and it can
// only ever say no to something this said yes to.
// ---------------------------------------------------------------------------

import { ROUTING_REASON } from '@/lib/routing-reasons';

/**
 * Why an external search may not happen, named the way the server names it.
 *
 * These are the same two tokens go-server logs on the refusal —
 * `WEB_SEARCH_BLOCKED | reason=classification_override` and
 * `WEB_SEARCH_BLOCKED | reason=paranoid_mode` — reused rather than reinvented,
 * so grepping either token finds both ends of the decision.
 */
export type WebSearchBlockReason =
  | typeof ROUTING_REASON.CLASSIFICATION
  | typeof ROUTING_REASON.PARANOID;

export interface WebSearchPolicyInput {
  /** What the composer's Web search control is set to for this message. */
  requested: boolean;
  /**
   * The active conversation's marking. The backend round-trips these
   * lowercase ("cui") on read and the frontend writes them uppercase, so this
   * is compared case-insensitively rather than against an enum.
   */
  classification?: string | null;
  /** Offline / paranoid mode, as the sidebar shield and Settings -> Routing set it. */
  airGapped: boolean;
}

export interface WebSearchPolicyResult {
  /** What the user's control says, unchanged. */
  requested: boolean;
  /**
   * Why policy forbids external search right now, independent of whether the
   * user asked for it. A disabled control that cannot say why is the defect
   * this field exists to prevent.
   */
  blockedBy: WebSearchBlockReason | null;
  /** True only when this send will actually reach an external search engine. */
  effective: boolean;
}

/**
 * Decide whether this send may reach an external search engine.
 *
 * Classification is checked before air-gap for the same reason the server
 * checks AC-4 before SC-7: a marking is a property of the content and travels
 * with it, while offline mode is a property of this machine right now. When
 * both apply the marking is the more durable thing to tell the user.
 */
export function webSearchPolicy({
  requested,
  classification,
  airGapped,
}: WebSearchPolicyInput): WebSearchPolicyResult {
  let blockedBy: WebSearchBlockReason | null = null;

  const marking = classification?.trim().toUpperCase();
  // No marking at all is not the same as UNCLASSIFIED, but it is what the
  // server already treats an absent X-Classification as, so treating it as
  // unblocked here keeps the two ends telling the same story.
  if (marking && marking !== 'UNCLASSIFIED') {
    blockedBy = ROUTING_REASON.CLASSIFICATION;
  } else if (airGapped) {
    blockedBy = ROUTING_REASON.PARANOID;
  }

  return {
    requested,
    blockedBy,
    effective: requested && blockedBy === null,
  };
}
