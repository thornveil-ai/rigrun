// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-47, which reopened P3-22 — the memory badge across the IPC
 * boundary.
 *
 * P3-22 fixed the Go handler, the OpenAPI schema, the generated types and the
 * renderer, and the badge was still green on a backend with no memory. The
 * reason was one allow-list in the main process: `sanitizeHealthResponse`
 * forwarded five fields and `memory_status` was not among them, so `ok`,
 * `unavailable` and `not_configured` all reached the renderer as `unknown`,
 * `memoryDown` could never be true, and the pill said "All systems connected".
 *
 * NEITHER EXISTING TEST CROSSED THIS FUNCTION. `memory-health-contract.test.tsx`
 * stubs global `fetch`, which only exercises the browser branch; the Electron
 * branch calls `window.rigrun.backend.getHealth()` and never touches fetch.
 * `memory-badge.test.tsx` injects the hook's return value, starting downstream
 * of the boundary entirely. So the sanitiser is asserted HERE, on its own,
 * with the server's real snake_case wire shape going in.
 *
 * Reverting the fix — dropping `memoryStatus` from the returned object —
 * fails every case in the first block.
 *
 * Honest limit: this is the main-process function the packaged app runs, not
 * the packaged app. It proves the field survives the boundary; it does not
 * prove the pixel. Proving the pixel needs an installed build.
 *
 * WHAT THIS FILE DOES NOT CHECK is stated in full above the P3-285 block near
 * the bottom, and is worth reading before treating a green run here as coverage.
 * In one line: it checks GET /health only, two levels deep, by SHAPE — it
 * proves a field arrives carrying the server's value, and nothing in it proves
 * a single one of those fields is ever rendered.
 */

import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../constants', () => ({ getBackendBaseUrl: () => 'http://127.0.0.1:18997' }));
vi.mock('../ipc/security', () => ({ assertTrustedSender: () => {} }));
vi.mock('../net-fetch', () => ({ pinnedFetch: vi.fn() }));

import { sanitizeHealthResponse } from '../ipc/backend';

/** The exact JSON GET /health emits — snake_case, as Go writes it. */
function serverSaid(memoryStatus?: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    status: 'ok',
    version: '0.2.0',
    ollama_status: 'ok',
    cloud_status: 'not_configured',
    cache_enabled: true,
  };
  if (memoryStatus !== undefined) body.memory_status = memoryStatus;
  return body;
}

describe('P3-47: memory_status survives the main-process health sanitiser', () => {
  it.each(['ok', 'unavailable', 'not_configured'] as const)(
    'forwards memory_status=%s verbatim',
    (state) => {
      expect(sanitizeHealthResponse(serverSaid(state)).memoryStatus).toBe(state);
    },
  );

  it('the three server states are three distinct renderer states', () => {
    // The defect in one line: before the fix these were all 'unknown', so the
    // renderer could not tell a healthy memory layer from a dead one.
    const seen = new Set(
      (['ok', 'unavailable', 'not_configured'] as const).map(
        (s) => sanitizeHealthResponse(serverSaid(s)).memoryStatus,
      ),
    );
    expect(seen.size).toBe(3);
  });

  it('accepts the camelCase spelling too, like every other field here', () => {
    expect(
      sanitizeHealthResponse({ status: 'ok', memoryStatus: 'unavailable' }).memoryStatus,
    ).toBe('unavailable');
  });
});

describe('P3-47: an unmeasured memory layer is never reported as healthy', () => {
  it("is 'unknown' when the backend predates the field", () => {
    // A backend older than P3-22 omits memory_status entirely. That is exactly
    // the bundled binary in P0-75, which does not contain the string at all.
    expect(sanitizeHealthResponse(serverSaid()).memoryStatus).toBe('unknown');
  });

  it("is 'unknown' for a value we do not recognise", () => {
    expect(sanitizeHealthResponse(serverSaid('degraded')).memoryStatus).toBe('unknown');
    expect(sanitizeHealthResponse({ status: 'ok', memory_status: null }).memoryStatus).toBe(
      'unknown',
    );
    expect(sanitizeHealthResponse({ status: 'ok', memory_status: true }).memoryStatus).toBe(
      'unknown',
    );
  });

  it("is 'unknown', never 'ok', for a response that is not an object at all", () => {
    for (const junk of [null, undefined, 'ok', 42, []]) {
      expect(sanitizeHealthResponse(junk).memoryStatus).toBe('unknown');
    }
  });
});

// ---------------------------------------------------------------------------
// FINISH.md P0-185 -- the nested field this file's own schema check cannot see.
//
// The key list above is derived from openapi.yaml's HealthResponse PROPERTIES.
// It stops at `chat_backend`: nothing walks INTO a nested schema, so every
// property of ChatBackendHealth is outside the gate's reach. `detail` -- the
// only field on that object written for a person to read, e.g. "no model server
// answered; still checking every 30s" -- was therefore emitted by the Go
// handler, declared in the schema, and silently dropped here, four layers
// before the screen. The chat surface had nothing left to say but "Request
// failed. Please try again."
//
// P3-22 -> P3-47 -> P3-77 was this defect three times at the top level. This is
// the fourth, one level down.
// ---------------------------------------------------------------------------

describe('chat_backend survives the projection intact (P0-185)', () => {
  const RAW = {
    status: 'ok',
    chat_backend: {
      state: 'none',
      base_url: 'http://127.0.0.1:11434',
      model: 'gemma3:4b',
      elapsed_ms: 41000,
      detail: 'no model server answered; still checking every 30s',
    },
  };

  it('carries every field the server sent, the human sentence included', () => {
    const cb = sanitizeHealthResponse(RAW).chatBackend as Record<string, unknown>;
    expect(cb).toEqual({
      state: 'none',
      baseUrl: 'http://127.0.0.1:11434',
      model: 'gemma3:4b',
      elapsedMs: 41000,
      detail: 'no model server answered; still checking every 30s',
    });
  });

  it('still refuses a state it does not recognise rather than defaulting one', () => {
    expect(
      sanitizeHealthResponse({ status: 'ok', chat_backend: { state: 'vibing', detail: 'hi' } })
        .chatBackend,
    ).toBeUndefined();
  });
});

describe('the sanitiser still drops what it should', () => {
  it('does not forward fields outside the allow-list', () => {
    const out = sanitizeHealthResponse({
      status: 'ok',
      memory_status: 'ok',
      // A field a future server might add, or an attacker-influenced one.
      admin_token: 'sekrit',
      uptime_seconds: 999,
    });
    expect(out).not.toHaveProperty('admin_token');
    expect(out).not.toHaveProperty('uptime_seconds');
    expect(Object.keys(out).sort()).toEqual([
      'airGapped',
      'cacheEnabled',
      'cacheEntries',
      'cacheHitRate',
      // P0-174. Present for EVERY response, including this one which carries no
      // chat_backend -- the sanitiser emits the key with `undefined` rather than
      // omitting it, which is what keeps this list and the schema-derived one
      // above in agreement. Absence is a value here, not a missing field.
      'chatBackend',
      'cloudStatus',
      // P2-2523 / StartupDegradation, wave 70. Same contract as chatBackend
      // above: the KEY is present for every response and the value is the
      // measurement. Both were added to /health and to openapi.yaml and
      // neither was added to the sanitiser, so both were documented, on the
      // wire, and unreachable -- the schema-derived assertion below is what
      // noticed, because it does not retype this list.
      'degraded',
      'fipsAvailable',
      'fipsMode',
      'memoryStatus',
      'ollamaStatus',
      'process',
      'rollingAlias',
      // P0-353. Present-but-undefined when the backend omits it, exactly like
      // whisper and rollingAlias: the KEY is the contract, the value is the
      // measurement. An absent sandbox key would be indistinguishable from a
      // sanitiser that dropped it again.
      'sandbox',
      'status',
      'version',
      'whisper',
    ]);
  });
});

// ---------------------------------------------------------------------------
// FINISH.md P3-77 -- the rest of the delta P3-47 opened.
//
// P3-47 restored ONE dropped field. The allow-list still named six of the
// twelve the handler emits, so `cache_entries`, `cache_hit_rate`, `fips_mode`,
// `fips_available`, `whisper` and (added by 35A this effort) `rolling_alias`
// stopped at the IPC boundary and did not exist as far as the packaged app was
// concerned. Two of those are not cosmetic: `whisper` is what decides whether
// the microphone button appears (P3-16), and `rolling_alias` is the field
// P3-82 added specifically so the desktop would STOP inferring backend
// identity from a port probe.
//
// WHAT THIS ALLOW-LIST IS AND IS NOT. It is not a confidentiality boundary,
// and ipc/backend.ts no longer claims it is:
// features/chat/services/voice-service.ts reads the same `/health` straight
// over HTTP from the renderer via apiFetch and receives every field intact, so
// nothing was ever withheld -- the list only decided which features silently
// broke. What it IS is a typed projection: snake_case normalised to camelCase
// once, and unknown values narrowed to a documented state rather than passed
// through raw.
//
// The last block below is the part that stops this recurring. Enumerating the
// twelve fields by hand in a test is the same manual step that already failed
// twice, so the field list is READ FROM go-server/openapi.yaml -- the document
// TestHealthSchemaMatchesTheHandler pins to the Go struct by reflection.
// Adding a field to GET /health now fails a Go test until openapi.yaml grows,
// and then fails THIS test until the sanitiser grows.
// ---------------------------------------------------------------------------

describe('P3-77: every field GET /health emits crosses the boundary', () => {
  /** The full wire shape, snake_case, exactly as the Go handler writes it. */
  const fullServerResponse = {
    status: 'degraded',
    version: '0.2.0',
    ollama_status: 'unavailable',
    cloud_status: 'configured',
    cache_enabled: true,
    cache_entries: 1523,
    cache_hit_rate: 0.73,
    fips_mode: true,
    fips_available: true,
    memory_status: 'ok',
    whisper: { status: 'enabled', model: 'base.en', mode: 'local' },
    rolling_alias: { port: '8096', bound: true },
  };

  it('forwards the numeric cache detail', () => {
    const out = sanitizeHealthResponse(fullServerResponse);
    expect(out.cacheEntries).toBe(1523);
    expect(out.cacheHitRate).toBe(0.73);
  });

  it('forwards the FIPS posture (SC-13)', () => {
    const out = sanitizeHealthResponse(fullServerResponse);
    expect(out.fipsMode).toBe(true);
    expect(out.fipsAvailable).toBe(true);
  });

  it('forwards whisper, which is what makes the microphone button exist', () => {
    // P3-16: `voiceAvailable` was false against every backend ever built
    // because the client read the wrong field name. Dropping the field
    // entirely on the Electron path is the same outcome by another route.
    const out = sanitizeHealthResponse(fullServerResponse);
    expect(out.whisper).toEqual({ status: 'enabled', model: 'base.en', mode: 'local' });
  });

  it('forwards rolling_alias, so the desktop need not probe a port to learn it', () => {
    const out = sanitizeHealthResponse(fullServerResponse);
    expect(out.rollingAlias).toEqual({ port: '8096', bound: true, reason: undefined });
  });
});

describe('P3-77: absence is preserved, never invented', () => {
  it('an omitted whisper key stays omitted -- the server means "no transcription"', () => {
    // WhisperHealth is a pointer with omitempty. Absent is a determinate NO,
    // and voice-service.ts depends on being able to tell that from a backend
    // that could not be asked at all.
    expect(sanitizeHealthResponse({ status: 'ok' }).whisper).toBeUndefined();
  });

  it('a malformed whisper object is dropped rather than half-forwarded', () => {
    expect(sanitizeHealthResponse({ status: 'ok', whisper: { status: 7 } }).whisper).toBeUndefined();
    expect(sanitizeHealthResponse({ status: 'ok', whisper: 'enabled' }).whisper).toBeUndefined();
  });

  it('an omitted rolling_alias is undefined, NOT bound:false', () => {
    // The distinction P3-82 exists for. `bound: false` is a claim -- "this
    // process does not serve the alias port". A backend predating the field
    // made no claim at all, and manufacturing one here would let the renderer
    // warn about a backend that was never asked.
    expect(sanitizeHealthResponse({ status: 'ok' }).rollingAlias).toBeUndefined();
  });

  it('numeric and boolean fields a backend omits are undefined, not 0 / false', () => {
    // 0 entries, a 0% hit rate and "not FIPS" are real, reportable
    // measurements. Defaulting an unmeasured field to them is the P3-22
    // defect: an unknown rendered as a specific, healthy-looking value.
    const out = sanitizeHealthResponse({ status: 'ok' });
    expect(out.cacheEntries).toBeUndefined();
    expect(out.cacheHitRate).toBeUndefined();
    expect(out.fipsMode).toBeUndefined();
    expect(out.fipsAvailable).toBeUndefined();
  });

  it('a wrong-typed value is dropped, not coerced', () => {
    const out = sanitizeHealthResponse({
      status: 'ok',
      cache_entries: '1523',
      cache_hit_rate: 'high',
      fips_mode: 'true',
    });
    expect(out.cacheEntries).toBeUndefined();
    expect(out.cacheHitRate).toBeUndefined();
    expect(out.fipsMode).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// THE SCHEMA READER.
//
// Shared by the two blocks below. It does not parse YAML -- it reads the two
// shapes go-server/openapi.yaml actually uses for a schema's properties, and
// FAILS LOUDLY when it reads nothing, because a schema reader that silently
// returns [] turns every assertion downstream into a confident pass over an
// empty set (wiring-gate.mjs RULE 0, applied here).
// ---------------------------------------------------------------------------

/** One declared property: its wire name, its `$ref` target, its type, its enum. */
interface SchemaProp {
  name: string;
  /** The schema this property refs, when it is a nested object. */
  ref?: string;
  /** `type:` as declared. Absent on a `$ref` property. */
  type?: string;
  /** `enum: [...]` members, when declared. */
  enumValues?: string[];
}

const SPEC = resolve(__dirname, '../../../../go-server/openapi.yaml');

/**
 * Properties of `components.schemas.<name>` in go-server/openapi.yaml -- the
 * document TestHealthSchemaMatchesTheHandler pins to the Go structs by
 * reflection. Read at test time so these lists cannot drift from the server.
 *
 * `indent` is the column the schema's own name sits at: 4 for a top-level
 * schema under `components.schemas`, which is the only case this file needs.
 */
function schemaProperties(name: string, yaml = readFileSync(SPEC, 'utf8')): SchemaProp[] {
  const start = yaml.indexOf(`\n    ${name}:`);
  if (start < 0) throw new Error(`${name} not found in openapi.yaml`);
  const propsAt = yaml.indexOf('\n      properties:', start);
  if (propsAt < 0) throw new Error(`${name} has no properties block`);
  // Ends at the next sibling schema, i.e. the next line indented four spaces.
  const rest = yaml.slice(propsAt + 1);
  const endRel = rest.search(/\n {4}\S/);
  const block = endRel < 0 ? rest : rest.slice(0, endRel);

  // Property names sit at eight spaces; everything belonging to a property is
  // indented further, so each name owns the text up to the next name.
  const hits = [...block.matchAll(/\n {8}([a-z_][a-z0-9_]*):/g)];
  if (hits.length === 0) throw new Error(`${name}: read zero properties out of the schema`);

  return hits.map((hit, i) => {
    const from = (hit.index ?? 0) + hit[0].length;
    const to = i + 1 < hits.length ? (hits[i + 1].index ?? block.length) : block.length;
    const body = block.slice(from, to);
    const ref = /\$ref:\s*'#\/components\/schemas\/([A-Za-z0-9_]+)'/.exec(body);
    const type = /\n {10}type:\s*(\S+)/.exec(body);
    const enumLine = /\n {10}enum:\s*\[([^\]]*)\]/.exec(body);
    return {
      name: hit[1],
      ref: ref?.[1],
      type: type?.[1],
      enumValues: enumLine
        ? enumLine[1]
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined,
    };
  });
}

const camel = (snake: string) => snake.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());

/**
 * A value the schema says is legal for this property, so a sub-object can be
 * built FROM the spec rather than retyped beside it. Retyping it is how the
 * list being checked becomes a copy of the list doing the checking.
 */
// What a sample should look like AFTER the projection: the boundary
// camelCases keys, so a nested object must be compared camel-keyed or the
// assertion fails on the spelling rather than on the loss.
function expectedFor(p: SchemaProp, seen: string[] = []): unknown {
  if (!p.ref) return sampleFor(p, seen);
  const out: Record<string, unknown> = {};
  for (const m of schemaProperties(p.ref)) {
    out[camel(m.name)] = expectedFor(m, [...seen, p.ref]);
  }
  return out;
}

function sampleFor(p: SchemaProp, seen: string[] = []): unknown {
  if (p.enumValues?.length) return p.enumValues[0];
  // A $REF MEMBER. P0-1631 added `sandbox.code_execution`, the first
  // object nested inside an object in this response, and the guard below
  // fired exactly as it was written to. The sample is built from the
  // referenced schema so the walk reaches the same depth the spec does.
  // `seen` is a cycle guard: a self-referential schema would otherwise
  // recurse until the stack ends, which is a hang, not a failure.
  if (p.ref) {
    if (seen.includes(p.ref)) {
      throw new Error(`schema cycle through ${p.ref}: ${seen.join(" -> ")}`);
    }
    const nestedSample: Record<string, unknown> = {};
    for (const m of schemaProperties(p.ref)) {
      nestedSample[m.name] = sampleFor(m, [...seen, p.ref]);
    }
    return nestedSample;
  }
  switch (p.type) {
    case 'string':
      return `spec-derived value for ${p.name}`;
    case 'integer':
      return 41000;
    case 'number':
      return 0.73;
    case 'boolean':
      return true;
    default:
      throw new Error(`no sample for property ${p.name}: type=${p.type} ref=${p.ref}`);
  }
}

describe('P3-77: the field list is derived from the schema, not retyped here', () => {
  it('reads a non-trivial field list out of the schema (guards the parser itself)', () => {
    const fields = schemaProperties('HealthResponse').map((p) => p.name);
    expect(fields).toContain('status');
    expect(fields).toContain('memory_status');
    expect(fields).toContain('rolling_alias');
    expect(fields.length).toBeGreaterThanOrEqual(12);
  });

  it('the sanitiser returns a key for every documented field, and no others', () => {
    const documented = schemaProperties('HealthResponse')
      .map((p) => camel(p.name))
      .sort();

    // Every optional field supplied, so the returned key set is the maximum.
    const out = sanitizeHealthResponse({
      status: 'ok',
      version: '0.2.0',
      ollama_status: 'ok',
      cloud_status: 'configured',
      cache_enabled: true,
      cache_entries: 1,
      cache_hit_rate: 0.5,
      fips_mode: false,
      fips_available: false,
      memory_status: 'ok',
      whisper: { status: 'enabled' },
      rolling_alias: { port: '8096', bound: true },
    });

    expect(Object.keys(out).sort()).toEqual(documented);
  });
});

// ---------------------------------------------------------------------------
// FINISH.md P3-285 -- ONE LEVEL DOWN.
//
// Everything above this line checks HealthResponse's OWN properties and stops
// there. When 39C added `chat_backend` as a composite field, that check saw the
// parent arrive and could not see that `parseChatBackend` dropped `detail` --
// the one member of that object written for a person to read, carrying 38C's
// sentence "no model server answered; still checking every 30s". The gate had
// already fired correctly four times (P3-22 -> P3-47 -> P3-77 -> P3-277) and it
// was blind to the fifth, because its subject was a list of top-level names.
//
// The block below walks INTO every `$ref` HealthResponse declares, builds the
// sub-object FROM the referenced schema, and asserts every documented member
// crosses the boundary WITH ITS VALUE. A composite field can no longer lose a
// member silently.
//
// WHAT THIS STILL DOES NOT CHECK -- read this before trusting it:
//
//   * ONE LEVEL, NOT ALL LEVELS. It follows the refs HealthResponse declares.
//     None of the three referenced schemas contains a further `$ref` today, and
//     the guard below FAILS if one ever does, rather than walking silently past
//     it. Recursion is a bigger change than this and would need a cycle check.
//
//   * GET /health ONLY. Every other endpoint's projection across this boundary
//     is unchecked by this file, at any depth.
//
//   * SHAPE, NOT SEMANTICS. It proves the member arrives carrying the value the
//     server sent. It does not prove anyone RENDERS it -- `chatBackend` crossed
//     this boundary intact for a full day with zero readers in the renderer,
//     and every test in this file passed throughout. See the note in
//     scripts/wiring-gate.mjs RULE 8 for the half of that question a gate can
//     answer: it reports `chatBackend` if nothing in the renderer names it,
//     and is blind to `chatBackend.detail` for the reason stated there.
//
//   * IT READS THE SPEC, NOT THE SERVER. The Go side pins openapi.yaml to the
//     handler structs by reflection; until P3-285 that pin named HealthResponse
//     and WhisperHealth by hand and did NOT cover RollingAliasHealth or
//     ChatBackendHealth, so a Go field absent from the spec was invisible to
//     both ends. TestHealthNestedSchemasMatchTheHandler now derives that list.
// ---------------------------------------------------------------------------

describe('P3-285: nested object schemas are walked, not stopped at', () => {
  const nested = schemaProperties('HealthResponse').filter((p) => p.ref);

  it('finds the composite fields at all (guards this block against vacuity)', () => {
    // RULE 0. A gate that cannot perceive its own subject prints a confident
    // pass. If this ever reads zero refs, the assertions below are all
    // satisfied by an empty loop.
    expect(nested.map((p) => p.name).sort()).toEqual([
      'chat_backend',
      // P2-2523 and StartupDegradation, added wave 70. Landing here in
      // alphabetical order is this rule working exactly as its comment
      // describes: both composites went red in the SAME wave they were added,
      // and both were being stripped by the sanitiser before reaching the
      // renderer -- documented, on the wire, and unreachable.
      'degraded',
      'process',
      'rolling_alias',
      // P0-353, added wave 52. This list is SORTED, so a new composite lands
      // here in alphabetical order and the diff names it -- which is how this
      // one was noticed: 52B grew the Go handler and openapi.yaml, and this
      // assertion went red in the same wave rather than waves later, the way
      // P3-22 -> P3-47 -> P3-77 each did.
      'sandbox',
      'whisper',
    ]);
  });

  it('the walk reaches every level the spec actually nests', () => {
    // WAS: "every referenced schema is flat, or this walk is not deep
    // enough" -- the honest limit, enforced rather than written down, and it
    // did its job: P0-1631 added `SandboxHealth.code_execution` and this
    // fired loudly instead of quietly reopening P3-285. The answer to a gate
    // that names its own limit is to extend the reach, not to widen the
    // allowance -- the same repair openapi_contract_test.go took for its own
    // one-level walk in the same wave.
    const depthOf = (ref: string, seen: string[] = []): number => {
      if (seen.includes(ref)) {
        throw new Error(`schema cycle through ${ref}: ${seen.join(" -> ")}`);
      }
      const refs = schemaProperties(ref).filter((q) => q.ref);
      if (refs.length === 0) return 1;
      return 1 + Math.max(...refs.map((q) => depthOf(q.ref as string, [...seen, ref])));
    };
    // Every composite is walked to the bottom. The assertion is that this
    // TERMINATES and stays within a sane bound -- a schema fifty deep is a
    // spec defect, not something to walk politely.
    for (const p of nested) {
      const d = depthOf(p.ref as string);
      expect(d, `${p.ref} nests ${d} levels deep; the walk covers it but a
        schema this deep is worth a second look`).toBeLessThanOrEqual(4);
    }
  });

  // Derived from the schema, not listed: a fourth composite field added to
  // HealthResponse gets a case here the moment it is declared. The assertion
  // above is what stops one DISAPPEARING unnoticed.
  it.each(nested.map((p) => p.name))(
    '%s carries every member the referenced schema documents, with its value',
    (field) => {
      const parent = nested.find((p) => p.name === field) as SchemaProp;
      expect(parent, `${field} is not a $ref property in HealthResponse`).toBeDefined();

      const members = schemaProperties(parent.ref as string);
      expect(members.length).toBeGreaterThanOrEqual(3);

      // The sub-object is BUILT FROM THE SCHEMA -- every documented member
      // present, each with a value the schema says is legal.
      const sent: Record<string, unknown> = {};
      for (const m of members) sent[m.name] = sampleFor(m);

      // An ARRAY-of-$ref is sent as a one-element array and asserted on the
      // element; a plain $ref is sent as the object. /health has both shapes
      // since wave 70 (`degraded` is an array of StartupDegradation), and
      // before this the walk sent a flat object for both -- so the sanitiser
      // correctly returned undefined and the failure said the field "did not
      // survive", which was true of the fixture and false of the product.
      //
      // Extending the reach rather than widening the allowance, which is what
      // this block already says to do about its own one-level limit. One
      // element is enough: the question is whether every documented MEMBER
      // crosses, not how many items do.
      const isArray = parent.type === 'array';
      const out = sanitizeHealthResponse({
        status: 'ok',
        [field]: isArray ? [sent] : sent,
      });
      const projected = out[camel(field)];
      if (isArray) {
        expect(
          Array.isArray(projected),
          `${field} is an array in the schema and did not cross as one`,
        ).toBe(true);
        expect(
          (projected as unknown[]).length,
          `${field} crossed as an EMPTY array, so no member was checked`,
        ).toBe(1);
      }
      const got = (isArray ? (projected as unknown[])[0] : projected) as
        | Record<string, unknown>
        | undefined;
      expect(got, `${field} did not survive the projection at all`).toBeTypeOf('object');

      // Keys first, so a dropped member names itself in the failure.
      expect(Object.keys(got as object).sort()).toEqual(members.map((m) => camel(m.name)).sort());

      // Then values, because a key present with `undefined` is the same loss
      // wearing a key. `detail` was emitted, declared, typed -- and undefined.
      for (const m of members) {
        expect(
          (got as Record<string, unknown>)[camel(m.name)],
          `${field}.${m.name} crossed the boundary as a key with no value`,
        ).toEqual(expectedFor(m));
      }
    },
  );
});

// ---------------------------------------------------------------------------
// FINISH.md P3-285, the other thing this file derived only the top level of.
//
// The property NAMES came from the spec; the VOCABULARIES did not.
// `CHAT_BACKEND_STATES` in ipc/backend.ts and the three-value list in
// `parseMemoryStatus` are hand copies of `enum:` blocks in openapi.yaml, and
// both functions DROP a value they do not recognise -- parseChatBackend drops
// the whole object. So a fifth state added server-side does not degrade, it
// deletes: the renderer would be told the backend reported no chat state at
// all, which is the P3-22 defect (an unmeasured subsystem rendered as a
// specific value) reached by a new road.
// ---------------------------------------------------------------------------

describe('P3-285: the enums are the spec’s, not a hand copy', () => {
  it('every documented chat_backend.state survives', () => {
    const states = schemaProperties('ChatBackendHealth').find((p) => p.name === 'state')
      ?.enumValues;
    expect(states, 'ChatBackendHealth.state declares no enum').toBeDefined();
    expect((states as string[]).length).toBeGreaterThanOrEqual(4);

    for (const state of states as string[]) {
      const cb = sanitizeHealthResponse({ status: 'ok', chat_backend: { state } }).chatBackend as
        | Record<string, unknown>
        | undefined;
      expect(cb, `chat_backend state '${state}' is documented and the sanitiser drops it`)
        .toBeDefined();
      expect((cb as Record<string, unknown>).state).toBe(state);
    }
  });

  it('every documented memory_status survives', () => {
    const values = schemaProperties('HealthResponse').find((p) => p.name === 'memory_status')
      ?.enumValues;
    expect(values, 'HealthResponse.memory_status declares no enum').toBeDefined();
    expect((values as string[]).length).toBeGreaterThanOrEqual(3);

    for (const v of values as string[]) {
      expect(
        sanitizeHealthResponse({ status: 'ok', memory_status: v }).memoryStatus,
        `memory_status '${v}' is documented and the sanitiser narrows it to 'unknown'`,
      ).toBe(v);
    }
  });
});
