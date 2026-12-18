// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P4-2. Tests for the thing that decides whether a QA finding is real.
//
// Every false positive the QA pass has produced was a fact the collector stated
// and had not observed. Fixing them one at a time is how you get five of them:
// the theme switch that did nothing, the swallowed pointer-intercept, the
// accumulated init script that turned three first-run screenshots into the chat
// screen, the skip link measured unfocused, the prose that went stale against
// its own data. Each fix was correct and none of them stopped the next one.
//
// What stops the next one is a shape in which the wrong thing does not compile
// — or, here, does not run. These tests pin that shape down:
//
//   1. A measurement cannot be attached to an observation whose readback
//      disagreed. Not "should not": `record()` throws.
//   2. An unobserved shot carries no data at all. Null, not zeroes, so nothing
//      downstream can average it into a clean result.
//   3. A whole axis of the matrix going dark is visible as such. This is the
//      theme bug's signature, and it is only detectable per axis.
//   4. A counting claim the evidence does not carry is caught by reading the
//      finished report back.
//   5. The collectors contain no silent catch on an action whose failure
//      invalidates the measurement — the last test is a grep, because that
//      pattern is one keystroke away at all times and costs a whole screen of
//      evidence every time it reappears.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  observe,
  attempt,
  envelope,
  openEnvelope,
  summarize,
  verifyClaims,
  annotateClaims,
} from '../evidence.mjs';

const REPO = path.resolve(__dirname, '..', '..', '..');

describe('an observation cannot state what it did not observe', () => {
  it('refuses to record a measurement once a readback disagreed', () => {
    const shot = observe('desktop-light-settings', { state: 'settings', theme: 'light' });
    // The exact failure: the click was intercepted by an overlay, the dialog
    // never opened, and the chat screen was photographed under the caption
    // "the settings dialog".
    shot.require('the settings dialog is open', 'yes', 'no — no dialog on screen');

    expect(() => shot.record('structural', [])).toThrow(/never observed/);
    expect(() => shot.record('file', 'shot.png')).toThrow(/the settings dialog is open/);
  });

  it('says why, in the error, rather than making the caller go looking', () => {
    const shot = observe('narrow-light-first-run', { state: 'first-run' });
    shot.require('the surface on screen', 'wizard', 'app');
    expect(() => shot.record('file', 'x.png')).toThrow(
      /expected "wizard", observed "app"/,
    );
  });

  it('finishes an unobserved shot with no data at all — absent, not zero', () => {
    const shot = observe('desktop-light-first-run', { state: 'first-run', theme: 'light' });
    shot.require('the theme that rendered', 'light', 'dark');
    const done = shot.finish();

    expect(done.observed).toBe(false);
    // Null and not `{}`: a consumer that forgets to check `observed` must
    // crash, not read `structural.length` off an empty object and report zero
    // findings for a screen nobody ever looked at.
    expect(done.data).toBeNull();
    expect(done.unmet).toEqual(['the theme that rendered: expected "light", observed "dark"']);
  });

  it('records data normally when every readback agreed', () => {
    const shot = observe('desktop-dark-empty-chat', { state: 'empty-chat', theme: 'dark' });
    shot.require('the theme that rendered', 'dark', 'dark');
    shot.require('the surface on screen', 'app', 'app');
    const done = shot.record('structural', [{ kind: 'small tap target', detail: 'x' }]).finish();

    expect(done.observed).toBe(true);
    expect(done.data).toEqual({ structural: [{ kind: 'small tap target', detail: 'x' }] });
  });
});

describe('attempt keeps the failure instead of swallowing it', () => {
  it('returns the error text a silent catch would have eaten', async () => {
    const r = await attempt('open settings', async () => {
      throw new Error('element is intercepting pointer events\n  retrying click');
    });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('intercepting pointer events');
  });

  it('turns straight into a requirement, so ignoring it is not quiet', async () => {
    const shot = observe('desktop-dark-settings', { state: 'settings' });
    shot.requireAttempt(await attempt('open settings', async () => {
      throw new Error('intercepted');
    }));
    expect(shot.holds).toBe(false);
    expect(() => shot.record('file', 'x.png')).toThrow();
  });
});

describe('coverage is judged per axis, because that is where the theme bug lived', () => {
  const matrix = (themeResult: (theme: string) => boolean) => {
    const obs = [];
    for (const theme of ['light', 'dark']) {
      for (const state of ['empty-chat', 'settings', 'first-run', 'backend-offline']) {
        const o = observe(`${theme}-${state}`, { theme, state });
        o.require('the theme that rendered', theme, themeResult(theme) ? theme : 'dark');
        if (o.holds) o.record('structural', []);
        obs.push(o.finish());
      }
    }
    return summarize(openEnvelope(envelope(obs)));
  };

  it('reports a healthy run as healthy', () => {
    const facts = matrix(() => true);
    expect(facts.observed).toBe(8);
    expect(facts.unobserved).toBe(0);
    expect(facts.blindAxes).toEqual([]);
  });

  it('names the axis when half the matrix is the other half photographed twice', () => {
    // `emulateMedia` did nothing, so every "light" screen rendered dark. Four
    // observed screens out of eight still looks like a working run from any
    // total; only the axis breakdown shows that no light-theme finding could
    // possibly appear.
    const facts = matrix((theme) => theme !== 'light');
    expect(facts.observed).toBe(4);
    expect(facts.blindAxes).toEqual(['theme=light (0 of 4 observed)']);
  });

  it('counts only observed screens, so a failed capture is never a clean one', () => {
    const facts = matrix((theme) => theme !== 'light');
    expect(facts.total).toBe(8);
    expect(facts.observed).toBe(4);
    expect(facts.byUnmetReason).toEqual({ 'the theme that rendered': 4 });
  });
});

describe('the report is checked back against the evidence it came from', () => {
  // Fourteen observed of sixteen planned, and the biggest thing anything was
  // counted on is 8.
  const facts = summarize(
    openEnvelope(
      envelope(
        Array.from({ length: 16 }, (_, i) => {
          const theme = i < 8 ? 'light' : 'dark';
          const o = observe(`s${i}`, { theme, state: `st${i % 4}` });
          o.require('the theme that rendered', theme, i < 14 ? theme : 'other');
          if (o.holds) o.record('structural', []);
          return o.finish();
        }),
      ),
    ),
  );

  it('catches the published claim that started this: "15 of 16 screens"', () => {
    // Verbatim shape of the real one. `frontend-qa.md` said "Model: Auto on 15
    // of 16 screens" where its own shots.json said 2. Sixteen was a real
    // denominator, so checking denominators alone waves it through — fifteen is
    // the tell, because nothing in the evidence ever counted fifteen of
    // anything.
    const problems = verifyClaims('Model: Auto on 15 of 16 screens.', facts, [2, 8]);
    expect(problems).toHaveLength(1);
    expect(problems[0].claim).toBe('15 of 16 screens');
    expect(problems[0].why).toMatch(/nothing in the evidence counts 15 screens/);
  });

  it('accepts the count the data actually supports', () => {
    expect(verifyClaims('Model: Auto on 2 of 16 screens.', facts, [2, 8])).toEqual([]);
  });

  it('catches a denominator this run never produced', () => {
    const problems = verifyClaims('This appeared on 3 of 22 screens.', facts, [3]);
    expect(problems).toHaveLength(1);
    expect(problems[0].why).toMatch(/not a count this run produced/);
  });

  it('marks an unsupported claim in place rather than deleting it', () => {
    const problems = verifyClaims('Model: Auto on 15 of 16 screens.', facts, [2]);
    const marked = annotateClaims('Model: Auto on 15 of 16 screens.', problems);
    // Both halves survive: what was said, and why it does not stand. An edited
    // quote is a document that looks authored and is not.
    expect(marked).toContain('~~15 of 16 screens~~');
    expect(marked).toContain('unsupported:');
  });
});

describe('the collectors keep no silent catch on a load-bearing action', () => {
  // The pattern, in its costume: `.click().catch(() => {})`. It reads like
  // defensive tidiness and it is a category error — the click failing is
  // exactly the thing that makes everything measured afterwards a description
  // of a different screen. Eight of eleven Settings tabs went unopened and were
  // reported clean because of this one idiom.
  //
  // A grep, because there is no type that forbids it and it is always one
  // keystroke away. `attempt()` in ../evidence.mjs is the replacement.
  const ACTION_THEN_SWALLOW =
    /\.(click|fill|press|check|uncheck|selectOption|setInputFiles|dblclick|tap|type|goto)\([^)]*\)\s*\.catch\(\s*\(\s*\)\s*=>\s*(\{\s*\}|false|null|undefined)\s*\)/g;

  // Comments are stripped first. These files document the pattern at length —
  // that is how the lesson survives — and a guard that fires on its own
  // explanation is a guard someone deletes.
  const withoutComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  const collectors = [
    'apps/desktop/e2e/qa-capture.spec.ts',
    'apps/desktop/e2e/qa-dead-controls.spec.ts',
  ];

  for (const rel of collectors) {
    it(`${rel} records action failures instead of eating them`, () => {
      const src = withoutComments(fs.readFileSync(path.join(REPO, rel), 'utf8'));
      const offences = src.match(ACTION_THEN_SWALLOW) ?? [];
      expect(
        offences,
        `${rel} swallows the failure of an action the measurement depends on. Use attempt() from ` +
          'tools/qa/evidence.mjs and feed the result to requireAttempt(), so a step that did not ' +
          'happen makes the shot unobserved rather than mislabelled.',
      ).toEqual([]);
    });
  }

  it('the capture collector reads its state back out of the page', () => {
    // Cheap, and it pins the property that the four fixes above all needed: the
    // harness asking the subject what happened rather than trusting what it
    // asked for. If these disappear, the collector is back to labelling.
    const src = fs.readFileSync(path.join(REPO, 'apps/desktop/e2e/qa-capture.spec.ts'), 'utf8');
    expect(src).toMatch(/obs\.require\(\s*'the theme that rendered'/);
    expect(src).toMatch(/renderedSurface\(page\)/);
    expect(src).toMatch(/blindAxes/);
  });
});
