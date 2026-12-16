// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-2601 — a hover a keyboard user never saw
// ---------------------------------------------------------------------------
//
// 506 assignments across 68 view files wrote `e.currentTarget.style` from an
// `onMouseEnter`/`onMouseLeave` pair. LibreChat does this 0 times in 137,000
// lines; Open WebUI 4. The consequence that matters is not tidiness: a pointer
// event does not fire for someone moving through the app with Tab, so on a
// control whose only affordance is that background, the control under the
// caret painted exactly like the ones either side of it.
//
// WHAT THIS FILE CAN AND CANNOT PROVE. jsdom has no cascade: `getComputedStyle`
// there does not apply a stylesheet, so no test in this suite can assert the
// colour a keyboard user actually sees. Two things it CAN pin, and both of them
// failed before this change:
//
//   1. The stylesheet contract — that the hover declaration is keyed on
//      `:focus-visible` as well as `:hover`, and that it carries `!important`,
//      without which the resting colour in each site's inline `style` prop wins
//      the cascade and the class does nothing at all.
//   2. That nothing writes inline style on hover any more. A `mouseOver` on the
//      converted control must leave the `style` attribute alone.
//
// THE PAINT ITSELF WAS MEASURED IN A REAL BROWSER, because a hover rewritten in
// CSS that nobody tabbed to is not proven. Chromium via `next dev` on :3460,
// two real Tab presses from a cold page onto "Search conversations (Ctrl+K)":
//
//     resting            background rgba(0, 0, 0, 0)   colour rgb(164, 177, 173)
//     after 2× Tab       background rgb(36, 48, 53)    colour rgb(225, 236, 232)
//     :focus-visible     true
//
// #243035 is `--c-bg-hover` and #E1ECE8 is `--c-text-primary` in the dark
// theme. Negative control on the same focused element in the same session:
// removing the two classes returned it to rgba(0,0,0,0) / rgb(164,177,173)
// while `:focus-visible` stayed true — which is the state the 318 assignments
// this lane did not convert are still in.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn().mockResolvedValue({}),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    apiErrorStatus: () => undefined,
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ModelSelector } from '../model-selector';
import { useModelStore } from '@/stores/modelStore';

// __tests__ -> components -> chat -> features -> src -> desktop -> apps -> rigrun-desktop.
// Seven levels, and the count is checked rather than assumed: an ENOENT here
// would report "the rule is missing" about a stylesheet nobody opened, which is
// the vacuous-gate shape this repository keeps a list of.
const CSS_PATH = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', '..', 'src', 'app', 'globals.css');
if (!fs.existsSync(CSS_PATH)) {
  throw new Error(`P0-2601: globals.css not found at ${CSS_PATH} — this test cannot check anything`);
}
const CSS = fs.readFileSync(CSS_PATH, 'utf8');

/** The declaration block for a selector list, or null. */
function ruleFor(selector: string): string | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = CSS.match(new RegExp(escaped + '\\s*\\{([^}]*)\\}'));
  return match ? match[1] : null;
}

describe('P0-2601 — the hover state is in the cascade, and it answers the keyboard', () => {
  it('keys the hover background on :focus-visible as well as :hover', () => {
    const rule = ruleFor('.rr-hover-bg:hover,\r\n.rr-hover-bg:focus-visible')
      ?? ruleFor('.rr-hover-bg:hover,\n.rr-hover-bg:focus-visible');
    expect(rule, 'the .rr-hover-bg hover/focus-visible rule is missing from globals.css').not.toBeNull();
    expect(rule).toMatch(/background-color:\s*var\(--c-bg-hover\)/);
  });

  it('keys the hover text colour on :focus-visible as well as :hover', () => {
    const rule = ruleFor('.rr-hover-fg:hover,\r\n.rr-hover-fg:focus-visible')
      ?? ruleFor('.rr-hover-fg:hover,\n.rr-hover-fg:focus-visible');
    expect(rule, 'the .rr-hover-fg hover/focus-visible rule is missing from globals.css').not.toBeNull();
    expect(rule).toMatch(/color:\s*var\(--c-text-primary\)/);
  });

  // Without !important the class is inert: every converted site keeps its
  // RESTING colour in a React `style` prop, and an inline declaration beats any
  // selector. This assertion is the difference between a rule that exists and a
  // rule that applies.
  it('wins against the inline resting colour each converted site carries', () => {
    expect(CSS).toMatch(/\.rr-hover-bg:focus-visible\s*\{[^}]*background-color:[^;]*!important/);
    expect(CSS).toMatch(/\.rr-hover-fg:focus-visible\s*\{[^}]*color:[^;]*!important/);
  });

  it('honours prefers-reduced-motion rather than transitioning regardless', () => {
    const reduced = CSS.slice(CSS.indexOf('.rr-hover-bg'));
    expect(reduced).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.rr-hover-bg/);
  });

  describe('and the control itself', () => {
    beforeEach(() => {
      (window as unknown as Record<string, unknown>).rigrun = {
        preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
      };
      useModelStore.setState({
        localModels: [],
        cloudModels: [],
        favoritedCloudModels: [],
        loadingLocal: false,
        loadingCloud: false,
        localError: null,
        servedModel: null,
      } as never);
    });

    afterEach(() => {
      cleanup();
      vi.clearAllMocks();
    });

    it('carries the class instead of a pair of mouse handlers', () => {
      render(<ModelSelector value="auto" onChange={() => {}} />);
      const trigger = document.querySelector('button') as HTMLElement;
      expect(trigger.className).toContain('rr-hover-bg');
      expect(trigger.className).toContain('rr-hover-fg');
    });

    // The assertion that fails against the old code: a mouseover used to leave
    // `background-color` and `color` written into the style attribute, where
    // they survived until the next re-render clobbered them — which is defect
    // (2) of the four, and the reason the two handlers stopped being inverses.
    it('writes nothing into the style attribute when the pointer arrives', () => {
      render(<ModelSelector value="auto" onChange={() => {}} />);
      const trigger = document.querySelector('button') as HTMLElement;
      const before = trigger.getAttribute('style');

      fireEvent.mouseOver(trigger);
      fireEvent.mouseEnter(trigger);

      expect(trigger.getAttribute('style')).toBe(before);
      expect(trigger.style.backgroundColor).toBe('');
    });
  });
});
