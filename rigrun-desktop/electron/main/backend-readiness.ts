// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// What the backend is doing, continuously, as a state the window can render.
//
// FINISH.md P0-161 / P0-165. This replaces `waitForBackend()`, which was a
// BLOCKING call with a 30-second budget sitting on the critical path to first
// paint. Three things were wrong with it and only one of them was the number:
//
//   1. It blocked. `createMainWindow()` came AFTER it, so the 30 seconds were
//      spent with no window on screen at all. Measured: T0 19:02:40, first
//      window 19:03:26 — 46 seconds of nothing.
//   2. It answered a yes/no question the backend could not answer yet. Before
//      the server bound its port early (server.BindEarly), a connection refusal
//      meant BOTH "still starting" and "never coming", and this function
//      collapsed them into `false`.
//   3. It was a DEADLINE where the server now emits PROGRESS. 30 seconds against
//      a measured 47-to-175-second startup is not a tight budget, it is a coin
//      flip; and the repair for a coin flip is not a bigger coin.
//
// WHAT REPLACED IT. A watcher that polls /health for the life of the process and
// publishes one of four states. Nothing waits on it. The window is created
// first and subscribes.
//
//	'starting'     the server answered 503 and named the phase it is in.
//	               This is a STATEMENT by the server, not an inference.
//	'ready'        the server answered 200. The API is serving and the
//	               local-owner credential exists.
//	'unreachable'  nothing answered, and the port has never answered. Could
//	               still be an executable being scanned before its first
//	               instruction runs; see BIND_DEADLINE_MS.
//	'gone'         the server process this app started has EXITED.
//
// A FAILED POLL IS NOT A STATE, and getting that wrong cost a real regression
// that only the packaged run found. The first version published 'gone' whenever
// a probe failed after one had succeeded. Measured in the packaged app against
// a server doing its model-server sweep: SIX flaps in eighty seconds —
//
//	10:45:40  gone     (a 2s probe timed out)
//	10:45:41  starting (the next one answered)
//	10:45:47  gone
//	10:45:47  starting   ... and so on
//
// — and every flap dropped the startup screen and put the sign-in form back on
// screen at 21.7 seconds. The wall, rebuilt out of the parts meant to remove it.
//
// The repair is not a longer probe timeout. It is that ONE SAMPLE CANNOT
// DISTINGUISH "busy" FROM "dead". The server is a live process saturating its
// own network stack with a discovery sweep; a loopback request to it can be
// late, and lateness is not evidence of death. What IS evidence of death is the
// child process exiting, which backend-process.ts observes directly and
// authoritatively. So:
//
//	a failed probe   leaves the last thing the server SAID standing, marked
//	                 stale, with how long ago it said it
//	a dead child     is 'gone'
//
// For a server this app did not start there is no child to observe, so there is
// no 'gone' either — and there was never a 'starting' statement to contradict.
//
// WHY THERE IS NO TIMEOUT ON 'starting'. Because the server is telling us, every
// second, which phase it is in and how long it has been in it. Abandoning a
// process that is actively reporting progress is precisely the mistake this item
// exists to correct — and any number chosen for it would be a guess about other
// people's hardware, which is the definition of the timeout that was already
// here. The user sees the phase and the elapsed time and can act on it. The one
// deadline that remains is on a port that has NEVER answered, which is a
// different claim entirely and is justified where it is defined.
// ---------------------------------------------------------------------------

import log from 'electron-log';
// FINISH.md P0-213. This watcher is the ONE thing in the main process already
// reading /health on a loop, so it is where `chat_backend.base_url` is picked
// up and handed to the engine supervisor. A second poller in ollama-manager
// would be a second chance for the desktop and the router to disagree about
// which machine is answering, which is the defect being fixed.
import { setRouterChatBackend } from './ollama-manager';
import { pinnedFetch } from './net-fetch';
import { recordServerAirGapped } from './egress-policy';

// THE SHAPE HAS ONE DECLARATION, AND IT IS NOT HERE -- FINISH.md P0-2007.
//
// This file used to declare BackendReadiness and BackendReadinessState itself,
// while electron/preload/api.ts declared them too and said in a comment that it
// was the only place they were declared, and src/lib/backend-readiness.ts
// declared a third. Three copies of one IPC shape, one of them documented as
// the single source of truth. When P3-279 added `offendingPort`, it landed in
// two of the three -- and the one it missed was the "single" one.
//
// The direction matches every other shape that crosses this bridge
// (PreferenceReadOutcome, LocalCredentialFailure, LocalSignInFailureReason):
// the PRELOAD contract file declares, main and renderer import. Re-exported
// rather than merely imported so that every existing
// `from './backend-readiness'` import keeps working.
export type { BackendReadiness, BackendReadinessState } from '../preload/api';
// A re-export does not bind the name locally, and this module uses it in six
// signatures. Caught by `npx tsc -p electron/tsconfig.json`, which the ROOT
// `tsc --noEmit` does not cover -- the root run was green over a region that
// did not include this file.
import type { BackendReadiness } from '../preload/api';

/**
 * How long a port that has NEVER answered is given before the app says so.
 *
 * DERIVED, not picked. Everything the server does before it binds is local and
 * fast — the profile guard, the FIPS self-test, the deployment-profile check and
 * the audit chain, all file operations — and the bind itself was measured at
 * 121ms after process start on a fresh profile. What is NOT fast is getting to
 * the first instruction: 37.5C measured 15.4 seconds between spawn and the
 * server's first line of stdout on this workstation, on an unsigned 26 MB
 * executable being run from a new path for the first time, i.e. Defender reading
 * all of it. That is the entire budget this number has to cover, and it is the
 * one part of startup a stranger's laptop makes WORSE rather than better.
 *
 * 60 seconds is 15.4s measured, multiplied by four for a slower disk and a more
 * aggressive scanner, rounded to a number a person can hold. It is not on the
 * path to first paint — the window exists long before it — so being generous
 * costs nothing but a later warning, whereas being tight costs a false accusation
 * that the server is broken.
 *
 * Note what it does NOT do: it does not stop the watcher and it does not stop
 * the app. It decides when the user is TOLD. The old 30 seconds decided whether
 * the app worked at all.
 */
export const BIND_DEADLINE_MS = 60_000;

/** How often to ask. 500ms: a local socket, and the phase changes in seconds. */
const POLL_INTERVAL_MS = 500;

/** Per-request budget. Longer than a loopback round trip by three orders. */
const PROBE_TIMEOUT_MS = 2_000;

type Listener = (r: BackendReadiness) => void;

let current: BackendReadiness | null = null;
let listeners: Listener[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let watchStartedAt = 0;
let everAnswered = false;
let announcedBindDeadline = false;
/** The last thing the server actually said, and when. */
let lastStatement: BackendReadiness | null = null;
let lastStatementAt = 0;
/** How this watch decides the server process is dead. Injected for the test. */
let processAlive: (() => boolean) | null = null;
/**
 * The address the live watch is pointed at, and a way to bring its next sample
 * forward. Both exist for `declareBackendExited` — see it for why.
 */
let watchedUrl: string | null = null;
let resampleSoon: (() => void) | null = null;

/** The last known state, or null when no watch has started. */
export function getBackendReadiness(): BackendReadiness | null {
  return current;
}

/**
 * Subscribe. The current state is delivered immediately when one exists, so a
 * subscriber that arrives after a transition is not left waiting for the next
 * one — which, at 'ready', may never come.
 */
export function onBackendReadiness(cb: Listener): () => void {
  listeners.push(cb);
  if (current) {
    try {
      cb(current);
    } catch (err) {
      log.warn('backend readiness subscriber threw on its first delivery:', err);
    }
  }
  return () => {
    listeners = listeners.filter((l) => l !== cb);
  };
}

function publish(next: BackendReadiness): void {
  const changed =
    current === null ||
    current.state !== next.state ||
    current.phase !== next.phase ||
    current.stale !== next.stale ||
    current.url !== next.url ||
    // P3-279: the failing value is part of the statement, not decoration. A
    // change from "nothing answered" to "you asked for not-a-port" must reach
    // the renderer even when state and url are unchanged.
    current.offendingPort !== next.offendingPort;
  current = next;
  if (!changed) return;

  log.info(
    `BACKEND_READINESS | ${next.state}` +
      (next.phase ? ` | ${next.phase}` : '') +
      (next.detail ? ` | ${next.detail}` : '') +
      ` | watched=${next.watchedMs}ms`,
  );
  for (const l of listeners) {
    try {
      l(next);
    } catch (err) {
      log.warn('backend readiness subscriber threw:', err);
    }
  }
}

/**
 * Report that no server was started and none is going to answer.
 *
 * FINISH.md P0-175. index.ts skips the watch entirely when startBackend()
 * returns 'port-unavailable' — correctly, because there is no process to poll,
 * and because the address the watch WOULD be pointed at in that case is the
 * default port, which is very likely occupied by whatever just took it.
 * Polling that would report a stranger's server as ours and sign the user in
 * to it.
 *
 * But skipping it left `getBackendReadiness()` at null forever, and null in the
 * renderer means "the watcher has not spoken yet" — which page.tsx renders as
 * the startup screen. So the one launch where the app knows for CERTAIN that no
 * server exists was the one launch that showed "starting…" with no end and
 * nothing to press, behind a modal dialog that had already said the opposite. A
 * dead end assembled out of two correct decisions.
 *
 * This states the fact instead, once, with no probe: 'unreachable', which is
 * what the renderer's local-mode gate acts on. Not 'gone' — nothing was ever
 * here to leave, the same distinction `everAnswered` guards in probe() below.
 */
export function declareBackendNotStarted(
  url: string,
  detail: string,
  offendingPort?: string,
): void {
  stopBackendReadinessWatch();
  watchStartedAt = Date.now();
  everAnswered = false;
  announcedBindDeadline = false;
  lastStatement = null;
  lastStatementAt = 0;
  processAlive = null;
  current = null;
  publish({ state: 'unreachable', watchedMs: 0, url, detail, offendingPort });
}

/**
 * Hand /health's `chat_backend` to the engine supervisor -- FINISH.md P0-213.
 *
 * Exported for its test. Tolerant by design: a backend that predates the field,
 * or a body that is not an object, means "nobody told us where the engine is",
 * which must clear any previous answer rather than leave a stale remote address
 * standing. `base_url` is the only field that matters here and `state` only
 * labels where it came from, so both are read defensively and neither is
 * defaulted into something that looks like a fact.
 */
export function recordChatBackend(body: unknown): void {
  const o = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const cb = o.chat_backend;
  if (typeof cb !== 'object' || cb === null) {
    setRouterChatBackend(null);
    return;
  }
  const c = cb as Record<string, unknown>;
  setRouterChatBackend({
    state: typeof c.state === 'string' ? c.state : undefined,
    baseUrl: typeof c.base_url === 'string' ? c.base_url : undefined,
  });
}

/**
 * Read one /health response into a readiness state.
 *
 * Exported for its test. The classification is the whole contract with
 * go-server's BootGate, and a contract asserted only through a live socket is
 * one that gets re-learned.
 */
export function classifyHealth(
  status: number,
  body: unknown,
  url: string,
  watchedMs: number,
): BackendReadiness {
  const o = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const version = typeof o.version === 'string' ? o.version : undefined;

  if (status === 200) {
    return { state: 'ready', watchedMs, url, version };
  }

  // 503 is the BootGate. Anything else non-200 from a server that answered at
  // all is still "up but not serving the API", which for a user is the same
  // situation and must not be reported as a dead server — but it carries no
  // phase, and inventing one would put words in the server's mouth.
  return {
    state: 'starting',
    phase: typeof o.phase === 'string' ? o.phase : undefined,
    detail: typeof o.detail === 'string' ? o.detail : undefined,
    serverElapsedMs: typeof o.elapsed_ms === 'number' ? o.elapsed_ms : undefined,
    watchedMs,
    url,
    version,
  };
}

async function probe(url: string): Promise<void> {
  const watchedMs = Date.now() - watchStartedAt;
  try {
    const response = await pinnedFetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const body = await response.json().catch(() => ({}));
    everAnswered = true;
    // P0-213: before classifying, tell the engine supervisor which model server
    // chat is actually pointed at. Done on every sample, not once at startup,
    // because `adopted` can arrive seconds or minutes after the first 200 -- the
    // sweep outlives the boot gate by design (see chat_backend_status.go).
    recordChatBackend(body);
    if (response.status === 200) {
      recordServerAirGapped(body);
    }
    const statement = classifyHealth(response.status, body, url, watchedMs);
    lastStatement = statement;
    lastStatementAt = Date.now();
    publish(statement);
    return;
  } catch {
    // Fall through: nothing answered THIS TIME. Which is one sample.
  }

  // The one authoritative death signal: the process this app started is gone.
  //
  // GATED ON everAnswered, and the packaged run is why. With the backend binary
  // missing, startBackend() spawns nothing, isBackendRunning() is false from the
  // first millisecond, and this published
  //
  //	BACKEND_READINESS | gone | watched=0ms
  //
  // before anything had ever been asked. "Gone" is a claim that something was
  // here and left; an install that never had a server has not lost one, it never
  // had one, and that is 'unreachable' — which is also the state the bind
  // deadline is armed against, so the wrong answer here suppressed the message
  // the user was owed.
  if (everAnswered && processAlive && !processAlive()) {
    publish({ state: 'gone', watchedMs, url });
    return;
  }

  if (lastStatement) {
    // It said something, and nothing has contradicted it. Re-publish it as its
    // own last word rather than inventing a new state on a missing reply.
    publish({
      ...lastStatement,
      watchedMs,
      stale: true,
      staleForMs: Date.now() - lastStatementAt,
    });
    return;
  }

  publish({ state: 'unreachable', watchedMs, url });
  if (!announcedBindDeadline && watchedMs >= BIND_DEADLINE_MS) {
    announcedBindDeadline = true;
    log.warn(
      `BACKEND_READINESS | ${url} has not answered in ${Math.round(watchedMs / 1000)}s. ` +
        'The server binds its port before it does any expensive work, so a port that has ' +
        'never answered means the process is not running rather than that it is slow.',
    );
  }
}

/**
 * The backend process this app owns has exited.
 *
 * FINISH.md P3-2524. THE DESKTOP'S ONLY DEATH SIGNAL FOR THE BACKEND IT OWNS
 * WAS A 10-SECOND POLL WHOSE UNCHANGED ANSWERS ARE DROPPED, so an ordinary
 * crash and its restart could be COMPLETELY INVISIBLE to every readiness
 * consumer. Three facts compose into that:
 *
 *   1. the watch slows to 10,000 ms once it reaches `ready`;
 *   2. `publish()` returns early unless state, phase, url, staleness or
 *      offending port CHANGED, so `ready` -> (crash) -> `ready` emits nothing;
 *   3. the supervisor respawns after 2,000 ms.
 *
 * The ordinary crash is therefore over before the next sample, and the renderer
 * is told nothing: not `gone`, not `starting`, not even a repeat of `ready`.
 * `serverAbsent`, the starting screen and the credential wall all read this
 * value and could all be up to ten seconds behind the process they describe.
 *
 * The authoritative signal already existed and was already wired for a
 * different purpose: the child's `exit` event, which `announceRestart` fires
 * from synchronously. This is that signal reaching readiness.
 *
 * WHY IT DOES NOT SIMPLY PUBLISH `gone` UNCONDITIONALLY: `gone` is a claim that
 * something was here and left. An install whose binary is missing never had a
 * server, and saying `gone` there suppressed the bind-deadline message the user
 * was owed -- the exact mistake the `everAnswered` gate in `probe()` exists to
 * prevent. Same gate, same reason.
 *
 * `lastStatement` is CLEARED, and that is the half a naive publish would miss:
 * the stale re-publish arm re-states the server's last word when a sample gets
 * no reply, so without this the very next tick would re-assert the `ready` the
 * process just stopped being able to honour.
 */
export function declareBackendExited(reason: string): void {
  const url = watchedUrl;
  if (!url) return;

  lastStatement = null;
  lastStatementAt = 0;

  const watchedMs = Date.now() - watchStartedAt;
  if (everAnswered) {
    log.info(`BACKEND_READINESS | exit-driven | ${reason}`);
    publish({ state: 'gone', watchedMs, url });
  }

  // Back to the fast cadence. Without this the recovery is still up to ten
  // seconds away -- the death would be prompt and the resurrection would not,
  // which is a worse shape than the one this replaces because the app would
  // then show a dead backend for longer than it was dead.
  resampleSoon?.();
}

/**
 * Begin watching, and keep watching.
 *
 * Returns immediately. NOTHING IN STARTUP AWAITS THIS — that is the point of
 * P0-165, and a future edit that puts an `await` in front of it puts the whole
 * wait back on the path to first paint.
 */
export function startBackendReadinessWatch(
  healthUrl: string,
  opts: { isProcessAlive?: () => boolean } = {},
): void {
  stopBackendReadinessWatch();
  watchStartedAt = Date.now();
  everAnswered = false;
  announcedBindDeadline = false;
  current = null;
  lastStatement = null;
  lastStatementAt = 0;
  processAlive = opts.isProcessAlive ?? null;
  watchedUrl = healthUrl;

  const tick = async () => {
    await probe(healthUrl);
    // Once ready, keep watching at a slower cadence rather than stopping: a
    // backend that dies or is restarted has to be visible, and a watcher that
    // exits on first success cannot report that.
    const delay = current?.state === 'ready' ? 10_000 : POLL_INTERVAL_MS;
    timer = setTimeout(() => void tick(), delay);
  };

  // P3-2524. The one way to bring the next sample forward, handed to
  // `declareBackendExited`. It replaces the pending timer rather than adding a
  // second one, so two exits in quick succession cannot leave two tick chains
  // running against one watch.
  resampleSoon = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void tick(), 0);
  };

  void tick();
}

/** Stop watching. Called on quit and by the tests. */
export function stopBackendReadinessWatch(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  // P3-2524. Cleared with the timer: a `resampleSoon` left behind by a stopped
  // watch would restart the tick chain it belongs to, which is the classic
  // shape of a timer that outlives its owner.
  resampleSoon = null;
}

/** Test-only: module state outlives a vitest `cleanup()`. */
export function __resetBackendReadinessForTests(): void {
  stopBackendReadinessWatch();
  listeners = [];
  current = null;
  everAnswered = false;
  announcedBindDeadline = false;
  watchStartedAt = 0;
  lastStatement = null;
  lastStatementAt = 0;
  processAlive = null;
  watchedUrl = null;
  resampleSoon = null;
}
