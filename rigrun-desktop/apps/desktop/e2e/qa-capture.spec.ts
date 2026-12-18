// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Capture the app for review — pixels AND structure, in every state worth
// judging.
//
// This is the evidence-gathering half of the local-model QA pass. It does not
// decide anything: it drives the app into each state, photographs it, and
// records what is machine-checkable (console errors, failed requests, unlabelled
// controls, heading order, tiny tap targets). A local model reviews the result
// afterwards; a reviewer given no evidence writes fiction, so the quality of
// this file sets the ceiling on the quality of the report.
//
// Themes are captured because the theme rules are easy to get wrong in a way
// nothing else catches — a colour defined only inside a `prefers-color-scheme`
// block renders one theme's text on the other theme's ground, and the only way
// to see it is to look.
//
// ---------------------------------------------------------------------------
// FINISH.md P4-2: this file may not state a fact it did not observe.
// ---------------------------------------------------------------------------
//
// Every false positive the QA pass has produced came from here, not from the
// model. The model ranked what it was told; what it was told was false. The
// pattern was identical every time — a step silently did not happen, and the
// screen was photographed and labelled anyway:
//
//   - `emulateMedia` did not switch the theme, so eight of sixteen "screens"
//     were the dark theme photographed twice and no light-theme finding could
//     ever appear.
//   - `addInitScript` accumulates for the page's lifetime, so the onboarding
//     skip seeded for `empty-chat` was still installed when the loop came back
//     round to `first-run`. THREE OF FOUR first-run screenshots were the
//     ordinary chat screen carrying the caption "the very first screen a brand
//     new user sees"; `narrow-light-first-run.png` and
//     `narrow-light-empty-chat.png` were byte-for-byte the same file.
//   - `.click().catch(() => {})` on the Settings navigation swallowed the
//     message saying an overlay was intercepting the pointer, and the chat
//     screen was filed as "the settings dialog".
//
// So state is no longer declared, it is READ BACK. Every shot below states the
// theme it asked for, the surface it expected and the navigation it needed, and
// then asks the page which of those actually happened. `record()` in
// tools/qa/evidence.mjs physically refuses to attach a measurement to a shot
// whose readback disagreed — the collector throws rather than producing a
// confident wrong number, and the shot is written out as UNOBSERVED with no
// measurements at all, so nothing downstream can count it as clean.
//
// And each shot gets its OWN browser context. The init-script bug is not
// fixable by remembering to reset things: `addInitScript` has no removal, and a
// page reused across sixteen states accumulates sixteen sets of seeds. One
// context per shot makes "a brand new user" mean a brand new user.
import { test, expect, type Page, type Browser } from '@playwright/test';
import { observe, attempt, envelope, summarize } from '../../../tools/qa/evidence.mjs';
import * as fs from 'fs';
import * as path from 'path';
import {
  QA_BACKEND_URL,
  assertBackendIsOurs,
} from './helpers/qa-backend';

// P0-1651's port declaration and its CHECK WHO ANSWERED probe both moved to
// helpers/qa-backend.ts when qa-dead-controls needed them too. They were
// private to this file, and a second copy over there would have been two
// declarations of one port and one identity check, free to disagree the first
// time either is touched.

const OUT = path.join(process.cwd(), 'qa-reports', 'evidence');

type StructuralIssue = {
  kind: string;
  detail: string;
};

/**
 * Machine-checkable defects, gathered in the page.
 *
 * Kept separate from the visual review on purpose. A model looking at a
 * screenshot cannot tell that a button has no accessible name — the label may be
 * rendered as an icon — and it should not have to guess at something the DOM
 * states outright. Ask the DOM what the DOM knows; ask the model what only eyes
 * can judge.
 */
async function structuralIssues(page: Page): Promise<StructuralIssue[]> {
  return page.evaluate(() => {
    const issues: Array<{ kind: string; detail: string }> = [];

    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };

    // A control nobody can name is a control a screen reader cannot announce
    // and a test cannot target. Found live on the onboarding wizard: every
    // radio on the Configure step was unnamed.
    document.querySelectorAll('button,[role="button"],a[href],input,select,textarea').forEach((el) => {
      if (!visible(el)) return;
      const name =
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        (el as HTMLElement).innerText?.trim() ||
        (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent?.trim()) ||
        el.closest('label')?.textContent?.trim() ||
        '';
      if (!name) {
        issues.push({
          kind: 'unnamed control',
          detail: `<${el.tagName.toLowerCase()}${
            (el as HTMLInputElement).type ? ` type=${(el as HTMLInputElement).type}` : ''
          }> has no accessible name`,
        });
      }
    });

    // An element hidden by the screen-reader-only pattern is not a tap target
    // and must not be measured as one.
    //
    // The very first review ranked "Skip to content is 1x1px" as its top finding
    // on all sixteen screens. The link is correct: `sr-only focus:not-sr-only`
    // is the standard bypass-navigation pattern, invisible until focused and
    // full size once it is. The model was not wrong — it faithfully ranked a
    // fact this collector had stated, and the fact was false. A measurement
    // taken in the wrong state is worse than no measurement, because it arrives
    // wearing the authority of a number.
    const srOnly = (el: Element) => {
      const cls = (el.className || '').toString();
      if (/sr-only/.test(cls)) return true;
      const s = getComputedStyle(el);
      // The classic clip technique, whatever it is called in this codebase.
      return s.clip === 'rect(0px, 0px, 0px, 0px)' || s.clipPath === 'inset(50%)';
    };

    // Tap targets. 24px is the WCAG 2.2 minimum; below that a touch user misses.
    document.querySelectorAll('button,[role="button"],a[href]').forEach((el) => {
      if (!visible(el)) return;
      if (srOnly(el)) return;
      const r = el.getBoundingClientRect();
      if (r.width < 24 || r.height < 24) {
        const label = el.getAttribute('aria-label') || (el as HTMLElement).innerText?.trim() || '(unnamed)';
        issues.push({
          kind: 'small tap target',
          detail: `"${label.slice(0, 40)}" is ${Math.round(r.width)}x${Math.round(r.height)}px`,
        });
      }
    });

    // Heading order. Skipping a level breaks document structure for anyone
    // navigating by headings.
    const levels = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')]
      .filter(visible)
      .map((h) => Number(h.tagName[1]));
    for (let i = 1; i < levels.length; i += 1) {
      if (levels[i] - levels[i - 1] > 1) {
        issues.push({
          kind: 'heading level skipped',
          detail: `h${levels[i - 1]} is followed by h${levels[i]}`,
        });
      }
    }

    // Images without alt text.
    document.querySelectorAll('img').forEach((img) => {
      if (!visible(img)) return;
      if (!img.hasAttribute('alt')) {
        issues.push({ kind: 'image without alt', detail: img.getAttribute('src')?.slice(0, 60) || '(no src)' });
      }
    });

    // Contrast, MEASURED rather than eyeballed.
    //
    // This is the claim a visual reviewer makes most often and is least able to
    // support: "the text looks low contrast" is a guess about two colours it
    // cannot sample. The ratio is arithmetic, so compute it — and then the
    // model's impression can be confirmed or refuted by a number instead of
    // standing on its own.
    //
    // Same principle the build loop runs on: a claim becomes evidence when
    // something executes it.
    const luminance = (c: string): number | null => {
      const m = c.match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const parts = m[1].split(',').map((x) => parseFloat(x.trim()));
      const [r, g, b, a] = [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
      if (a === 0) return null; // fully transparent: not the colour in play
      const chan = (v: number) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
    };

    // The background actually behind an element, walking up through transparent
    // ancestors the way the compositor does.
    const effectiveBackground = (el: Element): string | null => {
      let node: Element | null = el;
      while (node) {
        const bg = getComputedStyle(node).backgroundColor;
        const m = bg.match(/rgba?\(([^)]+)\)/);
        if (m) {
          const parts = m[1].split(',').map((x) => parseFloat(x.trim()));
          const alpha = parts.length > 3 ? parts[3] : 1;
          if (alpha > 0.5) return bg;
        }
        node = node.parentElement;
      }
      return null;
    };

    const seenContrast = new Set<string>();
    document.querySelectorAll('p,span,a,button,h1,h2,h3,h4,h5,h6,label,li,td,th,div').forEach((el) => {
      if (!visible(el)) return;
      // Only elements holding their OWN text, or every wrapper is reported too.
      const ownText = [...el.childNodes]
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent?.trim() || '')
        .join('')
        .trim();
      if (ownText.length < 3) return;

      const cs = getComputedStyle(el);
      const fg = luminance(cs.color);
      const bgColor = effectiveBackground(el);
      if (fg === null || !bgColor) return;
      const bg = luminance(bgColor);
      if (bg === null) return;

      const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      // WCAG AA: 4.5 for body text, 3.0 for large text (>=18.66px bold, or 24px).
      const size = parseFloat(cs.fontSize) || 16;
      const bold = (parseInt(cs.fontWeight, 10) || 400) >= 700;
      const large = size >= 24 || (bold && size >= 18.66);
      const required = large ? 3 : 4.5;
      if (ratio < required) {
        const key = `${cs.color}|${bgColor}|${Math.round(size)}`;
        if (seenContrast.has(key)) return; // one report per colour pair
        seenContrast.add(key);
        issues.push({
          kind: 'contrast below WCAG AA',
          detail: `"${ownText.slice(0, 30)}" is ${ratio.toFixed(2)}:1 (needs ${required}:1) — ${cs.color} on ${bgColor} at ${Math.round(size)}px`,
        });
      }
    });

    // Horizontal overflow: the page body must never scroll sideways.
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 2) {
      issues.push({
        kind: 'horizontal overflow',
        detail: `content is ${document.documentElement.scrollWidth}px wide in a ${document.documentElement.clientWidth}px viewport`,
      });
    }

    return issues;
  });
}

// ---------------------------------------------------------------------------
// Readbacks — what the page says, not what the harness asked for
// ---------------------------------------------------------------------------

/**
 * Which theme actually RENDERED.
 *
 * Judged by the luminance of the painted background, not by the attribute that
 * was supposed to cause it. The attribute is what the harness set; the pixels
 * are what the screenshot contains, and the screenshot is what gets reviewed.
 * `emulateMedia` set a media query that nothing read, every id still said
 * "light" or "dark", and the discrepancy was invisible for weeks precisely
 * because the only thing checked was the label. Measuring the ground truth is a
 * line of arithmetic; not measuring it cost half the matrix.
 */
async function renderedTheme(page: Page): Promise<string> {
  return page.evaluate(() => {
    const bg = getComputedStyle(document.body).backgroundColor || '';
    const m = bg.match(/rgba?\(([^)]+)\)/);
    if (!m) return 'indeterminate';
    const p = m[1].split(',').map((x) => parseFloat(x.trim()));
    if (p.length > 3 && p[3] === 0) return 'indeterminate';
    const chan = (v: number) => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    };
    const lum = 0.2126 * chan(p[0]) + 0.7152 * chan(p[1]) + 0.0722 * chan(p[2]);
    return lum < 0.2 ? 'dark' : 'light';
  });
}

/**
 * Which of the app's two top-level surfaces is on screen.
 *
 * FINISH.md P3-194. This used to read the wizard's TEXT: it matched
 * `U.S. GOVERNMENT INFORMATION SYSTEM|I ACKNOWLEDGE`, then fell back to a
 * button reading `acknowledge|get started|continue`. Both halves were broken
 * by things that had nothing to do with QA:
 *
 *   - P0-73 put the AC-8 banner behind NEXT_PUBLIC_RIGRUN_CONSENT_BANNER, so
 *     neither of those two phrases exists on the DEFAULT build. The primary
 *     branch was dead the moment the general-release wizard shipped.
 *   - The remaining button text is translated. RigRun ships en/es/ar/ja/ko, so
 *     an English regex classified the Arabic wizard as 'neither' — and
 *     'neither' is the value that makes a capture get filed as "the app failed
 *     to render", i.e. a harness fault reported as a product fault. That exact
 *     confusion is what `painted()` below was written to stop.
 *
 * A classifier keyed on copy fails whenever the copy is the thing under test.
 * Both surfaces are now identified the same way, by a marker that no build
 * flag and no locale can move: `[data-testid="onboarding-wizard"]` on the
 * wizard root and `[data-testid="message-textarea"]` on the app. There is no
 * text fallback on purpose — a fallback here would have hidden the P0-73
 * breakage for another wave instead of surfacing it.
 */
async function renderedSurface(page: Page): Promise<'wizard' | 'app' | 'neither'> {
  return page.evaluate(() => {
    if (document.querySelector('[data-testid="message-textarea"]')) return 'app';
    if (document.querySelector('[data-testid="onboarding-wizard"]')) return 'wizard';
    return 'neither';
  });
}

/**
 * Did the app render anything at all.
 *
 * The precondition under all the other preconditions, and it was missing. On a
 * loaded box this SPA sometimes does not paint inside the wait — no console
 * error, no failed request, just an empty document — and a blank page satisfies
 * some requirements by accident. `backend-offline` only has to prove it is not
 * the wizard, and a white page is certainly not the wizard, so a photograph of
 * nothing went to a vision model captioned "the app with its backend
 * unreachable". The model then reported, accurately, that the screen was empty
 * and offered no explanation or way to recover: a finding about the harness,
 * filed as a finding about the product.
 *
 * Cheap, universal, and it collapses the whole class into one legible reason.
 */
async function painted(page: Page): Promise<string> {
  return page.evaluate(() =>
    (document.body?.innerText || '').trim().length > 0 || document.querySelectorAll('button').length > 0
      ? 'yes'
      : 'no — the document is empty',
  );
}

/** How many dialogs and menus are open. */
async function overlayCount(page: Page): Promise<number> {
  return page.evaluate(() => document.querySelectorAll('[role="dialog"],[role="menu"]').length);
}

type Attempted = { label: string; ok: boolean; error?: string };

type Screen = {
  state: string;
  intent: string;
  /** The surface that MUST be on screen for this shot to mean anything. */
  surface: 'wizard' | 'app' | 'past-wizard';
  wizard?: boolean;
  offline?: boolean;
  /**
   * Drive the app into this state.
   *
   * Returns the attempts it made, so the caller can require them. A step that
   * did not happen is not a detail — for `settings` it is the difference
   * between photographing the settings dialog and photographing the chat screen
   * under a caption that says "settings".
   */
  go?: (p: Page) => Promise<Attempted[]>;
  /** An extra readback proving the state was actually entered. */
  prove?: (p: Page) => Promise<{ name: string; expected: string; actual: string }>;
};

test.describe('QA: capture the app for review', () => {
  test.describe.configure({ mode: 'serial' });

  test('photograph every state, theme and viewport', async ({ browser }: { browser: Browser }) => {
    test.setTimeout(20 * 60_000);
    // P0-1651: before a single shot is taken, establish that the backend these
    // screens will be photographed against is one this repo started.
    await assertBackendIsOurs('the QA capture');
    fs.mkdirSync(OUT, { recursive: true });

    const viewports = [
      { name: 'desktop', width: 1440, height: 900 },
      { name: 'narrow', width: 900, height: 800 },
    ];
    const themes = ['light', 'dark'];

    // Each screen the reviewer will be asked about, with what it is SUPPOSED to
    // be. A reviewer told only "here is a screenshot" reports that it sees a
    // screenshot.
    const screens: Screen[] = [
      {
        state: 'first-run',
        intent:
          'The very first screen a brand new user sees: a setup wizard behind a government-use notice. It must make the next action obvious and not look broken or unfinished.',
        wizard: true,
        surface: 'wizard',
      },
      {
        state: 'empty-chat',
        intent:
          'The app with no conversation yet. It should invite the user to start, and the message composer must be obvious.',
        surface: 'app',
      },
      {
        state: 'sidebar-open',
        intent:
          'The conversation list expanded. A user must be able to tell conversations apart at a glance and find one they used earlier.',
        surface: 'app',
        // Only the collapsed sidebar HAS an expand toggle, and a fresh profile
        // starts expanded — so on most runs there is nothing to click and the
        // state is already the one being photographed. Attempting it anyway and
        // requiring the attempt to succeed would mark every one of these
        // unobserved for a route that was not needed. The goal is what has to
        // hold; the route is worth recording and is not the measurement.
        go: async (p) => [
          await attempt('expand the sidebar', () =>
            p.getByRole('button', { name: /expand sidebar/i }).first().click({ timeout: 5000 }),
          ),
        ],
        // The click landing is not the same as the sidebar being open. The
        // toggle renames itself, so the app itself says which state it is in.
        prove: async (p) => ({
          name: 'the sidebar is expanded',
          expected: 'yes',
          actual: (await p
            .getByRole('button', { name: /collapse sidebar/i })
            .first()
            .isVisible()
            .catch(() => false))
            ? 'yes'
            : 'no — the toggle still offers to expand it',
        }),
      },
      {
        state: 'composer-menu',
        intent:
          'The composer options menu, where a user turns on Build mode, Research, Web search and so on. Each option should read clearly and its state should be visible.',
        surface: 'app',
        go: async (p) => [
          await attempt('open the composer menu', () =>
            p.locator('[data-testid="toggle-menu-button"]').first().click({ timeout: 5000 }),
          ),
        ],
        prove: async (p) => ({
          name: 'a menu is open',
          expected: 'yes',
          actual: (await overlayCount(p)) > 0 ? 'yes' : 'no — nothing opened',
        }),
      },
      {
        state: 'settings',
        intent:
          'The settings dialog. Controls should be labelled, grouped sensibly, and readable in this theme.',
        surface: 'app',
        go: async (p) => [
          await attempt('open settings', () =>
            p.getByRole('button', { name: /^settings$/i }).first().click({ timeout: 5000 }),
          ),
        ],
        // The readback that would have caught the swallowed pointer-intercept:
        // an intercepted click leaves the chat screen on display, and this asks
        // whether the dialog is there rather than assuming the click worked.
        prove: async (p) => ({
          name: 'the settings dialog is open',
          expected: 'yes',
          actual: (await p.locator('[role="dialog"]').first().isVisible().catch(() => false))
            ? 'yes'
            : 'no — no dialog on screen',
        }),
      },
      {
        state: 'backend-offline',
        intent:
          'The app with its backend unreachable. Errors should be explained in plain language and recoverable — not a wall of raw JSON, and not silence.',
        offline: true,
        // Deliberately weaker than 'app': with every request aborted the
        // composer may never mount, and demanding it would throw away the one
        // state that exists to show what happens when it does not. What must
        // still be true is that this is not the wizard — otherwise the shot is
        // a picture of onboarding filed under "backend offline".
        surface: 'past-wizard',
      },
    ];

    const observations = [];

    for (const vp of viewports) {
      for (const theme of themes) {
        for (const screen of screens) {
          // Narrow viewport only for a couple of screens: the point is layout,
          // and photographing every dialog twice buys little.
          if (vp.name === 'narrow' && !['empty-chat', 'first-run'].includes(screen.state)) continue;

          const id = `${vp.name}-${theme}-${screen.state}`;
          const obs = observe(id, {
            state: screen.state,
            theme,
            viewport: vp.name,
            intent: screen.intent,
          });

          // A context of its own, per shot.
          //
          // `addInitScript` cannot be removed once added, so a shared page
          // carries every earlier state's seeds into every later one. That is
          // not a subtlety — it is why three of four first-run screenshots were
          // the chat screen. A fresh context is the only way "a brand new user"
          // can keep meaning a brand new user on the ninth iteration.
          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            colorScheme: theme as 'light' | 'dark',
          });
          const page = await context.newPage();

          const consoleErrors: string[] = [];
          const failedRequests: string[] = [];
          page.on('console', (m) => {
            if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200));
          });
          page.on('requestfailed', (r) => {
            failedRequests.push(`${r.method()} ${r.url().slice(0, 120)} — ${r.failure()?.errorText ?? 'failed'}`);
          });
          page.on('response', (r) => {
            if (r.status() >= 400) failedRequests.push(`HTTP ${r.status()} ${r.url().slice(0, 120)}`);
          });

          try {
            if (!screen.wizard) {
              // Seed past the wizard for every state that is NOT about the
              // wizard.
              //
              // Clicking through was the first approach, on the reasoning that
              // the wizard is part of the product. It is — and the first-run
              // state still clicks it, which is where that belongs. But making
              // EVERY other state depend on the wizard being clickable made the
              // capture flaky: five of sixteen screens failed, including both
              // settings screens, and the finding count DROPPED as a result. A
              // number that improves because coverage fell is worse than a
              // number that stays bad.
              await page.addInitScript((url: string) => {
                localStorage.setItem('rigrun_onboarding_completed', 'true');
                // Point at the backend that is actually running. Seeding past
                // the wizard skips the step where a user SETS this, so the app
                // fell back to its default of :8787, every request was refused,
                // and six of sixteen screens never rendered far enough to
                // photograph.
                localStorage.setItem('rigrun_backend_url', url);
              }, QA_BACKEND_URL);
            }
            // Set the theme the app actually reads, not just the OS preference.
            //
            // `emulateMedia` alone did nothing here: the app resolves
            // `prefers-color-scheme` only when localStorage['rigrun-theme'] is
            // the literal string "system", and both readers (src/hooks/use-theme.ts
            // and the applyTheme in settings-dialog.tsx) default an unset key to
            // "dark". Seed the key AND the context colour scheme — the key
            // drives the app, the scheme keeps anything reading it directly in
            // agreement — and then, below, read back what actually rendered.
            await page.addInitScript((t) => {
              localStorage.setItem('rigrun-theme', t);
            }, theme);
            if (screen.offline) {
              // FINISH.md P0-251 deliberately does NOT apply here, and this is
              // the one exception in the directory. Every other mock is wrapped
              // in `routeAuthenticated` so it refuses an unauthenticated caller
              // the way the server does -- but this one ABORTS the connection
              // to render the offline state, and "the request never reached a
              // server" is a different fact from "a server refused it". Wrapping
              // it would answer 401 to an unauthenticated caller and quietly
              // turn the offline screenshot into an auth-error screenshot.
              await page.route('**/api/v1/**', (route) => route.abort('failed'));
            }

            // Load, and if nothing painted, load once more before giving up.
            //
            // NOT a fallback. The retry does not soften any verdict — every
            // readback below still runs and still decides, and a shot that
            // comes back empty twice is unobserved exactly as it was before.
            // What it removes is a specific, measured harness fault: on a box
            // running the desktop app, a dev server, a second Playwright suite
            // and three models on one card, the renderer occasionally does not
            // finish inside the wait. Five of sixteen shots came back empty in
            // one run that way — no console error, no failed request, nothing
            // to see. Losing a fifth of the matrix to CPU contention is the
            // same lost coverage this file keeps getting punished for, and
            // whether a screen has a defect must not depend on what else the
            // machine was doing.
            let reloads = 0;
            let reached = false;
            for (;;) {
              await page.goto('/');
              if (screen.wizard) {
                await page
                  .waitForFunction(() => document.querySelectorAll('button').length > 0, null, { timeout: 15_000 })
                  .catch(() => {});
              } else {
                // Wait for the composer. Do NOT click through the wizard here.
                //
                // This used to call clearOnboarding(), which walks the page
                // clicking any enabled button whose text matches
                // /acknowledge|continue|next|get started|begin|skip|finish|done/.
                // That is right for the wizard state, where those words belong
                // to the wizard. It is wrong here, where onboarding is already
                // seeded past and the same words appear in USER CONTENT: the
                // sidebar lists real conversations from the live backend, and a
                // conversation whose title happens to start with "Continue" is
                // an enabled button with matching text.
                //
                // The crawler clicked one. The app navigated to that
                // conversation, and it kept navigating — which destroyed the
                // execution context mid-readback, so `page.evaluate` threw, the
                // shot was abandoned part-written, and seven of sixteen screens
                // came back "surface: neither" with nothing in the console and
                // no failed request to explain it. Data-dependent, so it looked
                // like flake: it reproduced only when the backend happened to
                // hold a conversation with the wrong title.
                //
                // Nothing needs clicking. The seed already put the app past
                // onboarding, so the precondition is simply that the composer
                // arrived — and if the seed ever fails, the surface readback
                // below says "wizard" and the shot is unobserved with a reason,
                // which is exactly the right outcome.
                reached = await page
                  .locator('[data-testid="message-textarea"]')
                  .first()
                  .waitFor({ state: 'visible', timeout: 30_000 })
                  .then(() => true)
                  .catch(() => false);
              }
              const surfaceNow = await renderedSurface(page);
              const arrived = screen.wizard ? surfaceNow === 'wizard' : surfaceNow !== 'neither';
              // One retry, and NOT a fallback: every readback below still runs
              // and still decides, and a shot that arrives nowhere twice is
              // unobserved exactly as it was. What this removes is a measured
              // harness fault — on a box running the desktop app, a dev server,
              // a second Playwright suite and three models on one card, a fifth
              // of the matrix came back half-drawn. Whether a screen has a
              // defect must not depend on what else the machine was doing.
              if (arrived || reloads >= 1) break;
              reloads += 1;
            }
            obs.note('reloads', reloads);
            obs.require('the page painted', 'yes', await painted(page));
            if (screen.surface === 'app') {
              // Not silently ignored: whether onboarding cleared is a
              // precondition of everything measured afterwards, so it is
              // recorded as one.
              obs.require('got past the first-run wizard', 'yes', reached ? 'yes' : 'no');
            }

            const steps = screen.go ? await screen.go(page) : [];
            await page.waitForTimeout(700);
            // REQUIRE THE GOAL, RECORD THE ROUTE.
            //
            // A state that can prove itself is judged on the proof, not on the
            // click that was supposed to cause it. Two different mistakes are
            // possible here and only one of them was obvious:
            //
            //   Requiring only the click is failure #2 — the Settings button
            //   reports success while an overlay eats the pointer, and the chat
            //   screen is filed as "the settings dialog".
            //
            //   Requiring the click when the state is ALREADY correct is the
            //   mirror image, and it is not harmless. The sidebar starts
            //   expanded in a fresh profile, so its expand toggle does not
            //   exist, so the click times out — and a run that marks every
            //   sidebar shot unobserved for a route it never needed has lost
            //   real coverage to a harness detail. Losing coverage is the thing
            //   this file keeps getting punished for.
            //
            // So the readback decides, and the route's failure is carried into
            // the message when the readback also fails, because "the dialog is
            // not open" is much less useful than "the dialog is not open, and
            // the click was intercepted".
            const failedSteps = steps.filter((s) => !s.ok);
            if (!screen.prove) {
              // No independent proof exists, so the step IS the observation.
              for (const step of steps) obs.requireAttempt(step);
            }

            // ---- readbacks --------------------------------------------------
            const vpNow = page.viewportSize();
            obs.require(
              'the viewport is the one asked for',
              `${vp.width}x${vp.height}`,
              `${vpNow?.width}x${vpNow?.height}`,
            );
            obs.require('the theme that rendered', theme, await renderedTheme(page));

            const surface = await renderedSurface(page);
            if (screen.surface === 'past-wizard') {
              obs.require(
                'the first-run wizard is not what is on screen',
                'yes',
                surface === 'wizard' ? 'no — this is the onboarding wizard' : 'yes',
              );
            } else {
              obs.require('the surface on screen', screen.surface, surface);
            }

            if (screen.prove) {
              const p = await screen.prove(page);
              const why =
                p.actual === p.expected || failedSteps.length === 0
                  ? p.actual
                  : `${p.actual} — ${failedSteps.map((s) => `${s.label}: ${s.error}`).join('; ')}`;
              obs.require(p.name, p.expected, why);
            }

            // Diagnostics about the RUN, kept whichever way this went. A shot
            // marked unobserved with no explanation sends the next person to
            // rediscover the harness fault from scratch; a shot that carries its
            // console errors says "ChunkLoadError, the page never painted" and
            // the next person spends a minute instead of an afternoon. Notes
            // never enter a count and are never rendered as findings.
            obs
              .note('steps', steps)
              .note('consoleErrorsSeen', [...new Set(consoleErrors)].slice(0, 6))
              .note('failedRequestsSeen', [...new Set(failedRequests)].slice(0, 6))
              .note(
                'whatWasOnScreen',
                await page.evaluate(() => (document.body?.innerText || '').replace(/[\s]+/g, ' ').slice(0, 200)),
              );

            // ---- measurements, only if all of that held ----------------------
            if (obs.holds) {
              const file = path.join(OUT, `${id}.png`);
              await page.screenshot({ path: file, fullPage: false });
              obs
                .record('file', path.relative(process.cwd(), file))
                .record('consoleErrors', [...new Set(consoleErrors)].slice(0, 12))
                .record('failedRequests', [...new Set(failedRequests)].slice(0, 12))
                .record('structural', await structuralIssues(page));
            }
          } catch (e) {
            // A readback that threw is a readback that did not happen.
            //
            // Without this the exception unwound past `obs.holds`, the shot was
            // pushed part-written, and it looked exactly like a shot whose
            // readbacks had merely disagreed. It cost an hour: seven screens
            // reported "surface: neither" with an empty console and no failed
            // request, because the truth — "the execution context was destroyed
            // while I was asking" — had nowhere to be written down.
            //
            // Recorded as a requirement, so the shot is unobserved for a reason
            // that names itself.
            obs.require(
              'the collector finished its readbacks',
              'yes',
              `no — ${(e as Error).message.replace(/\s+/g, ' ').slice(0, 200)}`,
            );
          } finally {
            await context.close();
          }

          observations.push(obs.finish());
        }
      }
    }

    const env = envelope(observations, {
      baseURL: String(test.info().project.use.baseURL || ''),
      note: 'Unobserved shots carry no measurements at all. Absent, not zero.',
    });
    fs.writeFileSync(path.join(OUT, 'shots.json'), JSON.stringify(env, null, 1));

    const facts = summarize(env);
    console.log(`observed ${facts.observed} of ${facts.total} screens`);
    for (const o of observations) {
      if (o.observed) {
        const d = o.data as unknown as { structural: StructuralIssue[]; consoleErrors: string[] };
        console.log(
          `  ${o.id}: ${d.structural.length} structural issue(s), ${d.consoleErrors.length} console error(s)`,
        );
      } else {
        console.log(`  ${o.id}: NOT OBSERVED — ${o.unmet.join('; ')}`);
      }
    }

    // Fails only if the capture did not happen — the findings are for the
    // reviewer, not for this assertion.
    expect(facts.observed, 'nothing was captured, so there is nothing to review').toBeGreaterThan(5);

    // And fails LOUDLY if a whole dimension of the matrix went dark.
    //
    // This is the assertion the theme bug needed and did not have. Eight
    // duplicate screenshots is not a degraded run, it is a run in which no
    // light-theme finding could exist — and the only way to see that from the
    // outside is to ask whether every value of every axis got observed at least
    // once. A pass with half the matrix missing must not read like a pass.
    expect(
      facts.blindAxes,
      'an entire axis of the capture matrix produced nothing, so findings that live only there cannot appear',
    ).toEqual([]);
  });
});
