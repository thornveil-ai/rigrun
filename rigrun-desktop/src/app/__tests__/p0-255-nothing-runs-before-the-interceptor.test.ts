// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// FINISH.md P0-255 — THE DEMO'S ONE HARD GUARANTEE IS THAT NO REQUEST LEAVES
// THE PAGE, AND UNTIL THIS FILE NOTHING ENFORCED IT.
//
// 46G measured the failure and then named the risk it could not close. The
// interceptor is installed by a MODULE-SCOPE side effect in `app/demo-init`
// (reached through `components/demo-mount`), deliberately: P0-242 proved that
// an awaited dynamic import gets its own webpack chunk, hydration does not wait
// for it, and with that one chunk delayed 1500 ms — a cold first visit to
// GitHub Pages, not a pathological case — NINE API calls escaped to the
// network. The footer read "Backend unreachable" for a visitor and "All systems
// connected" for the reviewer on localhost.
//
// A module-scope side effect runs when the module is EVALUATED, and ES modules
// are evaluated in source order. So the guarantee reduces to one fact about one
// file: whether anything of ours is imported into the root layout ahead of the
// interceptor. Nothing checked that. 46G's own words: "a peer adding a `fetch`
// above `DemoInit` in `layout.tsx`, or a library issuing one at module scope,
// re-opens it silently."
//
// WHAT THIS GATE ASSERTS, AND WHY IT IS THAT AND NOT THE OBVIOUS THING.
//
// The row asks for "a test that fails when `layout.tsx` renders anything above
// `DemoInitMount`". Rendering is the wrong axis and would fail on a clean tree:
// `<SentryInit />` renders above it today and is harmless, because its work is
// in a `useEffect` and every effect fires long after module evaluation. An
// assertion that is red on a correct tree gets suppressed, and then it is worth
// nothing. So this measures IMPORT order, which is the axis the mechanism
// actually runs on.
//
// It is a structural claim, not a survey: rather than proving that none of the
// nine modules above it happens to fetch at module scope — a claim that would
// have to be re-proved for every transitive dependency on every change — it
// requires the interceptor to be first among OUR imports. Third-party imports
// (`next`, `next/font`) are outside our control and do not call our backend.
// One line of source position, checkable exactly, and no exemption list.
// ---------------------------------------------------------------------------

const LAYOUT = path.resolve(__dirname, '..', 'layout.tsx');

/** `[specifier, byte offset]` for every `import ... from '...'` in order. */
function importsOf(src: string): Array<{ from: string; at: number }> {
  const out: Array<{ from: string; at: number }> = [];
  const re = /^import\s[^;]*?from\s+['"]([^'"]+)['"]\s*;?$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) out.push({ from: m[1], at: m.index });
  // Side-effect-only imports (`import './globals.css';`) carry no binding and
  // are matched separately, because they are exactly the shape the interceptor
  // could one day take and must not be invisible to this gate.
  const bare = /^import\s+['"]([^'"]+)['"]\s*;?$/gm;
  while ((m = bare.exec(src)) !== null) out.push({ from: m[1], at: m.index });
  return out.sort((a, b) => a.at - b.at);
}

describe('P0-255 — nothing of ours is evaluated before the demo fetch interceptor', () => {
  const src = readFileSync(LAYOUT, 'utf8');
  const imports = importsOf(src);

  it('finds the root layout and its imports at all', () => {
    // A parser that silently matches nothing reports every file clean. Twelve
    // vacuous gates are on record in this repo; this is the positive control.
    expect(imports.length).toBeGreaterThan(5);
    expect(imports.some((i) => i.from === '@/components/demo-mount')).toBe(true);
  });

  it('imports demo-mount before any other first-party module', () => {
    const idx = imports.findIndex((i) => i.from === '@/components/demo-mount');
    const ours = imports.filter((i) => i.from.startsWith('@/') || i.from.startsWith('.'));
    const first = ours[0];

    expect(first.from).toBe('@/components/demo-mount');
    expect(idx).toBeGreaterThanOrEqual(0);

    // The diagnostic matters more than the assertion here: whoever trips this
    // is adding a feature, not attacking the demo, and needs to know why a
    // seemingly cosmetic import position is load-bearing.
    const earlier = ours.slice(0, ours.findIndex((i) => i.from === '@/components/demo-mount'));
    expect(
      earlier,
      `${earlier.map((e) => e.from).join(', ')} is imported into layout.tsx above ` +
        `'@/components/demo-mount'. ES modules evaluate in source order, and the demo's ` +
        `fetch interceptor is installed by a module-scope side effect inside demo-mount's ` +
        `import graph (app/demo-init). Anything evaluated first can issue a fetch that ` +
        `leaves the page — which is the ONE thing the published demo guarantees it never ` +
        `does. Move the demo-mount import back to the top of the first-party block.`,
    ).toEqual([]);
  });

  it('does not let the layout itself call fetch', () => {
    // The other half of the same guarantee, and the cheaper one to break: the
    // layout is a server component, so a fetch here runs at build time in the
    // demo export and would bake a real backend's answer into the static page.
    expect(/\bfetch\s*\(/.test(src)).toBe(false);
  });
});
