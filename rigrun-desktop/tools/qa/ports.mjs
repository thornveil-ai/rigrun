// @ts-check
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P4-8 — two servers cannot claim one port.
//
// WHAT WENT WRONG
// ---------------
// `tools/qa/serve-static.mjs` defaulted to the port
// playwright.reachability.config.ts hands the `surfaces` dev server. Playwright
// starts a `webServer` with `reuseExistingServer: !process.env.CI`, and reuse
// means exactly what it says: if ANYTHING answers on that port, Playwright
// declares the server up and runs the tests against it. So a QA static server
// left running from an earlier session answered the surfaces project, and the
// surfaces project spent a whole session testing a static export built before
// the edit under test. A deliberately planted crash "did not reproduce". The
// tests were correct; the subject was the wrong program.
//
// Note what did NOT happen: nothing errored, nothing warned, no port was in
// conflict. One server had the port and the other never tried to bind it.
// "Address already in use" would have been a good outcome — this was worse
// than a crash because it was quiet.
//
// WHY MOVING A PORT NUMBER IS NOT THE FIX
// ---------------------------------------
// The collision was a symptom. The defect is that four ports were declared in
// four files, none of which could see the others, and that a server is trusted
// on the strength of something answering a socket. Renumbering leaves both
// facts in place and waits.
//
// So there are three mechanisms here, and they fail in three different ways on
// purpose:
//
//   1. ONE DECLARATION. ports.json names every port and its kind. A duplicate
//      is a test failure in `npm run check` (tools/__tests__/ports.test.ts),
//      before anything binds anything.
//   2. REFUSE TO BIND. `assertMayBind` makes the static server exit rather than
//      listen on a port declared for `next dev`. The collision cannot be
//      recreated by an env var, which is how it was worked around last time.
//   3. CHECK WHO ANSWERED. `identify` asks a running server what it is. This is
//      the one that matters, because 1 and 2 only cover servers this repo
//      starts — a stale `next start`, a container, a colleague's tunnel can all
//      answer a port too. tools/qa/warm-dev.mjs fails the reachability run when
//      a dev port is answered by something that is not `next dev`.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 'backend-stub' (P0-61) is a third kind and not a cosmetic one: it names a
 * port answered by an API fixture rather than by any Next server, so
 * assertMayBind refuses a static export OR a dev server on it. The failure it
 * forecloses is the mirror image of P4-8's — there, a static export answered a
 * dev port; here, a dev server answering the stub's port would make the P0-61
 * proof pass against itself.
 *
 * 'write-guard' (P0-156) is the fourth: a read-only proxy that forwards GET and
 * HEAD to the real backend and refuses every other method. Every Playwright
 * config that starts `next dev` points RIGRUN_SERVER_URL at one, so a spec
 * cannot write into the developer's own server no matter what it clicks. It is
 * declared here for the same reason the stub is — a second server quietly
 * answering this port would make every guarded run unguarded and say nothing.
 *
 * @type {Record<string, {port: number, kind: 'next-dev'|'static'|'backend-stub'|'write-guard', why: string}>}
 */
const RAW = JSON.parse(fs.readFileSync(path.join(HERE, 'ports.json'), 'utf8'));

export const PORTS = Object.fromEntries(
  Object.entries(RAW).filter(([k]) => !k.startsWith('$')),
);

/** Duplicate port declarations, as readable strings. Empty when the file is sound. */
export function duplicatePorts() {
  const byPort = new Map();
  for (const [name, e] of Object.entries(PORTS)) {
    if (!byPort.has(e.port)) byPort.set(e.port, []);
    byPort.get(e.port).push(name);
  }
  return [...byPort]
    .filter(([, names]) => names.length > 1)
    .map(([port, names]) => `${port} is declared by ${names.join(' and ')}`);
}

/**
 * What a caught value has to say for itself.
 *
 * `catch` binds `unknown`, so `err?.message` does not typecheck once this file
 * opts into checking — and the reason it does not is real: a thrown string or
 * a rejected non-Error would have printed `undefined` here, in the one line
 * whose entire job is explaining why a port probe failed.
 *
 * @param {unknown} e
 * @returns {string}
 */
const reason = (e) => (e instanceof Error ? e.message : String(e));

/**
 * The declaration that owns `port`, or null.
 * @param {number|string} port
 */
export function owner(port) {
  for (const [name, e] of Object.entries(PORTS)) {
    if (e.port === Number(port)) return { name, ...e };
  }
  return null;
}

/**
 * Exit rather than bind a port declared for a different kind of server.
 *
 * Called by serve-static.mjs. An UNDECLARED port is allowed — someone
 * experimenting on 4000 is not the failure mode; answering a dev server's port
 * with a stale export is.
 */
/**
 * @param {number} port
 * @param {'next-dev' | 'static' | 'write-guard'} kind
 * @param {(code: number) => unknown} [exit] injectable so the test can observe
 *   the refusal instead of taking the process down with it
 * @returns {unknown}
 */
export function assertMayBind(port, kind, exit = (code) => process.exit(code)) {
  const dupes = duplicatePorts();
  if (dupes.length > 0) {
    console.error(`[ports] tools/qa/ports.json declares one port twice: ${dupes.join('; ')}`);
    return exit(1);
  }
  const o = owner(port);
  if (o && o.kind !== kind) {
    console.error(
      `[ports] refusing to start a "${kind}" server on ${port}: that port is declared for ` +
        `"${o.name}" (${o.kind}) — ${o.why}.\n` +
        '[ports] Playwright reuses whatever answers a webServer port, so this would have been ' +
        'silently tested instead of the real one (FINISH.md P4-8). Pick an undeclared port.',
    );
    return exit(1);
  }
  return true;
}

/**
 * The header tools/qa/serve-static.mjs stamps on every response.
 *
 * A server that says what it is turns an invisible substitution into a
 * one-line failure. Cheap, and the only part of `identify` below that is
 * certain rather than inferred.
 */
export const STATIC_SERVER_HEADER = 'x-rigrun-qa-static';

/**
 * The header tools/qa/write-guard.mjs stamps on every response it produces,
 * forwarded ones included.
 *
 * Same trick as STATIC_SERVER_HEADER above and the same reason: a server that
 * says what it is turns an invisible substitution into a one-line failure. This
 * one has to survive a proxy hop, because what is being asked is not "what is
 * on this port" but "what is BEHIND the thing on this port".
 */
export const WRITE_GUARD_HEADER = 'x-rigrun-write-guard';

/**
 * The path the guard answers itself, without forwarding.
 *
 * It must be answerable with the upstream DOWN — which is the normal state in
 * CI — or "the backend is not running" and "nothing is guarding this run" would
 * produce the same evidence, and the second one is the dangerous one.
 */
export const WRITE_GUARD_PROBE_PATH = '/api/v1/__write_guard__';

/**
 * Ask a running `next dev` server whether its backend rewrites land on a guard.
 *
 * FINISH.md P0-156. This is the runtime half of the write guard, and it exists
 * because of `reuseExistingServer`: Playwright treats anything answering the
 * port as the server it asked for, so a dev server left running from an earlier
 * session — started before this mechanism existed, or by `npm run dev`, and
 * therefore pointed at :8787 — is reused without a word. Its rewrites reach the
 * developer's real backend, and the whole guard is bypassed by a process that
 * was already running.
 *
 * So the question is asked THROUGH the dev server's own rewrites rather than of
 * the guard directly: only a dev server whose RIGRUN_SERVER_URL is a guard can
 * return the header. An unguarded one forwards the probe to the real backend,
 * which 404s it without the header — a read, on a path no handler serves.
 *
 * Returns `{ guarded, how }` rather than a bare boolean so the caller can print
 * the evidence. `guarded: false` is returned for every non-answer too: this is a
 * safety probe, and "I could not tell" has to be treated as "no".
 *
 * @param {number} port a `next dev` port
 * @param {(url: string, init?: object) => Promise<{ status: number,
 *   headers: { get(name: string): string | null }, text(): Promise<string> }>} [fetchImpl]
 * @returns {Promise<{ guarded: boolean, how: string }>}
 */
export async function guardsWrites(port, fetchImpl = fetch) {
  const url = `http://localhost:${port}${WRITE_GUARD_PROBE_PATH}`;
  let res;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    return { guarded: false, how: `the probe could not be answered: ${reason(err)}` };
  }
  await res.text().catch(() => {});
  const stamp = res.headers.get(WRITE_GUARD_HEADER);
  if (stamp) {
    return { guarded: true, how: `${WRITE_GUARD_HEADER}: ${stamp} came back through the rewrite` };
  }
  return {
    guarded: false,
    how: `HTTP ${res.status} with no ${WRITE_GUARD_HEADER} header — this server's rewrites do not pass through a guard`,
  };
}

/**
 * Ask whatever is on `port` what it is.
 *
 * Returns 'static' | 'next-dev' | 'other' | 'nothing', and `how` — the evidence
 * — so a caller can print WHY it decided rather than just what it decided.
 *
 * On the confidence of each answer, stated plainly because P4-9 is the ledger
 * item about assertions whose meaning drifts:
 *
 *   'static'   CERTAIN. Our own server stamps STATIC_SERVER_HEADER. Nothing
 *              else does.
 *   'next-dev' INFERRED. `next dev` compiles and serves the unhashed entry
 *              chunk /_next/static/chunks/main-app.js; a production export
 *              only ever contains hashed filenames, so a static host 404s that
 *              path. Next does not promise the filename. If Next changes it,
 *              this returns 'other' and warm-dev.mjs says the probe may be out
 *              of date — it does not say the server is wrong. That distinction
 *              is the whole point: an instrument that breaks must not be able
 *              to produce a confident sentence about the subject.
 */
/**
 * @param {number} port
 * @param {(url: string, init?: object) => Promise<{ ok: boolean, status: number,
 *   headers: { get(name: string): string | null }, text(): Promise<string> }>} [fetchImpl]
 * @returns {Promise<{ what: 'static' | 'next-dev' | 'other' | 'nothing', how: string }>}
 */
export async function identify(port, fetchImpl = fetch) {
  const base = `http://localhost:${port}`;
  let root;
  try {
    root = await fetchImpl(`${base}/`, { signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    return { what: 'nothing', how: `no answer on ${port}: ${reason(err)}` };
  }
  await root.text().catch(() => {});
  if (root.headers.get(STATIC_SERVER_HEADER)) {
    return { what: 'static', how: `${STATIC_SERVER_HEADER} header — this is tools/qa/serve-static.mjs` };
  }
  try {
    const probe = await fetchImpl(`${base}/_next/static/chunks/main-app.js`, {
      signal: AbortSignal.timeout(30_000),
    });
    await probe.text().catch(() => {});
    if (probe.ok) {
      return { what: 'next-dev', how: 'serves the unhashed dev entry chunk main-app.js' };
    }
    return { what: 'other', how: `main-app.js came back HTTP ${probe.status}` };
  } catch (err) {
    return { what: 'other', how: `main-app.js probe failed: ${reason(err)}` };
  }
}
