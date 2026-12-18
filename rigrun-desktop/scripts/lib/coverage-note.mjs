// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * COVERAGE NOTE — the blind spot, printed next to the OK line.
 *
 * ===========================================================================
 * WHY (FINISH.md P0-1013, wave 56)
 * ===========================================================================
 * The wave 56 cold review's closing prescription, kept verbatim because the
 * wording is the requirement:
 *
 *   "Each gate is a good instrument reporting truthfully within a scope
 *    narrower than the belief it is asked to carry -- and each report is read
 *    as the belief. That gap is not closed by adding gates; it is closed by
 *    each gate printing what it did NOT look at, next to its OK line."
 *
 * `check-contract-enums.mjs` is the proof. Its header says, correctly and at
 * length, that it checks "ONLY string enums... object SHAPES, field presence
 * and required-ness are untouched." EVERY field-level finding in the cold
 * review lives inside that sentence. The sentence was written before the
 * findings and predicted all of them -- and it was in a header comment, so
 * nobody read it, while the line people DID read said PASS.
 *
 * A header comment is read once, by the person editing the gate. The OK line
 * is read every run, by everyone. The limit belongs where the result is.
 *
 * ===========================================================================
 * THE RULE THIS ENCODES
 * ===========================================================================
 * A gate prints its scope on SUCCESS, not only on failure. On a failure the
 * reader is already looking at a finding; on a success the reader is forming a
 * belief, and that is the moment the scope matters.
 */

/**
 * Print what a gate did NOT check, immediately after its result line.
 *
 * @param {string} gate       the gate's name, as a reader would say it
 * @param {string[]} notChecked  each item a thing this gate cannot see. Write
 *                            them as the DEFECT that would survive, not as a
 *                            feature list: "two handlers answering one URL"
 *                            beats "route shapes".
 * @param {object} [opts]
 * @param {(s: string) => void} [opts.write]  sink, defaults to console.log
 */
export function printCoverageNote(gate, notChecked, opts = {}) {
  const write = opts.write ?? ((s) => console.log(s));
  if (!Array.isArray(notChecked) || notChecked.length === 0) {
    // A gate that claims no blind spot is making the exact claim this module
    // exists to stop. Refuse rather than print a comforting emptiness.
    throw new Error(
      `printCoverageNote("${gate}") was given no limits. Every gate has a scope ` +
        'narrower than the belief it carries; if you cannot name one, the note is ' +
        'not ready to print.',
    );
  }
  write('');
  write(`NOT CHECKED BY ${gate} — these defects would survive a PASS above:`);
  for (const item of notChecked) {
    const [first, ...rest] = String(item).split('\n');
    write(`  * ${first}`);
    for (const r of rest) write(`    ${r.trim()}`);
  }
}

export default printCoverageNote;
