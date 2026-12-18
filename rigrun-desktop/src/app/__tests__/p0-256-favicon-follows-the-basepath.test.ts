// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-256 — the favicon 404s on every GitHub Pages visit.
 *
 * `next.config.mjs` sets `basePath: '/rigrun'` for the demo export, and Next
 * rewrites scripts, stylesheets and `next/image` URLs to match. It does NOT
 * rewrite `metadata.icons`, and that is verifiable rather than folklore:
 * `next/dist/lib/metadata/resolvers/resolve-icons.js` contains
 *
 *   function resolveIcon(icon) {
 *     if (isStringOrURL(icon)) return { url: icon };
 *     ...
 *
 * with no mention of basePath in the file. So `icon: '/favicon.svg'` was emitted
 * verbatim and the published demo asked the origin root for an asset served
 * under `/rigrun/`.
 *
 * WHY THIS READS SOURCE RATHER THAN RENDERING. `layout.tsx` is a server
 * component whose `metadata` is consumed by Next's build, and the value that
 * matters is decided at build time by an env var Next inlines. Rendering it
 * under vitest would measure the vitest environment, where
 * NEXT_PUBLIC_DEMO_MODE is unset and the answer is the empty prefix — i.e. the
 * one case that was never broken. The contract worth pinning is that the two
 * files agree on the prefix and on which variable selects it.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// src/app/__tests__ -> rigrun-desktop
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LAYOUT = fs.readFileSync(path.join(ROOT, 'src', 'app', 'layout.tsx'), 'utf8');
const CONFIG = fs.readFileSync(path.join(ROOT, 'next.config.mjs'), 'utf8');

describe('P0-256 the favicon is requested under the basePath, not at the origin root', () => {
  it('does not hardcode an origin-root favicon', () => {
    expect(
      LAYOUT,
      "icon: '/favicon.svg' asks https://<host>/favicon.svg, and the demo serves it from " +
        'https://<host>/rigrun/favicon.svg — a 404 on every visit',
    ).not.toMatch(/icon:\s*'\/favicon\.svg'/);
  });

  it('prefixes it with the same basePath next.config.mjs configures', () => {
    const configured = CONFIG.match(/basePath:\s*'([^']+)'/);
    expect(configured, 'next.config.mjs no longer sets a basePath — re-read this test').not.toBeNull();
    const basePath = configured![1];

    expect(LAYOUT, 'the icon href must carry the prefix').toMatch(
      /icons:\s*\{\s*icon:\s*`\$\{BASE_PATH\}\/favicon\.svg`/,
    );
    expect(
      LAYOUT,
      `layout.tsx must use the same prefix next.config.mjs sets (${basePath})`,
    ).toContain(`'${basePath}'`);
  });

  it('selects it from the SAME variable next.config.mjs selects it from — P0-97', () => {
    // Two files holding one contract and never comparing it is how this class of
    // defect survives: change the variable in one place and the other keeps
    // emitting the wrong prefix, silently, on the only build that matters.
    const flag = CONFIG.match(/const isDemo = process\.env\.(\w+) === 'true'/);
    expect(flag, 'next.config.mjs no longer derives isDemo from an env var').not.toBeNull();
    expect(
      LAYOUT,
      `next.config.mjs switches basePath on ${flag![1]}; layout.tsx must switch on the same one`,
    ).toContain(`process.env.${flag![1]} === 'true'`);
  });

  it('the asset it names is actually in public/', () => {
    expect(
      fs.existsSync(path.join(ROOT, 'public', 'favicon.svg')),
      'public/favicon.svg is missing, so this gate is checking the path to nothing',
    ).toBe(true);
  });
});
