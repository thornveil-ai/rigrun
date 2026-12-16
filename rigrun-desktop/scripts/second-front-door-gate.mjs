// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SECOND FRONT DOOR GATE — one capability, built twice.
 *
 * ===========================================================================
 * WHY THIS EXISTS (FINISH.md: P0-1010..P0-1013, P3-1210..P3-1211, wave 56)
 * ===========================================================================
 * For fifty waves this repository has believed its dominant defect is "a fully
 * built feature whose halves were never joined." Two independent reviews in
 * wave 56 corrected it:
 *
 *     It is ONE CAPABILITY BUILT TWICE.
 *
 * Code Mode renders a SECOND composer beside the main one and the wrong one
 * holds focus. Pagination has two parameter names and delete-all silently
 * touches fifty conversations. There are two error envelopes and four client
 * decoders. `UpdateConversationRequest` is declared by hand AND generated from
 * the OpenAPI schema, and the generated one -- the nominal source of truth --
 * is the one nothing imports. `tray.ts` sends `updates:check-from-tray`; the
 * preload listens for `updates:check-from-menu`. Two controls, one label, one
 * works.
 *
 * ===========================================================================
 * WHY EIGHTEEN GATES MISS IT
 * ===========================================================================
 * Every existing gate checks that a thing EXISTS. None checks that it exists
 * ONCE. `wiring-gate` finds a consumer. `orphan-check` finds reachability. The
 * contract tests find that a route is registered. A SECOND implementation
 * satisfies all of them -- and satisfies them BETTER, because there are now two
 * of everything they look for. Duplication is invisible to an existence check
 * by construction; it has to be looked for directly.
 *
 * ===========================================================================
 * WHAT THIS GATE DELIBERATELY DOES NOT COVER -- READ THIS BEFORE TRUSTING IT
 * ===========================================================================
 * Stated first, above the rules, because the coverage statement is worth more
 * than the coverage.
 *
 *   * IT DOES NOT SEE DUPLICATED BEHAVIOUR, ONLY DUPLICATED NAMES AND EDGES.
 *     Two React components that render the same semantic control under
 *     different names -- the Code Mode composer, the headline instance of the
 *     whole finding -- are INVISIBLE here. So are two HTTP handlers that differ
 *     only by URL prefix, two error envelopes, and four response decoders. This
 *     gate would have passed the day every one of those was written.
 *
 *     This limit was MEASURED, not assumed. The obvious rule -- "two components
 *     rendering a text input and a submit affordance" -- matches 12 files under
 *     apps/desktop/src, of which exactly 2 are the defect: 17% precision, on the
 *     single most important instance in the entire finding. Every candidate
 *     narrowing (same parent route, similar element counts, shared handler
 *     names) needs a judgement about what "the same control" MEANS, and that
 *     judgement is the finding itself. It is not automated here, and saying so
 *     is more useful than a rule that cries eleven times.
 *
 *   * IT NOW READS THE GO SERVER, AND THE CLAIM THAT IT COULD NOT WAS WRONG.
 *     This bullet used to say `/v1/conversations/{id}` and
 *     `/api/v1/conversations/{id}` are "registered through a router table, not
 *     a literal HandleFunc, so route-prefix duplication is not mechanically
 *     visible". They are literals, two lines apart in `server.go`, and 365 of
 *     them extract with one regex. The blind spot was an unmeasured assumption
 *     — the gate's own defect class, in the gate. Rule 5 covers it now, and
 *     what it still cannot see is named in the report: it finds that two
 *     handlers serve one URL shape, never whether they DISAGREE.
 *
 *   * RULE 1 RESOLVES `.send(IDENT)` THROUGH A ONE-FILE CONST TABLE ONLY.
 *     A channel name built by concatenation, imported from another module and
 *     re-exported, or selected at runtime is reported as UNRESOLVED and printed
 *     -- it is not silently treated as fine. The unresolved count prints on
 *     every run, PASS or FAIL.
 *
 *   * RULE 4 IS NAME EQUALITY, NOT SHAPE EQUALITY. Two interfaces sharing a
 *     name may legitimately differ; two sharing a SHAPE under different names
 *     are the same defect and are not detected at all.
 *
 *   * THE WHOLE GATE IS TYPESCRIPT-AND-ELECTRON ONLY. Nothing in Go, Dart,
 *     Python, YAML or CSS is examined.
 *
 * ===========================================================================
 * A RULE THAT WAS MEASURED AND REJECTED -- kept because the measurement is the
 * argument, and the next person will otherwise propose it again
 * ===========================================================================
 * The obvious rule is "a string literal equal to the value of an exported
 * constant, in a module that could import it." `CONVERSATION_CURSOR_PARAM` is
 * declared at conversationStore.ts:179 and `export-utils.ts` writes a query
 * parameter by hand directly below a comment warning against exactly that, so
 * the rule looked both mechanical and confirmed.
 *
 * It was implemented and run over all 1,523 source files. It produced 521 hits
 * across 44 constants -- `DEFAULT_CHAT_FONT` alone accounted for 374 -- which
 * is the volume at which a gate is switched off within a week.
 *
 * Worse, and this is the reason it is rejected rather than merely tuned: IT
 * DOES NOT CATCH ITS OWN HEADLINE CASE. `CONVERSATION_CURSOR_PARAM` has the
 * value `'after'`. The hand-written re-spelling in export-utils.ts writes
 * `cursor=`. The literal and the constant DISAGREE -- that disagreement IS the
 * bug -- so a rule keyed on value equality reports, for that constant, six
 * hits that are all build artefacts and one test, and zero of the live defect.
 * An instrument blind to the case it was built for is the seventh on this
 * repository's record. It is not shipped. The duplication it was meant to find
 * is filed as P0-1010 and fixed by a human, not by this gate.
 *
 * ===========================================================================
 * THE RULES
 * ===========================================================================
 * Rule 1  Every channel the main process SENDS is listened for by the preload.
 *         This is the fourth edge of the IPC square. P0-204's gate already
 *         computes BOTH of the sets this rule compares -- `sent` and `listened`
 *         -- and checks `listened \ sent`, `handled \ invoked` and
 *         `invoked \ handled`. Three of four. It never checks `sent \
 *         listened`, and that is precisely the direction a second front door
 *         fails in: when a control is built twice, the second copy sends a
 *         channel nobody hears. `updates:check-from-tray` has been live and
 *         green under eighteen gates since it was written.
 *
 * Rule 2  No module specifier resolves under BOTH `@/` roots. tsconfig maps
 *         `@/*` to `["./src/*", "./apps/desktop/src/*"]`, first match wins, so
 *         a file added under the 21-module `src/` tree silently shadows the
 *         232-module one. `source-roots.test.ts` documents this hazard at
 *         length and then asserts only the PRECONDITION -- that the paths array
 *         is in that order -- never that a shadow is absent. Currently zero.
 *         This rule is free and green; it exists so it cannot come back.
 *
 * Rule 3  No hand-written exported type carries the name of a generated
 *         OpenAPI schema. The generated file is the nominal source of truth;
 *         a hand-written type of the same name is a second declaration of one
 *         contract, and which one a module gets depends on which it imported.
 *
 * Rule 4  No exported type/interface/enum/class name is declared in two
 *         different non-test modules.
 *
 * Rule 5  No `/v1/X` route and `/api/v1/X` route resolve to DIFFERENT Go
 *         handlers. Two prefixes are not the defect — `s.routeHandler`
 *         deliberately aliases one handler under both so a middleware cannot
 *         be applied to one and not the other, and 118 pairs are exactly that.
 *         The defect is the 12 pairs that run different code, because which
 *         implementation a caller reaches is then decided by a prefix nothing
 *         documents, and the generated client type necessarily describes only
 *         one of the two. This is the mechanical form of P3-1212, and it is
 *         the ROOT CAUSE of most of rule 3: a hand-written twin exists because
 *         for the door the desktop actually knocks on there is no generated
 *         type to import.
 *
 * Rules 3, 4 and 5 have live instances that this lane is forbidden to fix -- the
 * deliverable is the instrument and the census, not twelve point fixes. They
 * are therefore RATCHETED BY NAME against the KNOWN list below: a name not on
 * the list fails, and a name ON the list that no longer reproduces ALSO fails,
 * so the list can only shrink. A count ratchet would let one be fixed and
 * another added; a named ratchet will not.
 *
 * ===========================================================================
 * EXIT CODES
 * ===========================================================================
 *   0  every rule checked and passed
 *   1  a rule failed
 *   2  COULD NOT CHECK -- a scan found too little to be meaningful, or an
 *      input it depends on is missing. Never conflated with 0.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SELF_TEST = process.argv.includes('--self-test');

/* -------------------------------------------------------------------------
 * KNOWN -- the wave 56 census. Each entry is a filed ledger item. Removing a
 * fixed entry is mandatory; the gate fails on a stale one.
 * ---------------------------------------------------------------------- */
const KNOWN = {
  // Rule 1. P0-1011 -- FIXED, so the list is EMPTY, which is the one state a
  // ratchet is allowed to reach and never leave. `tray.ts:59` sent
  // `updates:check-from-tray` and the preload listened only for
  // `updates:check-from-menu`: two controls, one label, one working. The
  // preload's `menu.onCheckForUpdates` now subscribes to both, as literals, so
  // this scan and the three others that read channel names can still see it.
  // Gated by `electron/main/__tests__/p0-1011-every-channel-main-sends-is-heard.test.ts`,
  // which asserts the fourth edge of the IPC square that
  // `p0-204-no-orphaned-ipc-channels` leaves out.
  sentNeverListened: [],

  // Rule 3. P0-1012 -- hand-written types carrying a generated schema's name.
  generatedShadow: [
    'ChatBackendHealth',
    'ChatMessage',
    'Conversation',
    'CreateConversationRequest',
    'DeadModel',
    'Message',
    'MessageContent',
    'ModelInfo',
    'ProbeResult',
    'ProbedModel',
    'RollingAliasHealth',
    'SandboxHealth',
    'Skill',
    'UpdateConversationRequest',
  ],

  // Rule 5. P3-1212 -- one URL shape, two Go implementations, chosen by a
  // prefix nothing documents. Measured, not assumed: 174 `/v1/` patterns have
  // an `/api/v1` twin in 130 cases, and 118 of those twins are the SAME
  // handler (the s.routeHandler alias) and are not listed here. These 12 are
  // the ones where the two prefixes run different code.
  //
  // WAVE 58 CLOSED FOUR OF THE ORIGINAL SIXTEEN, and what it found while doing
  // it is worth more than the count.
  //
  //   * THE SIX APIKEY ROWS WERE A SECURITY DEFECT, NOT A DUPLICATION ONE, and
  //     they are gone (P0-1380). `handleListApiKeys` / `handleListAPIKeys`,
  //     `handleCreateApiKey` / `handleCreateAPIKey`, `handleRevokeApiKey` /
  //     `handleRevokeAPIKey` -- six functions differing by the casing of three
  //     letters -- did not agree about who may ask. The `/v1` list had no
  //     claims check of its own and answered **200 with `[]`** to an anonymous
  //     caller, which is indistinguishable from "you have no keys"; the `/v1`
  //     revoke answered **204** with no store configured, a revocation that
  //     never happened reported as success; and the `/v1` create read
  //     `expires_in` SECONDS, so a body carrying the documented `expires_at`
  //     minted a key that NEVER EXPIRES. Both prefixes now run the /api/v1
  //     handlers, and openapi.yaml documents both spellings.
  //
  //     A claim that these leaked `key_hash` was checked and does NOT
  //     reproduce: both families project through an allow-list view.
  //
  //   * `POST /v1/memory/search` was never a fork at all. `handleMemorySearchV1`
  //     was a three-line function whose whole body was
  //     `s.handleMemorySearch(w, r)`. A delegating wrapper is a second NAME for
  //     one handler, and this scan cannot tell that apart from a second
  //     IMPLEMENTATION. Both prefixes are now registered against the handler
  //     directly, so the aliasing is visible at the router where it belongs.
  //
  // THE REMAINING TWELVE WERE EACH GIVEN A VERDICT IN THE SOURCE, at the
  // registration site, because "which of these two is the real one" is the
  // question this list cannot answer and the next reader will ask first:
  //
  //   * The five conversation CRUD pairs are DELIBERATE and have a consumer on
  //     each side -- the Dart `packages/rigrun_api_client` calls /v1, the
  //     desktop calls /api/v1, and `TestP0298WhichClientCallsWhichSpelling`
  //     already fails if either crosses over. Their real defect is two wire
  //     ENVELOPES for one resource, not two doors.
  //   * The five template pairs are not two spellings but two STORES --
  //     chat.TemplateStore against storage.TemplateStore, on two directories a
  //     wiring test keeps apart, with no field in common beyond `id`.
  //     Collapsing them is a data decision.
  //   * The fork pair has NO caller on either side, and the two handlers do not
  //     mean the same thing. Nothing settles which wins.
  //   * The export pair: the desktop reaches /api/v1, and the /v1 half has no
  //     caller -- but it is the half the audit-chain and classification-gate
  //     tests drive, so deleting it deletes that coverage.
  //
  // THE BRIEF'S OWN EVIDENCE RULE NEEDED CORRECTING, and this is the reusable
  // part: "apiFetch's base is /api/v1, that is the evidence" is TRUE ONLY FOR
  // CALLS THAT DO NOT OVERRIDE IT. `getFileApiBase()` (api.ts) returns
  // `${backend}/v1`, and templateStore.ts passes it on every call -- so for
  // templates the live handler is the /v1 one, the exact opposite of what the
  // default base predicts. Read the call site, not the default.
  forkedRoute: [
    'DELETE /v1/conversations/{id}',
    'DELETE /v1/templates/{id}',
    'GET /v1/conversations',
    'GET /v1/conversations/{id}',
    'GET /v1/conversations/{id}/export',
    'GET /v1/templates',
    'GET /v1/templates/{id}',
    'PATCH /v1/conversations/{id}',
    'POST /v1/conversations',
    'POST /v1/conversations/{id}/fork',
    'POST /v1/templates',
    'PUT /v1/templates/{id}',
  ],

  // Rule 4. P3-1210 -- one exported name, two modules.
  //
  // 7 -> 4 at wave 70. `BackendReadiness` and `BackendReadinessState` were
  // unified by [[P0-2007]] -- electron/preload/api.ts is the single
  // declaration and both electron/main/backend-readiness.ts and
  // src/lib/backend-readiness.ts re-export it -- and this list was never
  // shrunk, so THIS GATE WAS EXITING 1 on two entries that no longer
  // reproduce. The ratchet did its job in the direction nobody checks: it
  // reported a fix as a failure, and the failure was the filing, not the tree.
  //
  // `UnlockFailureReason` went the same way in the same session and is the
  // reason the row's "read the declarations against each other" step is worth
  // taking rather than sweeping: the two copies DISAGREED. The renderer's had
  // seven members, the main process's six, and the odd one -- 'service-
  // unavailable' -- is produced only by the renderer's own direct-HTTP path.
  // A name-match unifier would have picked one of the two and been wrong
  // either way; reading them produced one declaration plus a sentence saying
  // which producer can emit which member.
  //
  // The remaining four are the honest residue and the row's own next step
  // still applies to them: rule 4 compares NAMES, so it can say a name is
  // declared twice and cannot say whether the declarations agree. Unifying on
  // a name match alone is [[P0-1012]]'s refuted move.
  duplicateTypeName: [
    'ClassificationLevel',
    'ConversationMeta',
    'Message',
    'ProbedModel',
  ],
};

/* ------------------------------------------------------------------ utils */

/**
 * Strip comments WITHOUT moving any line.
 *
 * Every character removed is replaced by a space and every newline is kept, so
 * a line number computed on the stripped text is the line number in the file.
 * The first draft of this gate collapsed comments to a single space and
 * reported `UpdateConversationRequest` at types.ts:392 when it is at 512.
 *
 * Comment stripping is not optional: the seven `packages/auth` "orphaned
 * invokes" the prototype reported were every one of them inside a commented-out
 * example block.
 */
const stripComments = (src) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (m, p) => p + m.slice(p.length).replace(/[^\n]/g, ' '));

const lineOf = (src, index) => src.slice(0, index).split('\n').length;
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'dist-electron', 'out', 'out-demo', 'out-qa',
  'storybook-static', 'release', 'coverage', '.git', 'playwright-report',
  'test-results',
]);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name) || e.name.startsWith('.next')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts|cts)$/.test(e.name)) out.push(p);
  }
  return out;
}

const isTest = (p) => /__tests__|[.](test|spec)[.]|[\\/]e2e[\\/]|[\\/]__mocks__[\\/]/.test(p);

/** Read a set of files into a world: [{ file, raw, code }]. */
const readWorld = (files) =>
  files.map((f) => {
    const raw = fs.readFileSync(f, 'utf8');
    return { file: f, raw, code: stripComments(raw) };
  });

/* --------------------------------------------------------------- the scans
 * Each scan takes a world so the adversarial fixture exercises THIS code and
 * not a re-implementation of it.
 */

/** Rule 1. Channels sent by main, channels listened for by preload. */
export function scanIpcEdges(mainWorld, preloadWorld) {
  // `const NAME = 'literal'` within the main tree, so `.send(NAME)` resolves.
  // READINESS_CHANNEL is exactly this shape and a literal-only scan would
  // report the preload's live readiness subscription as an orphan.
  const consts = new Map();
  const CONST = /(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*['"]([^'"]+)['"]/g;
  for (const { code } of mainWorld) {
    CONST.lastIndex = 0;
    let m;
    while ((m = CONST.exec(code))) consts.set(m[1], m[2]);
  }

  const sent = new Map();
  const unresolved = [];
  const SEND = /\.send\(\s*(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))/g;
  for (const { file, code } of mainWorld) {
    SEND.lastIndex = 0;
    let m;
    while ((m = SEND.exec(code))) {
      const site = `${rel(file)}:${lineOf(code, m.index)}`;
      if (m[1]) {
        if (!sent.has(m[1])) sent.set(m[1], []);
        sent.get(m[1]).push(site);
      } else if (consts.has(m[2])) {
        const ch = consts.get(m[2]);
        if (!sent.has(ch)) sent.set(ch, []);
        sent.get(ch).push(site);
      } else {
        unresolved.push(`${site}  .send(${m[2]})`);
      }
    }
  }

  const listened = new Set();
  const LISTEN = /ipcRenderer\s*\.(?:on|once)\(\s*['"]([^'"]+)['"]/g;
  for (const { code } of preloadWorld) {
    LISTEN.lastIndex = 0;
    let m;
    while ((m = LISTEN.exec(code))) listened.add(m[1]);
  }
  return { sent, listened, unresolved, constCount: consts.size };
}

/** Rule 2. Specifiers resolving under both `@/` roots. */
export function scanAliasShadow(rootA, rootB) {
  const mods = (base) =>
    walk(base)
      .filter((f) => !isTest(f))
      .map((f) => path.relative(base, f).split(path.sep).join('/').replace(/\.(ts|tsx|mts|cts)$/, ''));
  const a = mods(rootA);
  const b = new Set(mods(rootB));
  return { a: a.length, b: b.size, shadowed: a.filter((m) => b.has(m)).sort() };
}

/**
 * Generated OpenAPI schema names.
 *
 * Indentation is DERIVED, never assumed. The first draft hard-coded an
 * eight-space indent, which matched the real api-types.ts and missed the
 * fixture entirely -- a gate tuned to one file's whitespace passes vacuously
 * the first time the generator reformats.
 *
 * The block ends at the first line indented no deeper than `schemas:` itself,
 * which is how `responses:` and `parameters:` are excluded without naming them.
 */
export function scanGeneratedSchemas(src) {
  const open = /^([ \t]*)schemas\??:\s*\{/m.exec(src);
  if (!open) return null;
  const outer = open[1].length;
  const rest = src.slice(open.index + open[0].length);
  const lines = rest.split('\n');
  const body = [];
  for (const line of lines) {
    if (!line.trim()) { body.push(line); continue; }
    const indent = line.length - line.trimStart().length;
    if (indent <= outer) break;
    body.push(line);
  }
  const KEY = /^([ \t]*)([A-Z][A-Za-z0-9_]*)\??:\s*\{/;
  const hits = body.map((l) => KEY.exec(l)).filter(Boolean);
  if (!hits.length) return new Set();
  const top = Math.min(...hits.map((m) => m[1].length));
  return new Set(hits.filter((m) => m[1].length === top).map((m) => m[2]));
}

/**
 * Rule 5. Route patterns registered by the Go server, and which of them exist
 * twice under the two prefixes with DIFFERENT handlers.
 *
 * THE HEADER OF THIS FILE USED TO SAY THIS COULD NOT BE DONE, and the reason
 * it gave was wrong. It said `/v1/conversations/{id}` and
 * `/api/v1/conversations/{id}` are "registered through a router table, not a
 * literal `HandleFunc`, so route-prefix duplication is not mechanically
 * visible". They ARE literals -- `s.route("PATCH /v1/conversations/{id}", ...)`
 * and `s.router.HandleFunc("PATCH /api/v1/conversations/{id}", ...)`, two lines
 * apart in one file -- and 365 of them extract with one regex. The blind spot
 * was an assumption nobody had measured, which is the class this gate exists
 * to find, arriving in the gate itself.
 *
 * TWO PREFIXES IS NOT THE DEFECT. `s.routeHandler` deliberately registers the
 * same handler under both spellings so a middleware cannot be applied to one
 * and not the other, and 118 pairs are that -- one implementation, two names,
 * harmless. The defect is the 12 pairs where the two spellings resolve to
 * DIFFERENT functions: one URL shape, two implementations, and which one a
 * caller reaches is decided by a prefix nothing documents.
 *
 * WHY THE CLIENT CANNOT BE TYPED OUT OF IT. openapi.yaml documents 46 paths;
 * 41 are `/v1/...` and exactly one is `/api/v1/...`. `apiFetch`'s default base
 * is `/api/v1`. So for a forked pair the generated type describes the OTHER
 * implementation of the same URL, which is why every one of rule 3's
 * hand-written shadows exists and why deleting them in favour of the generated
 * twin would be an actively wrong change that typechecks.
 */
export function scanGoRoutes(goRoot) {
  const files = [];
  const walkGo = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === 'testdata' || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walkGo(p);
      else if (e.name.endsWith('.go') && !e.name.endsWith('_test.go')) files.push(p);
    }
  };
  walkGo(path.join(goRoot, 'internal'));

  // "METHOD /path" -> Set of handler expressions
  const reg = new Map();
  const add = (key, handler, site) => {
    if (!reg.has(key)) reg.set(key, { handlers: new Set(), sites: [] });
    reg.get(key).handlers.add(handler.trim());
    reg.get(key).sites.push(site);
  };

  // `s.route(...)` / `s.routeHandler(...)` register the pattern AND, when it
  // starts `/v1/`, the same handler under `/api/v1/`. That aliasing is the
  // thing that makes two prefixes normally benign, so it has to be modelled
  // here or every aliased pair reports as a fork.
  const ALIASED = /\b(?:s\.route|s\.routeHandler)\(\s*"([A-Z]+ \/[^"]+)"\s*,\s*([\s\S]*?)\)\s*$/gm;
  const DIRECT = /\b(?:s\.router|mux)\.(?:HandleFunc|Handle)\(\s*"([A-Z]+ \/[^"]+)"\s*,\s*([\s\S]*?)\)\s*$/gm;

  for (const f of files) {
    const code = stripComments(fs.readFileSync(f, 'utf8'));
    const where = path.relative(goRoot, f).split(path.sep).join('/');
    for (const re of [ALIASED, DIRECT]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(code))) {
        const site = `${where}:${lineOf(code, m.index)}`;
        add(m[1], m[2], site);
        if (re === ALIASED && m[1].includes(' /v1/')) {
          add(m[1].replace(' /v1/', ' /api/v1/'), m[2], site);
        }
      }
    }
  }

  const v1 = [...reg.keys()].filter((k) => /^[A-Z]+ \/v1\//.test(k));
  const aliased = [];
  const forked = [];
  for (const k of v1.sort()) {
    const twin = k.replace(' /v1/', ' /api/v1/');
    const other = reg.get(twin);
    if (!other) continue;
    const mine = reg.get(k);
    const shared = [...mine.handlers].some((h) => other.handlers.has(h));
    if (shared) aliased.push(k);
    else forked.push({ key: k, a: [...mine.handlers], b: [...other.handlers], sa: mine.sites, sb: other.sites });
  }
  return { patterns: reg.size, v1: v1.length, aliased, forked, files: files.length, keys: new Set(reg.keys()) };
}

/** Rules 3 and 4. Exported type declarations across a world. */
export function scanExportedTypes(world) {
  const DECL = /export\s+(?:declare\s+)?(interface|type|enum|class)\s+([A-Za-z_$][\w$]*)/g;
  const byName = new Map();
  for (const { file, code } of world) {
    DECL.lastIndex = 0;
    let m;
    while ((m = DECL.exec(code))) {
      if (!byName.has(m[2])) byName.set(m[2], []);
      byName.get(m[2]).push({ kind: m[1], site: `${rel(file)}:${lineOf(code, m.index)}` });
    }
  }
  return byName;
}

/* ------------------------------------------------------------ self test
 * An adversarial fixture. Every planted case is one the gate got wrong at some
 * point while it was being written.
 */
function selfTest() {
  const mk = (raw) => ({ file: path.join(ROOT, 'FIXTURE.ts'), raw, code: stripComments(raw) });
  const fails = [];
  const check = (name, cond, detail) => { if (!cond) fails.push(`${name}: ${detail}`); };

  // -- 1. A commented-out send must NOT be reported. Seven false positives in
  //    the prototype were commented-out example code in packages/auth.
  {
    const main = [mk(`// mainWindow.webContents.send('ghost:channel');\n/* w.send('block:ghost'); */\nw.send('real:channel');`)];
    const { sent } = scanIpcEdges(main, []);
    check('commented send', !sent.has('ghost:channel'), 'a line-commented send was counted');
    check('block-commented send', !sent.has('block:ghost'), 'a block-commented send was counted');
    check('real send', sent.has('real:channel'), 'a live send was missed');
  }

  // -- 2. Line numbers must survive comment stripping. The first draft reported
  //    UpdateConversationRequest 120 lines early.
  {
    const raw = `/* a\nb\nc\nd */\nexport interface Late {}`;
    const world = [mk(raw)];
    const t = scanExportedTypes(world);
    check('line preserved', t.get('Late')[0].site.endsWith(':5'), `got ${t.get('Late')[0].site}, want :5`);
  }

  // -- 3. A URL containing `//` must not swallow the rest of the line.
  {
    const raw = `const u = 'https://example.test/x';\nexport interface AfterUrl {}`;
    const t = scanExportedTypes([mk(raw)]);
    check('url not treated as comment', t.has('AfterUrl'), 'a declaration after an http:// literal was lost');
  }

  // -- 4. A const-named send must resolve, or READINESS_CHANNEL reports as an
  //    orphan and the gate is noise on day one.
  {
    const main = [mk(`export const READINESS_CHANNEL = 'backend:readiness-changed';\nwin.webContents.send(READINESS_CHANNEL, x);`)];
    const pre = [mk(`ipcRenderer.on('backend:readiness-changed', h);`)];
    const { sent, listened, unresolved } = scanIpcEdges(main, pre);
    check('const send resolved', sent.has('backend:readiness-changed'), 'an identifier send did not resolve');
    check('const send not unresolved', unresolved.length === 0, `unresolved: ${unresolved.join(', ')}`);
    check('listener seen', listened.has('backend:readiness-changed'), 'a preload listener was missed');
  }

  // -- 5. An UNRESOLVABLE send must be reported, not silently passed. This is
  //    the blind spot the header claims; the claim is tested.
  {
    const main = [mk(`w.send(channelFromSomewhereElse, x);`)];
    const { unresolved } = scanIpcEdges(main, []);
    check('unresolved reported', unresolved.length === 1, 'an unresolvable send was silently dropped');
  }

  // -- 6. THE HEADLINE CASE, planted. If this stops firing the gate is blind to
  //    the defect it was built for -- the failure mode of seven prior
  //    instruments in this repository.
  {
    const main = [mk(`mainWindow.webContents.send('updates:check-from-tray');`)];
    const pre = [mk(`ipcRenderer.on('updates:check-from-menu', handler);`)];
    const { sent, listened } = scanIpcEdges(main, pre);
    const orphans = [...sent.keys()].filter((c) => !listened.has(c));
    check('headline case', orphans.length === 1 && orphans[0] === 'updates:check-from-tray',
      `planted tray/menu synonym pair not detected, got [${orphans}]`);
  }

  // -- 7. The NEAR MISS: both halves spelled the same must be silent. A rule
  //    that fires here fires on every healthy channel in the app.
  {
    const main = [mk(`w.send('updates:check-from-menu');`)];
    const pre = [mk(`ipcRenderer.on('updates:check-from-menu', h);`)];
    const { sent, listened } = scanIpcEdges(main, pre);
    check('matched pair silent', [...sent.keys()].every((c) => listened.has(c)), 'a correctly wired channel was flagged');
  }

  // -- 8. Generated schema extraction must find a nested schema key and must
  //    NOT pick up the response/parameter blocks below it.
  {
    const gen = [
      '    components: {',
      '        schemas: {',
      '            UpdateConversationRequest: {',
      '                title?: string;',
      '            };',
      '            Conversation: {',
      '                id: string;',
      '            };',
      '        };',
      '        responses: {',
      '            NotFoundSchema: {',
      '                x: 1;',
      '            };',
      '        };',
    ].join('\n');
    const s = scanGeneratedSchemas(gen);
    check('schema keys', s && s.has('UpdateConversationRequest') && s.has('Conversation'), 'schema names missed');
    check('responses excluded', s && !s.has('NotFoundSchema'), 'a responses-block key was read as a schema');
  }

  // -- 9. Two declarations of one name in ONE file are not a second front door;
  //    only two MODULES are. (Overload-ish/dual declaration in place.)
  {
    const t = scanExportedTypes([mk(`export interface Dual {}\nexport type Dual2 = 1;`)]);
    check('single-file names', t.get('Dual').length === 1, 'miscounted single-file declarations');
  }

  // -- 10. RULE 5's TWO HALVES, planted against a temporary Go tree.
  //    The near miss is the one that matters: an s.routeHandler alias puts the
  //    SAME handler under both prefixes, and a rule that fires on that fires
  //    on 113 healthy routes and is switched off the same day.
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfd-gate-'));
    const pkg = path.join(tmp, 'internal', 'server');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'routes.go'), [
      'package server',
      'func (s *Server) setupRoutes() {',
      '\t// An ALIAS: one handler, both spellings. Must NOT be reported.',
      '\ts.route("GET /v1/aliased/thing", s.handleThing)',
      '\t// A FORK: two handlers, one URL shape. Must be reported.',
      '\ts.router.HandleFunc("PATCH /v1/forked/thing", s.handleLegacyThing)',
      '\ts.router.HandleFunc("PATCH /api/v1/forked/thing", s.handleChatThing)',
      '\t// A commented-out registration must not count at all.',
      '\t// s.router.HandleFunc("GET /v1/ghost", s.handleGhost)',
      '\t// s.router.HandleFunc("GET /api/v1/ghost", s.handleOtherGhost)',
      '\t// Only /v1: no twin, not a fork.',
      '\ts.router.HandleFunc("GET /v1/lonely", s.handleLonely)',
      '}',
    ].join('\n'));
    const r = scanGoRoutes(tmp);
    const forkKeys = r.forked.map((f) => f.key);
    check('rule 5 alias not reported', !forkKeys.includes('GET /v1/aliased/thing'),
      'an s.route alias — one handler under both prefixes — was reported as a fork; this rule would cry on 113 healthy routes');
    check('rule 5 alias IS seen as a pair', r.aliased.includes('GET /v1/aliased/thing'),
      'the /api/v1 alias expansion did not happen, so the alias looked like an unpaired route');
    check('rule 5 fork reported', forkKeys.includes('PATCH /v1/forked/thing'),
      `a genuine two-handler fork was missed, got [${forkKeys}]`);
    check('rule 5 commented registration ignored', !r.keys.has('GET /v1/ghost'),
      'a commented-out HandleFunc was counted as a live route');
    check('rule 5 unpaired route not a fork', !forkKeys.includes('GET /v1/lonely'),
      'a /v1 route with no /api/v1 twin was reported as a fork');
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  if (fails.length) {
    console.error('SELF TEST FAILED — the gate does not detect what it claims:');
    for (const f of fails) console.error('   ' + f);
    process.exit(1);
  }
  console.log(`SELF TEST PASSED — 10 adversarial fixtures, including the planted headline case
and the matched-pair near miss.`);
}

if (SELF_TEST) { selfTest(); process.exit(0); }

/* ------------------------------------------------------------------- main */

const MAIN_DIR = path.join(ROOT, 'electron/main');
const PRELOAD_DIR = path.join(ROOT, 'electron/preload');
const GENERATED = path.join(ROOT, 'packages/shared/src/generated/api-types.ts');
const SRC_A = path.join(ROOT, 'src');
const SRC_B = path.join(ROOT, 'apps/desktop/src');
const GO_ROOT = path.resolve(ROOT, '..', 'go-server');

const cannotCheck = (why) => {
  console.error(`\nCOULD NOT CHECK (exit 2): ${why}`);
  console.error('This is NOT a pass. Nothing below was verified.');
  process.exit(2);
};

for (const [label, p] of [['electron/main', MAIN_DIR], ['electron/preload', PRELOAD_DIR], ['generated api-types', GENERATED]]) {
  if (!fs.existsSync(p)) cannotCheck(`${label} is missing at ${rel(p)}; the scan cannot run.`);
}
if (!fs.existsSync(path.join(GO_ROOT, 'internal'))) {
  cannotCheck(`the Go server is not at ${GO_ROOT}; rule 5 reads its route registrations and every other rule would then report on half the product. This is exit 2, not a pass.`);
}

const mainFiles = walk(MAIN_DIR).filter((f) => !isTest(f));
const preloadFiles = walk(PRELOAD_DIR).filter((f) => !isTest(f));
const productFiles = [
  ...walk(path.join(ROOT, 'apps/desktop/src')),
  ...walk(path.join(ROOT, 'packages')),
  ...walk(path.join(ROOT, 'src')),
  ...mainFiles,
  ...preloadFiles,
].filter((f) => !isTest(f) && !f.includes(`${path.sep}generated${path.sep}`));

const mainWorld = readWorld(mainFiles);
const preloadWorld = readWorld(preloadFiles);
const productWorld = readWorld(productFiles);

const ipc = scanIpcEdges(mainWorld, preloadWorld);
const alias = scanAliasShadow(SRC_A, SRC_B);
const schemas = scanGeneratedSchemas(fs.readFileSync(GENERATED, 'utf8'));
const types = scanExportedTypes(productWorld);
const goRoutes = scanGoRoutes(GO_ROOT);

/* --------------------------------------------------------- non-vacuity
 * Every rule below is an emptiness assertion, so a broken walk or a regex that
 * matches nothing makes all of them trivially true. That is the same class of
 * defect the gate exists to find, so the scans must prove they saw a surface.
 */
const vacuity = [
  ['main files', mainFiles.length, 5],
  ['preload files', preloadFiles.length, 1],
  ['product files', productFiles.length, 200],
  ['channels sent by main', ipc.sent.size, 5],
  ['channels the preload listens for', ipc.listened.size, 5],
  ['const table entries in main', ipc.constCount, 5],
  ['modules under src/', alias.a, 5],
  ['modules under apps/desktop/src/', alias.b, 100],
  ['generated schema names', schemas ? schemas.size : 0, 40],
  ['exported type names', types.size, 200],
  ['Go source files read for routes', goRoutes.files, 100],
  ['route patterns registered by Go', goRoutes.patterns, 200],
  ['/v1 route patterns', goRoutes.v1, 100],
  // The alias mechanism must be VISIBLE, or rule 5 is comparing a set of
  // routes against a set that was never populated and every `/v1` route looks
  // unpaired. 113 pairs are aliased today; a floor of 50 catches a broken
  // extractor without pinning the number.
  ['aliased /v1 <-> /api/v1 pairs', goRoutes.aliased.length, 50],
];
for (const [what, got, floor] of vacuity) {
  if (!(got >= floor)) cannotCheck(`the scan found only ${got} ${what} (expected at least ${floor}). Every rule in this gate is an emptiness assertion, so a scan this small would pass vacuously.`);
}

// Anchored on surfaces known live on BOTH halves, so the scans provably see
// the same world rather than two disjoint empty ones.
if (!ipc.listened.has('backend:readiness-changed') || !ipc.sent.has('backend:readiness-changed')) {
  cannotCheck('the readiness channel was not seen on both halves; the const-resolution path or a walk is broken, and every emptiness assertion below would be meaningless.');
}
if (!schemas.has('UpdateConversationRequest')) {
  cannotCheck('the generated schema scan did not find UpdateConversationRequest; the api-types.ts shape has changed and rule 3 would pass vacuously.');
}
// BOTH registration mechanisms must be provably seen, and so must the alias
// expansion, or rule 5 is comparing one populated set against an empty one and
// its answer means nothing. Each anchor below fails a DIFFERENT half:
//   * the s.route branch and its /api/v1 expansion (voice/config, which has no
//     explicit /api/v1 registration anywhere and can only be there by alias)
//   * the s.router.HandleFunc branch on an explicit /api/v1 spelling
for (const [anchor, why] of [
  ['GET /v1/voice/config', 'the s.route() regex is not matching'],
  ['GET /api/v1/voice/config', 'the /api/v1 alias expansion is not being applied, so every aliased pair would report as a fork'],
  ['PATCH /api/v1/conversations/{id}', 'the s.router.HandleFunc regex is not matching, so no forked twin could ever be found'],
]) {
  if (!goRoutes.keys.has(anchor)) {
    cannotCheck(`the Go route scan did not find \`${anchor}\` — ${why}. Rule 5's answer would be an artefact of a broken extractor, not a fact about the server.`);
  }
}

/* ------------------------------------------------------------------ rules */

let failed = false;
const out = [];
const ratchet = (ruleName, found, known, explain) => {
  const f = [...found].sort();
  const newly = f.filter((x) => !known.includes(x));
  const stale = known.filter((x) => !f.includes(x));
  if (newly.length) {
    failed = true;
    out.push(`FAIL  ${ruleName}: ${newly.length} NEW`);
    for (const n of newly) out.push(`        ${n}${explain(n)}`);
  }
  if (stale.length) {
    failed = true;
    out.push(`FAIL  ${ruleName}: ${stale.length} baselined name(s) no longer reproduce — delete them from KNOWN,`);
    out.push(`        the list is a ratchet and may only shrink: ${stale.join(', ')}`);
  }
  if (!newly.length && !stale.length) {
    out.push(`ok    ${ruleName}: ${f.length} known, 0 new`);
  }
};

// Rule 1
const orphanSends = [...ipc.sent.keys()].filter((c) => !ipc.listened.has(c));
ratchet('rule 1  main sends a channel the preload never hears', orphanSends, KNOWN.sentNeverListened,
  (c) => `  sent at ${ipc.sent.get(c).join(', ')} — nothing calls ipcRenderer.on('${c}')`);

// Rule 2
if (alias.shadowed.length) {
  failed = true;
  out.push(`FAIL  rule 2  ${alias.shadowed.length} specifier(s) resolve under BOTH @/ roots; src/ wins and the`);
  out.push(`        apps/desktop/src/ module of the same name is unreachable through @/:`);
  for (const s of alias.shadowed) out.push(`        @/${s}`);
} else {
  out.push(`ok    rule 2  no specifier resolves under both @/ roots (${alias.a} vs ${alias.b} modules)`);
}

// Rule 3
const shadowNames = [...types.keys()].filter((n) => schemas.has(n));
ratchet('rule 3  hand-written type carries a generated schema name', shadowNames, KNOWN.generatedShadow,
  (n) => `  declared at ${types.get(n).map((d) => d.site).join(', ')} — also generated from openapi.yaml`);

// Rule 4
const dupNames = [...types.entries()]
  .filter(([, v]) => new Set(v.map((d) => d.site.split(':')[0])).size > 1)
  .map(([k]) => k);
ratchet('rule 4  one exported name, two modules', dupNames, KNOWN.duplicateTypeName,
  (n) => `  ${types.get(n).map((d) => `${d.kind} ${d.site}`).join(', ')}`);

// Rule 5
const forkIndex = new Map(goRoutes.forked.map((f) => [f.key, f]));
ratchet('rule 5  one URL shape, two Go handlers (chosen by prefix)', [...forkIndex.keys()], KNOWN.forkedRoute,
  (k) => {
    const f = forkIndex.get(k);
    return `\n          /v1     -> ${f.a.join(', ')}   [${f.sa.join(', ')}]` +
           `\n          /api/v1 -> ${f.b.join(', ')}   [${f.sb.join(', ')}]`;
  });

/* ----------------------------------------------------------------- report */

console.log('SECOND FRONT DOOR GATE — one capability, built twice\n');
console.log(out.join('\n'));

console.log(`
census (measured every run; these are findings, not failures)
  channels sent by main .............. ${ipc.sent.size}
  channels the preload listens for ... ${ipc.listened.size}
  sends with no listener ............. ${orphanSends.length}
  sends whose channel COULD NOT BE RESOLVED ... ${ipc.unresolved.length}${ipc.unresolved.map((u) => `\n        ${u}`).join('')}
  generated schema names ............. ${schemas.size}
  hand-written types shadowing one ... ${shadowNames.length}
  exported type names ................ ${types.size}
  declared in two modules ............ ${dupNames.length}
  Go route patterns registered ....... ${goRoutes.patterns}
  /v1 patterns ....................... ${goRoutes.v1}
    ... aliased to /api/v1, ONE handler  ${goRoutes.aliased.length}   (harmless)
    ... twinned with a DIFFERENT handler ${goRoutes.forked.length}   (one URL, two implementations)

NOT LOOKED AT BY THIS RUN — the coverage statement, printed next to the result
so it is read as often as the result is:
  * duplicated BEHAVIOUR. Two components rendering the same semantic control
    (the Code Mode composer, the headline instance of the whole finding) are
    invisible to every rule above. So are two error envelopes and four decoders.
  * WHETHER A FORKED PAIR DISAGREES. Rule 5 finds that two handlers serve one
    URL shape; it cannot say whether they behave differently -- nor whether one
    of them is merely a delegating WRAPPER around the other, which is what
    handleMemorySearchV1 was. The six apikey rows demonstrably disagreed
    (different auth checks, an anonymous 200 [] against a 401, "last_used" vs
    "last_used_at", and an expiry field the /v1 half ignored outright), and
    every one of those facts was established by READING them and by a test that
    drives both prefixes -- never by this scan.
  * type SHAPES. Rule 4 compares names only; two identical interfaces under
    different names are undetected. Rule 3 is the same: 11 of its 14 shadows
    are a hand-written type and a generated schema that share a NAME and
    describe DIFFERENT contracts, usually the two halves of a rule 5 fork.
    Deleting those hand-written twins in favour of the generated one would
    typecheck and be wrong.
  * WHICH DOOR A CALL SITE USES. apiFetch's base is "/api/v1"; openapi.yaml
    documents 41 "/v1" paths and one "/api/v1" path. 99 of 127 apiFetch<T>
    sites therefore resolve to a URL the spec does not describe, 28 of them to
    the untyped twin of a documented route. Not gated: measured at wave 57 and
    left to P3-1320 because the fix is to document the prefix, not to edit 99
    call sites.
  * any language but TypeScript, and any process but Electron main/preload.
  * ${ipc.unresolved.length} send site(s) whose channel name this gate could not resolve.`);

process.exit(failed ? 1 : 0);
