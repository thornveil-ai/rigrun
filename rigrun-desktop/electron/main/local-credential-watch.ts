// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// The alarm for a server that never gave this app any authority.
//
// FINISH.md P0-112 raised it; P0-161 made it reachable and moved it here.
//
// WHY IT IS A MODULE. It used to be nine lines inside index.ts's whenReady
// handler, guarded by a boolean that whenReady had computed a moment earlier:
//
//	if (effectiveMode === 'local' && serverEnabled && backendReady) { ... }
//
// Nothing could test that, because nothing can call it: it is a closure over
// local variables inside an event handler that only a real Electron app runs.
// So it was "tested" by asserting the text of the condition existed in the
// source — which is how an assertion came to PIN THE DEFECT IN PLACE. The
// condition it pinned was `backendReady`, the result of a 30-second blocking
// health probe, against a server measured at 47 and 175 seconds of cold start.
// On the launches that mattered `backendReady` was false, the guard did not
// run, and the user got exactly the symptom the guard's own comment named — a
// sign-in form for a server on their own computer, with no account to type into
// it — with nothing said anywhere.
//
// THE THREE OUTCOMES, which are three different sentences and must not be
// collapsed into two:
//
//	ready, credential present   nothing is said; the renderer signs itself in
//	ready, credential missing   the server came up and gave this app no
//	                            authority. That is a bug in the server and the
//	                            user is told so.
//	port never answered         no server. Also told, and NOT confused with the
//	                            case above: "could not sign in" and "there is
//	                            nothing to sign in to" send a person to
//	                            completely different places.
//
// AND THE FOURTH, WHICH IS THE ONE WITH TEETH: still starting, for longer than
// the bind deadline. NOTHING IS SAID. A server that is reporting its phase
// second by second has bound its port, is running, and is doing work; raising
// an alarm against it because a stopwatch ran out is the precise mistake
// P0-161 is about, and it would be very easy to reintroduce here by letting the
// deadline fire on elapsed time alone. The deadline is armed against SILENCE,
// not against slowness.
// ---------------------------------------------------------------------------

import log from 'electron-log';
import { describeLocalCredentialFailure, loadLocalCredential } from './local-credential';
import { BIND_DEADLINE_MS, type BackendReadiness } from './backend-readiness';
import type { StartupNotice } from './backend-process';

export interface CredentialWatchOptions {
  /** True only when THIS process started a local server. */
  isLocalServer: boolean;
  /** The health URL being watched, so a message can name it. */
  url: string;
  /** Subscribe to readiness. Returns an unsubscribe function. */
  subscribe: (cb: (r: BackendReadiness) => void) => () => void;
  /** Where a notice goes. */
  raise: (notice: StartupNotice) => void;
  /** Injected for the test; real callers leave it alone. */
  readCredential?: typeof loadLocalCredential;
  /** Injected for the test; real callers leave it alone. */
  deadlineMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Watch until the backend's state answers the question, then say what it
 * answered. Returns a function that stops watching.
 */
export function watchLocalCredential(opts: CredentialWatchOptions): () => void {
  const readCredential = opts.readCredential ?? loadLocalCredential;
  const deadlineMs = opts.deadlineMs ?? BIND_DEADLINE_MS;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let settled = false;
  let stopped = false;
  let unsubscribe: (() => void) | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimer(bindAlarm);
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
  };

  const bindAlarm = setTimer(() => {
    // Armed against SILENCE. Any 'starting' report disarms it below, because a
    // server that reports a phase has demonstrably bound its port.
    if (settled || stopped) return;
    settled = true;
    log.error(`Backend has not opened ${opts.url} after ${deadlineMs}ms`);
    opts.raise({
      level: 'error',
      title: 'RigRun — the local server has not started',
      body:
        `Nothing is listening at ${opts.url}.\n\n` +
        'RigRun opens its server port before it does any of its slow startup work, ' +
        'so a port that has never answered means the server process is not running — ' +
        'not that it is being slow.\n\n' +
        'The rest of RigRun still works; chat needs the server. The log has the reason.',
    });
  }, deadlineMs);

  unsubscribe = opts.subscribe((readiness) => {
    if (stopped) return;

    if (readiness.state === 'starting') {
      // It bound. Whatever it is doing and however long it takes, the silence
      // alarm no longer applies, and no new one replaces it.
      clearTimer(bindAlarm);
      settled = true;
      return;
    }

    if (readiness.state !== 'ready') return;

    clearTimer(bindAlarm);
    settled = true;

    if (!opts.isLocalServer) {
      // Remote and shared modes provision no local credential, so its absence
      // says nothing at all.
      stop();
      return;
    }

    const credential = readCredential();
    if (!credential.ok) {
      const message = describeLocalCredentialFailure(credential);
      log.error(`Local credential unavailable: ${message} (reason=${credential.reason})`);
      opts.raise({
        level: 'error',
        title: 'RigRun — could not sign in to the local server',
        body:
          message +
          '\n\nUntil this is resolved RigRun has no authority on its own server: ' +
          'file upload, tool execution and Code Mode will be refused.',
      });
    } else {
      log.info(`Local credential present at ${credential.path}`);
    }
    stop();
  });

  return stop;
}
