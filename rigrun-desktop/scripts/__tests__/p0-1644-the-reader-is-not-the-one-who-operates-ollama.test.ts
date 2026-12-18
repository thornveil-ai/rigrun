// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-1644 — RULE 0b, and the two fixes it had to refute first.
 *
 * THE DEFECT. `model-selector.tsx` rendered, for every user with no engine:
 *
 *     No local models found — check Ollama connection
 *
 * `homework-gate.classify()` returned `null` on that string. Not "reported it
 * under the wrong rule" — did not see it at all, for two independent reasons,
 * and BOTH obvious repairs were measured over the real subject and rejected:
 *
 *   ADDING `check` TO `IMPERATIVE_BINARY` (the P0-1625 shape, which added
 *   `try` and `use` the day before) yields three hits and two are narration:
 *   `failed to check Ollama running models: %w` and `Could not check whether
 *   Ollama is installed.` The one true hit is then filed as `command`, "a
 *   command to type" — which "check Ollama connection" is not.
 *
 *   FLIPPING Ollama TO `operable:false` — "gate the pairing, not the word" at
 *   its most literal — yields twenty, of which roughly eighteen are narration
 *   the exemption had been silently absorbing: `Failed to start Ollama:`,
 *   `RigRun could not install Ollama.`, `Setup: REFUSING to launch Ollama
 *   installer`. The exemption is load-bearing, but NOT for the reason RULE 0
 *   states: it is not protecting the button label "Install Ollama", which is
 *   two words and never reaches a rule because `isSentence` wants four. It is
 *   protecting narration whose report verb comes FIRST, which is the one shape
 *   P0-1624's guard cannot see.
 *
 * So the discriminator is neither the ledger verdict nor the verb. It is
 * CLAUSE POSITION: an errand puts its imperative at the head of a clause with
 * the reader as implied subject, and narration never does — the verb arrives
 * after `to`, `not`, `could not`, or as a participle.
 *
 * WHY THIS FILE EXISTS RATHER THAN A BASELINE DELTA. A newly un-blinded gate's
 * first output is a claim about the GATE (wave 37). The real-tree run proves
 * the rule fires today; it can never prove WHY, and it cannot pin the shapes
 * the rule must NOT fabricate a finding on — of which the narration set above
 * is the expensive one, because a gate that fires on the fix is the `"> "`
 * defect wearing different clothes.
 *
 * EVERY CASE BELOW WAS RUN AGAINST HEAD FIRST (wave 60's rule: a case that
 * behaves identically on both sides is a fixture bug, not a finding). At HEAD,
 * all nine `fires` cases returned `null` and all fifteen `silent` cases
 * returned `null`; the fixture therefore separates the two halves rather than
 * reporting the gate's constant behaviour as a result.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SCRIPTS = path.resolve(__dirname, '..');

type Verdict = { rule: string; note: string } | null;

/**
 * Ask the gate's OWN `classify` about a list of sentences, in a child node.
 *
 * Two constraints force this shape, and both are properties of the subject
 * rather than of the test:
 *
 *   `homework-gate.mjs` runs its main at module scope and ends in
 *   `process.exit`, so importing it to reach the `classify` it exports would
 *   walk the whole tree and kill the runner. The file is therefore cut at its
 *   own `// Main.` banner and only the prefix — the constants, the ledger and
 *   `classify` — is loaded. (That the module is unimportable is itself worth
 *   knowing: the `export` on `classify` has no reachable consumer, which is
 *   the zero-caller shape this repository keeps filing.)
 *
 *   The cut module is loaded by a CHILD `node`, not by `import()` here,
 *   because vitest resolves dynamic imports through vite and vite will not
 *   serve a file outside the project root. Writing the temporary module inside
 *   the repo to please the bundler would leave a stray .mjs in `scripts/` on
 *   any crash; a child process leaves nothing behind that matters.
 *
 * The cut is ASSERTED, not assumed. If the banner disappears or `classify`
 * moves below it, this throws instead of quietly exercising nothing — the
 * P0-207 rule applied to a fixture: an instrument states what it could not
 * read rather than reporting a pass it never measured.
 */
function classifyAll(texts: string[]): Map<string, Verdict> {
  const src = fs.readFileSync(path.join(SCRIPTS, 'homework-gate.mjs'), 'utf8');
  const at = src.indexOf('// Main.');
  if (at < 0) throw new Error('homework-gate.mjs has no `// Main.` banner to cut at');
  let head = src.slice(0, at);
  head = head.slice(0, head.lastIndexOf('// ---'));
  if (!/export function classify/.test(head)) {
    throw new Error('`classify` is no longer above the `// Main.` banner');
  }
  const libURL = pathToFileURL(path.join(SCRIPTS, 'lib')).href;
  head = head
    .replace(/from '\.\/lib\//g, `from '${libURL}/`)
    .replace(/from '\.\//g, `from '${pathToFileURL(SCRIPTS).href}/`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homework-gate-core-'));
  const core = path.join(dir, 'core.mjs');
  const cases = path.join(dir, 'cases.json');
  const runner = path.join(dir, 'run.mjs');
  fs.writeFileSync(core, head, 'utf8');
  fs.writeFileSync(cases, JSON.stringify(texts), 'utf8');
  fs.writeFileSync(
    runner,
    [
      "import fs from 'node:fs';",
      `const { classify } = await import(${JSON.stringify(pathToFileURL(core).href)});`,
      `const texts = JSON.parse(fs.readFileSync(${JSON.stringify(cases)}, 'utf8'));`,
      'process.stdout.write(JSON.stringify(texts.map((t) => classify(t) ?? null)));',
    ].join('\n'),
    'utf8',
  );

  const out = execFileSync(process.execPath, [runner], { encoding: 'utf8' });
  const verdicts = JSON.parse(out) as Verdict[];
  fs.rmSync(dir, { recursive: true, force: true });
  return new Map(texts.map((t, i) => [t, verdicts[i]]));
}

let verdicts: Map<string, Verdict>;
const classify = (text: string): Verdict => {
  if (!verdicts.has(text)) throw new Error('case not registered with classifyAll: ' + text);
  return verdicts.get(text)!;
};

// ---------------------------------------------------------------------------
// The half that MUST fire. Every one of these returned `null` at HEAD.
// ---------------------------------------------------------------------------

const FIRES: Array<[string, string]> = [
    [
      'the row itself — model-selector.tsx:426',
      'No local models found — check Ollama connection',
    ],
    [
      'the second instance — settings-models-tab.tsx:268',
      'Ollama not connected. Start Ollama to manage local models.',
    ],
    [
      'an ASCII hyphen rather than an em dash',
      'No local models found - check Ollama connection',
    ],
    [
      'politeness in front of the verb — start_unix.go:57',
      'Please ensure Ollama is installed. Checked: PATH, /usr/local/bin, /usr/bin',
    ],
    [
      'an in-app destination does not make an instruction an offer',
      'Install/start Ollama in Backend settings',
    ],
    [
      'a consequence clause — "so restart X"',
      'The engine stopped answering, so restart Ollama and try again.',
    ],
    [
      'a conjunction clause — "and start X"',
      'Open the tray and start Ollama before sending another message.',
    ],
    [
      'the EXTERNAL half of the ledger reached by the same verb',
      'No sandbox found - check Docker connection',
    ],
    [
      'a verb the old IMPERATIVE list never had, on an external dependency',
      'Nothing was rendered. Verify pandoc is installed on this machine.',
    ],
];

describe('RULE 0b catches an imperative that hands the reader a dependency', () => {
  for (const [why, text] of FIRES) {
    it(why, () => {
      const verdict = classify(text);
      expect(verdict, `classify returned null for: ${text}`).not.toBeNull();
      // Either bucket is a correct answer for an external dependency — the
      // pre-existing `errand` rule owns some of these. What must never happen
      // is silence, and what must never happen for the OPERABLE half is that
      // the ledger's exemption swallows it.
      expect(['operate', 'errand', 'command', 'terminal']).toContain(verdict!.rule);
    });
  }

  it('names the operable dependency, so the reader knows RigRun could have done it', () => {
    const verdict = classify('No local models found — check Ollama connection');
    expect(verdict!.rule).toBe('operate');
    expect(verdict!.note).toContain('Ollama');
    expect(verdict!.note).toContain('RigRun operates itself');
  });
});

// ---------------------------------------------------------------------------
// The half that MUST STAY SILENT, and it is the expensive half.
//
// Fourteen of these fire under `operable:false` and two under a `check` added
// to IMPERATIVE_BINARY. They are the measured cost of both rejected fixes, and
// they are here so that cost cannot be re-incurred silently.
// ---------------------------------------------------------------------------

const SILENT: Array<[string, string]> = [
    ['a button label is below the sentence floor', 'Install Ollama'],
    ['so is the other one', 'Start Ollama'],
    [
      "P0-301's confirmation copy, which is what replaced the errand",
      'RigRun will download and run the Ollama installer - 1.6 GB.',
    ],
    [
      'the browser-limit sentence the row cites as the product getting it right',
      'Installing and starting Ollama is something only the desktop app can do, so this step does not apply here.',
    ],
    ['narration with the report verb first', 'Failed to start Ollama: %v'],
    ['narration with RigRun as actor and a modal the subject guard misses', 'RigRun could not install Ollama. {{detail}}'],
    ['a refusal that names what it refused to launch', 'Setup: REFUSING to launch Ollama installer — untrusted signature'],
    ['a log line about a cancelled download', 'Setup: cancelling in-flight Ollama installer download at user request'],
    ['the two narration hits that a `check` verb would have invented (1)', 'failed to check Ollama running models: %w'],
    ['the two narration hits that a `check` verb would have invented (2)', 'Could not check whether Ollama is installed.'],
    ['a past-tense report about the engine', 'Ollama was found but could not be started. You can continue.'],
    ['P0-1624: the command as the subject of a past-tense verb', 'docker run failed: %w'],
    ['a participle is not an imperative', 'Checking for Ollama on this machine, please wait.'],
    ['the dependency belongs to a different clause than the verb', 'Ollama is not running. RigRun will start it for you.'],
    [
      "the gate's own header case — an in-app breadcrumb naming the product",
      'Settings -> Voice can point RigRun at one you already have',
    ],
];

describe('RULE 0b does not fire on the cure, the label, or the narration', () => {
  for (const [why, text] of SILENT) {
    it(why, () => {
      expect(classify(text), `classify fired on: ${text}`).toBeNull();
    });
  }
});

// ---------------------------------------------------------------------------
// What it still cannot see. Pinned as a LIMIT, not left to be discovered.
// ---------------------------------------------------------------------------

const LIMITS: Array<[string, string]> = [
  ['a pronoun object is invisible to a lexical rule, and says so',
   'Local model service not connected — start it, then retry.'],
  ['so is a dependency this ledger does not carry',
   'No models found — check your LM Studio connection settings'],
];

// One child process for every case in the file. Registered here so a case
// added to a list above and forgotten here throws by name rather than passing.
beforeAll(() => {
  verdicts = classifyAll([...FIRES, ...SILENT, ...LIMITS].map(([, text]) => text));
});

describe('the documented blind spot, asserted rather than assumed', () => {
  /**
   * The third string P0-1644 names is the one this rule cannot reach:
   *
   *     Local model service not connected — start it, then retry.
   *
   * The imperative is clause-initial and the verb is in the vocabulary, but
   * the object is the pronoun `it`. Nothing lexical resolves that to Ollama,
   * and a rule that fired on a bare clause-initial `start` would fire on every
   * "Start a new chat" in the product.
   *
   * It is fixed in the PRODUCT (settings-models-tab.tsx now states the fact
   * and renders the offers), and the gate would not have caught a regression.
   * That is the honest statement of this instrument's reach, and it is why the
   * NOT-CHECKED note in homework-gate.mjs says a pairing check is unsound as a
   * PASS: this sentence sat inside the same <div> as a Retry button.
   */
  it('a pronoun object is invisible to a lexical rule, and says so', () => {
    expect(classify('Local model service not connected — start it, then retry.')).toBeNull();
  });

  it('so is a dependency this ledger does not carry', () => {
    expect(classify('No models found — check your LM Studio connection settings')).toBeNull();
  });
});
