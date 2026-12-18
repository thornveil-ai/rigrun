// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P2-2686 — the three catalogue copies make the SAME vision claim.
//
// WHAT WAS WRONG
// --------------
// `LocalModelCatalogue` states multimodality in a free-text Description, which
// P0-280 counted as the FOURTH vision table — "a free-text Description no code
// can consult". It said "multimodal (sees images)" for the gemma3 family and
// nothing at all for `gemma4:26b`, `gemma4:31b`, `gemma4:e2b` or
// `llama3.2:3b`, every one of which the one vision table has a definite answer
// about. So the README led its feature table with "Vision & Image Analysis"
// while the in-product catalogue never told a user which recommended model
// could do it — and the onboarding wizard, the FIRST place a user meets
// `gemma4:e4b`, said nothing about the blindness that wave 69 measured.
//
// THE CHAIN THIS CLOSES
// ---------------------
//   llm.VisionSupport            the one table; refuses or allows the image
//     -> detect.LocalModelCatalogue.Description
//          gated by go-server/internal/detect/
//          p2_2686_the_catalogue_states_what_the_vision_table_knows_test.go
//       -> RECOMMENDED_MODELS[].desc        (settings -> Models)
//       -> model.opt.* in en/ar onboarding  (the download wizard)
//          gated HERE.
//
// So a claim can only enter a user-facing catalogue by agreeing with the
// function that decides whether their attachment is refused.
//
// WHY TEXT AND NOT IMPORTS: the same reason
// `p0-136-model-catalogue-provenance.test.ts` gives — `@/` spans two source
// roots, `apps/desktop/src` may not import from `src/`, and one of the three
// copies is Go.
//
// WHAT THIS CANNOT SEE: it compares CLAIMS, not correctness. Whether
// `llm.VisionSupport` is right about a tag is measured in
// `p0_2765_the_recommended_model_cannot_see_test.go` and in the wave-67/69
// nonce round trips, not here. It also reads only the four files named below;
// a fifth copy of these descriptions would be invisible to it.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// src/app/__tests__ -> rigrun-desktop
const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');

const GO_CATALOGUE = path.join(REPO_ROOT, 'go-server', 'internal', 'detect', 'modelfit.go');
const SETTINGS_TAB = path.join(
  DESKTOP_ROOT,
  'apps',
  'desktop',
  'src',
  'features',
  'sidebar',
  'settings-models-tab.tsx',
);
const ONBOARDING = path.join(DESKTOP_ROOT, 'src', 'app', 'onboarding.tsx');
const LOCALE = (lang: string) =>
  path.join(DESKTOP_ROOT, 'apps', 'desktop', 'src', 'locales', lang, 'onboarding.json');

/**
 * The vocabulary each locale uses to state the answer.
 *
 * The Arabic blind phrase is deliberately NOT built on "لا يقرأ الصور": the
 * Arabic sees-phrase is "متعدد الوسائط" and a negation that contains the
 * positive phrase would classify as both. A classifier whose two buckets can
 * fire on one string is not a classifier.
 */
const SEES: Record<string, string[]> = {
  en: ['multimodal', 'sees images', 'reads images', 'can read images'],
  ar: ['متعدد الوسائط'],
};
const BLIND: Record<string, string[]> = {
  en: ['text only', 'cannot read images'],
  ar: ['نصّي فقط'],
};

type Claim = 'sees' | 'blind' | 'silent';

function classify(text: string, lang: string): Claim {
  const low = lang === 'en' ? text.toLowerCase() : text;
  const sees = SEES[lang].some((p) => low.includes(p));
  const blind = BLIND[lang].some((p) => low.includes(p));
  if (sees && blind) return 'sees' as Claim; // reported separately below
  if (sees) return 'sees';
  if (blind) return 'blind';
  return 'silent';
}

function bothWays(text: string, lang: string): boolean {
  const low = lang === 'en' ? text.toLowerCase() : text;
  return SEES[lang].some((p) => low.includes(p)) && BLIND[lang].some((p) => low.includes(p));
}

function read(p: string): string {
  return fs.readFileSync(p, 'utf8');
}

/** `{Tag: "x", ... Description: "y"}` out of the Go catalogue literal. */
function goCatalogue(): Map<string, string> {
  const src = read(GO_CATALOGUE);
  const start = src.indexOf('var LocalModelCatalogue = []CatalogueEntry{');
  expect(start, 'the Go catalogue literal was not found — this gate read nothing').toBeGreaterThan(
    -1,
  );
  const end = src.indexOf('\n}', start);
  const body = src.slice(start, end);
  const out = new Map<string, string>();
  const row = /\{Tag:\s*"([^"]+)"[^}]*?Description:\s*"([^"]*)"\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = row.exec(body)) !== null) out.set(m[1], m[2]);
  return out;
}

/** `{ name: 'x', ... desc: 'y' }` out of RECOMMENDED_MODELS. */
function settingsCatalogue(): Map<string, string> {
  const src = read(SETTINGS_TAB);
  const out = new Map<string, string>();
  const row = /\{\s*name:\s*'([^']+)'[^}]*?desc:\s*'([^']*)'\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = row.exec(src)) !== null) out.set(m[1], m[2]);
  return out;
}

/** `case 'tag': return t('model.opt.key');` out of onboarding.tsx. */
function onboardingKeys(): Map<string, string> {
  const src = read(ONBOARDING);
  const out = new Map<string, string>();
  const row = /case\s+'([^']+)':\s*return\s+t\('(model\.opt\.[^']+)'\)/g;
  let m: RegExpExecArray | null;
  while ((m = row.exec(src)) !== null) out.set(m[1], m[2]);
  return out;
}

describe('P2-2686 — every catalogue copy makes the same vision claim', () => {
  const go = goCatalogue();
  const settings = settingsCatalogue();
  const keys = onboardingKeys();

  it('reads all four artefacts, so a green result is not an empty one', () => {
    expect(go.size, 'the Go catalogue parsed to zero rows').toBeGreaterThan(5);
    expect(settings.size, 'RECOMMENDED_MODELS parsed to zero rows').toBeGreaterThan(5);
    expect(keys.size, 'onboarding.tsx yielded no tag -> locale-key mapping').toBeGreaterThan(5);
  });

  it('no description claims both that a model sees and that it cannot', () => {
    for (const [tag, desc] of go) {
      expect(bothWays(desc, 'en'), `go ${tag}: ${desc}`).toBe(false);
    }
    for (const [tag, desc] of settings) {
      expect(bothWays(desc, 'en'), `settings ${tag}: ${desc}`).toBe(false);
    }
  });

  it("settings -> Models repeats go-server's claim, tag for tag", () => {
    const shared = [...settings.keys()].filter((t) => go.has(t));
    expect(shared.length, 'no tag is carried by both catalogues').toBeGreaterThan(5);
    for (const tag of shared) {
      expect(
        classify(settings.get(tag)!, 'en'),
        `${tag}: settings -> Models says "${settings.get(tag)}" while go-server says "${go.get(tag)}"`,
      ).toBe(classify(go.get(tag)!, 'en'));
    }
  });

  for (const lang of ['en', 'ar']) {
    it(`the onboarding wizard (${lang}) repeats go-server's claim, tag for tag`, () => {
      const strings = JSON.parse(read(LOCALE(lang))) as Record<string, string>;
      const checked: string[] = [];
      for (const [tag, key] of keys) {
        if (!go.has(tag)) continue;
        const value = strings[key];
        expect(value, `${key} is missing from the ${lang} locale`).toBeTruthy();
        expect(
          classify(value, lang),
          `${tag}: ${lang} onboarding says "${value}" while go-server says "${go.get(tag)}"`,
        ).toBe(classify(go.get(tag)!, 'en'));
        checked.push(tag);
      }
      expect(checked.length, `no ${lang} model description was checked`).toBeGreaterThan(5);
    });
  }
});
