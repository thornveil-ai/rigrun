// @vitest-environment node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-163 — the structured preference read is ON the bridge.
 *
 * `readPreferenceOutcome` existed, was correct, and was main-process only. The
 * renderer could not call it at all, so 31G — needing to know whether the
 * preference store was usable — had to infer it from the WRITE path instead.
 * A primitive with one reachable caller is not a fix; it is a fix that has not
 * shipped yet.
 *
 * Lives in its own file because it replaces the `electron` module double with a
 * renderer-side one (contextBridge + ipcRenderer), which cannot coexist with
 * the main-process double the other preference tests install.
 *
 * Reverting the preload binding fails `getOutcome is a function`; renaming the
 * channel on either side fails the channel assertion.
 */

import { describe, it, expect, vi, beforeAll } from 'vitest';

const exposed: Record<string, unknown> = {};
const invocations: Array<{ channel: string; args: unknown[] }> = [];

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: Record<string, unknown>) => {
      Object.assign(exposed, api);
    },
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => {
      invocations.push({ channel, args });
      return Promise.resolve(undefined);
    },
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));

beforeAll(async () => {
  await import('../../preload/index');
});

describe('preload bridge: preferences', () => {
  const prefs = () => exposed.preferences as Record<string, (...a: unknown[]) => unknown>;

  it('exposes the read that can distinguish absent from unreadable', () => {
    expect(typeof prefs().get).toBe('function');
    expect(typeof prefs().getOutcome).toBe('function');
  });

  it('getOutcome invokes the channel the main process actually registers', async () => {
    invocations.length = 0;
    await prefs().getOutcome('cert_pins');
    expect(invocations).toEqual([
      { channel: 'preferences:getOutcome', args: ['cert_pins'] },
    ]);
  });

  it('get still invokes its own channel — the two are separate reads', async () => {
    invocations.length = 0;
    await prefs().get('cert_pins');
    expect(invocations).toEqual([{ channel: 'preferences:get', args: ['cert_pins'] }]);
  });
});
