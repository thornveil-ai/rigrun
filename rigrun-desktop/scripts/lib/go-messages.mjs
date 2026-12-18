// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * THE USER-FACING ENGLISH THE GO SERVER SENDS — the call-site half.
 *
 * FINISH.md P0-290. `scripts/i18n-gate.mjs` counts the sentences no locale file
 * can reach, and its three call rules used to be written per LINE:
 *
 *     if (/\b[Ww]riteError\s*\(/.test(line))
 *       for (const lit of goLiteralsOn(line)) hit('writeError', lit);
 *
 * Go's formatter puts a long call's arguments on their own lines, so the
 * LONGEST and most user-facing messages in the tree were precisely the ones
 * that rule could not see — including every one of P0-260's entropy refusals.
 * The gate's own author (48A) reported the undercount at the constant it had
 * just raised rather than leaving it to be found later as drift.
 *
 * Two decisions are worth reading before trusting a number that comes out of
 * here, because each changes what the total MEANS:
 *
 * 1. ONE MESSAGE PER ARGUMENT, NOT PER LITERAL. A sentence assembled with `+`
 *    across three lines is one thing a user reads:
 *
 *        s.writeError(w, http.StatusUnprocessableEntity,
 *            "no parseable source files under "+idx.Root()+
 *                " (set "+index.EnvRoot+" or pass ?root=<path>)")
 *
 *    Counting fragments would report that as three sentences. A total inflated
 *    by source formatting is the same lie as one deflated by it, and the whole
 *    point of fixing an undercount is not to replace it with an overcount.
 *
 * 2. IT IS A FLOOR, AND IT SAYS SO. Lexical, not a Go parse. A message reached
 *    through a helper, a format string assembled elsewhere, or text a handler
 *    returns as ordinary data is not counted. The direction is safe — it
 *    under-reports, it never fabricates — and stating it is the point: a gate
 *    that undercounts says so in its own output, which is P0-290's whole row.
 *
 * The balanced-paren scan is NOT reimplemented here. It is `callSitesTo` in
 * go-source.mjs, which wiring-gate's SSE producer extraction already uses, and
 * a second copy of a call scanner is exactly the defect both gates exist to
 * find. Proven en route: this file's predecessor also carried its own copy of
 * `stripGoComments`, byte-identical in output across all 534 .go files.
 *
 * Falsified by tools/qa/__tests__/p0-290-the-go-detector-reads-whole-calls.test.ts
 * against tools/qa/fixtures/p0-290-multiline-writeerror.go.txt.
 */

import { callSitesTo, splitArgs } from './go-source.mjs';

const GO_BS = String.fromCharCode(92);

/**
 * The three call shapes that put English in front of a user.
 *
 * `[0]` is the label the report prints; `[1]` is a regex SOURCE handed to
 * `callSitesTo`. Assembled from GO_BS rather than written with a literal
 * backslash: a doubled backslash in a generated edit to this tree has been
 * mangled before now, and a silently-broken escape turns `http\.Error` into
 * `httpError`, which matches nothing and costs the rule its whole subject
 * without a word on screen.
 */
export const GO_MESSAGE_CALLS = [
  ['http.Error', 'http' + GO_BS + '.Error'],
  ['writeError', '[Ww]riteError'],
  ['writeProblemResponse', 'writeProblemResponse'],
];

const GO_LIT = new RegExp('"((?:[^"' + GO_BS + GO_BS + ']|' + GO_BS + GO_BS + '.)*)"', 'g');

/** Every double-quoted literal in `text`, unescaped, tabs and newlines flattened. */
export function goLiteralsOn(text) {
  const res = [];
  GO_LIT.lastIndex = 0;
  let m;
  while ((m = GO_LIT.exec(text))) {
    res.push(m[1].split(GO_BS + '"').join('"').split('\n').join(' ').split('\t').join(' '));
  }
  return res;
}

/**
 * Two words containing letters. Lower than the `.ts` half's four-word floor
 * because the POSITION already establishes that this is a message.
 */
export function goIsSentence(raw) {
  const t = raw.trim();
  if (!t) return false;
  if (/^urn:/.test(t)) return false; // the machine-readable half
  if (/^https?:\/\//.test(t)) return false;
  if (/^[/.]/.test(t)) return false; // routes, paths, file globs
  if (!/[A-Za-z]{2,}/.test(t)) return false;
  return t.split(/\s+/).filter((w) => /[A-Za-z]/.test(w)).length >= 2;
}

/**
 * Every user-facing sentence passed to one of `GO_MESSAGE_CALLS`, with the
 * source offset of its FIRST fragment so a caller can report the line a reader
 * will actually find it on — which, for a wrapped Go call, is not the line the
 * call is on.
 *
 * `src` must already have had its comments blanked (`stripGoComments`), or a
 * commented-out call counts as a live one — P0-284's class, in this gate.
 *
 * @returns {Array<{offset: number, kind: string, text: string}>}
 */
export function goCallMessages(src) {
  const out = [];
  for (const [kind, pattern] of GO_MESSAGE_CALLS) {
    for (const site of callSitesTo(src, pattern, 'func')) {
      let cursor = 0;
      for (const arg of splitArgs(site.args)) {
        const at = site.args.indexOf(arg, cursor);
        cursor = at < 0 ? cursor : at + arg.length;
        const lits = goLiteralsOn(arg);
        if (!lits.length) continue;
        const joined = lits.join('');
        if (!goIsSentence(joined)) continue;
        GO_LIT.lastIndex = 0;
        const firstLit = GO_LIT.exec(arg);
        out.push({
          offset: site.start + Math.max(at, 0) + (firstLit ? firstLit.index : 0),
          kind,
          text: joined,
        });
      }
    }
  }
  return out;
}
