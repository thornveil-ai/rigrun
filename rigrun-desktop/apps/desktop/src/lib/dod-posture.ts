// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Does this build declare itself a DoD/IL5 deployment?
//
// ONE predicate, read by every surface that should differ between a government
// deployment and the public AGPL desktop. Written because the alternative --
// each surface testing the env var itself -- is how the AC-8 defect happened:
// `P0-73` removed the system-use BANNER from public builds while the server
// went on ENFORCING consent, so the notice could not render, the acceptance
// could not be given, and the backend refused to start on a fresh machine. Two
// halves of one decision, in two places, disagreeing.
//
// Owner decision, 2026-09-23: "no need for that on the public build, should not
// occur on the public build." That settled the principle; this is the switch
// the principle rides on, and `go-server/internal/config.isDoDPosture()` reads
// the same variable on the server side.
//
// WHAT THIS DOES NOT GATE. Classification LOGIC keeps working everywhere:
// `classification-guard.ts`, `default-classification.ts`, the web-search
// policy and the export path all behave exactly as before. A public build
// simply never leaves UNCLASSIFIED, so those layers are correct and quiet. What
// this gates is the CHROME -- selectors offering SECRET and TOP SECRET, badges
// marking every row UNCLASSIFIED, a "Classification Floor" picker -- which is
// US Government paperwork rendered at a stranger who downloaded a local chat
// app.
//
// `NEXT_PUBLIC_` so Next inlines it at build time, which is what makes it a
// property of the BUILD rather than of the machine it later runs on.
// ---------------------------------------------------------------------------

/** The declaration itself, so a caller can log or display what was read. */
export const CONSENT_BANNER_POSTURE = process.env.NEXT_PUBLIC_RIGRUN_CONSENT_BANNER;

/**
 * True only for a build that declares itself a DoD/IL5 deployment.
 *
 * Absent, empty, or any other value means a general release: no consent
 * banner, no classification chrome. Matching `isDoDPosture()` in the Go server,
 * which compares the same value case-insensitively.
 */
export const HAS_DOD_POSTURE = (CONSENT_BANNER_POSTURE ?? '').toLowerCase() === 'dod';
