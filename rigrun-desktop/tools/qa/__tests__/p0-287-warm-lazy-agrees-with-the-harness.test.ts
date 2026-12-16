// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-287 — pin the two assumptions `warm-lazy.mjs` makes about code
 * it cannot import.
 *
 * globalSetup is loaded by node, so it cannot import the TypeScript e2e
 * helpers, and `warm-lazy.mjs` therefore carries a COPY of the onboarding
 * localStorage key and a COPY of the settings tab list. A copied constant is
 * safe only when something fails the day the original moves; P3-361 is the
 * model for this shape — a cross-module text match, pinned by a test that reads
 * the other module's source and fails when the assumption expires.
 *
 * Both assertions name the syntax they match (P0-284): a string ARGUMENT to
 * `localStorage.setItem`, read from the parse, not a substring of the file.
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, it, expect } from 'vitest';
import { ONBOARDING_COMPLETE_KEY } from '../warm-lazy.mjs';

const ROOT = path.resolve(__dirname, '..', '..', '..');

describe('P0-287 — warm-lazy agrees with the e2e harness', () => {
  it('uses the same onboarding key bypassOnboarding writes', () => {
    const file = path.join(ROOT, 'apps', 'desktop', 'e2e', 'helpers', 'expose-stores.ts');
    const text = fs.readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

    /** Every first argument of a `localStorage.setItem('...')` CALL. */
    const keys: string[] = [];
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === 'setItem' &&
        n.expression.expression.getText(sf) === 'localStorage' &&
        n.arguments[0] &&
        ts.isStringLiteral(n.arguments[0])
      ) {
        keys.push((n.arguments[0] as ts.StringLiteral).text);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);

    // MUTATION-APPLIED CHECK: if the parse stops finding keys, this test would
    // otherwise pass by measuring nothing.
    expect(keys.length).toBeGreaterThan(0);
    expect(keys).toContain(ONBOARDING_COMPLETE_KEY);
  });

  it('warms every settings tab the settings spec knows about', () => {
    // The two lists are written out separately and must stay equal, because a
    // tab missing from the warm list is a lazy chunk that compiles inside a
    // test's timeout — the exact flake this step exists to remove.
    const warmSrc = fs.readFileSync(path.join(ROOT, 'tools', 'qa', 'warm-lazy.mjs'), 'utf8');
    const specSrc = fs.readFileSync(
      path.join(ROOT, 'apps', 'desktop', 'e2e', 'feature-settings.spec.ts'),
      'utf8',
    );
    const tabsIn = (src: string, name: string) => {
      const start = src.indexOf(name);
      expect(start, `${name} not found`).toBeGreaterThan(-1);
      const open = src.indexOf('[', start);
      const close = src.indexOf(']', open);
      return [...src.slice(open, close).matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]);
    };
    const warm = tabsIn(warmSrc, 'const SETTINGS_TABS');
    const spec = tabsIn(specSrc, 'const SETTINGS_TABS');
    expect(warm.length).toBeGreaterThan(5);
    expect(warm).toEqual(spec);
  });
});
