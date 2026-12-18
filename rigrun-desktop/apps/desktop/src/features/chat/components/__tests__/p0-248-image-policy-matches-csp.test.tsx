// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-248 — a permit branch names a policy that exists.
 *
 * THE DEFECT, RESTATED AS THE THING THIS FILE MEASURES. `ImageBlock` decided
 * which image sources it would render, and `buildCspPolicy` decided which ones
 * the browser would fetch, and nothing anywhere compared the two. They
 * disagreed: the component permitted `https:` and the shipped `img-src` is
 * `'self' app: data: blob:`. So an https image was a broken icon in silence,
 * and an http image was a visible refusal citing a policy that did not exist.
 *
 * MEASURED FIRST, IN REAL CHROMIUM, under the byte-exact production header
 * obtained by CALLING `buildCspPolicy(false, [])` — not by retyping it:
 *
 *   https://example.com/x.png  -> blocked, naturalWidth 0,
 *     "violates the following Content Security Policy directive:
 *      img-src 'self' app: data: blob:"
 *   http://example.com/x.png   -> blocked, same directive
 *   /px.png (same origin)      -> loaded, naturalWidth 1
 *
 * WHY THIS TEST IS THE FIX AND THE COMPONENT CHANGE IS ONLY HALF OF IT.
 * Correcting the component once leaves the two layers free to drift apart
 * again the next time either is edited. This asserts the relationship in BOTH
 * directions against the real function:
 *
 *   - every scheme the component PERMITS is present in the real `img-src`
 *     (otherwise the component promises something the browser refuses — the
 *     silent broken icon), and
 *   - every scheme the component REFUSES is absent from it (otherwise the
 *     component is refusing something the browser would have allowed — a
 *     feature deleted by a stale guard, which is the same defect pointing the
 *     other way).
 *
 * Adding `https:` to `img-src` therefore fails this file until someone also
 * changes the component, and vice versa. That is deliberate: widening
 * `img-src` on the main window is a real security decision, and it should not
 * be possible to make it by accident from either side.
 */

import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  ImageBlock,
  MarkdownRenderer,
  validateImageSrc,
  PERMITTED_IMAGE_SCHEMES,
  REFUSED_IMAGE_SCHEMES,
} from '@rigrun/markdown-renderer';

// The electron surface `window.ts` touches at import time. Mirrors
// electron/main/__tests__/shell-security-controls.test.ts, which is where this
// mock shape comes from.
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

/** The real production policy, from the real function. */
async function imgSrc(): Promise<string> {
  const { buildCspPolicy } = await import(
    '../../../../../../../electron/main/window'
  );
  const csp: string = buildCspPolicy(false, []);
  const found = csp
    .split(';')
    .map((d) => d.trim())
    .find((d) => d === 'img-src' || d.startsWith('img-src '));
  if (found === undefined) {
    // A missing directive falls back to default-src. Returning '' here would
    // make every `not.toContain` below pass for a policy that does not exist.
    throw new Error(`CSP has no img-src directive.\nCSP: ${csp}`);
  }
  return found.slice('img-src'.length).trim();
}

describe('P0-248 — ImageBlock and the shipped CSP describe the same policy', () => {
  it('every scheme the component permits is in the real img-src', async () => {
    const directive = await imgSrc();
    for (const scheme of PERMITTED_IMAGE_SCHEMES) {
      expect(
        directive,
        `ImageBlock renders ${scheme} images, but img-src does not permit them — ` +
          `the browser refuses the fetch and the user sees a broken icon with ` +
          `no error anywhere. That is P0-248.`,
      ).toContain(scheme);
    }
  });

  it('every scheme the component refuses is absent from the real img-src', async () => {
    const directive = await imgSrc();
    for (const scheme of REFUSED_IMAGE_SCHEMES) {
      expect(
        directive,
        `img-src permits ${scheme} but ImageBlock refuses it — the component is ` +
          `deleting a capability the shell allows. Change both, or neither.`,
      ).not.toContain(scheme);
    }
    // ...and not by the wildcard back door, which would satisfy the loop above
    // while making the directive decorative.
    expect(directive).not.toContain('*');
  });

  it('http and https are refused identically, with the same reason', () => {
    // The row's core complaint: two schemes, one policy, two different
    // outcomes. `remote` for both, or this has not been fixed.
    const http = validateImageSrc('http://example.com/a.png');
    const https = validateImageSrc('https://example.com/a.png');
    expect(http.permitted).toBe(false);
    expect(https.permitted).toBe(false);
    expect(http.permitted === false && http.reason).toBe('remote');
    expect(https.permitted === false && https.reason).toBe('remote');
  });

  it('the schemes the product itself renders still work', () => {
    // `authenticated-image.tsx` fetches with a bearer token and hands over an
    // object URL; generated diagrams and pasted images are data: URIs. If this
    // fails, the refusal has eaten the feature.
    expect(validateImageSrc('blob:http://127.0.0.1:8792/abc').permitted).toBe(true);
    expect(validateImageSrc('data:image/png;base64,AAAA').permitted).toBe(true);
  });
});

describe('P0-248 — the refusal a user actually sees', () => {
  it('names the reason and the host instead of a policy that does not exist', () => {
    render(<ImageBlock src="https://cdn.example.com/chart.png" alt="Revenue chart" />);

    const note = screen.getByRole('note');
    expect(note).toHaveAttribute('data-refusal', 'remote');
    expect(note.textContent).toContain('does not load images from the internet');
    expect(note.textContent).toContain('cdn.example.com');
    // The alt text survives. For a model-written image it is the only
    // description of what was supposed to be there.
    expect(note.textContent).toContain('Revenue chart');
    // And the old text, which named a policy the CSP does not have, is gone.
    expect(note.textContent).not.toContain('Image blocked for security');
  });

  it('an http image gets the SAME visible treatment, not a different one', () => {
    render(<ImageBlock src="http://cdn.example.com/chart.png" alt="Revenue chart" />);
    const note = screen.getByRole('note');
    expect(note).toHaveAttribute('data-refusal', 'remote');
    expect(note.textContent).toContain('does not load images from the internet');
  });

  it('a permitted image renders an <img>, not a refusal', () => {
    const { container } = render(
      <ImageBlock src="data:image/png;base64,AAAA" alt="Inline" />,
    );
    expect(container.querySelector('img')).not.toBeNull();
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('the refusal is what the LIVE markdown pipeline renders, not just the component', async () => {
    // `pipeline.ts:205` maps every markdown `img` to ImageBlock. Testing the
    // component alone would prove nothing about what a user sees in a message,
    // which is where P0-248 was found. This drives the real renderer.
    render(<MarkdownRenderer content={'![A diagram](https://cdn.example.com/d.png)'} />);

    const note = await screen.findByRole('note');
    expect(note).toHaveAttribute('data-refusal', 'remote');
    expect(note.textContent).toContain('A diagram');
  });

  it('no refusal sends the user to another application', () => {
    // WAVES.md: an error that diagnoses correctly and then hands over a
    // homework assignment is not done.
    for (const src of [
      'https://cdn.example.com/a.png',
      'http://cdn.example.com/a.png',
      'ftp://example.com/a.png',
      'data:text/html,<b>x',
      '',
    ]) {
      const { unmount } = render(<ImageBlock src={src} alt="" />);
      const text = (screen.getByRole('note').textContent ?? '').toLowerCase();
      for (const homework of ['browser', 'terminal', 'download ', 'visit', 'install']) {
        expect(text, `refusal for ${src || '(empty)'} sends the user elsewhere`).not.toContain(
          homework,
        );
      }
      unmount();
    }
  });
});
