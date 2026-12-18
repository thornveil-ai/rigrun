// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// The single writer has MOVED — FINISH.md P0-203.
// ---------------------------------------------------------------------------
//
// The implementation, and the whole record of why it exists, now lives at
// packages/shared/src/save-blob.ts. Read it there.
//
// It moved because of what P0-203 found. P0-160 and P0-167 replaced the
// `URL.createObjectURL` + `<a download>` idiom — which writes nothing on the
// packaged renderer's `app://` origin and says nothing about it — everywhere
// they looked, and "everywhere they looked" was `apps/desktop/src` and `src`.
// `packages/` was not in scope. Three download buttons in
// `packages/markdown-renderer` (the code block's Save, and the mermaid SVG and
// PNG exports) still built an anchor and clicked it, in components rendered
// into the same window as the converted ones. In the packaged app the code
// block's Save produced zero `showSaveDialog` calls, zero bytes, and a `.tmp`
// that vanished — while the converted content-panel download, in the same
// conversation and on the same code, wrote a file.
//
// A workspace package cannot import `@/lib/...`: that alias spans two source
// roots and source-roots.test.ts pins which crossings exist. So the writer had
// to move somewhere both the app and the packages can reach, which is
// `@rigrun/shared`. This file stays as a re-export because ~10 modules import
// `@/lib/save-blob` and none of them needed to change; deleting it would have
// turned a scoping fix into a rename sweep.
//
// NOT a second path. There is exactly one `saveBlob`, one `shellSaveBridge`
// and one refusal, in the module below.
// ---------------------------------------------------------------------------

export {
  saveBlob,
  ExportSaveError,
  ExportSaveUnsupportedError,
  // FINISH.md P0-363. `saveFromResponse` is the entry point for bytes that came
  // off the wire: it refuses when the served Content-Type contradicts the
  // extension being written, instead of asserting a type over the server's.
  saveFromResponse,
  // FINISH.md P0-3023. Same rules, for bytes the renderer already holds
  // because a preview fetched them -- so Download does not fetch them twice.
  saveServedBytes,
  contentTypeVerdict,
  ExportTypeMismatchError,
} from '@rigrun/shared/save-blob';
export type { ExportSaveOutcome, ContentTypeVerdict } from '@rigrun/shared/save-blob';
