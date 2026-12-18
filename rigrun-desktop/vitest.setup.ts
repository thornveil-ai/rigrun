// FINISH.md wave-70 close. Importing this module INITIALISES i18next as a
// side effect, so a component rendered in a test resolves its real English
// instead of rendering the key.
//
// Without it every conversion from a literal to t() silently breaks whatever
// test asserted on that copy, and the cheapest repair is to assert on the KEY
// -- which stops the test measuring what a user sees. That trade was about to
// be made for one string; it is a whole class, so it is fixed here once.
import '@/lib/i18n';

// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import '@testing-library/jest-dom/vitest';

// FINISH.md P3-108. A live region announcing a state change carries the same
// words the screen already shows -- that is what makes it useful to someone
// who cannot see the screen, and it means `getByText` finds the phrase twice.
//
// The library's own answer is `defaultIgnore`, which already skips `script`
// and `style` for the same reason: those nodes contain text nobody reads.
// `[data-rr-announcement]` joins them, so a screen-reader mirror is not a
// second occurrence of its own text. Nothing else in the tree carries the
// attribute, so this narrows no existing query.
import { configure as configureTestingLibrary } from '@testing-library/dom';

configureTestingLibrary({ defaultIgnore: 'script, style, [data-rr-announcement]' });

// FINISH.md P4-30. Runs before EVERY test file, because vitest re-runs its
// setup files per file. A desktop test reached the developer's real
// ~/.rigrun/local-credential.json and put his live local admin password into an
// assertion diff; go-server has had an enforced rule against this since P1-26
// (internal/testhome) and the desktop side had none at all. See ./test-home.ts
// for why the unit of isolation is the FILE and not the run.
//
// This has to stay above everything else here that could touch the disk, and it
// is not optional per file — that is the whole point of it living in the setup
// file rather than in the two tests that were known to need it.
import { isolateHomeForThisFile } from './test-home';

isolateHomeForThisFile();

// Polyfill localStorage for zustand persist middleware in jsdom
if (typeof globalThis.localStorage === 'undefined' || !globalThis.localStorage?.setItem) {
  const store: Record<string, string> = {};
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => { store[key] = value; },
      removeItem: (key: string) => { delete store[key]; },
      clear: () => { Object.keys(store).forEach(k => delete store[k]); },
      get length() { return Object.keys(store).length; },
      key: (i: number) => Object.keys(store)[i] ?? null,
    },
    writable: true,
  });
}

// Polyfill crypto.randomUUID for jsdom (used by conversationStore)
if (typeof globalThis.crypto === 'undefined') {
  Object.defineProperty(globalThis, 'crypto', {
    value: {
      randomUUID: () => {
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(
          /[xy]/g,
          (c) => {
            const r = (Math.random() * 16) | 0;
            const v = c === 'x' ? r : (r & 0x3) | 0x8;
            return v.toString(16);
          },
        );
      },
    },
  });
}
// FINISH.md P0-224 — the whole suite's unhandled-rejection enforcement is
// conditional on something nothing was checking.
//
// vitest's worker installs one listener per event and then bails out of
// reporting when a SECOND one exists:
//
//   // if there is another listener, assume that it's handled by user code
//   // one is Vitest's own listener
//   if (processListeners(event).length > 1) return;
//   -- vitest 4.0.18, dist/chunks/startModuleRunner.DEj0jb3e.js
//
// Measured on the `leaks-during-a-test` fixture: with no extra listener the run
// prints "Errors 1" and exits 1; with ONE no-op `process.on('unhandledRejection',
// () => {})` in a setup file it prints nothing and exits 0. So a single line in
// any setup file, dependency, or product module a test imports silently turns
// off the enforcement that P0-218 established — and the failure mode is a green
// suite, which is the shape this whole effort keeps finding.
//
// Checked in an afterAll rather than at setup time because the listener would
// be installed by a module IMPORT, which happens after setup files run. Both
// events are checked: the same bail-out covers uncaughtException.
//
// Census over the full suite at the time this landed: 219 of 219 files, exactly
// 1 and 1. The threshold is vitest's own `> 1`, so this cannot disagree with
// the runner about when enforcement is off.
import { afterAll } from 'vitest';

const ERROR_EVENTS = ['unhandledRejection', 'uncaughtException'] as const;

afterAll(() => {
  for (const event of ERROR_EVENTS) {
    const count = process.listenerCount(event);
    if (count > 1) {
      throw new Error(
        `P0-224: ${count} '${event}' listeners are installed (expected exactly 1, vitest's own).\n` +
          "vitest stops reporting unhandled errors as soon as a second listener exists, so this\n" +
          'test file — and every other file in this worker — would report PASS while throwing.\n' +
          'Find the `process.on(\'' + event + "', …)` that was added and remove it. If a dependency\n" +
          'installs it, the test must remove it again before it finishes; there is no setting that\n' +
          'restores the enforcement while the listener is present.',
      );
    }
  }
});

// @tiptap/react does not destroy its editor when the component unmounts: it
// schedules the destroy on a 1 ms setTimeout (EditorInstanceManager
// .scheduleDestroy) so a React strict-mode remount can cancel it. When a test
// file's last test unmounts the editor and the file then ends, vitest tears the
// jsdom environment down before that timer fires, and Editor.destroy() throws
// `ReferenceError: window is not defined` as an unhandled error after the file
// has already passed, which fails the whole run. Give the timer a chance to run
// while the DOM still exists. The real setTimeout is captured here, at setup
// time, so a file that left vi.useFakeTimers() installed cannot hang this hook
// (fake timers would never advance it); the unhandled-error detection above is
// left exactly as it was.
const realSetTimeout = globalThis.setTimeout;

afterAll(async () => {
  if (typeof window === 'undefined') return;
  await new Promise<void>((resolve) => {
    realSetTimeout(resolve, 20);
  });
});
