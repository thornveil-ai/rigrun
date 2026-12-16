// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { apiFetchRaw } from '@/lib/api';
import { saveFromResponse, type ExportSaveOutcome } from '@/lib/save-blob';

// ---------------------------------------------------------------------------
// downloadFromBackend — FINISH.md P3-72 (3), corrected by P0-167
//
// Four places in the app built an <a>, set `href` to an ABSOLUTE backend URL,
// set `download`, and clicked it:
//
//   content-panel-file.tsx          (file preview panel)
//   codegen-message-block.tsx       (generated file cards)
//   content-panel-files-gallery.tsx (files gallery)
//   content-panel-imagegen-gallery.tsx (generated images)
//
// In a browser that works. In Electron a cross-origin `<a download>` is not a
// download, it is a NAVIGATION, so it goes to `will-navigate`. That handler
// allows `app:` and the dev-server host and nothing else, and the external
// fallback requires `https:` -- a packaged app's backend is
// `http://localhost:8787`, which is neither. So the click was
// `event.preventDefault()` followed by `log.warn('Blocked unsafe external
// URL: …')` in the MAIN process, where the user never sees it. Clicking
// Download did nothing, said nothing, and looked like nothing had been
// clicked.
//
// (The audit row said `will-navigate` also allows `file:`. It does not, and
// has not since P0-96(3) removed it. The conclusion still holds -- neither
// branch of the allowlist matches an http: backend URL -- but for a different
// reason than the row states.)
//
// ---------------------------------------------------------------------------
// WHAT P3-72's FIX GOT WRONG, AND WHY THIS HEADER IS THE EVIDENCE
// ---------------------------------------------------------------------------
//
// P3-72 replaced the cross-origin anchor with a SAME-ORIGIN one, and wrote in
// this very comment the sentence that then made the bug invisible for the rest
// of the feature's life:
//
//     "Blob URLs are same-origin, so the `download` attribute is honoured and
//      no navigation is attempted."
//
// The second clause is true, which is why `will-navigate` stopped logging and
// the symptom changed from "blocked, with a line in the main-process log" to
// "nothing at all". The FIRST clause is true only on an `http(s)` origin. The
// packaged renderer is served from the custom `app://` scheme, so the URL is
// minted as `blob:app://localhost/…`; Chromium's download machinery does not
// start for it, Electron's `will-download` never fires, there is no handler
// registered for it to fire at, and NO FILE IS WRITTEN. `a.click()` throws
// nothing. This function returned `Promise<void>`, so "it resolved" was the
// only thing a caller could observe, and all four treated that as success.
//
// The escape from a blocked navigation landed on a silent no-op. Verified by
// hand on the installed 0.2.0 artefact (P0-160): the blob URL was minted under
// `blob:app://localhost/`, the click returned cleanly, and Downloads, Desktop,
// Documents, the profile directory, the install tree and %TEMP% all held no
// such file. The premise this header asserted is corrected rather than
// deleted, because the next person reaching for `<a download>` needs to read
// the reason it does not work here.
//
// ---------------------------------------------------------------------------
// WHAT IT DOES NOW
// ---------------------------------------------------------------------------
//
// It still fetches the bytes first -- that half of P3-72 was right, and it is
// what makes these downloads authenticated (apiFetchRaw; the raw `fetch`
// versions were not, and the /v1/files routes are scope-gated). It then hands
// the Blob to `saveBlob()`, the ONE writer P0-160 introduced, which routes
// through `rigrun.file.saveFile` in any Electron shell and refuses outright on
// a custom-scheme page with no bridge. There is deliberately no second
// mechanism and no fallback: an anchor fallback here would restore exactly the
// silent no-op above, on exactly the build where it happens.
//
// SIZE. All four call sites already materialise the entire response with
// `res.arrayBuffer()` and always have, so routing the bytes through IPC does
// not change what these downloads can handle in kind -- a file too large to
// buffer was already too large to download here. It does add one
// structured-clone copy at the moment of the save. No route behind these four
// streams today, so `file:saveFile` is NOT extended to take a stream: a
// streaming channel with no caller is the half-joined seam this repository is
// already full of. When a streaming route arrives, extend the CHANNEL. Do not
// reach back for the anchor.
//
// A caller MUST handle both the rejection AND the cancelled outcome. That is
// the "says why not" half of the acceptance criterion: a download that did not
// happen has to become visible text somewhere, and there are two distinct ways
// for it not to happen. Returning `ExportSaveOutcome` instead of `void` makes
// ignoring the second a deliberate act rather than the default.
// ---------------------------------------------------------------------------

export interface DownloadOptions {
  /**
   * Path relative to the API base, e.g. `/files/abc123`. Absolute URLs are
   * accepted too (the codegen block builds them from a server-supplied
   * `url` field) and are passed through with `baseUrl: ''`.
   */
  path: string;
  /** Name the saved file should have. */
  filename: string;
  /** MIME type for the Blob. Defaults to a generic binary type. */
  mimeType?: string;
}

/**
 * Download a file from the backend by fetching its bytes and writing them
 * through the shell's save bridge.
 *
 * @returns `{status:'written'}` when bytes reached disk, or
 *          `{status:'cancelled'}` when the user dismissed the save dialog.
 *          Callers must render the second as its own outcome — it is neither a
 *          success nor an error.
 * @throws if the request fails, the response is not OK, or the write failed.
 *         Callers must catch and surface the reason — see the header.
 */
export async function downloadFromBackend({
  path,
  filename,
  mimeType,
}: DownloadOptions): Promise<ExportSaveOutcome> {
  const isAbsolute = /^https?:\/\//i.test(path);
  const res = await apiFetchRaw(path, isAbsolute ? { baseUrl: '' } : {});
  if (!res.ok) {
    throw new Error(`Download failed (${res.status})`);
  }

  // -------------------------------------------------------------------------
  // FINISH.md P0-363 — the caller's assertion no longer outranks the server's
  // -------------------------------------------------------------------------
  //
  // This was:
  //
  //     type: mimeType || res.headers.get('Content-Type') || 'application/octet-stream'
  //
  // i.e. a caller-supplied literal WINS over what the server actually sent, and
  // the served header is consulted only when the caller has nothing. That is
  // the identical shape to the P0-363 defect one floor up — a renderer stating
  // the type it wanted over the type it was given — and it is live here:
  // `content-panel-imagegen-gallery.tsx` hardcodes `mimeType: 'image/png'` and
  // `generated-<id>.png` for a store that records `image/jpeg` and `image/webp`
  // (comfyui.go derives the real type from the ComfyUI filename), so a WEBP
  // generation was written as a `.png`.
  //
  // `saveFromResponse` inverts the precedence — the measurement wins, the
  // caller's `mimeType` fills a hole only when the server sent none — and
  // refuses outright when the served type CONTRADICTS the extension being
  // written. A download that cannot produce the requested format says why; it
  // does not write something else under that name.
  return saveFromResponse(res, filename, { fallbackType: mimeType });
}
