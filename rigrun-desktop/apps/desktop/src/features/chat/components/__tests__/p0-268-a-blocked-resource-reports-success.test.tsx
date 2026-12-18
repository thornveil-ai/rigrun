// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-268 — a blocked resource that reports success needs an external check.
 *
 * ============================================================================
 * PART 1: THE SWEEP, and the brief's prediction is REFUTED.
 * ============================================================================
 *
 * The row asked whether the app renders `<audio>`, `<video>` or `<object>`
 * anywhere, on the reasoning that `media-src 'none'` and `object-src 'none'`
 * are recorded as security PASSes in the Electron audit's PASSED-CHECKS table
 * and "they will fail the same way, with an event that says it loaded."
 * (66A: that table is in the internal corpus, which no clone has, so it is
 * named by what it is rather than by a path nobody can open. Nothing below
 * reads it -- this file measures real Chromium under the real policy.)
 *
 * MEASURED, in real headless Chromium, against the byte-exact policy from
 * `buildCspPolicy(false, [])` and a same-origin media file the directive is the
 * only thing refusing:
 *
 *   <audio src=...>   firedLoad: false   firedError: TRUE
 *                     readyState 0, networkState 3 (NETWORK_NO_SOURCE),
 *                     error.code 4, "MEDIA_ELEMENT_ERROR: Media load rejected
 *                     by URL safety check"
 *   <video src=...>   identical
 *   <object data=..>  firedLoad: false   firedError: TRUE
 *   <embed src=...>   firedLoad: false   firedError: TRUE
 *   <img src=...>     firedLoad: TRUE, naturalWidth 1   (control: img-src
 *                     'self' permits it, so the rig is measuring the directive
 *                     and not the server)
 *
 * So media and plugin data DO report the block. `<iframe>` is the odd one out,
 * not the rule — and that is worth recording, because it means the general
 * instrument this row asked for is NOT needed for `<audio>`/`<video>`/
 * `<object>`: an `error` handler is enough, and any code that adds one of
 * these tags must write that handler.
 *
 * AND THE APP RENDERS NONE OF THEM. That is asserted below as a gate over the
 * whole renderer rather than claimed, because "we grepped once" expires the
 * moment someone adds a tag. `content-panel-file.tsx` routes audio and video
 * attachments to its `unsupported` branch, which says so in words.
 *
 * ============================================================================
 * PART 2: THE SILENT FAILURE THE SWEEP FOUND, one directive over.
 * ============================================================================
 *
 * `srcdoc` iframes INHERIT the parent document's CSP. Measured here too: an
 * `<audio>` inside a srcdoc frame reported `networkState=3 err=4` from inside
 * the frame, and a third `media-src 'none'` violation appeared in the console.
 *
 * That makes every generated-HTML preview in this renderer subject to the app's
 * CSP, and `content-panel-artifact.tsx`'s React preview was DEAD because of it,
 * in exactly P0-268's shape — the iframe fired `load`, nothing errored, and the
 * pane was a blank white rectangle:
 *
 *   "Loading the script 'https://unpkg.com/react@18/umd/react.production.min.js'
 *    violates the following Content Security Policy directive:
 *    "script-src 'self' app: 'unsafe-inline'"."     (x3: react, react-dom, babel)
 *   frame:  firedLoad: true, firedError: false
 *   frame:  #root innerHTML: ""   window.React: "undefined"
 *   frame:  window.onerror: "Uncaught ReferenceError: React is not defined"
 *
 * and, independently, with no external script involved at all:
 *
 *   frame:  "Evaluating a string as JavaScript violates the following Content
 *            Security Policy directive"     (production script-src has no
 *            'unsafe-eval'; the preview ran `new Function(Babel.transform(...))`)
 *
 * Either kill alone is sufficient, so the preview could not be repaired by
 * self-hosting React: a `sandbox="allow-scripts"` frame has an OPAQUE origin,
 * where `'self'` matches nothing, and the JSX still has to be evaluated.
 * Repairing it needs `'unsafe-eval'` app-wide plus `allow-same-origin` on the
 * frame — a shell security change, which P0-249 settled does not ride along on
 * another row. The panel states the refusal and opens on Code.
 *
 * ============================================================================
 * WHAT THESE ASSERTIONS ARE WORTH — the fixture question the row raised.
 * ============================================================================
 *
 * The row warned that a `naturalWidth > 0`-style run-time gate is only worth
 * its fixture, because the one `/v1/files/**` e2e mock answered 200 with an
 * EMPTY BODY — so an image gate would have passed the bug and failed the fix.
 * That is why the checks below are STATIC and CROSS-LAYER rather than run-time:
 *
 *   - a source gate cannot be fooled by a fixture, because it has none;
 *   - the CSP claims are read from the real `buildCspPolicy`, so if someone
 *     adds `'unsafe-eval'` or widens `media-src`, these fail and say the
 *     refusal text has to be revisited — rather than leaving the app stating a
 *     limitation it no longer has.
 *
 * WHAT THEY CANNOT PROVE: that a rendered resource in a PACKAGED build really
 * painted. Nothing in vitest can. The measurements above were taken in real
 * Chromium with the real header and are quoted rather than re-derived here; a
 * packaged run is what would confirm them end to end, and has not been done.
 */

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';

vi.mock('electron', () => ({
  BrowserWindow: class {},
  ipcMain: { on: vi.fn(), handle: vi.fn(), removeAllListeners: vi.fn() },
  session: {
    defaultSession: {
      setPermissionRequestHandler: vi.fn(),
      webRequest: { onHeadersReceived: vi.fn() },
    },
  },
  shell: { openExternal: vi.fn() },
  app: {
    isPackaged: false,
    getAppPath: () => '/app',
    getPath: () => '/tmp',
    whenReady: () => Promise.resolve(),
  },
  screen: {
    getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }),
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
  },
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn() },
}));
vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('electron-store', () => {
  class MockStore {
    private m = new Map<string, unknown>();
    get(k: string, d?: unknown) {
      return this.m.has(k) ? this.m.get(k) : d;
    }
    set(k: string, v: unknown) {
      this.m.set(k, v);
    }
    delete(k: string) {
      this.m.delete(k);
    }
  }
  return { default: MockStore };
});

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    apiFetchRaw: vi.fn(async () => new Response(new Uint8Array(), { status: 200 })),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

import { ContentPanelArtifact } from '../content-panel-artifact';
import { useArtifactStore } from '@/stores/artifactStore';
import { rigrunSchema } from '@rigrun/markdown-renderer';

const DESKTOP_ROOT = path.join(__dirname, '..', '..', '..', '..', '..', '..', '..');

// ---------------------------------------------------------------------------
// Source enumeration, shared by the two gates.
// ---------------------------------------------------------------------------

const ROOTS = [
  path.join(DESKTOP_ROOT, 'apps', 'desktop', 'src'),
  path.join(DESKTOP_ROOT, 'packages'),
];

/**
 * Every renderer source file, with comments stripped.
 *
 * Comments are stripped for the reason P0-249's own gate had to learn: a
 * source regex that scans prose reports a sentence ABOUT an iframe as an
 * iframe. Tests and stories are excluded because they are allowed to contain
 * the very markup being gated — this file does.
 */
function rendererSources(): { rel: string; code: string }[] {
  const out: { rel: string; code: string }[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // EXIT 2 territory: a root that does not resolve is a defect in this
      // gate, not a pass. Surfaced as a thrown error rather than silence.
      throw new Error(`p0-268 gate cannot read ${dir}; its roots are wrong`);
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === 'dist' || e.name === '__tests__') continue;
        walk(full);
        continue;
      }
      if (!/\.(ts|tsx)$/.test(e.name)) continue;
      if (/\.(test|spec|stories)\.tsx?$/.test(e.name)) continue;
      const raw = fs.readFileSync(full, 'utf8');
      out.push({
        rel: path.relative(DESKTOP_ROOT, full).replace(/\\/g, '/'),
        code: raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, ''),
      });
    }
  };
  for (const r of ROOTS) walk(r);
  return out;
}

describe('P0-268 — part 1: the sweep', () => {
  it('reads a non-trivial number of renderer sources', () => {
    // The gate's own claim, checked before any finding is trusted. A sweep that
    // silently enumerated nothing would report "clean" forever.
    const files = rendererSources();
    expect(files.length).toBeGreaterThan(200);
    expect(
      files.some((f) => f.rel.endsWith('features/chat/components/content-panel-file.tsx')),
      'the sweep did not reach the file panel, so its roots are wrong',
    ).toBe(true);
  });

  it('the renderer contains no <audio>, <video>, <object>, <embed> or <track>', () => {
    // The honest answer to the row, kept honest. If one of these ever appears,
    // this fails with the measurement it needs to act on: the block DOES fire
    // `error` (unlike an iframe), so the fix is an error handler that says the
    // resource was refused — not a new instrument.
    const hits: string[] = [];
    for (const { rel, code } of rendererSources()) {
      const tag = code.match(/<(audio|video|object|embed|track)[\s/>]/g);
      const made = code.match(/createElement\(\s*['"](audio|video|object|embed)['"]/g);
      if (tag) hits.push(`${rel}: ${tag.join(', ')}`);
      if (made) hits.push(`${rel}: ${made.join(', ')}`);
    }
    expect(
      hits,
      "media-src 'none' and object-src 'none' are shipped. A blocked <audio>/" +
        '<video>/<object> fires `error` with networkState 3 and error.code 4 — ' +
        'handle it and say the resource was refused.',
    ).toEqual([]);
  });

  it('the markdown pipeline cannot admit a media tag from model output', () => {
    // The other route in. `pipeline.ts` passes raw HTML through with
    // `allowDangerousHtml: true` and relies entirely on this allowlist, so a
    // model writing `<video src=...>` in a reply is governed by this array.
    const tags = (rigrunSchema.tagNames ?? []) as string[];
    expect(tags.length).toBeGreaterThan(10);
    for (const t of ['audio', 'video', 'object', 'embed', 'track', 'source', 'iframe']) {
      expect(tags, `the markdown allowlist admits <${t}>`).not.toContain(t);
    }
  });

  it('no renderer source builds an <iframe src=>, only srcDoc', () => {
    // P0-249 pinned this for two files by name. Widened here, because the class
    // is "a frame pointed at a URL", and `frame-src 'none'` refuses every one
    // of them while still firing `load` — the defect this row exists for.
    //
    // THE PREDICATE HAD A HOLE AND THIS GATE CAUGHT ITSELF. The first version
    // asked `frame.includes('srcDoc')`, inherited from P0-249. Mutating
    // `srcDoc={srcDoc}` to `src={srcDoc}` — the exact regression it exists to
    // stop — PASSED, because the substring 'srcDoc' survives as the variable
    // name. The check is now on the ATTRIBUTE in both directions: a frame must
    // carry `srcDoc=` and must not carry a bare `src=`.
    const offenders: string[] = [];
    for (const { rel, code } of rendererSources()) {
      for (const frame of code.match(/<iframe[\s\S]*?\/>/g) ?? []) {
        const hasSrcDoc = /\ssrcDoc\s*=/.test(frame);
        const hasSrc = /[\s{]src\s*=/.test(frame);
        if (!hasSrcDoc || hasSrc) offenders.push(`${rel}: ${frame.slice(0, 140)}`);
      }
    }
    expect(offenders, "frame-src 'none' blocks src= frames and still fires onload").toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Part 2: the panel that was blank, and the directives its words depend on.
// ---------------------------------------------------------------------------

function seedReactArtifact() {
  const st = useArtifactStore.getState();
  st.startArtifact(
    { artifact_id: 'r1', type: 'react-component', title: 'Counter', language: 'jsx' },
    'c1',
    'm1',
  );
  st.appendContent({ artifact_id: 'r1', content: 'export default function Counter(){return null}' });
  st.completeArtifact({ artifact_id: 'r1', version: 1 });
}

beforeEach(() => {
  useArtifactStore.getState().reset();
});
afterEach(() => {
  cleanup();
  useArtifactStore.getState().reset();
});

describe('P0-268 — part 2: the React preview states what it cannot do', () => {
  it('renders no iframe for a react-component artifact, in EITHER view', () => {
    // Asserted in Preview as well as in Code, because the panel opens on Code
    // and a version of this test that only looked at the default view passed
    // with the frame restored — it was measuring the default, not the frame.
    seedReactArtifact();
    const { container } = render(<ContentPanelArtifact data={{ artifactId: 'r1' }} />);
    expect(container.querySelector('iframe')).toBeNull();

    act(() => {
      screen.getByLabelText('Preview').click();
    });
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByTestId('react-preview-unavailable')).toBeTruthy();
  });

  it('opens on Code — the view that works — rather than on a refusal', () => {
    seedReactArtifact();
    render(<ContentPanelArtifact data={{ artifactId: 'r1' }} />);
    expect(screen.getByText('export default function Counter(){return null}')).toBeTruthy();
    expect(screen.queryByTestId('react-preview-unavailable')).toBeNull();
  });

  it('the Preview toggle still exists, and says why when chosen', () => {
    // P3-434's rule, applied here: a control that removes a feature names it,
    // and the refusal only means something if the user can reach it. Silently
    // dropping the Preview toggle would hide the reason from the one person
    // who went looking for it.
    seedReactArtifact();
    render(<ContentPanelArtifact data={{ artifactId: 'r1' }} />);
    const preview = screen.getByLabelText('Preview');
    act(() => {
      preview.click();
    });

    const note = screen.getByTestId('react-preview-unavailable');
    // Asserted against the locale file rather than against retyped copy, so
    // this is a wiring claim (the right keys reach the right pane) and not a
    // copy-editing tripwire.
    const en = JSON.parse(
      fs.readFileSync(
        path.join(DESKTOP_ROOT, 'apps', 'desktop', 'src', 'locales', 'en', 'chat.json'),
        'utf8',
      ),
    ) as Record<string, string>;
    expect(note.textContent).toContain(en['artifactPreview.react.notRun']);
    expect(note.textContent).toContain(en['artifactPreview.react.why']);
    // It names the reason rather than just declining.
    expect(note.textContent).toMatch(/security policy/i);
    // The control it points at is in this panel's own toolbar, not homework.
    expect(screen.getByLabelText('Code')).toBeTruthy();
  });

  it('en and ar both carry the three keys the refusal renders', () => {
    // The refusal is the whole deliverable, so a missing translation would
    // ship it as a raw key. Asserted on the locale files rather than on a
    // mocked `t`.
    for (const loc of ['en', 'ar']) {
      const j = JSON.parse(
        fs.readFileSync(
          path.join(DESKTOP_ROOT, 'apps', 'desktop', 'src', 'locales', loc, 'chat.json'),
          'utf8',
        ),
      ) as Record<string, string>;
      for (const k of [
        'artifactPreview.react.notRun',
        'artifactPreview.react.why',
        'artifactPreview.react.useCode',
      ]) {
        expect(j[k], `${loc}/chat.json is missing ${k}`).toBeTruthy();
      }
    }
  });
});

describe('P0-268 — the directives the refusal depends on are really shipped', () => {
  it("media-src and object-src are still 'none'", async () => {
    const { buildCspPolicy } = await import('../../../../../../../electron/main/window');
    const csp: string = buildCspPolicy(false, []);
    for (const name of ['media-src', 'object-src']) {
      const found = csp
        .split(';')
        .map((d) => d.trim())
        .find((d) => d === name || d.startsWith(`${name} `));
      if (found === undefined) {
        throw new Error(`CSP has no ${name}; it falls back to default-src.\nCSP: ${csp}`);
      }
      expect(found.slice(name.length).trim()).toBe("'none'");
    }
  });

  it("script-src carries no 'unsafe-eval' and no remote origin", async () => {
    // Both halves of the React preview's death, pinned. If either is relaxed
    // this fails and says the refusal text has to be revisited — which is the
    // only honest way to hold a claim about a policy someone else owns.
    const { buildCspPolicy } = await import('../../../../../../../electron/main/window');
    const csp: string = buildCspPolicy(false, []);
    const scriptSrc = csp
      .split(';')
      .map((d) => d.trim())
      .find((d) => d.startsWith('script-src '));
    if (scriptSrc === undefined) {
      throw new Error(`CSP has no script-src directive.\nCSP: ${csp}`);
    }
    expect(scriptSrc).not.toContain("'unsafe-eval'");
    expect(scriptSrc).not.toContain('https:');
    expect(scriptSrc).not.toContain('unpkg');
  });
});
