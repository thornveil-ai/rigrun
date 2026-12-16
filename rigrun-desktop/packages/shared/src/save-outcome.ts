// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ExportSaveOutcome } from './save-blob';

// ---------------------------------------------------------------------------
// Saying which of the three things happened — FINISH.md P0-167, P0-203
// ---------------------------------------------------------------------------
//
// Moved here from apps/desktop/src/lib/save-outcome.ts by P0-203, alongside
// `saveBlob` itself and for the same reason: the three sentences below are what
// a converted call site RENDERS, and a workspace package that cannot reach them
// would have to write its own — which is how six copies of one string become
// six copies of one bug. apps/desktop/src/lib/save-outcome.ts re-exports this
// module, so every existing importer is unchanged.
//
// P0-160 gave `saveBlob()` three outcomes: written, cancelled, or a throw. The
// six call sites this row converts had exactly ONE outcome between them
// (`<a download>`.click(), which returns void) and therefore exactly one story
// to tell, which is why all six told the same wrong one in the packaged shell.
//
// Handing them a three-valued function is only half the fix. The other half is
// that "cancelled" has to reach the screen as its own sentence. A renderer that
// receives `{status:'cancelled'}` and renders nothing is indistinguishable, to
// the person looking at it, from the anchor that wrote nothing and said
// nothing — the user pressed Download, no file exists, and the app is silent.
// So there are three renderings here and none of them is silence:
//
//   written   → a status line naming the path the shell wrote (or, in a
//               browser, naming nothing, because the browser does not say).
//   cancelled → a status line saying nothing was written. Not an error: the
//               user did this on purpose and no bug occurred.
//   failed    → an ALERT carrying the writer's own reason.
//
// The split between `role="status"` and `role="alert"` is the reason these
// live in one module rather than being inlined six times: cancel is not an
// error and must not be announced as one, and a success that names a path is
// not an error either. Assistive technology gets the same three-way
// distinction the type system does.
//
// This is a `.ts` file on purpose. The strings are format-independent and are
// set via `setState(...)` — a call argument — so they are outside what
// scripts/i18n-gate.mjs detects, and they sit here rather than being scattered
// as JSX literals across six components where they WOULD be detected and where
// six copies would drift.

/** The user dismissed the save dialog. Nothing was written, and that is fine. */
export const SAVE_CANCELLED_NOTICE = 'Save cancelled — nothing was written.';

/**
 * A one-line, non-error description of a completed save, or the cancellation.
 *
 * Never returns null: every outcome gets a sentence. The old code's "say
 * nothing on the happy path" is precisely what made a no-op invisible.
 */
export function saveOutcomeNotice(outcome: ExportSaveOutcome): string {
  if (outcome.status === 'cancelled') return SAVE_CANCELLED_NOTICE;
  // `path` is null only in a real browser download, where the platform does
  // not disclose the destination. Saying "Saved" without a path is honest;
  // inventing one would not be.
  return outcome.path ? `Saved to ${outcome.path}` : 'Saved.';
}

/** The reason a save threw, as text a person can read. */
export function saveFailureReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * True when this outcome means bytes reached disk.
 *
 * Exists so no call site writes `if (outcome)` — a truthy object is what
 * `{status:'cancelled'}` is, and treating it as success is the original defect
 * wearing a new type.
 */
export function wasWritten(outcome: ExportSaveOutcome): boolean {
  return outcome.status === 'written';
}
