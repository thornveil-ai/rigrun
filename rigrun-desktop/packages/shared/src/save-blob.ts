// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Writing the file — FINISH.md P0-160, P0-167, P0-203
// ---------------------------------------------------------------------------
//
// WHY THIS LIVES IN packages/shared AND NOT IN apps/desktop/src/lib — P0-203.
//
// It used to live at apps/desktop/src/lib/save-blob.ts, and that path is the
// whole reason P0-203 exists. `packages/markdown-renderer`'s CodeBlock and
// MermaidBlock are renderer components — rendered into the same packaged
// window, on the same `app://` origin, by the same chat view — but a workspace
// package cannot import `@/lib/...`: that alias spans the app's two source
// roots and apps/desktop/src/lib/__tests__/source-roots.test.ts pins the
// crossings that exist. So the one writer was unreachable from three download
// buttons, and all three kept the `<a download>` this module exists to abolish.
//
// Moving the implementation here — leaving apps/desktop/src/lib/save-blob.ts as
// a re-export so every existing importer is untouched — is what makes "there is
// ONE writer" true across the whole monorepo rather than only inside one
// directory of it.
//
// ---------------------------------------------------------------------------
//
// `downloadBlob()` lived in features/sidebar/export-utils.ts and returned
// `void`. It created a blob URL, made an `<a download>`, clicked it, and told
// the caller nothing. In a browser that is a download. In the PACKAGED shell
// it is not: the window loads from the
// custom `app://` scheme, so the blob URL is minted as
// `blob:app://localhost/…`, the click throws nothing, Electron's
// `will-download` never fires, and NOTHING IS WRITTEN. Verified by hand in the
// installed 0.2.0 artefact and confirmed by searching Downloads, Desktop,
// Documents, the profile directory, the install tree and %TEMP%: no file.
//
// The missing shell support is why nothing was written. Reporting success
// anyway is why nobody noticed for the whole life of the feature, and that is
// the defect being fixed here. A function that cannot fail and cannot report
// is a function whose caller has no choice but to assume it worked —
// `handleExport` called `setSuccess(true)` on the next line.
//
// So saving now has three properties it did not have:
//
//   1. In any Electron shell it goes through `file:saveFile`, which owns the
//      native dialog and the write in the main process. There is no mechanism
//      left that can quietly do nothing.
//   2. It returns an OUTCOME. "Cancelled" is a first-class answer, distinct
//      from both success and failure, because a user who dismissed the save
//      dialog did not succeed and did not hit a bug.
//   3. Where there is no shell bridge it refuses unless the page is on
//      `http:`/`https:`, the only origins where `<a download>` is the real
//      platform download mechanism. A custom-scheme page with no bridge is
//      exactly the configuration that produced this bug, and it now errors
//      instead of lying.

/** Where the bytes went. `path` is only known when the shell wrote them. */
export interface ExportSaveOutcome {
  status: 'written' | 'cancelled';
  /**
   * Absolute path of the written file, or null.
   *
   * Null means the browser's own download machinery took the bytes and does
   * not report a destination — the one case where this module genuinely cannot
   * name the file. It is never null for a shell write.
   */
  path: string | null;
}

/** The save was attempted and failed. Carries the reason from the writer. */
export class ExportSaveError extends Error {
  constructor(reason: string) {
    super(`The file could not be saved: ${reason}`);
    this.name = 'ExportSaveError';
  }
}

/**
 * There is no way to write a file from this page at all.
 *
 * Distinct from ExportSaveError: nothing was tried, because trying is what
 * produced a silent no-op before. Seeing this means a build shipped a renderer
 * on a non-http origin without the `file:saveFile` bridge.
 */
export class ExportSaveUnsupportedError extends Error {
  constructor(detail: string) {
    super(
      `This build cannot write files (${detail}). The desktop save bridge is ` +
        'absent and the page is not on an origin where a browser download works, ' +
        'so nothing was written rather than reporting a success that never happened.',
    );
    this.name = 'ExportSaveUnsupportedError';
  }
}

type ShellSaveOutcome =
  | { status: 'written'; path: string }
  | { status: 'cancelled' }
  | { status: 'failed'; reason: string };

type ShellSaveFn = (filename: string, data: Uint8Array) => Promise<ShellSaveOutcome>;

/**
 * The Electron save bridge, or null in a browser.
 *
 * `rigrun`, NOT `electron`. electron/preload/index.ts has exactly one
 * `contextBridge.exposeInMainWorld` call and its key is 'rigrun'; nothing in
 * this repository ever exposed `window.electron`. The first draft of this
 * function read `globalThis.electron?.file?.saveFile` -- copied from
 * artifactStore -- and it resolved to `undefined` in the real packaged app,
 * which would have reintroduced P0-160 exactly: no bridge, no write, and a
 * refusal instead of a file. It was caught by running the packaged build and
 * reading the value out of the live renderer over CDP, and NOT by the unit
 * test, which installs whichever key the test itself chooses.
 *
 * Two shipped call sites read the key that does not exist:
 * stores/artifactStore.ts `exportProject` and the content-panel-artifact.tsx
 * button that gates on it, so `file:saveProject` was unreachable in every
 * packaged build and its button never appeared. CLOSED by P0-168 — revived on
 * `rigrun.file.saveProject` rather than deleted, because the main-process
 * handler was correct and only the key was wrong. What keeps it closed is
 * lib/__tests__/bridge-keys-are-real.test.ts, which parses this preload's
 * `exposeInMainWorld` call and fails the suite on any renderer reference to a
 * bridge key, namespace or method the preload does not publish. The paragraph
 * above stays because its point still stands: a unit test proves nothing about
 * which key is right, since the test installs whichever one it likes.
 *
 * Read through `globalThis` rather than `window` so a server render resolves
 * it to undefined instead of throwing.
 */
function shellSaveBridge(): ShellSaveFn | null {
  const fn = (
    globalThis as { rigrun?: { file?: { saveFile?: unknown } } }
  ).rigrun?.file?.saveFile;
  return typeof fn === 'function' ? (fn as ShellSaveFn) : null;
}

/**
 * Save a Blob as a file and say what happened.
 *
 * @throws ExportSaveError if the write was attempted and failed.
 * @throws ExportSaveUnsupportedError if there is no way to write at all.
 */
export async function saveBlob(blob: Blob, filename: string): Promise<ExportSaveOutcome> {
  const bridge = shellSaveBridge();

  if (bridge) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const outcome = await bridge(filename, bytes);
    // A bridge that answers with something other than the contract is a
    // failure, not a success. This is the shape the old code could not check
    // because there was nothing to check.
    if (!outcome || typeof outcome !== 'object' || typeof outcome.status !== 'string') {
      throw new ExportSaveError('the desktop save bridge returned no outcome');
    }
    if (outcome.status === 'written') {
      if (!outcome.path) throw new ExportSaveError('the shell reported a write with no path');
      return { status: 'written', path: outcome.path };
    }
    if (outcome.status === 'cancelled') return { status: 'cancelled', path: null };
    throw new ExportSaveError(
      outcome.status === 'failed' && outcome.reason ? outcome.reason : `unknown outcome "${outcome.status}"`,
    );
  }

  // No bridge. `<a download>` is only a download on an http(s) origin; on
  // `app://` — the packaged renderer — it is the silent no-op this fix exists
  // to remove, so it is refused rather than attempted.
  const protocol = typeof location !== 'undefined' ? location.protocol : '';
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new ExportSaveUnsupportedError(`page origin is "${protocol || 'unknown'}"`);
  }
  if (typeof URL.createObjectURL !== 'function') {
    throw new ExportSaveUnsupportedError('URL.createObjectURL is unavailable');
  }
  if (!('download' in document.createElement('a'))) {
    throw new ExportSaveUnsupportedError('anchors here do not support the download attribute');
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();

  // Cleanup after a short delay
  setTimeout(() => {
    URL.revokeObjectURL(url);
    document.body.removeChild(link);
  }, 100);

  return { status: 'written', path: null };
}

// ---------------------------------------------------------------------------
// OTHER PLACES WITH THE SAME BUG — ALL CONVERTED (FINISH.md P0-167, P0-203)
//
// This lives in a shared package rather than beside the export dialog because
// the anchor pattern it replaces was copied in NINE more places, all of which
// wrote nothing in the packaged shell for exactly the reason above. All nine
// now call `saveBlob` — directly or through `downloadFromBackend` — and each
// renders the cancelled outcome as its own line:
//
//   lib/download-file.ts               downloadFromBackend() — 4 call sites
//                                      (content-panel-file, codegen-message-block,
//                                      content-panel-files-gallery,
//                                      content-panel-imagegen-gallery)
//   stores/artifactStore.ts            exportArtifact() — source, mermaid SVG,
//                                      mermaid PNG (triggerDownload is gone)
//   features/chat/.../content-panel-code.tsx        code download
//   features/chat/.../content-panel-report.tsx      two report downloads
//   features/sidebar/settings-privacy-tab.tsx       "export all my data"
//   packages/markdown-renderer CodeBlock.tsx        code-block "Save"  ← P0-203
//   packages/markdown-renderer MermaidBlock.tsx     diagram SVG + PNG  ← P0-203
//
// The last three are the point of P0-203. P0-167 enumerated "every caller it
// could see", and its gate walked `apps/desktop/src` and `src` — a HAND-TYPED
// array that did not contain `packages/`. Three live download buttons sat
// outside the sweep's scope for its entire life, in a package rendered into the
// same window, and the gate reported clean. Those roots are now DERIVED from
// the `workspaces` field of package.json and asserted to cover every workspace
// package, so the next package added is in scope on the day it is created.
//
// There is now ONE writer in the whole workspace. A new export site that
// reaches for `URL.createObjectURL` and an `<a download>` is reintroducing this
// bug; the test at
// apps/desktop/src/features/chat/components/__tests__/p0-167-every-download-writes.test.tsx
// scans for exactly that and fails.
//
// lib/download-file.ts's own header used to assert that "Blob URLs are
// same-origin, so the `download` attribute is honoured" — true on http(s),
// false on the `app://` scheme the packaged app actually runs on. That header
// is corrected in place rather than deleted, because it is the clearest
// surviving record of how the assumption looked reasonable.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The served type, checked against the name it is about to be written under
// — FINISH.md P0-363
// ---------------------------------------------------------------------------
//
// `saveBlob` above writes whatever bytes it is handed under whatever name it is
// handed. That was the right scope for P0-160 (the bug was that nothing was
// written at all), and it is exactly what P0-363 then exploited.
//
// WHAT WAS MEASURED. `Download PDF` in the research report panel wrote 48,326
// bytes of HTML into a file named `.pdf` and reported "Saved.". The server had
// done the honest thing: `handleResearchPDF` (pdf_handlers.go) answers 200 with
// `Content-Type: text/html; charset=utf-8` and a page whose first element is a
// "PDF Generation Unavailable" banner, because every PDF method failed. The
// renderer then did
//
//     new Blob([await res.arrayBuffer()], { type: 'application/pdf' })
//
// — a LITERAL, with no reader of `res.headers`. So the one place in the whole
// path that knew the truth was the one place nobody read. That is P3-494's
// class in its worst form: the discarded measurement was the server correctly
// reporting its own degradation.
//
// WHY THIS IS A MODULE AND NOT A LINE IN THAT COMPONENT. P0-167 filed one
// silent download and the sweep found six more; P0-203 then found three more
// outside the sweep's roots. A check that lives at one call site closes one
// instance. A check that lives in the writer closes the class, because the next
// export site cannot reach disk without passing it.
//
// TWO DESIGN POINTS, both of which were possible to get wrong:
//
//   1. IT REFUSES, IT DOES NOT COERCE. Quietly renaming the file to `.html`
//      would be the same defect wearing a different extension: the user asked
//      for a PDF, no PDF exists, and a `.html` appearing in the save dialog
//      without a word said is still the product deciding what happened instead
//      of saying it. The caller is told, and the caller tells the user.
//
//   2. NO CONTENT TYPE IS *UNVERIFIED*, NOT *MATCHING* — P3-297's rule, that an
//      unknown value is absent rather than assumed. A response with no
//      `Content-Type`, or one carrying `application/octet-stream` (the wire's
//      own word for "I do not know"), or one naming a type this table has never
//      heard of, produces `'unverified'` and NOT `'match'`. Unverified still
//      writes — refusing every unlabelled download would delete working
//      features to punish a server for being terse — but it is a distinct
//      answer from `'match'` in the type system and in the tests, so no future
//      reader can mistake "we did not check" for "we checked and it was fine".
//      This is the same three-valued shape as WAVES.md's three exit codes:
//      clean / wrong / could not check.
//
// CORS NOTE, and it is load-bearing. The packaged renderer runs on `app://` and
// the backend on `http://localhost:8787`, so every backend response is
// cross-origin and only the CORS-safelisted response headers are readable. The
// Go side sets `X-PDF-Fallback: html` and `X-PDF-Method` on exactly this
// response — a precise statement of what it did — and no
// `Access-Control-Expose-Headers` exists anywhere in go-server, so the renderer
// CANNOT read either of them. `Content-Type` is safelisted, which is why the
// check is built on it and on nothing else. A version of this module that
// reached for `X-PDF-Fallback` would have been inert in the packaged app and
// green in every unit test.

/**
 * Types this module recognises, keyed by the extension they belong under.
 *
 * Deliberately small. Every entry is a type some route in this product actually
 * serves, and an extension not listed here yields `'unverified'` rather than a
 * refusal — a short table that never lies beats a long one that guesses.
 */
const EXTENSION_TYPES: Readonly<Record<string, readonly string[]>> = {
  pdf: ['application/pdf'],
  html: ['text/html'],
  htm: ['text/html'],
  json: ['application/json'],
  txt: ['text/plain'],
  // `.md` and `.csv` are text/plain on plenty of correct servers, so accepting
  // it is a match and not a shrug. `.pdf` is not, which is the whole point.
  md: ['text/markdown', 'text/plain'],
  csv: ['text/csv', 'text/plain'],
  svg: ['image/svg+xml'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
  webp: ['image/webp'],
  zip: ['application/zip'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
};

/** Every type the table above knows. A type outside it is unknown, not wrong. */
const KNOWN_TYPES: ReadonlySet<string> = (() => {
  const s = new Set<string>();
  for (const list of Object.values(EXTENSION_TYPES)) for (const t of list) s.add(t);
  return s;
})();

/**
 * Three answers, never two.
 *
 * - `match`         — the served type is one this extension is allowed to hold.
 * - `contradiction` — the served type is one we KNOW, and it belongs to some
 *                     other extension. This is the only refusal.
 * - `unverified`    — no type was sent, or neither the type nor the extension
 *                     is in the table. We did not check. That is not the same
 *                     as having checked and found nothing wrong.
 */
export type ContentTypeVerdict = 'match' | 'contradiction' | 'unverified';

/** Compare a served `Content-Type` against the extension a file is getting. */
export function contentTypeVerdict(
  servedContentType: string | null | undefined,
  filename: string,
): ContentTypeVerdict {
  // `text/html; charset=utf-8` — the parameters are not part of the identity.
  const served = (servedContentType ?? '').split(';')[0].trim().toLowerCase();
  if (!served) return 'unverified';

  const dot = filename.lastIndexOf('.');
  const ext = dot === -1 ? '' : filename.slice(dot + 1).toLowerCase();
  const accepted = EXTENSION_TYPES[ext];
  if (!accepted) return 'unverified';

  if (accepted.indexOf(served) !== -1) return 'match';
  // An unrecognised type cannot contradict anything: `application/octet-stream`
  // is the wire saying it does not know, and refusing on it would turn every
  // terse server into a broken download.
  if (!KNOWN_TYPES.has(served)) return 'unverified';
  return 'contradiction';
}

/**
 * The response is not the format this file was about to claim to be.
 *
 * Distinct from both other errors in this module: the write bridge is fine, the
 * page can write files, and the bytes arrived. They are the wrong bytes for
 * this name, so nothing is written and the reason names both sides.
 */
export class ExportTypeMismatchError extends Error {
  /** The type the server actually sent, without parameters. */
  readonly servedType: string;
  /** The name the bytes would have been written under. */
  readonly filename: string;

  constructor(servedType: string, filename: string, detail?: string) {
    const dot = filename.lastIndexOf('.');
    const ext = dot === -1 ? '' : filename.slice(dot + 1).toLowerCase();
    super(
      `The server sent ${servedType}, not the ${ext.toUpperCase()} this would ` +
        `have been saved as ("${filename}"). Nothing was written: a file named ` +
        `.${ext} holding ${servedType} fails in every program that opens it, ` +
        `while looking correct in the folder.` +
        (detail ? ` ${detail}` : ''),
    );
    this.name = 'ExportTypeMismatchError';
    this.servedType = servedType;
    this.filename = filename;
  }
}

/**
 * Save a fetched response as a file, refusing if its type contradicts the name.
 *
 * This is the entry point every download that comes off the wire must use.
 * `saveBlob` remains for blobs built in the renderer from content it already
 * holds (a code block, an SVG, an encrypted export) — there is no served type
 * to compare those against, and inventing one to satisfy a check would be the
 * fabrication this module exists to stop.
 *
 * @param res       an already-OK response. Status is the caller's business:
 *                  this function is about what is IN the body, not whether the
 *                  request succeeded.
 * @param filename  the name to write under, extension included.
 * @param opts.fallbackType  the Blob type to use when the server sent none.
 *                  Never overrides a served type — a measurement outranks an
 *                  assertion, which is the rule the original bug broke.
 * @param opts.detail  one extra sentence appended to a refusal, for a caller
 *                  that knows something about WHY the server degraded.
 *
 * @throws ExportTypeMismatchError if the served type contradicts the extension.
 * @throws ExportSaveError / ExportSaveUnsupportedError — see `saveBlob`.
 */
export async function saveFromResponse(
  res: Response,
  filename: string,
  opts: { fallbackType?: string; detail?: string } = {},
): Promise<ExportSaveOutcome> {
  const servedRaw = res.headers.get('content-type');
  const verdict = contentTypeVerdict(servedRaw, filename);
  const served = (servedRaw ?? '').split(';')[0].trim();

  if (verdict === 'contradiction') {
    // Refuse BEFORE reading the body: there is no outcome in which these bytes
    // are written under this name, and draining the stream first would only
    // make the refusal slower.
    throw new ExportTypeMismatchError(served, filename, opts.detail);
  }

  const bytes = await res.arrayBuffer();
  return saveServedBytes(bytes, servedRaw, filename, opts);
}

/**
 * Save bytes the renderer ALREADY HOLDS, with the content-type the server
 * sent when they were fetched.
 *
 * FINISH.md P0-3023. The PDF panel fetches the file on mount to render it,
 * and `downloadFromBackend` fetched the SAME url a second time when the user
 * pressed Download -- two identical requests for `/v1/files/<id>`, measured,
 * for a file already sitting in the renderer. Handing those bytes to the
 * writer is the fix, and it has to come through THIS module or it loses
 * P0-363: the served type must still outrank the caller's assertion, and a
 * served type that contradicts the extension must still refuse.
 *
 * `saveBlob` is NOT the right entry point for this and the difference is
 * exactly P0-363's subject. `saveBlob` is for content the renderer
 * CONSTRUCTED, where there is no served type to compare against. These bytes
 * came off the wire and carry one, so they are checked like any other
 * download -- the only thing that changed is that the request already
 * happened.
 *
 * @param servedType  the raw `content-type` header from the response the
 *                  bytes came from, or null if the caller did not keep it.
 *                  Passing null is the same position as a server that sent
 *                  no type: `fallbackType` fills the hole, and the
 *                  contradiction check abstains rather than inventing a
 *                  verdict.
 *
 * @throws ExportTypeMismatchError if the served type contradicts the
 *         extension.
 * @throws ExportSaveError / ExportSaveUnsupportedError -- see `saveBlob`.
 */
export async function saveServedBytes(
  bytes: ArrayBuffer | Uint8Array,
  servedType: string | null,
  filename: string,
  opts: { fallbackType?: string; detail?: string } = {},
): Promise<ExportSaveOutcome> {
  const verdict = contentTypeVerdict(servedType, filename);
  const served = (servedType ?? '').split(';')[0].trim();

  if (verdict === 'contradiction') {
    throw new ExportTypeMismatchError(served, filename, opts.detail);
  }

  // The served type wins. `fallbackType` fills a hole; it does not paper over a
  // disagreement, because that is precisely how a literal `'application/pdf'`
  // came to sit on top of `text/html`.
  const type = served || opts.fallbackType || 'application/octet-stream';
  return saveBlob(new Blob([bytes as BlobPart], { type }), filename);
}
