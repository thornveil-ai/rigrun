// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-305 — the mermaid artifact preview was dead, and not for a security reason.
 *
 * WHAT WAS MEASURED, driving the REAL `ContentPanelArtifact` in real headless
 * Chromium under the byte-exact production policy from `buildCspPolicy(false,
 * [])` (`default-src 'self' app:; script-src 'self' app: 'unsafe-inline'; ...
 * frame-src 'none';`), one artifact per type:
 *
 *   code             pre/code carries the source                        OK
 *   document         <h1>Heading One</h1>, bold, link, list             OK
 *   mermaid          "Diagram error: Unsupported color format:
 *                     \"var(--c-accent)\"" above the raw source        BROKEN
 *   html             frame body "Hello HTML / body text", #hh present   OK
 *   svg              80x80 #cc circle, embedded <script> stripped       OK
 *   react-component  Preview shows the three-sentence refusal           OK
 *
 * Zero `securitypolicyviolation` events in every one of those runs. **The CSP
 * was not involved** — which matters, because the neighbouring dead preview
 * (P0-282, react-component) was killed by the CSP and the reflex is to reach
 * for the same explanation twice.
 *
 * THE CAUSE. `mermaid.initialize()` was handed `primaryColor: 'var(--c-accent)'`
 * and `lineColor: 'var(--c-accent)'`. Mermaid does not read CSS; it parses
 * those strings with `khroma` and derives further shades from them, so the
 * `var()` reference is not a colour and the parse THROWS:
 *
 *     Unsupported color format: "var(--c-accent)"
 *       at Object.parse -> adjust -> Theme.updateColors -> Theme.calculate
 *       -> Object.getThemeVariables -> Object.initialize
 *
 * The throw happened inside the `.then()` that populates `mermaidPromise`, so
 * the module cache was left holding a REJECTED promise for the life of the
 * renderer: every later mermaid artifact failed identically and the panel's own
 * Refresh button could not clear it.
 *
 * AFTER: the same diagram renders `svg#mermaid-panel-1`, 8,189 bytes, two
 * `.node` elements, and the SVG carries `#4DACB0` — the live `--c-accent` for
 * the dark theme, read from the CSSOM rather than pasted into a .tsx file.
 *
 * WHAT THIS FILE PINS. The assertion that matters is `it('the real mermaid
 * accepts...')`: it hands `mermaidThemeConfig()` to the REAL
 * `mermaid.initialize`, and its sibling proves the same parser still rejects
 * the exact shape that shipped. Revert the source and the first fails with the
 * message the second asserts. It does NOT re-run Chromium — jsdom has no
 * `getBBox`, so `mermaid.render` cannot be exercised here and an end-to-end
 * assertion would pass for the wrong reason. The Chromium numbers above are
 * the evidence; this file holds the thing that regresses.
 */

import { describe, it, expect, afterEach } from 'vitest';
import mermaidModule from 'mermaid';

import { mermaidThemeConfig } from '../content-panel-artifact';

const mermaid = (mermaidModule as unknown as { default?: typeof mermaidModule }).default
  ?? mermaidModule;

/** The config exactly as it shipped, retyped from the diff it replaced. */
const THE_CONFIG_THAT_SHIPPED = {
  startOnLoad: false,
  theme: 'dark',
  fontFamily: 'Inter, system-ui, sans-serif',
  securityLevel: 'strict',
  themeVariables: {
    darkMode: true,
    primaryColor: 'var(--c-accent)',
    primaryTextColor: '#f1f5f9',
    lineColor: 'var(--c-accent)',
    secondaryColor: '#1e293b',
    tertiaryColor: '#111827',
  },
} as const;

function setTokens(tokens: Record<string, string>, theme?: string) {
  const root = document.documentElement;
  if (theme) root.setAttribute('data-theme', theme);
  for (const [k, v] of Object.entries(tokens)) root.style.setProperty(k, v);
}

afterEach(() => {
  const root = document.documentElement;
  root.removeAttribute('data-theme');
  for (const token of ['--c-accent', '--c-text-primary', '--c-bg-hover', '--c-bg-surface']) {
    root.style.removeProperty(token);
  }
});

describe('P0-305 — the mermaid preview initialises', () => {
  it('the real mermaid REJECTS the config that shipped, with the measured message', () => {
    // The mutation, applied and asserted: this is the literal value the source
    // carried, and it is what made every mermaid artifact a "Diagram error".
    expect(THE_CONFIG_THAT_SHIPPED.themeVariables.primaryColor).toBe('var(--c-accent)');

    let thrown: unknown = null;
    try {
      mermaid.initialize(THE_CONFIG_THAT_SHIPPED as never);
    } catch (e) {
      thrown = e;
    }

    // What the mutated code DID: mermaid's own colour parser refused it, from
    // inside initialize(), before any diagram was ever parsed.
    expect(thrown).toBeInstanceOf(Error);
    expect(String((thrown as Error).message)).toContain('Unsupported color format');
    expect(String((thrown as Error).message)).toContain('var(--c-accent)');
  });

  it('the real mermaid ACCEPTS what mermaidThemeConfig() produces', () => {
    setTokens(
      {
        '--c-accent': '#4DACB0',
        '--c-text-primary': '#E1ECE8',
        '--c-bg-hover': '#243035',
        '--c-bg-surface': '#1A2326',
      },
      'dark',
    );

    const config = mermaidThemeConfig();
    const vars = config.themeVariables as Record<string, unknown>;

    // Resolved values, not references. If any `var()` ever comes back here the
    // initialize below throws, which is the point.
    expect(vars.primaryColor).toBe('#4DACB0');
    expect(vars.lineColor).toBe('#4DACB0');
    expect(String(vars.primaryColor)).not.toContain('var(');
  });

  // Deliberately its own `it`: in the revert run the assertions above fail
  // first, and a `not.toThrow()` that never executes proves nothing. This one
  // asserts only the thing the whole row is about — mermaid can be initialised.
  it('initialises without throwing, whatever the tokens resolve to', () => {
    setTokens({ '--c-accent': '#4DACB0', '--c-text-primary': '#E1ECE8' }, 'dark');
    expect(() => mermaid.initialize(mermaidThemeConfig() as never)).not.toThrow();
  });

  it('follows the live theme rather than being pinned dark', () => {
    setTokens({ '--c-accent': '#2E676A' }, 'light');
    const light = mermaidThemeConfig();
    expect(light.theme).toBe('neutral');
    expect((light.themeVariables as Record<string, unknown>).darkMode).toBe(false);
    expect((light.themeVariables as Record<string, unknown>).primaryColor).toBe('#2E676A');

    setTokens({ '--c-accent': '#4DACB0' }, 'dark');
    const dark = mermaidThemeConfig();
    expect(dark.theme).toBe('dark');
    expect((dark.themeVariables as Record<string, unknown>).darkMode).toBe(true);
    expect((dark.themeVariables as Record<string, unknown>).primaryColor).toBe('#4DACB0');
  });

  it('OMITS a token that does not resolve rather than inventing one', () => {
    // No tokens set at all: mermaid's own theme defaults must stand. A hex
    // copied into the component would be a second source of truth for a value
    // globals.css already owns — and would go stale silently.
    const config = mermaidThemeConfig();
    const vars = config.themeVariables as Record<string, unknown>;
    expect(Object.keys(vars)).toEqual(['darkMode']);
    expect(() => mermaid.initialize(config as never)).not.toThrow();
  });
});
