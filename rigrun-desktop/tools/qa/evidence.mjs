// @ts-check
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// The evidence contract: a collector may not state a fact it did not observe.
//
// FINISH.md P4-2. Every QA false positive so far came from a fact the collector
// stated wrongly, never from the model. The models were faithful each time —
// they ranked exactly what they were told, and what they were told was false.
// Five in this family, all the same shape:
//
//   1. `emulateMedia({ colorScheme })` did not switch the theme, because the app
//      only resolves `prefers-color-scheme` when localStorage['rigrun-theme'] is
//      the literal "system" and both readers default an unset key to dark. Eight
//      of sixteen "screens" were the dark theme photographed twice. No
//      light-theme finding could ever appear.
//   2. `.click().catch(() => {})` on the Settings navigation ate the message
//      saying an overlay was intercepting pointer events. Eight of eleven
//      Settings tabs were never opened and were reported clean.
//   3. `frontend-qa.md` prose went stale against its own `shots.json`: it said
//      "Model: Auto on 15 of 16 screens" where the data said 2.
//   4. A skip link measured while unfocused, reported as a 1x1px tap target.
//   5. `addInitScript` accumulates for a page's lifetime, so the onboarding
//      skip seeded for `empty-chat` was still installed when the loop came back
//      round to `first-run`. Three of four first-run screenshots were the
//      ordinary chat screen, labelled "the very first screen a brand new user
//      sees". `narrow-light-first-run.png` and `narrow-light-empty-chat.png`
//      were byte-for-byte the same file.
//
// The lesson each of them teaches is the same and it is not "add validation".
// Validation is a thing you remember to write. What these need is a shape in
// which the wrong thing is not expressible:
//
//   A measurement whose precondition silently failed must be ABSENT or LOUD,
//   never a confident number.
//
// So an Observation here is not a bag of fields. It is a set of requirements
// that were READ BACK OUT OF THE SUBJECT, plus data that `record()` physically
// refuses to attach once any requirement is unmet. A collector that measures a
// screen it failed to reach does not produce a wrong report — it throws, in the
// collector, at the line that tried.
//
// Three rules, and each one closes one of the failures above:
//
//   REQUIRE, DON'T ASSUME (1, 5)
//     `require(name, expected, actual)` takes the actual from the page. Setting
//     the theme is not observing the theme; asking the DOM which theme rendered
//     is. Same for which surface is on screen: `state: 'first-run'` is a label,
//     "the wizard's acknowledgement button is present" is an observation.
//
//   NO SILENT CATCH ON A LOAD-BEARING ACTION (2)
//     `attempt()` returns the failure instead of swallowing it, and its result
//     is meant to be fed straight into `require()`. A navigation step that did
//     not happen makes the shot unobserved rather than mislabelled.
//
//   PROSE IS DERIVED, NOT WRITTEN ALONGSIDE (3)
//     `summarize()` is the only place a number about the run comes from, and
//     `verifyClaims()` reads the finished markdown back and checks every
//     "N of M" in it against that one source.
//
// No dependency, and plain .mjs rather than .ts, because both halves of the
// pipeline have to import it: the Playwright collector (TypeScript, compiled by
// Playwright) and the report writer (bare node). A contract only one side can
// load is not a contract.

// ---------------------------------------------------------------------------
// Observations
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} Requirement
 * @property {string} name     What had to be true.
 * @property {string} expected What the collector asked for.
 * @property {string} actual   What it then read back out of the subject.
 * @property {boolean} ok
 */

/**
 * @typedef {Object} FinishedObservation
 * @property {string} id
 * @property {Record<string, unknown>} meta
 * @property {boolean} observed  False when any requirement went unmet.
 * @property {Requirement[]} requirements
 * @property {string[]} unmet    One sentence per failed requirement.
 * @property {Record<string, unknown>|null} data  Null when not observed. Not
 *   an empty object and not zeroes: absent, so nothing downstream can count it.
 * @property {Record<string, unknown>} notes  Diagnostics about the attempt.
 *   Present either way, and never a finding about the product.
 */

class Observation {
  /**
   * @param {string} id
   * @param {Record<string, unknown>} [meta] Labels — what the collector INTENDED
   *   to capture. Deliberately separate from data: a label is not a finding, and
   *   conflating the two is how "state: first-run" ended up on a picture of the
   *   chat screen.
   */
  constructor(id, meta = {}) {
    this.id = id;
    this.meta = meta;
    /** @type {Requirement[]} */
    this.requirements = [];
    /** @type {Record<string, unknown>} */
    this._data = {};
    /** @type {Record<string, unknown>} */
    this._notes = {};
    this._finished = false;
  }

  /** True while every requirement read back the way it was asked for. */
  get holds() {
    return this.requirements.every((r) => r.ok);
  }

  /**
   * Record that something had to be true, and what the subject said when asked.
   *
   * `actual` is not optional and there is no single-argument form on purpose.
   * "I set the theme to light" is not evidence that the light theme rendered;
   * the only thing that is, is the page saying so.
   *
   * @param {string} name
   * @param {unknown} expected
   * @param {unknown} actual
   * @returns {boolean} whether this one held
   */
  require(name, expected, actual) {
    const e = String(expected);
    const a = String(actual);
    const ok = e === a;
    this.requirements.push({ name, expected: e, actual: a, ok });
    return ok;
  }

  /**
   * Record the result of an {@link attempt} as a requirement.
   *
   * The whole of failure #2 in one method: an action whose failure invalidates
   * the measurement is a precondition, so it belongs in the same list as the
   * theme readback and is judged the same way.
   *
   * @param {{ label: string, ok: boolean, error?: string }} result
   */
  requireAttempt(result) {
    return this.require(result.label, 'ok', result.ok ? 'ok' : result.error || 'failed');
  }

  /**
   * Attach a measured fact.
   *
   * Throws when a requirement is unmet, and that is the entire point of this
   * module. Not a warning, not a flag on the output — the collector is stopped
   * at the line where it tried to state something it is not entitled to state.
   * A rule you can forget to check is the rule that produced every entry in the
   * list at the top of this file.
   *
   * @param {string} field
   * @param {unknown} value
   */
  record(field, value) {
    if (this._finished) {
      throw new Error(`evidence: ${this.id} recorded "${field}" after it was finished`);
    }
    if (!this.holds) {
      const unmet = this.unmet().join('; ');
      throw new Error(
        `evidence: refusing to record "${field}" for ${this.id} — it was never observed (${unmet}). ` +
          'A measurement taken in the wrong state is worse than a missing one: it arrives wearing ' +
          'the authority of a number.',
      );
    }
    this._data[field] = value;
    return this;
  }

  /**
   * Attach a diagnostic — something about the attempt, not about the app.
   *
   * The one thing an unobserved shot IS allowed to carry, and the distinction is
   * the whole reason it is a separate method from `record()`. "The settings
   * dialog showed no contrast problems" is a claim about the product and must
   * not survive a failed readback. "The page logged ChunkLoadError and never
   * painted" is a claim about this run, and suppressing it would leave the next
   * person with a shot marked unobserved and no way to find out why — which is
   * how a harness fault gets rediscovered from scratch every time.
   *
   * Notes never enter a count and are never shown as findings.
   *
   * @param {string} field
   * @param {unknown} value
   */
  note(field, value) {
    this._notes[field] = value;
    return this;
  }

  /** One readable sentence per failed requirement. */
  unmet() {
    return this.requirements
      .filter((r) => !r.ok)
      .map((r) => `${r.name}: expected ${JSON.stringify(r.expected)}, observed ${JSON.stringify(r.actual)}`);
  }

  /** @returns {FinishedObservation} */
  finish() {
    this._finished = true;
    const observed = this.holds;
    return {
      id: this.id,
      meta: this.meta,
      observed,
      requirements: this.requirements,
      unmet: this.unmet(),
      // Null rather than {} so a consumer that forgets to check `observed`
      // crashes instead of averaging a hole into its denominator.
      data: observed ? this._data : null,
      // Diagnostics survive either way. They describe the run, never the app.
      notes: this._notes,
    };
  }
}

/**
 * Start an observation.
 * @param {string} id
 * @param {Record<string, unknown>} [meta]
 */
export function observe(id, meta) {
  return new Observation(id, meta);
}

/**
 * Run an action that the measurement depends on, keeping the failure.
 *
 * The replacement for `.click().catch(() => {})`. That idiom is not laziness,
 * it is a category error: it treats "the click failed" as noise, when the click
 * failing is precisely the thing that makes everything measured afterwards a
 * lie about a different screen. Here the failure comes back as a value, and
 * {@link Observation.requireAttempt} makes ignoring it impossible to do quietly.
 *
 * @param {string} label
 * @param {() => Promise<unknown>} fn
 * @returns {Promise<{ label: string, ok: boolean, error?: string }>}
 */
export async function attempt(label, fn) {
  try {
    await fn();
    return { label, ok: true };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { label, ok: false, error: message.replace(/\s+/g, ' ').slice(0, 240) };
  }
}

// ---------------------------------------------------------------------------
// The evidence file
// ---------------------------------------------------------------------------

/** Bumped when the shape changes, so a reader can tell an old file from a new one. */
export const CONTRACT_VERSION = 2;

/**
 * Wrap finished observations for writing to disk.
 *
 * An envelope rather than a bare array because the count of what could NOT be
 * observed is itself evidence, and a bare array of the successes hides it —
 * which is how eight duplicated screenshots read as sixteen screens.
 *
 * @param {FinishedObservation[]} observations
 * @param {Record<string, unknown>} [about]
 */
export function envelope(observations, about = {}) {
  return {
    contract: CONTRACT_VERSION,
    generatedAt: new Date().toISOString(),
    about,
    observed: observations.filter((o) => o.observed).length,
    unobserved: observations.filter((o) => !o.observed).length,
    observations,
  };
}

/**
 * Read an evidence file, accepting the old bare-array form.
 *
 * The old form carries no record of what was missed, so anything loaded that
 * way is marked, and {@link summarize} refuses to make claims about coverage
 * from it rather than guessing that everything present is everything there was.
 *
 * @param {unknown} parsed
 */
export function openEnvelope(parsed) {
  if (Array.isArray(parsed)) {
    return {
      contract: 1,
      generatedAt: '',
      about: {},
      legacy: true,
      observed: parsed.length,
      unobserved: 0,
      observations: parsed.map((s) => ({
        id: /** @type {{id: string}} */ (s).id,
        meta: s,
        observed: true,
        requirements: [],
        unmet: [],
        data: s,
      })),
    };
  }
  const env = /** @type {ReturnType<typeof envelope> & {legacy?: boolean}} */ (parsed);
  if (!env || !Array.isArray(env.observations)) {
    throw new Error('evidence: this file is not an evidence envelope');
  }
  return env;
}

// ---------------------------------------------------------------------------
// Derived prose
// ---------------------------------------------------------------------------

/**
 * Every number the report is allowed to contain, computed once from the data.
 *
 * Nothing downstream counts anything itself. Failure #3 was prose written
 * beside the data instead of out of it, and prose written beside data is
 * correct exactly until the data changes, which is the same afternoon.
 *
 * @param {ReturnType<typeof openEnvelope>} env
 */
export function summarize(env) {
  const all = env.observations;
  const seen = all.filter((o) => o.observed);
  const missed = all.filter((o) => !o.observed);

  /** @type {Record<string, number>} */
  const byUnmetReason = {};
  for (const o of missed) {
    for (const u of o.unmet) {
      const key = u.split(':')[0];
      byUnmetReason[key] = (byUnmetReason[key] || 0) + 1;
    }
  }

  // Coverage per axis. This is the check that would have caught failure #1 on
  // the day it landed: eight light-theme screens all unobserved is not a clean
  // report, it is half a matrix missing, and it is only visible per axis.
  /** @type {Record<string, Record<string, {observed: number, total: number}>>} */
  const axes = {};
  for (const axis of ['theme', 'viewport', 'state']) {
    /** @type {Record<string, {observed: number, total: number}>} */
    const buckets = {};
    for (const o of all) {
      const v = /** @type {Record<string, unknown>} */ (o.meta)[axis];
      if (v === undefined) continue;
      const k = String(v);
      buckets[k] = buckets[k] || { observed: 0, total: 0 };
      buckets[k].total += 1;
      if (o.observed) buckets[k].observed += 1;
    }
    if (Object.keys(buckets).length > 0) axes[axis] = buckets;
  }

  return {
    total: all.length,
    observed: seen.length,
    unobserved: missed.length,
    legacy: Boolean(/** @type {{legacy?: boolean}} */ (env).legacy),
    generatedAt: env.generatedAt,
    byUnmetReason,
    axes,
    /** Axis values where NOTHING was observed — a whole dimension of the matrix lost. */
    blindAxes: Object.entries(axes).flatMap(([axis, buckets]) =>
      Object.entries(buckets)
        .filter(([, c]) => c.observed === 0)
        .map(([value, c]) => `${axis}=${value} (0 of ${c.total} observed)`),
    ),
  };
}

/**
 * The legal denominators for any "N of M" claim about this run.
 *
 * A claim counted against a number that does not exist in the evidence is the
 * signature of failure #3, and it is cheap to spot: "15 of 16" when the run
 * observed 14 of 16 is wrong in a way no amount of prose review catches and
 * one comparison does.
 *
 * @param {ReturnType<typeof summarize>} facts
 */
function legalDenominators(facts) {
  const d = new Set([facts.total, facts.observed]);
  for (const buckets of Object.values(facts.axes)) {
    for (const c of Object.values(buckets)) {
      d.add(c.total);
      d.add(c.observed);
    }
  }
  d.delete(0);
  return d;
}

/**
 * @typedef {Object} ClaimProblem
 * @property {string} claim
 * @property {string} why
 */

/**
 * Read the finished report back and check its arithmetic against the evidence.
 *
 * Deliberately dumb and deliberately last. It does not understand the sentence.
 * It finds counting claims and asks two questions a stale sentence cannot
 * answer:
 *
 *   - Is the DENOMINATOR a number this run could be talking about at all?
 *     "of 16 screens" is a lie the moment fourteen were observed and the axis
 *     totals are 8, 4 and 2.
 *   - When the claim says what it is counting — "N of M screens" — is the
 *     NUMERATOR a count the evidence actually produced? This is the one that
 *     catches failure #3 directly: "Model: Auto on 15 of 16 screens" against
 *     data that said 2. Sixteen was a real denominator, so a denominator check
 *     alone would have waved it through; fifteen was never counted by anything.
 *
 * The numerator rule flags any screen-count the evidence does not carry, and
 * that is the intended strictness rather than a side effect. A reviewer
 * asserting how many screens show something is asserting a fact about this
 * evidence file, and if the file does not contain that number the reader needs
 * to know before acting on it.
 *
 * `counts` is every count the report legitimately derived — how many screens
 * showed each finding, how many had notes, how many were skipped. Pass them,
 * or a true statement gets flagged and the check becomes noise nobody reads.
 *
 * @param {string} markdown
 * @param {ReturnType<typeof summarize>} facts
 * @param {number[]} [counts] Additional derived counts the caller computed.
 * @returns {ClaimProblem[]}
 */
export function verifyClaims(markdown, facts, counts = []) {
  /** @type {ClaimProblem[]} */
  const problems = [];
  const legal = legalDenominators(facts);
  const derived = new Set([0, ...legal, ...counts]);
  const seen = new Set();

  const re = /(\d+)\s+of\s+(?:the\s+)?(\d+)(\s+(?:screens?|shots?|captures?))?/g;
  let m;
  while ((m = re.exec(markdown)) !== null) {
    const claim = m[0];
    if (seen.has(claim)) continue;
    seen.add(claim);
    const n = Number(m[1]);
    const total = Number(m[2]);
    const aboutScreens = Boolean(m[3]);
    if (!legal.has(total)) {
      problems.push({
        claim,
        why: `"${total}" is not a count this run produced (the evidence has ${[...legal]
          .sort((a, b) => a - b)
          .join(', ')})`,
      });
      continue;
    }
    if (n > total) {
      problems.push({ claim, why: `${n} cannot be ${n} of ${total}` });
      continue;
    }
    if (aboutScreens && !derived.has(n)) {
      problems.push({
        claim,
        why: `nothing in the evidence counts ${n} screens (the counts it produced are ${[...derived]
          .sort((a, b) => a - b)
          .join(', ')})`,
      });
    }
  }
  return problems;
}

/**
 * Mark unsupported claims in place, rather than deleting them.
 *
 * Struck through and annotated: a reader must be able to see that the reviewer
 * said it and that the evidence does not carry it. Silently removing the
 * sentence would leave a report that looks authored and is edited, which is the
 * failure mode this whole file exists to refuse.
 *
 * @param {string} markdown
 * @param {ClaimProblem[]} problems
 */
export function annotateClaims(markdown, problems) {
  let out = markdown;
  for (const p of problems) {
    out = out.split(p.claim).join(`~~${p.claim}~~ *[unsupported: ${p.why}]*`);
  }
  return out;
}

/**
 * The coverage paragraph, generated from the facts and from nothing else.
 *
 * @param {ReturnType<typeof summarize>} facts
 */
export function coverageLines(facts) {
  const lines = [];
  lines.push(
    `${facts.observed} of ${facts.total} planned screens were observed` +
      (facts.generatedAt ? `, captured ${facts.generatedAt}` : '') +
      '.',
  );
  if (facts.unobserved > 0) {
    lines.push('');
    lines.push(
      `**${facts.unobserved} were not observed and carry no measurements.** They are absent from every ` +
        'count below rather than counted as clean — a screen that could not be reached is unknown, not healthy.',
    );
    lines.push('');
    for (const [reason, n] of Object.entries(facts.byUnmetReason).sort((a, b) => b[1] - a[1])) {
      lines.push(`- ${n}x ${reason}`);
    }
  }
  if (facts.blindAxes.length > 0) {
    lines.push('');
    lines.push(
      '**An entire dimension of the matrix is missing:** ' +
        facts.blindAxes.join(', ') +
        '. No finding that lives only there can appear in this report.',
    );
  }
  if (facts.legacy) {
    lines.push('');
    lines.push(
      '> This evidence file predates the evidence contract, so it records only what was captured and ' +
        'not what was missed. Coverage claims cannot be made from it.',
    );
  }
  return lines;
}
