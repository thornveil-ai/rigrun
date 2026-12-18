// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// MOVED — FINISH.md P0-203.
// ---------------------------------------------------------------------------
//
// The three sentences a save can produce, and the reasoning behind splitting
// `role="status"` from `role="alert"`, now live at
// packages/shared/src/save-outcome.ts, next to `saveBlob` itself.
//
// They moved for the same reason `saveBlob` did: `packages/markdown-renderer`
// renders three converted download buttons and has to say which of the three
// outcomes happened, and a package that cannot reach these strings would write
// its own copies. Six copies of one string is how six copies of one bug
// started. This file re-exports so the eight `@/lib/save-outcome` importers are
// untouched.
// ---------------------------------------------------------------------------

export {
  SAVE_CANCELLED_NOTICE,
  saveOutcomeNotice,
  saveFailureReason,
  wasWritten,
} from '@rigrun/shared/save-outcome';
