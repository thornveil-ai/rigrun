// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Which components does a person actually reach?
//
// qa-dead-controls asks whether a control that IS on screen does anything.
// This asks the question one level up, and it is the one this codebase keeps
// failing: is the component on screen AT ALL? Eighty modules in this tree were
// complete, typed, several of them tested, and imported by nothing. A crawl of
// controls cannot see them, because a component that never renders contributes
// no controls to see.
//
// THE EVIDENCE IS A RUN, NOT AN ANALYSIS.
//
// A static import graph would be cheaper and was written first. It is also the
// wrong instrument on its own: it says a module COULD be reached, and this repo
// specialises in code that could be reached and isn't — a `React.lazy` behind a
// tab nobody can open reads identically to a live one. So the measurement here
// is what the browser actually loaded while being driven: webpack's dev module
// registry names its modules by source path, so after driving the app through
// its states we can ask the page, literally, which files it pulled in.
//
// That is also why this spec runs on `next dev` rather than the static QA
// build. Production chunks are minified and carry no source paths; there is
// nothing to read. The cost is that dev compiles on demand — which is a feature
// here, since a lazy chunk that never loads is exactly the finding.
//
// THREE THINGS THIS HAD TO LEARN, all of them the hard way:
//
// 1. Escaping overlays hides half the app. qa-dead-controls presses Escape
//    whenever a click opens a dialog, so later controls are not measured
//    through it. Correct there, fatal here: Settings has eleven tabs and four
//    lazy chunks, and closing it on sight means none of them ever load.
//
// 2. A crawl must be bounded by a CLOCK, not a click count. Two runs went past
//    their own test timeout and wrote no report at all — which is worse than a
//    partial one, because a partial report still names what it did not reach.
//
// 3. An empty exception list is not the same as a clean result. Anything left
//    unreachable on purpose is named below with the reason, and the run FAILS
//    if a named exception silently becomes reachable — otherwise the list rots
//    into a permanent excuse and stops meaning anything.
//
// 4. A MODULE THAT LOADS IS NOT A COMPONENT THAT RENDERED (P4-3).
//    Crash detection rides on this crawl, so it can only see a crash in JSX
//    that was actually evaluated. Many panels here open with
//    `if (items.length === 0) return null`, and their module lands in the
//    registry either way — so the crawl calls them reached while their render
//    body has never run once. Measured rather than assumed: seeding /folders
//    with one row made folder-tree, folder-tree-item, folder-node,
//    create-folder-button and all-conversations-button appear for the first
//    time. This workstation's backend returns `{"folders":[]}`, so the entire
//    folder tree had rendered zero times across every green run this crawl has
//    ever had. Three seeded states now cover populated, empty and erroring; see
//    helpers/seed.ts for why it is done at the network boundary.
import { test, expect, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { clearOnboarding, visibleControls, NEVER_CLICK } from './helpers/crawl';
import { seed, SEEDED_MUST_RENDER } from './helpers/seed';
import {
  INTERACTIVE_SURFACES,
  assertSurfacesDeclareOutputs,
  surfaceTestIds,
  visitInteractiveSurfaces,
  type SurfaceMiss,
} from './helpers/surfaces';

// Tighter than qa-dead-controls on purpose. That crawl measures whether a click
// had an EFFECT and must wait for one; this one only needs the module to load.
const CLICK_TIMEOUT_MS = 1200;
const SWEEP_SETTLE_MS = 250;
const TAB_COMPILE_MS = 900;

/** Repo root (…/rigrun-desktop) — playwright runs with this as cwd. */
const ROOT = process.cwd().split(path.sep).join('/');

/**
 * The tree this spec is responsible for.
 *
 * Deliberately just the app's component tree. `packages/*`, `shared/*` and the
 * Next/Electron shell under `src/` are separate problems with separate ledger
 * items; orphans there are PRINTED in the report so they are not lost, but they
 * do not fail this run.
 */
const SUBJECT_DIR = 'apps/desktop/src';

/**
 * Modules that are unreachable on purpose, each with the reason and who can
 * change it. A run fails if one of these becomes reachable, because then the
 * reason is stale and somebody should delete the entry.
 */
const EXPECTED_UNREACHABLE: Array<{ file: string; why: string }> = [
  {
    file: 'apps/desktop/src/components/auth/MFAEnrollment.tsx',
    why:
      'FINISH.md P0-1161. THE PREVIOUS REASON WAS FALSE: it said authapi "routes only ' +
      'mfa/confirm and mfa/verify", and enrol has been registered on both prefixes since ' +
      'service.go:133,136 — so "the missing enroll route" was not what stood between this ' +
      'component and a working MFA story, and the exemption pointed every reader at a fix that ' +
      'was already done. What actually stands in the way: main.go passes nil for mfaService ' +
      '(enrol answers 503); enrolment sets MFAEnabled on a PersistableUser while handleLogin ' +
      'reads auth.User.MFAEnabled from a DIFFERENT store that nothing sets; and ' +
      'security.MFAStoreData holds one TOTPSecret for the whole server, so a second user\'s ' +
      'enrolment replaces the first user\'s second factor (measured in ' +
      'internal/auth/p0_1161_mfa_is_a_feature_not_a_wireup_test.go). Two of those are schema, ' +
      'not wiring. MFA is a feature to design; building half of it produces a login that looks ' +
      'protected and is not. Go-side AND this tree, and neither half first.',
  },
  {
    file: 'apps/desktop/src/lib/demo-fetch-interceptor.ts',
    why:
      'Loads only in the published demo. app/demo-init.tsx dynamic-imports it behind DEMO_MODE, ' +
      'a compile-time constant, so a normal build emits the chunk and never requests it — the ' +
      'intended behaviour, not an orphan. Its static half (demo-badge, demo-welcome-modal, ' +
      'demo-webllm) IS reached in every build and is asserted by the demo test below.',
  },
  {
    file: 'apps/desktop/src/lib/demo-data.ts',
    why: 'Imported by the demo fetch interceptor — demo build only, see above.',
  },
  {
    file: 'apps/desktop/src/lib/demo-conversation-manager.ts',
    why: 'Imported by the demo fetch interceptor — demo build only, see above.',
  },
  {
    file: 'apps/desktop/src/components/ui/badge.tsx',
    why:
      // FINISH.md P0-2600. THIS REASON WAS TRUE AND IT READ AS HEALTH.
      // Measured 2026-09-22 over 156 .tsx files: NON-TEST importers 0 for all
      // five primitives, 428 raw <button> and 0 <Button>. The Storybook file is
      // the only consumer, so the primitive is reachable from a docs tool and
      // from nothing the user runs. That is a different state from 'reached in a
      // build we do not exercise here', and an exemption that does not say so is
      // the shape this ledger files as 'the exemption that became a claim'.
      // Adopt-or-delete is P0-2600 and it is the owner's, not this file's.
        'NOT REACHED BY THE APP -- Storybook only (stories/Badge.stories.tsx).',
  },
  {
    file: 'apps/desktop/src/components/ui/button.tsx',
    why:
      // P0-2600, as on badge.tsx above: Storybook is the only consumer.
        'NOT REACHED BY THE APP -- Storybook only (stories/Button.stories.tsx).',
  },
  {
    file: 'apps/desktop/src/components/ui/card.tsx',
    why:
      // P0-2600, as on badge.tsx above: Storybook is the only consumer.
        'NOT REACHED BY THE APP -- Storybook only (stories/Card.stories.tsx).',
  },
  {
    file: 'apps/desktop/src/components/ui/classification-banner.tsx',
    why:
      // P0-2600, as on badge.tsx above: Storybook is the only consumer.
      'NOT REACHED BY THE APP -- Storybook only (stories/ClassificationBanner.stories.tsx). '
      + 'The banner the product actually renders is in features/sidebar/export-dialog.tsx.',
  },
  {
    file: 'apps/desktop/src/components/ui/input.tsx',
    why:
      // P0-2600, as on badge.tsx above: Storybook is the only consumer.
        'NOT REACHED BY THE APP -- Storybook only (stories/Input.stories.tsx).',
  },
  {
    file: 'apps/desktop/src/lib/cn.ts',
    why:
      'The class-name merge helper the five design-system primitives above import, and the '
      + 'ONLY thing that imports it. Its reachability is exactly theirs -- Storybook, not the '
      + 'running app -- so listing them and not it was a granularity mistake, not a different '
      + 'judgement. Surfaced 2026-08-25 (FINISH.md P0-59): it had been masked behind the '
      + '`imagegen-generate` failure, which is asserted earlier in the same test, so this run '
      + 'was the first time anything got far enough to report it. If the five primitives are '
      + 'ever deleted as dead weight, this goes with them.',
  },
  // The five features/elite/* exceptions that stood here are gone: P1-6 is
  // closed. EliteDashboard, ModelPoolPanel and TrainingPanel are reached
  // through Settings → Elite and are now measured like anything else;
  // EvaluationPanel was deleted rather than wired, because its endpoint cannot
  // return a result on any build (see the P1-6 note in eliteStore.ts).
  // ABTestPanel went the same way in P3-127: no traffic was ever split, and it
  // painted Model A green as the winner at zero requests.
];

/**
 * Declared testids this crawl cannot put on screen, and why not.
 *
 * FINISH.md P4-6. The census went from 11 of 57 to the number in the report
 * below by seeding two more data states and driving ten interactions
 * (helpers/surfaces.ts). What is left is here, with an argument each, because
 * the alternative to an argued exception is a number that quietly drifts.
 *
 * The rules this list lives under, and they are the same ones
 * EXPECTED_UNREACHABLE has always had:
 *
 *   - an entry that STARTS rendering fails the run. An excuse that is no
 *     longer true is a lie in the codebase.
 *   - an entry that is no longer declared anywhere fails the run too. A dead
 *     exception is a claim about code that does not exist.
 *   - anything NOT in this list and not rendered fails the run. That is the
 *     gate; without it this is a list of opinions.
 */
const NOT_RENDERED_BY_CRAWL: Record<string, string> = {
  'stop-button': [
    'Renders only while a reply is streaming. Reaching it means sending a message, and in a',
    'seeded state the POST is not intercepted — so this would create a real conversation in',
    'whatever backend the run is pointed at, then depend on that backend generating slowly',
    'enough for the button to be caught. Faking it instead needs a POST fixture that holds an',
    'SSE response open, which is a fabricated success of exactly the kind seed.ts refuses to',
    'write. Worth doing behind a purpose-built streaming fixture; not worth a flaky crawl.',
  ].join(' '),
  'update-notification': UPDATE_SURFACE_WHY(),
  'update-download-btn': UPDATE_SURFACE_WHY(),
  'update-install-btn': UPDATE_SURFACE_WHY(),
  'update-dismiss-btn': UPDATE_SURFACE_WHY(),
};

/**
 * The update notification's four testids share one reason, written once.
 *
 * A function rather than a constant so the four entries above read as four
 * decisions rather than one abbreviation.
 */
function UPDATE_SURFACE_WHY(): string {
  return [
    'Driven entirely by the Electron preload bridge: update-notification.tsx returns early unless',
    "`'rigrun' in window`, and its state only ever changes from window.rigrun.updates callbacks.",
    'A browser crawl has no preload. Installing a partial stub is worse than nothing —',
    "`'rigrun' in window` is this app's Electron detector in a dozen places, and several of them",
    'then dereference members a partial stub would not have (lib/api.ts does',
    '`window.rigrun.preferences.get(...)` with a non-null assertion), so the app would throw and',
    'the crawl would report a product crash that only the stub caused. A faithful stub means',
    'fabricating a fifty-method platform, which is the class of lie this harness exists to catch.',
    'The right instrument is a crawl hosted in Electron (Playwright’s _electron), which this',
    'repo does not have yet. Until then the four testids are covered by a render test —',
    'apps/desktop/src/features/settings/__tests__/update-notification.test.tsx — so a crash in that',
    'JSX is detectable somewhere, just not here.',
  ].join(' ');
}

/**
 * Console output that means the app broke, not that something logged an error.
 *
 * These were plain `String.includes` substrings until P4-3, and one of them
 * could never match anything: the list contained `'error boundary caught'`
 * while components/error-boundary.tsx logs `[ErrorBoundary] Caught rendering
 * error:`. Different case, different wording — so the ONE pattern whose job was
 * to catch a crash that React had already swallowed was inert for as long as it
 * had existed. Everything an error boundary caught, except the handful that
 * happened to contain the words "Rendered more hooks", passed a green crawl in
 * silence. Regexes now, case-insensitive, and matched against the string the
 * boundary actually prints.
 *
 * `pageerror` covers the uncaught half and is unchanged; this list is about the
 * caught half, which is the half that looks like nothing happened.
 */
const FATAL: RegExp[] = [
  /Rendered (more|fewer) hooks/i,
  /React has detected a change in the order of Hooks/i,
  /Minified React error/i,
  // BOTH boundaries, because this app has two and they print different text.
  // components/error-boundary.tsx says "[ErrorBoundary] Caught rendering
  // error:"; the app-level one in app/page.tsx says "[RigRun] App-level error
  // boundary caught:". A list holding only the first would still miss every
  // crash the outer boundary swallows, which is most of them.
  /\[ErrorBoundary\] Caught rendering error/i,
  /\[RigRun\] App-level error boundary caught/i,
  /The above error occurred in the </i,
  /Maximum update depth exceeded/i,
  /Should have a queue\. This is likely a bug in React/i,
  /Cannot update a component .* while rendering a different component/i,
];

const SOURCE_EXTS = ['.ts', '.tsx'];

/**
 * A module with no runtime exports is erased by the compiler and can never
 * appear in a module registry, so counting it as unreachable is a permanent
 * false positive. `features/chat/types.ts` — 170 lines, eight exported
 * interfaces, zero values — was reported as an orphan for exactly this reason.
 */
function isTypeOnly(absPath: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(absPath, 'utf8');
  } catch {
    return false;
  }
  // Every export form, not just the declaration ones.
  //
  // A first cut looked only for `export const|function|class|…` and so read
  // `export { Button, buttonVariants }` as no runtime export at all — which
  // quietly dropped four real components out of the subject entirely. A check
  // that shrinks what is measured is the most dangerous kind of green, so this
  // enumerates the forms and treats anything it does not recognise as runtime.
  const forms = [
    ...text.matchAll(/^\s*export\s+(type\s|interface\s|\{|\*|default\b|const\b|let\b|var\b|function\b|async\b|class\b|enum\b|abstract\b)/gm),
  ];
  if (forms.length === 0) return false;
  return forms.every((m) => /^(type\s|interface\s)/.test(m[1]));
}

/** Not components: tests, stories, ambient types, locales, Electron main. */
function isExcluded(rel: string): boolean {
  return (
    /(^|\/)__tests__\//.test(rel) ||
    /\.(test|spec|stories)\.tsx?$/.test(rel) ||
    /\.d\.ts$/.test(rel) ||
    rel.startsWith('src/main/') ||
    rel.includes('/locales/') ||
    rel.includes('/generated/') ||
    isTypeOnly(path.join(ROOT, rel))
  );
}

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name).split(path.sep).join('/');
    if (e.isDirectory()) {
      if (['node_modules', '.next', 'out', 'dist', 'dist-electron'].includes(e.name)) continue;
      walk(p, out);
    } else if (SOURCE_EXTS.includes(path.extname(e.name))) {
      out.push(p);
    }
  }
  return out;
}

/**
 * Every module the browser has loaded so far, by source path.
 *
 * webpack keeps each pushed chunk in `webpackChunk_N_E` as
 * `[chunkIds, modules, runtime]`, and in a dev build the module keys are
 * `(app-pages-browser)/./apps/desktop/src/…`. Reading the array rather than
 * `__webpack_require__.c` is deliberate: the cache holds only what has been
 * *executed*, which would miss a module that shipped inside a loaded chunk.
 *
 * P4-9: that global is a bundler implementation detail and nothing promises
 * it. Reading it is acceptable HERE and nowhere else — it is this spec's
 * declared subject, explained at the top of the file, and the run asserts
 * `loaded.size > 120`, so a probe that stops working reports "the crawl did
 * not really run" instead of quietly becoming a false statement about a
 * component. The copy of this read that had escaped into
 * reachability-surfaces.spec.ts had no such guard: under Turbopack it would
 * have reported "demo-mount is a stub again" about a mount that was fine. It
 * is gone, and that claim is now made by rendering — see
 * src/components/__tests__/demo-mount.test.tsx.
 *
 * `probeOk` is returned separately so "the registry is gone" and "the registry
 * is there and empty" stay distinguishable in the report. They fail the same
 * assertion; they are not the same problem, and one of them is not about this
 * codebase at all.
 */
async function loadedModules(page: Page): Promise<{ keys: string[]; probeOk: boolean }> {
  return page.evaluate(() => {
    const arr = (window as unknown as Record<string, unknown>)['webpackChunk_N_E'];
    if (!Array.isArray(arr)) return { keys: [] as string[], probeOk: false };
    const keys = new Set<string>();
    for (const entry of arr) {
      const mods = (entry as unknown[])?.[1];
      if (mods && typeof mods === 'object') {
        for (const k of Object.keys(mods as Record<string, unknown>)) keys.add(k);
      }
    }
    return { keys: [...keys], probeOk: true };
  });
}

/** `(app-pages-browser)/./apps/desktop/src/x.tsx` -> `apps/desktop/src/x.tsx` */
function toRepoPath(moduleKey: string): string | null {
  const m = moduleKey.match(/\)\/\.\/(.+)$/);
  if (!m) return null;
  const rel = m[1];
  if (rel.startsWith('node_modules/')) return null;
  return rel;
}

/**
 * Click everything on screen once, staying inside whatever opens.
 *
 * The point is coverage of MODULES, not of effects, so unlike qa-dead-controls
 * this does not escape out of dialogs — a dialog is where four of this app's
 * lazy chunks live.
 */
/**
 * Which `data-testid`s are on screen right now.
 *
 * The crawl's other measurement — webpack's module registry — answers "did this
 * file load". This answers "did some JSX actually render", which is the
 * question crash detection depends on and the one nothing here was asking. A
 * testid only exists in the DOM if the component that declares it returned it,
 * so the union of these across a run is a lower bound on what rendered, taken
 * with the app's own test hooks and no instrumentation of React.
 *
 * A lower bound, not a census: plenty of components declare no testid. It is
 * still the number that makes P4-3 visible in a diff of two reports, which is
 * the same reason "Settings tabs opened: 12/12" is printed whether it is 12 or
 * 3.
 */
async function renderedTestIds(page: Page): Promise<string[]> {
  return page
    .evaluate(() =>
      [...document.querySelectorAll('[data-testid]')].map(
        (e) => (e as HTMLElement).dataset.testid as string,
      ),
    )
    .catch(() => [] as string[]);
}

/**
 * Every testid a COMPONENT declares, and separately every testid only a test
 * asks for.
 *
 * P4-6: these were one list, and mixing them put five entries in the
 * denominator that no component has ever rendered because no component
 * contains them — while the scan ALSO missed a real declaration written as an
 * object property rather than a JSX attribute (see `forms` below):
 *
 *   attachment-button  attachments.spec.ts:70 locates it; nothing renders it
 *   export-tab-json    wave2.spec.ts:228      "
 *   export-tab-md      wave2.spec.ts:232      "
 *   export-tab-pdf     wave2.spec.ts:238      "
 *   submit-button      skillsStore.ts:912 — a line of PROSE inside a prompt
 *                      string teaching a model to prefer data-testid selectors
 *
 * Counting a locator as a declaration made the census wrong in both
 * directions. The denominator was five too large, so the ratio understated
 * coverage; and, far worse, four dead Playwright locators sat in the "declared
 * but never rendered" list looking like unrendered app surfaces instead of what
 * they are — tests that can never pass, waiting on markup nobody wrote. Those
 * four are a finding of their own; the report names them under their own
 * heading so they stop hiding inside somebody else's number.
 *
 * `.test.` / `.spec.` and `__tests__/` are excluded from DECLARATIONS and
 * collected as QUERIES. A `data-testid=` inside a test file is occasionally a
 * real declaration (a fixture component), which is why the query list is
 * reported rather than asserted on.
 */
function testIdCensus(): { declared: Set<string>; queriedOnly: Map<string, string> } {
  const declared = new Set<string>();
  const queried = new Map<string, string>();
  for (const dir of ['apps/desktop/src', 'src']) {
    // walk() returns absolute, forward-slashed paths.
    for (const f of walk(path.join(ROOT, dir))) {
      let text: string;
      try {
        text = fs.readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      const rel = f.replace(ROOT + '/', '');
      const isTest = /(^|\/)__tests__\//.test(rel) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel);
      // A testid is an attribute on an element, so a DECLARATION is in JSX and
      // therefore in a .tsx file. The one match outside .tsx in this repo is
      // skillsStore.ts:912, which is a sentence inside a prompt string telling
      // a model to prefer `data-testid` selectors. It spent this whole exercise
      // being counted as an unrendered application surface.
      const isJsx = rel.endsWith('.tsx');
      // TWO forms, because this app writes testids both ways.
      //
      //   data-testid="x"        the JSX attribute, the common case
      //   'data-testid': 'x'     an attributes OBJECT — tiptap-editor.tsx:193
      //                          hands `message-textarea` to TipTap's
      //                          editorProps, since the composer element is
      //                          created by the editor and not by JSX
      //
      // Reading only the first form put `message-textarea` — the most-rendered
      // testid in the app, the one every other check waits for — in the report
      // under "no component declares this", which is a false statement printed
      // with confidence.
      const forms = [
        /data-testid=["'`]([^"'`{}]+)["'`]/g,
        /["']data-testid["']\s*:\s*["'`]([^"'`{}]+)["'`]/g,
      ];
      for (const re of forms) {
        for (const m of text.matchAll(re)) {
          if (isTest || !isJsx) {
            if (!queried.has(m[1])) {
              const line = text.slice(0, m.index ?? 0).split('\n').length;
              queried.set(m[1], `${rel}:${line}`);
            }
          } else {
            declared.add(m[1]);
          }
        }
      }
    }
  }
  // A testid a component declares is not "query only", however many tests also
  // look for it.
  for (const d of declared) queried.delete(d);
  return { declared, queriedOnly: queried };
}

async function sweep(
  page: Page,
  budget: number,
  tested: Set<string>,
  deadline: number,
  /**
   * Called with the accessible name of each control after it is clicked.
   *
   * Exists so the Settings phase can name the control that closed the dialog
   * out from under it. For eight weeks the report said only that later tabs
   * were "not visible", which is a true statement about a closed dialog read
   * as a statement about the tabs — see FINISH.md P1-37. A crawl that cannot
   * say what changed under it can only report the symptom.
   */
  onClicked?: (name: string) => Promise<void>,
): Promise<number> {
  let clicks = 0;
  for (let i = 0; i < budget; i += 1) {
    // A wall clock, not just a click count: counting clicks bounds nothing when
    // one click can cost minutes.
    if (Date.now() > deadline) break;

    const controls = await visibleControls(page);
    const next = controls.find((c) => !tested.has(c.key) && !c.disabled);
    if (!next) break;
    tested.add(next.key);
    if (NEVER_CLICK.some((re) => re.test(next.name))) continue;

    const target = next.testId
      ? page.locator(`[data-testid="${next.testId}"]`).first()
      : page.getByRole(next.role as never, { name: next.name, exact: false }).first();
    if (!(await target.isVisible().catch(() => false))) continue;

    const before = new URL(page.url()).origin;
    await target.click({ timeout: CLICK_TIMEOUT_MS }).catch(() => {});
    clicks += 1;
    await page.waitForTimeout(SWEEP_SETTLE_MS);
    if (onClicked) await onClicked(next.name);

    // Only a click that leaves the app entirely is worth recovering from.
    //
    // Two wrong versions of this, in order. The first compared against
    // `url().includes('localhost')`, true of every page the crawl can be on, so
    // the recovery never ran. The second compared PATHNAMES, which looked right
    // and was far worse: `/c/{id}` is a client-side virtual route this app
    // pushState()s into on every new conversation, so "New conversation" read
    // as a navigation away and the crawl answered it with a full reload plus a
    // re-run of the six-step wizard clear. Twenty seconds per click, and the
    // first state alone blew a 22-minute timeout. Origin is the only boundary
    // that means "gone".
    if (new URL(page.url()).origin !== before) {
      await page.goto('/').catch(() => {});
      await clearOnboarding(page);
    }
  }
  return clicks;
}

/**
 * What the Settings phase managed to open, and what stopped it.
 *
 * Returned rather than logged because FINISH.md P1-37 is precisely a case of a
 * crawl logging a shortfall and reporting a pass: eight of twelve tabs printed
 * "not visible", nobody read the log, and the run said clean. The caller
 * asserts on this.
 */
type DeepSurfaces = {
  /** Tabs whose PANEL was confirmed on screen, not merely whose button existed. */
  tabsOpened: string[];
  tabsMissed: Array<{ tab: string; why: string }>;
  /**
   * Tabs that only opened on the second try, with what stopped the first.
   *
   * Not a failure — the crawl recovered — but not nothing either: it names the
   * overlay that the previous tab's sweep left on top of the tab strip, which
   * is the difference between "flaky" and a control worth adding to
   * NEVER_CLICK.
   */
  tabsRecovered: Array<{ tab: string; first: string }>;
  /** Controls observed to close the Settings dialog, by accessible name. */
  dialogClosers: string[];
};

/**
 * The Settings dialog's tabs, in the order settings-dialog.tsx declares them.
 *
 * Twelve, not the eleven the ledger says — Agentic was added after that entry
 * was written, and Agentic is the tab the unseen crash was on.
 */
const SETTINGS_TABS = [
  'General',
  'Backend',
  'Account',
  'Privacy',
  'Usage',
  'Capabilities',
  'Connectors',
  'Models',
  'Routing',
  'Elite',
  'Agentic',
  'About',
] as const;

/**
 * Strip terminal colour codes.
 *
 * Playwright dims parts of its call log with ANSI escapes, which read fine in a
 * ref-absent: qa-reports/reachability.md — this spec WRITES it; it is generated
 *   output, gitignored, and is not a document to go and read.
 * terminal and become line noise in qa-reports/reachability.md — and that file
 * is the artifact people diff between runs. Reported strings are cleaned here
 * so the same text is legible in both places.
 */
function plain(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

/**
 * What the Settings dialog actually looks like right now, in one line.
 *
 * Only ever used on a failure path. Reads the DOM directly rather than through
 * locators because the question being asked is "which of these locators is
 * pointing at the wrong element", and a locator cannot answer that about
 * itself.
 */
async function describeSettingsSurface(page: Page): Promise<string> {
  return page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].map((d) => {
      const r = d.getBoundingClientRect();
      return `${d.getAttribute('aria-label') || '(unlabelled)'}${r.width && r.height ? '' : ' [0x0]'}`;
    });
    const panels = [...document.querySelectorAll('[role="tabpanel"]')].map(
      (t) => t.getAttribute('aria-label') || t.id || '(unlabelled)',
    );
    const selected = [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].map(
      (t) => (t as HTMLElement).innerText?.trim() || '(unnamed)',
    );
    return (
      `dialogs=[${dialogs.join(' | ')}] ` +
      `tabpanels=[${panels.join(' | ')}] ` +
      `selected-tab=[${[...new Set(selected)].join(' | ')}]`
    );
  });
}

/**
 * Open the surfaces that only a deliberate gesture reaches.
 *
 * Targeted, and on a clock. An earlier version swept generically inside the
 * sidebar and the composer menu and spent twenty-one minutes there without ever
 * reaching Settings — the phase that actually loads this app's four lazy
 * chunks. Those menus are covered by the main sweep, which re-enumerates as
 * they open; what it cannot reach on its own is Settings' twelve tabs and the
 * template editor, so that is all this does.
 */
async function visitDeepSurfaces(
  page: Page,
  tested: Set<string>,
  deadline: number,
): Promise<DeepSurfaces> {
  const log = (m: string) => console.log(`    deep: ${m}`);
  const result: DeepSurfaces = {
    tabsOpened: [],
    tabsMissed: [],
    tabsRecovered: [],
    dialogClosers: [],
  };

  // Sidebar first: Settings and the template picker launch from it.
  const sidebar = page.getByRole('button', { name: /expand sidebar/i }).first();
  if (await sidebar.isVisible().catch(() => false)) {
    await sidebar.click({ timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(700);
  }

  const settings = page.getByRole('button', { name: /^settings$/i }).first();
  if (!(await settings.isVisible().catch(() => false))) {
    for (const tab of SETTINGS_TABS) {
      result.tabsMissed.push({ tab, why: 'the Settings button was never on screen' });
    }
    log('settings button not visible — no tab was opened');
    return result;
  }

  await settings.click({ timeout: 10_000 }).catch(() => {});
  // Wait for the dialog rather than guessing a pause. In dev the first open
  // compiles, and a fixed 900ms guess turned into a 20s actionability timeout
  // on the tab that followed.
  const dialog = page.getByRole('dialog').first();
  await dialog.waitFor({ state: 'visible', timeout: 30_000 }).catch(() => {});
  log(`settings open=${await dialog.isVisible().catch(() => false)}`);

  // Name whatever closes the dialog, at the moment it closes.
  //
  // The reopen below keeps the crawl going; this is the half that makes the
  // cause legible. Without it the only evidence is a later tab reporting "not
  // visible", which is what left P1-37 unexplained for weeks: the mechanism —
  // a two-step confirm whose accessible name changes when it arms, so the
  // sweep's de-duplication treats the armed label as a new control and clicks
  // it, and that second click is the confirmation — is invisible unless the
  // crawl says which control it was.
  let dialogWasOpen = await dialog.isVisible().catch(() => false);
  const observe = async (name: string) => {
    const open = await dialog.isVisible().catch(() => false);
    if (dialogWasOpen && !open) {
      result.dialogClosers.push(name);
      log(`clicking "${name}" CLOSED the settings dialog`);
    }
    dialogWasOpen = open;
  };

  for (const tab of SETTINGS_TABS) {
    if (Date.now() > deadline) {
      result.tabsMissed.push({ tab, why: 'crawl deadline reached before this tab' });
      continue;
    }

    // Re-open Settings if it closed under us.
    //
    // Third trap, and the one that quietly halved this phase: after each tab
    // the sweep clicks the controls it finds, and something inside the Account
    // tab dismissed the dialog. Every tab after it then logged "not visible" —
    // an accurate statement about a closed dialog, read as a statement about
    // the tabs. Eight of the twelve were never opened, so eight tabs' worth of
    // lazy chunks were never requested and the crawl reported a clean sheet it
    // had not earned. Reopening is the fix rather than not sweeping: the sweep
    // is what loads the chunks. The cause is now guarded in NEVER_CLICK, but
    // this stays — the next such control should cost one tab, not eight.
    if (!(await dialog.isVisible().catch(() => false))) {
      log(`settings closed before ${tab} — reopening`);
      const reopen = page.getByRole('button', { name: /^settings$/i }).first();
      if (await reopen.isVisible().catch(() => false)) {
        await reopen.click({ timeout: 10_000 }).catch(() => {});
        await dialog.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => {});
      }
      dialogWasOpen = await dialog.isVisible().catch(() => false);
      if (!dialogWasOpen) {
        result.tabsMissed.push({ tab, why: 'settings dialog closed and would not reopen' });
        continue;
      }
    }

    // role="tab", not "button" — and filtered to the visible one.
    //
    // Two rounds were lost to this. A hand-rolled DOM probe printed these as
    // `<button>` because that IS their tag, and the crawl duly looked for
    // role=button and reported all twelve tabs "not visible" while cheerfully
    // logging that the dialog was open. The ARIA snapshot Playwright saves on
    // failure says `tab "Capabilities"` outright. Read the accessibility tree,
    // not the tag name. The visible filter handles the second trap: the dialog
    // renders twin tab lists, vertical for wide viewports and horizontal for
    // narrow, and only one of them is on screen.
    const t = page
      .getByRole('tab', { name: new RegExp('^' + tab + '$', 'i') })
      .filter({ visible: true })
      .first();

    // settings-dialog.tsx renders exactly one `role="tabpanel"` at a time,
    // aria-labelled with the active tab's name. That is the app itself saying
    // which tab is on screen, and it is the only honest definition of
    // "reached" — the tab BUTTON existing proves nothing, and a click that
    // never landed leaves the previous panel up.
    const panel = dialog
      .getByRole('tabpanel', { name: new RegExp('^' + tab + '$', 'i') })
      .first();

    // Two attempts, and the second only ever follows an Escape.
    //
    // The click used to be `.click().catch(() => {})`, which is how five tabs
    // came back "clicked, but the panel never rendered" while the dialog was
    // demonstrably open and stuck on Connectors: the sweep of the previous tab
    // had left an overlay on top of the tab strip, Playwright refused the click
    // as unactionable, and the catch ate the one message that said so.
    // Playwright names the intercepting element in that error, so it is now
    // read and reported rather than discarded.
    //
    // Two and no more. An unbounded retry is how a crawl talks itself into a
    // clean result; a tab that is still unreachable after one dismissal is a
    // finding, and the run fails on it.
    let opened = false;
    let why = '';
    for (let attempt = 0; attempt < 2 && !opened; attempt += 1) {
      if (attempt > 0) {
        log(`tab ${tab}: first attempt failed (${why}) — Escape, then retrying`);
        result.tabsRecovered.push({ tab, first: why });
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(400);
        if (!(await dialog.isVisible().catch(() => false))) {
          log(`settings closed by that Escape before ${tab} — reopening`);
          const reopen = page.getByRole('button', { name: /^settings$/i }).first();
          if (await reopen.isVisible().catch(() => false)) {
            await reopen.click({ timeout: 10_000 }).catch(() => {});
            await dialog.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => {});
          }
          dialogWasOpen = await dialog.isVisible().catch(() => false);
          if (!dialogWasOpen) {
            why = 'settings dialog closed and would not reopen';
            break;
          }
        }
      }

      if (!(await t.isVisible().catch(() => false))) {
        why = 'tab control not visible';
        continue;
      }
      const clickError = await t
        .click({ timeout: 5_000 })
        .then(() => null)
        .catch((e: Error) => {
          // Keep the line that names the blocker, not just "Timeout exceeded".
          //
          // Playwright's call log ends with "<div …> intercepts pointer events"
          // when a click is refused, and that sentence IS the diagnosis. The
          // first version of this kept only line one, which said a timeout had
          // happened and nothing about what caused it — the same shape of
          // uninformative truth that left P1-37 open.
          //
          // What it named, the first time it was allowed to: the Connectors
          // tab's "Browse connectors" and "Add custom connector" buttons mount
          // a `fixed inset-0 z-[10000]` overlay that is not a role="dialog"
          // and has no Escape handler of its own, so after the sweep opens one
          // it sits over the Settings tab strip and every later tab click is
          // refused. The Escape below closes the whole Settings dialog, which
          // takes the overlay with it, and the reopen recovers.
          const msg = e.message || String(e);
          const lines = msg.split('\n').map((l) => l.trim());
          const blocker = lines.filter((l) => /intercepts pointer events/.test(l)).pop();
          return plain(blocker ? `${lines[0]} ${blocker}` : lines[0]);
        });
      if (clickError) {
        why = `the tab control refused the click — ${clickError}`;
        continue;
      }

      // Short, because switching tabs is a setState and the panel div renders
      // immediately with its new aria-label; the lazy chunk behind it loads
      // into an already-present panel. A long wait here only lengthens the
      // pathological case.
      opened = await panel
        .waitFor({ state: 'visible', timeout: 15_000 })
        .then(() => true)
        .catch(() => false);
      if (!opened) why = `clicked, but the tabpanel never rendered`;
    }

    if (!opened) {
      // Say what IS on screen. "The panel never rendered" on its own sends the
      // reader to the tab's component, which is usually innocent — every cause
      // found so far has been something else on top of the dialog, and that is
      // invisible unless the report names the panel that is up instead.
      const actual = await describeSettingsSurface(page);
      log(`tab ${tab}: NOT opened — ${why} — ${actual}`);
      result.tabsRecovered = result.tabsRecovered.filter((r) => r.tab !== tab);
      result.tabsMissed.push({ tab, why: `${why} (${actual})` });
      continue;
    }

    result.tabsOpened.push(tab);
    // Lazy chunks compile on demand in dev; hold here so the chunk's own
    // imports land in the registry before the sweep re-enumerates.
    await page.waitForTimeout(TAB_COMPILE_MS);
    await sweep(page, 4, tested, Math.min(deadline, Date.now() + 15_000), observe);
  }

  log(
    `settings tabs opened ${result.tabsOpened.length}/${SETTINGS_TABS.length}: ` +
      `${result.tabsOpened.join(', ') || '(none)'}`,
  );
  for (const m of result.tabsMissed) log(`tab ${m.tab} NOT REACHED — ${m.why}`);
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(400);

  return result;
}

// visitTemplateSurfaces() used to be here, and it is worth recording why it is
// not any more rather than leaving a gap in the history.
//
// It opened the template picker `if (await templates.isVisible())` and did
// nothing otherwise. The button lives in the sidebar HEADER, which
// sidebar-header.tsx does not render while the sidebar is collapsed — and the
// crawl runs collapsed, because nothing expands it before the deep phase. So
// the condition was false on every run, the function returned having done
// nothing, and it printed nothing either. All ten template testids sat in the
// "declared but never rendered" list looking like unbuilt UI.
//
// Nothing was broken. Nothing had ever been checked. That is the difference a
// soft `if (visible)` makes inside a measurement tool, and it is why the
// replacement — helpers/surfaces.ts — makes every driver declare the testids it
// must produce and fails the run when they do not appear.

test.describe('reachability: every component renders somewhere', () => {
  test.describe.configure({ mode: 'serial' });

  test('no component in the app tree is unreachable from a rendered path', async ({ page }) => {
    // Budget arithmetic, kept explicit so the next person changing it has the
    // numbers rather than a feeling.
    //
    //   normal              3 sweep + 6 deep
    //   backend unreachable 3
    //   seeded: populated   5 interactions + 1 sweep   (P4-6)
    //   seeded: empty       1.5
    //   seeded: erroring    1.5
    //   first run (wizard)  3
    //                       = 24, inside a 26-minute clock, inside a 35-minute
    //                         test timeout.
    //
    // P4-6 bought its five-minute interaction phase partly with new time (21 ->
    // 26 on the clock, 30 -> 35 on the timeout) and partly out of the populated
    // state's own blind sweep, which went 2 minutes -> 1. That trade is
    // deliberate: the sweep clicks visible controls in whatever order it finds
    // them, and it had already had its go at this state — the ten surfaces the
    // interaction phase drives are ones it cannot reach at any budget, because
    // they need a right-click, a menu item and a checkbox in sequence.
    //
    // Never let the clock reach the timeout: a run that dies at the timeout
    // writes no report, and lesson 2 above is that no report is worse than a
    // partial one.
    test.setTimeout(35 * 60_000);

    // One clock for the whole crawl, well inside the test timeout, so a report
    // is written even when a state runs long.
    const deadline = Date.now() + 26 * 60_000;

    // A crash is not a quiet result. If the app throws while being driven, the
    // modules that would have loaded after it never do, and the run would
    // report them as orphans — a confident wrong answer.
    const crashes: string[] = [];
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const text = m.text();
      if (FATAL.some((re) => re.test(text))) crashes.push(text.slice(0, 200));
    });
    page.on('pageerror', (e) => crashes.push(`uncaught: ${e.message.slice(0, 200)}`));

    const loaded = new Set<string>();
    /**
     * False if the module-graph probe ever came back with no registry at all.
     *
     * P4-9. `loaded.size > 120` already fails the run in that case, but its
     * message accuses the crawl of not having run. This separates "the browser
     * loaded almost nothing" from "the bundler no longer exposes a registry to
     * read", which is a change of instrument, not of subject.
     */
    let probeOk = false;
    const harvestModules = async () => {
      const r = await loadedModules(page);
      if (r.probeOk) probeOk = true;
      for (const key of r.keys) {
        const rel = toRepoPath(key);
        if (rel) loaded.add(rel);
      }
    };
    let totalClicks = 0;
    // Null until the deep phase runs. Distinguishing "never ran" from "ran and
    // opened nothing" matters: the first is a broken crawl and the second is a
    // broken app, and the report has to be able to say which.
    let deep: DeepSurfaces | null = null;

    /** Union of every `data-testid` seen in the DOM across every state. */
    const rendered = new Set<string>();
    /** Which state first put each testid on screen — the P4-3 evidence. */
    const firstSeenIn = new Map<string, string>();
    let currentState = 'normal';
    const harvestRendered = async () => {
      for (const t of await renderedTestIds(page)) {
        if (!rendered.has(t)) firstSeenIn.set(t, currentState);
        rendered.add(t);
      }
    };

    type State = {
      name: string;
      wizard?: boolean;
      /** Seeded states get a short sweep and no deep phase. */
      seeded?: 'populated' | 'empty' | 'erroring';
      /** Run the P4-6 interaction drivers in this state before its sweep. */
      interactive?: boolean;
      sweepMs?: number;
      setup: (p: Page) => Promise<void>;
    };

    const states: State[] = [
      { name: 'normal', setup: async () => {} },
      {
        name: 'backend unreachable',
        setup: async (p) => {
          // `**/v1/**`, not `**/api/v1/**`. P4-6 found the same hole in
          // helpers/seed.ts: lib/api.ts has a SECOND base, getFileApiBase() =
          // `${backend}/v1`, and templates plus the file endpoints use it. With
          // the narrower pattern those calls sailed past the "offline" state to
          // the live backend and answered normally, so the offline branch of
          // everything downstream of them has never rendered either. The wider
          // glob covers both, because `/api/v1/x` contains `/v1/`.
          await p.route('**/v1/**', (route) => route.abort('failed'));
        },
      },
      // P4-3. Three states the crawl could not reach on its own, because which
      // branch a list component renders is decided by data the crawl does not
      // control. Before these existed the answer came from whatever happened to
      // be in the developer's local database — one conversation, zero folders —
      // so the folder tree, every empty state and every error branch in the app
      // had never rendered in a single green run. See helpers/seed.ts.
      {
        // P4-6 adds the interaction phase to this state, because the surfaces
        // it drives all need rows to act on — a conversation to right-click, a
        // folder to rename, templates for the grid.
        name: 'seeded: populated',
        seeded: 'populated',
        interactive: true,
        sweepMs: 60_000,
        setup: async (p) => seed(p, 'populated'),
      },
      {
        name: 'seeded: empty',
        seeded: 'empty',
        sweepMs: 90_000,
        setup: async (p) => seed(p, 'empty'),
      },
      {
        // Not the same as 'backend unreachable' above. That one aborts the
        // request, which is the OFFLINE path; this returns a well-formed 500,
        // which is the error path. Components that distinguish them — and the
        // ones worth crawling do — render different JSX for each.
        name: 'seeded: erroring',
        seeded: 'erroring',
        sweepMs: 90_000,
        setup: async (p) => seed(p, 'erroring'),
      },
      { name: 'first run (wizard)', wizard: true, setup: async () => {} },
    ];

    /** Seeded surfaces that never appeared: a seed that silently did nothing. */
    const seedMisses: Array<{ state: string; what: string; why: string }> = [];
    /** Driven surfaces that never appeared: an interaction that proved nothing. */
    const surfaceMisses: SurfaceMiss[] = [];

    for (const state of states) {
      currentState = state.name;
      await page.goto('about:blank');
      await page
        .evaluate(() => {
          localStorage.clear();
          sessionStorage.clear();
        })
        .catch(() => {});
      await page.context().clearCookies();
      await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
      await state.setup(page);

      await page.goto('/');
      await page.waitForLoadState('domcontentloaded').catch(() => {});

      if (!state.wizard) {
        const reached = await clearOnboarding(page);
        if (!reached && state.name === 'normal') {
          throw new Error(
            'could not get past onboarding in the normal state — the crawl would be measuring the wizard',
          );
        }
      } else {
        await page
          .waitForFunction(() => document.querySelectorAll('button').length > 0, null, {
            timeout: 20_000,
          })
          .catch(() => {});
      }

      // Open the sidebar before measuring a seeded state.
      //
      // The seeded lists — conversations, folders, projects — live in it, and a
      // collapsed sidebar renders none of them. The main sweep gets there on
      // its own eventually; a seeded state's sweep is 90 seconds and cannot
      // afford to discover it, and a seed whose surface never rendered is a
      // seed that measured nothing.
      if (state.seeded) {
        const expand = page.getByRole('button', { name: /expand sidebar/i }).first();
        if (await expand.isVisible().catch(() => false)) {
          await expand.click({ timeout: 10_000 }).catch(() => {});
          await page.waitForTimeout(900);
        }
        await page.waitForTimeout(600);

        // Did the seed actually do anything? Asserted per state, before the
        // sweep, because a fixture whose shape has drifted renders an empty
        // state — which is indistinguishable from a crawl that never navigated
        // there, and would leave this whole phase green while measuring
        // nothing. Recorded and asserted at the end so all three states report.
        for (const want of SEEDED_MUST_RENDER[state.seeded]) {
          const there = await page
            .locator(want.selector)
            .first()
            .isVisible()
            .catch(() => false);
          if (!there) seedMisses.push({ state: state.name, what: want.what, why: want.why });
        }
      }

      await harvestRendered();

      const started = Date.now();

      // P4-6: the interactions, before the blind sweep and not after.
      //
      // Order matters twice. The sweep clicks whatever it finds and leaves
      // overlays behind it, so a driver that ran afterwards would be starting
      // from an unknown screen. And the sweep's budget is a clock — running
      // the deterministic work first means a slow dev server costs the crawl
      // some random clicking rather than the ten surfaces this phase exists
      // for.
      //
      // Each driver re-enters through a fresh `/`, so the seed's routes (which
      // are installed on the page, not the navigation) still apply.
      if (state.interactive) {
        surfaceMisses.push(
          ...(await visitInteractiveSurfaces(
            page,
            Math.min(deadline, Date.now() + 5 * 60_000),
            harvestRendered,
            (m) => console.log(`    ${m}`),
          )),
        );
        await harvestModules();
        console.log(
          `  [${state.name}] interactions done in ${Math.round((Date.now() - started) / 1000)}s; ` +
            `${rendered.size} testids rendered so far`,
        );
        // Back to a clean shell so the sweep below starts where it always did.
        await page.goto('/').catch(() => {});
        await clearOnboarding(page);
      }

      const tested = new Set<string>();
      totalClicks += await sweep(
        page,
        state.seeded ? 25 : 40,
        tested,
        Math.min(deadline, Date.now() + (state.sweepMs ?? 3 * 60_000)),
      );
      await harvestRendered();
      console.log(
        `  [${state.name}] sweep done in ${Math.round((Date.now() - started) / 1000)}s; ` +
          `${rendered.size} testids rendered so far`,
      );

      // Deep surfaces once, in the healthy state. The offline state reaches the
      // same modules by the same imports — what differs there is which branch
      // renders, which is qa-dead-controls' question, not this one.
      if (state.name === 'normal') {
        // Harvest BEFORE reloading: a reload resets webpackChunk_N_E, and
        // collecting only at the end of the state would throw away everything
        // the sweep just proved.
        await harvestModules();

        // Then start the deep phase from a known-clean shell.
        //
        // Conditioning this on "is the composer visible" was not enough: a
        // modal left open by the sweep does not hide the composer — Playwright
        // visibility is CSS, not occlusion — so the check passed, the overlay
        // stayed, and the click on Settings was intercepted by it. The dialog
        // never opened and all twelve tabs, four of them the only lazy chunks
        // in the app, came back "not visible".
        await page.goto('/').catch(() => {});
        await clearOnboarding(page);
        deep = await visitDeepSurfaces(page, tested, Math.min(deadline, Date.now() + 6 * 60_000));
        await harvestRendered();
        // The template call that stood here did nothing — see the note where
        // visitTemplateSurfaces used to be. Templates are driven, and checked,
        // in the seeded-populated state now.
        console.log(
          `  [${state.name}] deep surfaces done at ${Math.round((Date.now() - started) / 1000)}s`,
        );
      }

      await harvestModules();
    }

    // ---- report ----------------------------------------------------------
    const all = walk(path.join(ROOT, SUBJECT_DIR))
      .map((f) => f.replace(ROOT + '/', ''))
      .filter((f) => !isExcluded(f))
      .sort();

    const expected = new Map(EXPECTED_UNREACHABLE.map((e) => [e.file, e.why]));
    const unreachable = all.filter((f) => !loaded.has(f));
    const undocumented = unreachable.filter((f) => !expected.has(f));
    // An exception that is no longer true is a lie in the codebase.
    const staleExceptions = [...expected.keys()].filter((f) => loaded.has(f) || !all.includes(f));

    // Everything else in the repo, printed but not enforced here.
    const elsewhere = ['src', 'packages', 'shared']
      .flatMap((d) => walk(path.join(ROOT, d)))
      .map((f) => f.replace(ROOT + '/', ''))
      .filter((f) => !isExcluded(f) && !loaded.has(f))
      .sort();

    const lines: string[] = [];
    lines.push('# Reachability: components never reached while driving the app');
    lines.push('');
    lines.push(`Drove ${states.length} states, ${totalClicks} clicks.`);
    // Say what was reached, always — including when everything was reached.
    //
    // FINISH.md P1-37: the crawl was opening three of twelve Settings tabs and
    // reporting a clean sheet, because "reached" was never a number the report
    // carried. A crash on the Agentic tab went unseen for weeks behind that
    // silence. The count goes in the report whether it is 12/12 or 3/12, so a
    // regression is visible in a diff of two reports rather than in a log
    // nobody reads.
    lines.push(
      `Settings tabs opened: ${deep ? deep.tabsOpened.length : 0}/${SETTINGS_TABS.length}` +
        (deep && deep.tabsOpened.length > 0 ? ` — ${deep.tabsOpened.join(', ')}` : ''),
    );
    if (deep && deep.tabsMissed.length > 0) {
      for (const m of deep.tabsMissed) lines.push(`  - NOT REACHED: ${m.tab} — ${m.why}`);
    }
    if (deep && deep.tabsRecovered.length > 0) {
      for (const r of deep.tabsRecovered) {
        lines.push(`  - recovered: ${r.tab} opened only after an Escape — ${r.first}`);
      }
    }
    if (deep && deep.dialogClosers.length > 0) {
      // Named, not prescribed. Some of these are fine — the dialog's own
      // "Close settings" is a control the crawl SHOULD press, and the reopen
      // costs nothing. Others are not: a two-step confirm reached this list by
      // signing the user out (P1-37). The report's job is to say which controls
      // did it so a human can tell those two cases apart; deciding is not the
      // crawl's call to make.
      lines.push(
        `Controls that closed the Settings dialog mid-sweep: ${deep.dialogClosers
          .map((c) => `"${c}"`)
          .join(
            ', ',
          )}. The crawl reopened it and carried on. Check each: if it destroys ` +
          `state rather than just dismissing a panel, it belongs in NEVER_CLICK.`,
      );
    }
    lines.push(
      `${loaded.size} source modules loaded by the browser; ${all.length} component modules in ${SUBJECT_DIR}.`,
    );

    // What RENDERED, as opposed to what loaded (P4-3).
    //
    // Two different numbers and the gap between them is the point. A module in
    // webpack's registry has not necessarily returned any JSX, and crash
    // detection can only see JSX that was evaluated — so a crawl reporting 188
    // modules reached says nothing about how many components ever ran their
    // render body. This prints the lower bound the app's own test hooks give,
    // and names the state that first put each one on screen, so the value of
    // each seeded state is visible in a diff rather than argued for.
    const { declared, queriedOnly } = testIdCensus();

    // The drivers have to be talking about testids that exist.
    //
    // A `produces` entry naming a testid no component declares would be a
    // promise nothing could ever keep: the surface miss would fire on every
    // run, someone would eventually delete the driver, and the surface would go
    // back to being unmeasured with a plausible story attached. Checked here
    // rather than in surfaces.ts because this is where the declarations are
    // read from source.
    assertSurfacesDeclareOutputs();
    const promisedButUndeclared = [...surfaceTestIds()].filter((t) => !declared.has(t)).sort();
    expect(
      promisedButUndeclared,
      'helpers/surfaces.ts promises testids that no component declares — the driver is describing ' +
        'markup that does not exist, so its check can never pass',
    ).toEqual([]);

    const declaredRendered = [...rendered].filter((t) => declared.has(t));
    const neverRendered = [...declared].filter((t) => !rendered.has(t)).sort();
    const undocumentedTestIds = neverRendered.filter((t) => !NOT_RENDERED_BY_CRAWL[t]);
    // An exception that started rendering, or that describes a testid nobody
    // declares any more, is a claim about code that is no longer true.
    const staleTestIdExceptions = Object.keys(NOT_RENDERED_BY_CRAWL)
      .filter((t) => rendered.has(t) || !declared.has(t))
      .sort();
    const byState = new Map<string, string[]>();
    for (const [testid, st] of firstSeenIn) {
      if (!declared.has(testid)) continue;
      if (!byState.has(st)) byState.set(st, []);
      byState.get(st)!.push(testid);
    }
    lines.push(
      `${declaredRendered.length} of ${declared.size} declared data-testids actually rendered ` +
        `(a module can load without its JSX ever being evaluated).`,
    );
    lines.push('');
    lines.push('### First rendered in which state');
    lines.push('');
    for (const state of states) {
      const got = (byState.get(state.name) ?? []).sort();
      lines.push(`- **${state.name}** — ${got.length} new: ${got.join(', ') || '(none)'}`);
    }
    lines.push('');
    lines.push('### Driven surfaces (P4-6)');
    lines.push('');
    lines.push(
      'Surfaces behind an action rather than a data state. Each declares the testids it must ' +
        'put on screen and the run fails if any of them does not appear — see ' +
        'apps/desktop/e2e/helpers/surfaces.ts.',
    );
    lines.push('');
    for (const s of INTERACTIVE_SURFACES) {
      const missed = surfaceMisses.find((m) => m.what === s.what);
      lines.push(
        `- ${missed ? 'MISS' : 'ok  '} **${s.what}** — ${s.produces.length} testids` +
          (missed ? `; missing ${missed.missing.join(', ')}` : ''),
      );
    }
    if (undocumentedTestIds.length > 0) {
      lines.push('');
      lines.push(
        `Declared but never rendered, and not explained (${undocumentedTestIds.length}) — each is ` +
          'a surface no crash could be detected in: ' +
          undocumentedTestIds.join(', '),
      );
    }
    const explained = neverRendered.filter((t) => NOT_RENDERED_BY_CRAWL[t]);
    if (explained.length > 0) {
      lines.push('');
      lines.push(`### Never rendered, with a reason (${explained.length})`);
      lines.push('');
      for (const t of explained) lines.push(`- **${t}** — ${NOT_RENDERED_BY_CRAWL[t]}`);
    }
    if (queriedOnly.size > 0) {
      // Not part of the census, and a finding in its own right.
      //
      // P4-6: these were being counted as declared surfaces that never
      // rendered. They are the opposite — locators in the test suite for markup
      // that does not exist, so the assertions behind them can never pass. Four
      // of the "48 never rendered" were these.
      lines.push('');
      lines.push(`### Locators with no markup behind them (${queriedOnly.size})`);
      lines.push('');
      lines.push(
        'A test asks for these; no component declares them. Not unrendered surfaces — dead ' +
          'assertions. Fix the test or add the attribute.',
      );
      lines.push('');
      for (const [t, where] of [...queriedOnly].sort()) lines.push(`- \`${t}\` — ${where}`);
    }
    lines.push('');
    lines.push(`- **${undocumented.length}** unreachable and unexplained`);
    lines.push(
      `- ${unreachable.length - undocumented.length} unreachable on purpose (listed below)`,
    );
    lines.push(`- ${all.length - unreachable.length} reached`);
    lines.push('');

    if (undocumented.length > 0) {
      lines.push('## Unreachable and unexplained');
      lines.push('');
      for (const f of undocumented) lines.push(`- [ ] ${f}`);
      lines.push('');
    }

    lines.push('## Unreachable on purpose');
    lines.push('');
    for (const [f, why] of expected) {
      if (!unreachable.includes(f)) continue;
      lines.push(`- **${f}** — ${why}`);
    }
    lines.push('');

    if (elsewhere.length > 0) {
      lines.push("## Outside this spec's subject (reported, not enforced)");
      lines.push('');
      lines.push('`packages/*`, `shared/*` and the Next/Electron shell under `src/`.');
      lines.push('');
      for (const f of elsewhere) lines.push(`- ${f}`);
      lines.push('');
    }

    const outDir = path.join(process.cwd(), 'qa-reports');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'reachability.md'), lines.join('\n'));
    fs.writeFileSync(
      path.join(outDir, 'reachability.json'),
      JSON.stringify(
        {
          loaded: [...loaded].sort(),
          unreachable,
          undocumented,
          elsewhere,
          rendered: [...rendered].sort(),
          declaredTestIds: [...declared].sort(),
          neverRendered,
          undocumentedTestIds,
          explainedTestIds: Object.fromEntries(explained.map((t) => [t, NOT_RENDERED_BY_CRAWL[t]])),
          queriedOnlyTestIds: Object.fromEntries([...queriedOnly].sort()),
          surfaceMisses,
          firstSeenIn: Object.fromEntries([...firstSeenIn].sort()),
        },
        null,
        1,
      ),
    );
    console.log(lines.join('\n'));

    expect([...new Set(crashes)], 'the app threw while the crawler was using it').toEqual([]);

    // A seed that rendered nothing measured nothing.
    //
    // P4-3's whole premise is that crash detection is limited to what renders,
    // so a seeded state whose surface never appeared has bought exactly zero
    // additional detection while looking, in the report, like three extra
    // states of coverage. That is the P1-37 failure shape again — an unmeasured
    // surface reported as clean — so it fails here rather than printing a note.
    expect(
      seedMisses,
      'a seeded state did not put its surface on screen: the fixture shape has drifted from the ' +
        'backend, or the route pattern no longer matches. See helpers/seed.ts.',
    ).toEqual([]);

    // An interaction that did not produce its surface measured nothing either.
    //
    // P4-6, and the same discipline one level along. The drivers in
    // helpers/surfaces.ts exist to make dialogs, strips and bars RENDER so a
    // crash in them can be seen; a driver whose selector has rotted clicks
    // nothing, throws nothing a person will read, and leaves the census a few
    // testids smaller — which is indistinguishable from the app having lost a
    // feature. It fails here instead, naming the surface and the testids that
    // did not appear.
    expect(
      surfaceMisses,
      'a driven surface did not render what it promised. Either the interaction path changed ' +
        '(fix the driver in helpers/surfaces.ts) or the surface is genuinely broken — the ' +
        'missing testids below say which one to look at first.',
    ).toEqual([]);

    // Every declared testid renders somewhere, or is written down with a reason.
    //
    // This is P4-6's acceptance criterion as a gate rather than a report line.
    // Before it existed the census was a number in a file: it went 6 -> 11 and
    // could have gone back to 6 without failing anything, because nothing
    // asserted on it. Now an unrendered surface has to be either fixed or
    // argued for in NOT_RENDERED_BY_CRAWL, and the argument has to stay true.
    expect(
      undocumentedTestIds,
      'declared data-testids that never rendered in any state. Each one is a surface where a ' +
        'crash cannot be detected — a hooks violation or a render throw behind any of these is ' +
        'invisible to a green run. Drive it from helpers/surfaces.ts, seed the data it needs, or ' +
        'add it to NOT_RENDERED_BY_CRAWL with the reason it cannot be reached.',
    ).toEqual([]);
    expect(
      staleTestIdExceptions,
      'these are listed in NOT_RENDERED_BY_CRAWL as unreachable, but they either rendered this ' +
        'run or are no longer declared anywhere — delete the entry',
    ).toEqual([]);

    // The instrument has to have worked before its reading means anything.
    //
    // P4-9: checked before the count, because a missing registry and an empty
    // one produce the same number and demand opposite responses. The first is
    // "this spec now needs a different probe"; the second is "the app did not
    // load". Reported in that order so the right one is read first.
    expect(
      probeOk,
      'the webpack dev module registry (window.webpackChunk_N_E) was not there in any state — ' +
        'this bundler no longer exposes one, so every reachability number below is meaningless. ' +
        'Fix the probe; do not relax the thresholds.',
    ).toBe(true);

    // The crawl has to have happened. A run that loaded almost nothing would
    // report almost everything as an orphan and look like a catastrophe.
    expect(
      loaded.size,
      `only ${loaded.size} modules were loaded — the crawl did not really run`,
    ).toBeGreaterThan(120);

    // The demo mount is not a stub, asserted where the graph can be read.
    //
    // P4-9 moved the "is it in the module graph" half of the demo check out of
    // reachability-surfaces.spec.ts, which had no guard on its probe. It lands
    // here, named, so it cannot be silenced by adding these two files to
    // EXPECTED_UNREACHABLE: that list is for modules a build cannot reach, and
    // these two are reached by every build by design. The half about what the
    // mounts RENDER is in src/components/__tests__/demo-mount.test.tsx.
    for (const f of [
      'apps/desktop/src/components/demo-badge.tsx',
      'apps/desktop/src/components/demo-welcome-modal.tsx',
    ]) {
      expect(
        loaded.has(f),
        `${f} was not loaded by the browser — src/components/demo-mount.tsx is a stub again, ` +
          'or the bundler eliminated it because DEMO_MODE folded to false',
      ).toBe(true);
    }
    expect(
      totalClicks,
      'nothing was clicked, so nothing beyond first paint was reached',
    ).toBeGreaterThan(15);

    // The deep phase is not optional and neither is its coverage.
    //
    // This is the assertion FINISH.md P1-37 asks for. Without it the crawl can
    // skip two thirds of Settings and still report zero unreachable components
    // — which is exactly what it did, and exactly why a crash on a tab it never
    // opened survived weeks of green runs. An unopened tab is an unmeasured
    // surface, and an unmeasured surface must not be reported as clean.
    expect(
      deep,
      'the deep-surface phase never ran, so Settings was not measured at all',
    ).not.toBeNull();
    expect(
      deep?.tabsMissed ?? [{ tab: '(all)', why: 'deep phase did not run' }],
      'Settings tabs the crawl never opened — every one of them is an unmeasured surface, ' +
        'and the components behind it would be reported unreachable or (worse) unexamined',
    ).toEqual([]);

    expect(
      staleExceptions,
      'these are listed as unreachable-on-purpose but are now reachable (or gone) — delete the entry',
    ).toEqual([]);

    expect(
      undocumented,
      'components that render nowhere: wire them, delete them, or add them to EXPECTED_UNREACHABLE with a reason',
    ).toEqual([]);
  });
});
