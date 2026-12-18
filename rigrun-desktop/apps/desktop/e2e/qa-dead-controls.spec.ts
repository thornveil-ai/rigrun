// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Find controls that render perfectly and do nothing — in every state the app
// can be in.
//
// This targets one specific defect, chosen because it is the one this codebase
// actually produces. In a single session: the adversarial review gate was 100%
// dead behind a message that read like a pass, `packageNeighbours` was computed
// and never passed to the coder, conversation titling was derived and never
// used, and thirteen end-to-end specs sat in this very directory with no script
// to run them and no browser installed to run them with. Every one rendered,
// compiled, and reported success.
//
// A screenshot diff catches none of that. What catches it is asking, of every
// control: when a person clicks this, does ANYTHING happen?
//
// "Something happened" is evidence, not opinion — a network request, a DOM
// change, a navigation, an overlay, a focus move, a storage write. A control
// with none of those is not necessarily broken; it may be a no-op by design.
// So the output is a RANKED REPORT for a human, not a pass/fail. Reporting a
// suspicion as a failure trains everyone to ignore it.
//
// TWO THINGS THIS LEARNED THE HARD WAY, both preserved as structure:
//
// 1. Enumerate from the LIVE page every pass, never from a list captured up
//    front. A fixed list went stale the moment a click opened a menu or
//    expanded the sidebar, and seven of sixteen controls came back "no longer
//    on the page" — recorded as skips, which reads like a clean result and is
//    not one. Those were the unmeasured ones, which is where dead wiring hides.
//
// 2. Crawl each STATE separately. Most UI defects found by hand this session
//    appeared in exactly one state — a panel bound to a stale build, a toast
//    storm behind an unreachable backend. A crawl of the happy path alone would
//    have missed all of them.
import { test, expect, type Page } from '@playwright/test';
import {
  SETTLE_MS,
  NEVER_CLICK,
  NEVER_CLICK_TESTID,
  visibleControls,
  clearOnboarding,
  type Control,
} from './helpers/crawl';
import { assertBackendIsOurs, pointAppAtQaBackend } from './helpers/qa-backend';
import { attempt } from '../../../tools/qa/evidence.mjs';
import * as fs from 'fs';
import * as path from 'path';

/**
 * What is standing between the crawl and the app, in the app's own words.
 *
 * WHY THIS EXISTS. The guard below used to have exactly one sentence for
 * every way of not reaching the composer: "could not get past onboarding".
 * The thing actually on screen was the SIGN-IN FORM -- the static export is a
 * production build with no Electron preload, so `isDevBrowserBypass()` is
 * false, and the stub backend was answering `{}` to `/v1/desktop/config`,
 * which page.tsx reads as "authentication is required". Different component,
 * different cause, different file. A crawler cannot tell a wizard from a login
 * form by failing to find a composer, so it must not claim to.
 *
 * Returns null when the composer is there and nothing is blocking.
 */
async function describeBlockingSurface(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    if (document.querySelector('[data-testid="message-textarea"]')) return null;
    const text = (document.body.innerText || '').slice(0, 400).replace(/\s+/g, ' ');
    const has = (re: RegExp) => re.test(text);
    if (has(/forgot password|sign in/i)) {
      return 'the SIGN-IN FORM. The static export is a production build with no Electron preload, so the dev-browser bypass does not apply, and password sign-in deliberately has no browser path at all (useAuth.login, AUTH-C01). The only honest way past it is a backend that declares `auth_enabled: false` -- tools/qa/stub-backend.mjs does. On screen: ' + text;
    }
    if (has(/acknowledge|get started|welcome to rigrun/i)) {
      return 'the FIRST-RUN WIZARD, which clearOnboarding could not click through. On screen: ' + text;
    }
    if (has(/could not reach|unreachable|start the server|backend/i)) {
      return 'the UNREACHABLE-BACKEND shell. Check that the QA stub is listening and that rigrun_backend_url was seeded. On screen: ' + text;
    }
    return 'something the crawl does not recognise. On screen: ' + text;
  });
}

/** Per state. A crawl that never ends is a crawl nobody runs. */
const MAX_CLICKS_PER_STATE = 60;

type Finding = Control & {
  state: string;
  clicked: boolean;
  skipped?: string;
  effects: string[];
};

async function snapshot(page: Page) {
  return page.evaluate(() => ({
    url: location.href,
    domSize: document.body.innerHTML.length,
    // A FINGERPRINT, because a length cannot see a symmetric change.
    //
    // djb2 over the serialised body: cheap, and it does what the length
    // cannot. The sidebar's keyword/semantic toggle re-renders both of its
    // buttons on every press and every edit cancels out -- aria-pressed
    // swaps "true" for "false" on one and back on the other, the two style
    // values swap between them -- so `innerHTML.length` is byte-identical
    // either side of the click. Measured on the running export: 44026 ->
    // 44026, hash 2102764541 -> 628283421. Every symmetric toggle in the
    // product would have been reported dead.
    domHash: (() => {
      const s = document.body.innerHTML;
      let h = 5381;
      for (let i = 0; i < s.length; i += 1) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
      return h;
    })(),
    textSize: (document.body.innerText || '').length,
    overlays: document.querySelectorAll('[role="dialog"],[role="menu"]').length,
    // Whether this is still the APP, as opposed to the wizard, the sign-in
    // form or an error shell. The composer is the app's one unambiguous mark.
    inApp: !!document.querySelector('[data-testid="message-textarea"]'),
    focused:
      document.activeElement?.getAttribute('aria-label') || document.activeElement?.tagName || '',
    storage: Object.keys(localStorage).length,
  }));
}

type Snap = Awaited<ReturnType<typeof snapshot>>;

function diffEffects(before: Snap, after: Snap, requests: number): string[] {
  const effects: string[] = [];
  if (before.url !== after.url) effects.push('navigated');
  if (before.overlays !== after.overlays) effects.push('opened/closed an overlay');
  if (before.domSize !== after.domSize) effects.push('changed the DOM');
  // Same markup length, different markup. A toggle flipping its own
  // aria-pressed and its sibling's lands here and nowhere else.
  else if (before.domHash !== after.domHash) effects.push('changed the DOM in place');
  else if (before.textSize !== after.textSize) effects.push('changed visible text');
  if (before.focused !== after.focused) effects.push('moved focus');
  if (before.storage !== after.storage) effects.push('wrote storage');
  if (requests > 0) effects.push(`issued ${requests} request(s)`);
  return effects;
}

/**
 * Crawl one state until nothing new is reachable.
 *
 * Re-enumerates every pass so the crawl FOLLOWS the app: opening a menu reveals
 * its items, expanding the sidebar reveals its controls, and each becomes
 * reachable on the next pass. That is the difference between crawling the app
 * and crawling a snapshot of it.
 */
async function crawlState(
  page: Page,
  state: string,
  wizard: boolean,
  findings: Finding[],
): Promise<{ cutShort: string | null; fingerprintIsStable: boolean }> {
  // Why this state's crawl stopped early, if it did. Null means it ran to the
  // end of what was reachable — the ONLY circumstance under which "nothing dead
  // found here" means anything.
  let cutShort: string | null = null;

  // Put the app back where the crawl can measure it, or stop measuring.
  //
  // Recovering silently is the defect this file is about. A crawl that could
  // not get back to the app keeps clicking, keeps finding nothing, and reports
  // a long list of live controls as dead — or, worse, a short list and a clean
  // state.
  const reach = async (): Promise<boolean> => {
    const nav = await attempt('return to the app', () => page.goto('/'));
    if (!nav.ok) {
      cutShort = `could not navigate back to the app: ${nav.error}`;
      return false;
    }
    if (!wizard && !(await clearOnboarding(page))) {
      cutShort = 'could not get back past onboarding, so the rest of this state would have been the wizard';
      return false;
    }
    return true;
  };
  const tested = new Set<string>();

  // Do not enumerate a page that has not painted.
  //
  // The wizard state reported "1 visited" for a six-step flow because the crawl
  // read the DOM before React had rendered it, found a single control, and
  // concluded there was nothing left to test. Same impatience that made
  // clearOnboarding give a confident wrong answer, one level up.
  await page
    .waitForFunction(() => document.querySelectorAll('button').length > 0, null, { timeout: 20_000 })
    .catch(() => {});
  await page.waitForTimeout(500);

  // IS THE FINGERPRINT TRUSTWORTHY IN THIS STATE?
  //
  // A DOM that changes on its own -- a live clock, a spinner, a polling
  // panel -- would make every control look live, which is the vacuous pass
  // this whole file exists to prevent, arriving through the instrument that
  // was added to make it stricter. So the crawl measures its own subject
  // before trusting it, at the same settle time it uses between clicks, and
  // the report says what it found rather than assuming stillness.
  const idleA = await snapshot(page);
  await page.waitForTimeout(SETTLE_MS);
  const idleB = await snapshot(page);
  const fingerprintIsStable = idleA.domHash === idleB.domHash;

  let requests = 0;
  const countRequest = () => {
    requests += 1;
  };
  page.on('request', countRequest);

  try {
    for (let clicks = 0; clicks < MAX_CLICKS_PER_STATE; clicks += 1) {
      const controls = await visibleControls(page);
      const next = controls.find((c) => !tested.has(c.key));
      if (!next) break;
      tested.add(next.key);

      const blocked =
        NEVER_CLICK.find((re) => re.test(next.name)) ??
        (next.testId ? NEVER_CLICK_TESTID.find((re) => re.test(next.testId as string)) : undefined);
      if (blocked) {
        findings.push({
          ...next,
          state,
          clicked: false,
          skipped: `protected: ${blocked}`,
          effects: [],
        });
        continue;
      }
      if (next.disabled) {
        // Correct behaviour, recorded so the report can say it was considered.
        findings.push({ ...next, state, clicked: false, skipped: 'disabled', effects: [] });
        continue;
      }

      // `visibleControls` falls back to the TAG NAME when an element carries
      // no explicit role, and that is not an ARIA role.
      //
      // `<summary>` arrives here as "summary", `getByRole('summary', ...)`
      // matches nothing, and the control was filed "vanished before it could
      // be clicked" in all three states -- wording that blames the app for a
      // control that was on screen throughout. In the wizard that control is
      // the Advanced settings disclosure, and the backend URL field lives
      // inside it, so the one place onboarding configures where the app talks
      // to had never been crawled. `<a href>` ('a', not 'link') has the same
      // shape and was one anchor away from the same fate.
      const TAG_LOCATOR: Record<string, string> = { summary: 'summary', a: 'a' };
      const byTag = TAG_LOCATOR[next.role];
      const target = next.testId
        ? page.locator(`[data-testid="${next.testId}"]`).first()
        : byTag
          ? page.locator(byTag).filter({ hasText: next.name }).first()
          : page.getByRole(next.role as never, { name: next.name, exact: false }).first();

      if (!(await target.isVisible().catch(() => false))) {
        findings.push({
          ...next,
          state,
          clicked: false,
          skipped: 'vanished before it could be clicked',
          effects: [],
        });
        continue;
      }

      const before = await snapshot(page);
      requests = 0;
      try {
        await target.click({ timeout: 2500 });
      } catch (e) {
        findings.push({
          ...next,
          state,
          clicked: false,
          skipped: `click failed: ${(e as Error).message.replace(/\s+/g, " ").slice(0, 300)}`,
          effects: [],
        });
        continue;
      }
      await page.waitForTimeout(SETTLE_MS);
      const after = await snapshot(page);
      findings.push({ ...next, state, clicked: true, effects: diffEffects(before, after, requests) });

      // Leave an overlay open and every later control is measured through it.
      //
      // FINISH.md P4-2. Pressing Escape used to be `.catch(() => {})`, which is
      // the same bug as the swallowed pointer-intercept in qa-capture wearing a
      // different costume: if the overlay does NOT close, every control the
      // crawl touches afterwards is clicked through it, the clicks are
      // intercepted, and the crawl records a long run of controls that "did
      // nothing observable". Confident, wrong, and indistinguishable from a
      // real finding — which is the whole family of defect this pass exists to
      // stop producing.
      //
      // So: press it, then ASK whether it closed, and if it did not, say so and
      // put the app back into a state where the next measurement means
      // something. Recovering silently would be the same lie one level up.
      if (after.overlays > before.overlays) {
        const escaped = await attempt('close the overlay with Escape', () =>
          page.keyboard.press('Escape'),
        );
        await page.waitForTimeout(150);
        const stillOpen = (await snapshot(page)).overlays > before.overlays;
        if (!escaped.ok || stillOpen) {
          findings.push({
            ...next,
            key: `${next.key}|overlay-stuck`,
            state,
            clicked: false,
            skipped: escaped.ok
              ? 'this control opened an overlay that would not close — the crawl was reset, and ' +
                'anything measured through it would have been measured through the overlay'
              : `Escape failed: ${escaped.error}`,
            effects: [],
          });
          if (!(await reach())) break;
        }
      }
      // A navigation takes the crawl somewhere else entirely; come back.
      if (before.url !== after.url) {
        if (!(await reach())) break;
      }

      // LEAVING THE APP IS NOT AN EFFECT LIKE THE OTHERS.
      //
      // The second control in DOM order on the chat screen is a `Finish setup`
      // banner, and pressing it puts the first-run wizard back. The crawler
      // dutifully recorded `changed the DOM, wrote storage, 22 request(s)` --
      // every one of those true -- and then spent its ENTIRE remaining budget
      // inside the wizard. Ten controls measured in the `normal` state, all
      // ten of them wizard controls, and the report printed `Nothing dead
      // found here` for a state it had never crawled.
      //
      // Neither existing recovery fired: no URL changed and no overlay opened.
      // The app simply was not there any more. So the composer's disappearance
      // is its own trigger, and it gets the same treatment as a stuck overlay
      // -- say what happened, put the app back, and keep the measurement
      // meaningful. Not applicable in the wizard state, where the wizard IS
      // the subject.
      else if (!wizard && before.inApp && !after.inApp) {
        findings.push({
          ...next,
          key: `${next.key}|left-the-app`,
          state,
          clicked: false,
          skipped:
            'this control took the crawl out of the app (the composer went away). ' +
            'The crawl was returned to the app; anything measured after it would ' +
            'have been measured somewhere else.',
          effects: [],
        });
        if (!(await reach())) break;
      }
    }
  } finally {
    page.off('request', countRequest);
  }
  return { cutShort, fingerprintIsStable };
}

test.describe('QA: controls that do nothing', () => {
  test.describe.configure({ mode: 'serial' });

  test('every visible control produces an observable effect, in every state', async ({ page }) => {
    test.setTimeout(20 * 60_000);
    const findings: Finding[] = [];
    // States whose crawl ended before it ran out of controls. A state that was
    // cut short has not been measured, and "nothing dead found here" would be a
    // statement about a crawl that stopped rather than about the app.
    const cutShortStates: string[] = [];
    // States whose DOM moved while nobody was touching it. In one of those,
    // 'changed the DOM in place' means nothing, so every control looks live
    // and a dead one would hide in the crowd. Reported, not silently ignored.
    const driftingStates: string[] = [];

    // A crash is not a quiet result, and this crawler could not tell one from a
    // quiet page.
    //
    // Measured, painfully: a hook declared below an early return threw
    // "Rendered more hooks than during the previous render", React unwound to
    // the app-level error boundary, and the panel vanished while it was being
    // used. Type-checking passed. Six hundred and thirty-five unit tests
    // passed. The crawler would have reported a page with few controls and
    // called it unreached — the same "improved number, worse coverage" trap
    // this file exists to catch, one level up.
    //
    // React tells you. Listen.
    const crashes: string[] = [];
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const text = m.text();
      for (const fatal of [
        'Rendered more hooks',
        'Rendered fewer hooks',
        'Minified React error',
        'error boundary caught',
        'Maximum update depth exceeded',
        'Cannot read properties of undefined',
        'Cannot read properties of null',
        'is not a function',
      ]) {
        if (text.includes(fatal)) crashes.push(text.slice(0, 200));
      }
    });
    page.on('pageerror', (e) => crashes.push(`uncaught: ${e.message.slice(0, 200)}`));

    // Refuse to measure an app talking to a server this repo did not start.
    // P0-1651: the capture pass once had its readiness probe answered by
    // Docker Desktop, and nothing in the report said so.
    await assertBackendIsOurs('the dead-control crawl');
    // Seeded ONCE, for every state. `addInitScript` has no removal and this
    // spec deliberately reuses one page across the three states, so calling it
    // per state would stack three identical seeds.
    await pointAppAtQaBackend(page);

    // The states worth crawling, and why each one.
    const states: Array<{ name: string; setup: (p: Page) => Promise<void>; wizard?: boolean }> = [
      {
        // The happy path: backend reachable, app configured.
        name: 'normal',
        setup: async () => {},
      },
      {
        // Every error path at once. These are rarely exercised by hand, and
        // this session found a toast storm and a 502 loop exactly here.
        name: 'backend unreachable',
        setup: async (p) => {
          await p.route('**/api/v1/**', (route) => route.abort('failed'));
        },
      },
      {
        // What a brand new user sees before anything is set up. The wizard is
        // the first screen of the product and had never been tested at all.
        name: 'first run (wizard)',
        setup: async () => {},
        wizard: true,
      },
    ];

    for (const state of states) {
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
          // Fail loudly, and SAY WHAT IS THERE. A crawl of the wizard reported
          // as a crawl of the app is worse than no crawl, and that exact
          // confusion already happened once: two controls found, zero dead,
          // test green. But the first version of this message named onboarding
          // for every cause, and when the wall turned out to be the sign-in
          // form it sent the reader to the wrong file.
          const blocking = await describeBlockingSurface(page);
          throw new Error(
            'the crawl never reached the app in the normal state, so it would have been ' +
              'measuring whatever is in front of it. What is in front of it is ' +
              (blocking ?? 'nothing this check can name'),
          );
        }
      }

      const { cutShort, fingerprintIsStable } = await crawlState(
        page,
        state.name,
        Boolean(state.wizard),
        findings,
      );
      if (cutShort) cutShortStates.push(`${state.name}: ${cutShort}`);
      if (!fingerprintIsStable) driftingStates.push(state.name);
    }

    // ---- report ----------------------------------------------------------
    const clicked = findings.filter((f) => f.clicked);
    const dead = clicked.filter((f) => f.effects.length === 0);
    const live = clicked.filter((f) => f.effects.length > 0);
    const unreached = findings.filter(
      (f) => !f.clicked && !f.skipped?.startsWith('protected') && f.skipped !== 'disabled',
    );

    const lines: string[] = [];
    lines.push('# QA: controls with no observable effect');
    lines.push('');
    lines.push(`Crawled ${states.length} states. ${findings.length} control-visits, ${clicked.length} clicked.`);
    lines.push('');
    lines.push(`- **${dead.length}** did nothing observable`);
    lines.push(`- ${live.length} did something`);
    lines.push(`- ${unreached.length} could not be reached (unmeasured, NOT healthy)`);
    lines.push('');
    if (driftingStates.length > 0) {
      lines.push(
        `> **Read the ${driftingStates.join(', ')} section with care.** The DOM changed there ` +
          'while nothing was being clicked, so "changed the DOM in place" is not evidence ' +
          'that a control did anything, and a dead one would be indistinguishable from a live one.',
      );
      lines.push('');
    }

    for (const state of states) {
      const inState = findings.filter((f) => f.state === state.name);
      const deadHere = inState.filter((f) => f.clicked && f.effects.length === 0);
      lines.push(`## ${state.name} — ${inState.length} visited, ${deadHere.length} dead`);
      lines.push('');
      const stopped = cutShortStates.find((c) => c.startsWith(`${state.name}: `));
      if (stopped) {
        // Never "_Nothing dead found here._" for a state that stopped early.
        // That sentence is a claim about the app; this one is a claim about
        // the crawl, and they are not interchangeable.
        lines.push(`**This state was not fully crawled** — ${stopped.slice(state.name.length + 2)}. What is`);
        lines.push(`below is everything reached before that point, and says nothing about the rest.`);
      } else if (deadHere.length === 0) {
        lines.push('_Nothing dead found here._');
      }
      for (const f of deadHere) {
        lines.push(
          `- [ ] **${f.name}** — ${f.role} in ${f.where}${f.testId ? ` (testid: ${f.testId})` : ''}`,
        );
      }
      lines.push('');
    }

    if (unreached.length > 0) {
      lines.push('## Unreached — never actually tested');
      lines.push('');
      for (const f of unreached) {
        lines.push(`- ${f.name} (${f.state}) — ${f.skipped}`);
      }
    }

    const outDir = path.join(process.cwd(), 'qa-reports');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'dead-controls.md'), lines.join('\n'));
    fs.writeFileSync(path.join(outDir, 'dead-controls.json'), JSON.stringify(findings, null, 1));
    console.log(lines.join('\n'));

    // A crawl that stopped early is not a crawl. FINISH.md P4-2: the failure
    // this guards is not a control that does nothing, it is a REPORT that says
    // a state is clean when the crawler left that state halfway through — the
    // same "improved number, worse coverage" trap the rest of this file exists
    // to catch, one level up again.
    expect(
      cutShortStates,
      'a state was abandoned mid-crawl, so its section of this report describes the crawl and not the app',
    ).toEqual([]);

    // Fails only when the crawl did not happen. Findings are for reading.
    //
    // SIXTY, NOT FIFTEEN. The old floor was set while this gate could not run:
    // the static export put a sign-in form in front of the app, the crawler
    // could not tell that from the wizard, and the whole pass had been inert.
    // With that fixed and the wizard-reentry recovery in place, the same three
    // states reach 86 -- so 15 would now wave through a crawl that had lost
    // four fifths of its coverage. That is precisely the failure this line is
    // for, and precisely how the last one went quiet: still reporting, still
    // green, measuring almost nothing.
    //
    // A floor under a measured number, not a target. Raise it when the
    // measured number rises; never lower it to make a run pass.
    expect(
      clicked.length,
      `only ${clicked.length} controls were clicked across all states — the crawl did not really run ` +
        '(86 were reachable when this floor was set)',
    ).toBeGreaterThan(60);

    // A crash DOES fail. Everything else here is a report for a human to weigh,
    // because a suspicion reported as a failure trains people to ignore the
    // suite — but an app that threw while being clicked is not a suspicion, and
    // shipping it is not a judgement call.
    expect(
      [...new Set(crashes)],
      'the app threw while the crawler was using it',
    ).toEqual([]);
  });
});
