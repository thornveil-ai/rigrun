/**
 * FINISH.md P0-462 — the server's own explanation survives the transport.
 *
 * THE DEFECT. `sanitizeApiError` discarded every message this product's server
 * wrote, at all 194 `apiFetch` call sites, and replaced it with one of eleven
 * canned sentences chosen by the HTTP status alone. Measured live in packaged
 * build 303adfd:
 *
 *   a 412 explaining that no architect model is configured -> "Request failed.
 *   Please try again."; a 502 naming the model, the finish reason and the token
 *   count -> "A server error occurred. Please try again later."
 *
 * The detail that made it a row rather than a preference:
 * `features/chat/components/build-plan-review.tsx` carries a comment saying
 * *"The server went to the trouble of saying exactly what was wrong; show it"*
 * and renders `{error}` to do so — text this module had already emptied one
 * layer below. A repair was built for exactly that panel and it was inert.
 *
 * WHAT IS PINNED HERE, and the shape of it matters: each case asserts BOTH
 * halves of SI-11a, which is the control NET-F01 was actually reaching for
 * ("provide information necessary for corrective actions WITHOUT revealing
 * information that could be exploited"). The product's own words get through;
 * a body this client cannot vouch for does not. A test that only asserted the
 * first half would license deleting the sanitiser, which is the wrong fix.
 *
 * WHY THE FIXTURES ARE PINNED TO THE GO SOURCE. The two error envelopes are a
 * cross-module contract with no gate on it, and a fixture that invents a shape
 * proves nothing about the shape the server sends. `readsGoSource` below reads
 * `go-server` and fails when the strings or the writers move — the P3-361
 * pattern: a cross-module assumption held by a test that reads the other
 * module rather than by a comment.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  apiFetch,
  apiFetchRaw,
  apiErrorStatus,
  apiErrorServerMessage,
  apiErrorProblemType,
  apiErrorExtensions,
} from '@/lib/api';

// The repository root, from this file: src/lib/__tests__ -> ... -> rigrun.
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..', '..');

function goSource(relative: string): string {
  return readFileSync(join(REPO_ROOT, 'go-server', relative), 'utf8');
}

/** A response in the shape `httputil.WriteError` writes. */
function errorJson(status: number, message: string): Response {
  return new Response(
    JSON.stringify({ error: { message, type: 'invalid_request_error', code: status } }),
    { status, headers: { 'content-type': 'application/json; charset=utf-8' } },
  );
}

/** A response in the shape `httputil.WriteProblem` writes. */
function problemJson(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ status, ...body }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function failure(res: Response, method = 'POST'): Promise<Error> {
  fetchMock.mockResolvedValue(res);
  try {
    await apiFetch('/anything', { method });
    throw new Error('the request did not fail, so this case proves nothing');
  } catch (e) {
    return e as Error;
  }
}

describe('P0-462 — the transport carries the server\'s own words', () => {
  it('the 412 that made four headline capabilities look ready reaches the user', async () => {
    // The literal sentence from go-server, not a paraphrase of it.
    const sentence = 'no architect model configured; set an OpenRouter key and architect model in Settings';
    expect(
      goSource('internal/server/orchestrator_api.go'),
      'the 412 this case is about is no longer in orchestrator_api.go. Re-measure the ' +
        'server before changing this fixture: a test that keeps an old sentence alive ' +
        'is asserting against a product that no longer exists.',
    ).toContain(sentence);

    const err = await failure(errorJson(412, sentence));

    expect(
      err.message,
      'a 412 explaining that the agentic architect is NOT configured is why four ' +
        'headline capabilities appear ready and then fail. It arrived as "Request ' +
        'failed. Please try again." for every one of 194 call sites (P0-462).',
    ).toContain(sentence);
    expect(err.message).not.toContain('Request failed. Please try again.');
    expect(apiErrorStatus(err)).toBe(412);
    expect(apiErrorServerMessage(err)).toBe(sentence);
  });

  it('the 502 naming the model and the token count reaches the user', async () => {
    const sentence =
      'architect: gemma4:12b produced 4758 chars of reasoning and no answer ' +
      '(finish_reason="length", completion_tokens=1413); raise max_tokens';

    const err = await failure(errorJson(502, sentence));

    expect(err.message).toContain('completion_tokens=1413');
    expect(err.message).not.toContain('A server error occurred');
    expect(apiErrorStatus(err)).toBe(502);
  });

  it('an RFC 7807 problem document arrives with its type, trace and extensions', async () => {
    // The envelope httputil.WriteProblem writes, including the FLATTENED
    // extension members problem_extensions.go puts at the top level.
    expect(
      goSource('internal/httputil/response.go'),
      'WriteProblem no longer sets application/problem+json; the carrier keys on that ' +
        'content type and would stop recognising the product\'s own problem documents.',
    ).toContain("w.Header().Set(\"Content-Type\", \"application/problem+json\")");

    const err = await failure(
      problemJson(403, {
        type: 'urn:rigrun:error:vision:model_cannot_see_images',
        title: 'Model Cannot See Images',
        detail: 'gemma3:4b has no vision capability, so the attached image cannot be read.',
        trace_id: 'trace-abc123',
        model: 'gemma3:4b',
      }),
    );

    expect(err.message).toContain('Model Cannot See Images');
    expect(err.message).toContain('gemma3:4b has no vision capability');
    expect(apiErrorProblemType(err)).toBe('urn:rigrun:error:vision:model_cannot_see_images');
    expect(
      apiErrorExtensions(err),
      'RFC 7807 extension members are the MACHINE-READABLE operands of the URN — the ' +
        'model name, the limit, the field. A call site that has them does not have to ' +
        'parse prose, which is the whole point of 53C\'s extensions map.',
    ).toEqual({ model: 'gemma3:4b' });
    expect((err as { traceId?: string }).traceId).toBe('trace-abc123');
  });

  // --- the other half of SI-11a: what must still NOT reach a screen ---------

  it('an unrecognised body is still sanitised — a stack trace does not reach the user', async () => {
    const leak =
      '<html><body><pre>panic: runtime error: index out of range\n' +
      '\tgoroutine 41 [running]:\n\tmain.(*Server).handle(0xc0000b4000, /home/jesse/src/rigrun/internal/server/server.go:412)' +
      '</pre></body></html>';

    const err = await failure(
      new Response(leak, { status: 500, headers: { 'content-type': 'text/html' } }),
    );

    expect(
      err.message,
      'NET-F01\'s actual threat is a body this client cannot vouch for. An HTML error ' +
        'page from something between us and the backend is exactly that case, and it ' +
        'must keep the canned sentence.',
    ).toBe('A server error occurred. Please try again later.');
    expect(err.message).not.toContain('goroutine');
    expect(err.message).not.toContain('server.go:412');
    expect(apiErrorServerMessage(err)).toBeUndefined();
  });

  it('a problem document from a server that is not ours keeps the canned sentence', async () => {
    // Same content type, foreign URN. Provenance is the gate, not the header:
    // this client can be pointed at a REMOTE operator-owned backend (see
    // getBearerToken), so "it is always loopback" is not a premise the fix
    // may rest on.
    const err = await failure(
      problemJson(403, {
        type: 'https://example.invalid/errors/denied',
        title: 'Denied by upstream',
        detail: 'internal cluster node k8s-prod-7 refused: token 9f3a... for svc-account rigrun-edge',
      }),
    );

    expect(err.message).toBe('You do not have permission to perform this action.');
    expect(err.message).not.toContain('k8s-prod-7');
    expect(apiErrorServerMessage(err)).toBeUndefined();
  });

  it('a secret shape inside a first-party message is redacted before it is shown', async () => {
    const err = await failure(
      errorJson(400, 'upstream rejected the key sk-or-v1-abcdef0123456789abcdef0123456789 supplied for routing'),
    );

    expect(err.message).toContain('upstream rejected the key');
    expect(
      err.message,
      'defence in depth for SI-11a\'s second clause: the server-side RedactSecrets is ' +
        'the control, but text crossing this boundary is about to be rendered.',
    ).not.toContain('abcdef0123456789');
    expect(err.message).toContain('[REDACTED]');
  });

  it('a long body is clamped rather than pasted whole into the UI', async () => {
    const err = await failure(errorJson(400, 'x'.repeat(5000)));
    expect(err.message.length).toBeLessThanOrEqual(401);
    expect(err.message.endsWith('…')).toBe(true);
  });

  it('an empty first-party message falls through to the canned sentence, never to blank', async () => {
    const err = await failure(errorJson(404, '   '));
    expect(err.message).toBe('The requested resource was not found.');
  });

  // --- apiFetchRaw: the path the export lane had to bypass ------------------

  it('apiFetchRaw carries the server\'s words too, so a per-call-site bypass is not needed', async () => {
    // FINISH.md P0-363: 52G wrote a bespoke `officeFailureReason` that fetches
    // OUTSIDE this module to get a Word/Slides 500 body onto a screen, because
    // apiFetchRaw shredded it identically. That workaround should now be
    // reproducible through the transport.
    fetchMock.mockResolvedValue(errorJson(500, 'pandoc not found in PATH: the Word export needs it to convert the report'));

    await expect(apiFetchRaw('/research/docx/abc', { method: 'POST' })).rejects.toThrow(
      /pandoc not found in PATH/,
    );
  });

  // --- the end-to-end the build-plan-review comment demands -----------------

  it('the plan-review panel\'s `error` is the server\'s sentence, not this module\'s', async () => {
    const sentence = 'tasks T3 and T4 both write parser/parser.go';
    fetchMock.mockResolvedValue(errorJson(502, sentence));

    const { planGoal } = await import('@/features/orchestrator/api');
    let message = '';
    try {
      await planGoal('build a parser');
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }

    expect(
      message,
      'build-plan-review.tsx renders `{error}` under a comment demanding the server\'s ' +
        'precise explanation. The store sets `error` from `e.message`, so this string ' +
        'IS what that panel paints.',
    ).toContain(sentence);
  });
});

describe('P0-462 / P0-1690 — the raw body is NOT logged, because nothing was reading it', () => {
  // THIS ASSERTION USED TO REQUIRE THE OPPOSITE, and the reason it did was
  // reasonable at the time: the raw body went to `console.error`, which the
  // module header said electron-log wrote to disk, so removing it would have
  // destroyed NET-F01's audit trail.
  //
  // FINISH.md P0-1690 measured that premise and it is FALSE. `log.initialize()`
  // is called nowhere in `electron/`, and electron-log 5.4.3 installs the
  // renderer bridge only from `initialize()`, whose `spyRendererConsole` option
  // defaults to false. A renderer `console.error` reaches DevTools and nothing
  // else. So that line put the full raw failure body — which on this product
  // can be a chat response, a filename or CUI — into DevTools on every non-401
  // and into no audit trail whatsoever. It paid the entire exposure and bought
  // nothing.
  //
  // Owner decision, 2026-09-21: stop claiming the capability and remove the
  // logging. The old assertion could only pass while that defect was present,
  // which is the shape wave 67 found in rolling-alias-port.test.ts. It is
  // inverted rather than deleted, because deleting it would remove the only
  // place that remembers this decision.
  it('does not put the raw failure body on the renderer console', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const leak = '<html>panic: goroutine 41 server.go:412</html>';
    fetchMock.mockResolvedValue(
      new Response(leak, { status: 500, headers: { 'content-type': 'text/html' } }),
    );

    let thrown: unknown;
    await apiFetch('/anything', { method: 'POST' }).catch((e) => {
      thrown = e instanceof Error ? e.message : e;
    });

    const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(
      logged,
      'the raw failure body is on the renderer console again. It reaches DevTools and ' +
        'no audit trail \u2014 electron-log is not initialised \u2014 so this is exposure ' +
        'with no compensating record. See FINISH.md P0-1690.',
    ).not.toContain('server.go:412');

    // The user-facing half must still work: removing the log must not have
    // removed the explanation the caller gets.
    expect(
      String(thrown ?? ''),
      'the raw body stopped being logged AND the caller lost its explanation \u2014 ' +
        'that is not this decision, it is a regression.',
    ).not.toBe('');
  });
});
