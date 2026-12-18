// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTypescript,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_" },
      ],
    },
  },
  globalIgnores([
    // FINISH.md P0-271 / wave-69 close. pdf.js is a real dependency
    // (`pdfjs-dist`), and `scripts/copy-pdfjs-assets.mjs` stages its runtime
    // assets into public/pdfjs/ at `prebuild` and `predev:next`. The worker is
    // a ~1 MB MINIFIED VENDORED bundle, and it arrived in a linted path.
    //
    // IGNORED RATHER THAN BASELINED, deliberately. The baseline records OUR
    // debt so that new debt of ours is visible; putting seven
    // `no-this-alias` findings from a third-party minified file into it would
    // assert that this project accepts them. Nobody here wrote them, nobody
    // here can fix them, and they move on every `pdfjs-dist` upgrade --
    // silently shifting a number the gate diffs against. Same reason the two
    // build-directory entries below exist, with a vendored dependency in place
    // of a scratch dev server.
    //
    // `public/pdfjs/` is gitignored, so this is linting node_modules by a
    // longer route.
    "public/pdfjs/**",
    // P4-4: one glob, so the list stops being one build directory behind.
    //
    // The two entries below were each added AFTER a crawl had already polluted
    // a lint run, and the pattern is obvious in hindsight: next.config.mjs
    // reads NEXT_DIST_DIR from the environment, so anyone can create a fourth
    // dist directory and the enumeration cannot keep up. Confirmed again while
    // building the lint gate — a scratch dev server on `.next-p43dbg` put 7
    // errors into the run within seconds, in files nobody wrote.
    //
    // The leading dot is load-bearing: `next-env.d.ts` has no dot and is
    // ignored separately below, and `next.config.mjs` must stay linted.
    ".next*/**",
    ".next/**",
    // P1-27 gave the QA crawls their own build directories so they could run
    // while the app is live. Only ".next" was ignored here, so every crawl
    // left generated route stubs behind that the next `npm run lint` reported
    // as source — one run that reached the artifacts route added 37 findings,
    // 26 of them errors, in files nobody wrote. A baseline that moves when QA
    // runs cannot be diffed, and diffing it is the only way to work against a
    // baseline that is already red.
    ".next-reachability/**",
    // P1-38 added a SECOND crawl dev server (reachability-surfaces.spec.ts
    // runs on its own `next dev` so the crawl cannot starve it), and a second
    // build directory with it. Same reasoning as the line above: without this
    // the first run of the new server pushed the lint baseline from 89 errors
    // to 188 in generated files nobody wrote.
    ".next-reachability-surfaces/**",
    // Wave 46. This was `out/**` + `out-qa/**` -- an ENUMERATION, and it fell
    // exactly the way the `.next*` comment above predicted it would: 46G built
    // the demo export into `out-demo/`, and the lint gate went to 309 errors
    // against a baseline of 70, ~300 of them `no-this-alias` and
    // `no-require-imports` inside minified Next.js chunks nobody wrote. It was
    // red for FOUR concurrent agents at once, which is the real cost -- a
    // shared gate that goes red for a reason none of them caused teaches every
    // one of them to ignore it. Next.js `distDir` is conventionally `out*`, so
    // the glob covers the class instead of naming today's members.
    "out*/**",
    "build/**",
    "dist-electron/**",
    // P4-19 turned `npm run build-storybook` into a real command for the first
    // time, and its first run did exactly what this list exists for: 268 lint
    // errors against a 78-error baseline, including 55 violations of
    // react-hooks/rules-of-hooks — a rule this repo declares un-baselineable —
    // every one of them inside Storybook's own minified manager bundle. Nobody
    // wrote a line of it.
    "storybook-static/**",
    "next-env.d.ts",
    "node_modules/**",
  ]),
]);

export default eslintConfig;
