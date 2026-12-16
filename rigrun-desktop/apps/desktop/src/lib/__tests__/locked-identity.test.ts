// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-162, second defect: the lock screen's idea of who you are.
//
// Measured in the packaged app: the name read `7deefca9-...` and the avatar --
// which takes the first letter of each word of the name -- read `7`. src/app/
// page.tsx was passing `session?.userId`, the server's primary key, into a slot
// labelled for a person.
//
// The username was available the whole time. The rule these cases hold is the
// one that matters when it is not: a key is never shown AS a name. An honest
// placeholder beats a confident wrong answer, which is the same rule P0-164
// applies to "Ollama is not running".
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import {
  resolveLockedIdentity,
  looksLikeAnIdentifier,
  UNKNOWN_LOCKED_IDENTITY,
} from '../locked-identity';

describe('P0-162: a UUID is never a name', () => {
  it('POSITIVE CONTROL: returns the stored username when there is one', async () => {
    const retrieve = vi.fn(async () => 'jesse');
    await expect(resolveLockedIdentity({ retrieve })).resolves.toEqual({
      name: 'jesse',
      email: '',
    });
    expect(retrieve).toHaveBeenCalledWith('username');
  });

  it('treats a username that is an address as one', async () => {
    await expect(
      resolveLockedIdentity({ retrieve: async () => 'jesse@example.mil' }),
    ).resolves.toEqual({ name: 'jesse@example.mil', email: 'jesse@example.mil' });
  });

  it('refuses the exact identifier the packaged app displayed', async () => {
    const uuid = '7deefca9-1111-2222-3333-444444444444';
    expect(looksLikeAnIdentifier(uuid)).toBe(true);

    const identity = await resolveLockedIdentity({ retrieve: async () => uuid });
    expect(identity).toEqual(UNKNOWN_LOCKED_IDENTITY);
    expect(identity.name).not.toContain('7deefca9');
    // The avatar takes the first letter of the name. `7` was the symptom.
    expect(identity.name[0]).not.toMatch(/[0-9]/);
  });

  it('falls back to the placeholder rather than to a key, on every failure', async () => {
    const cases: Array<[string, { retrieve?: () => Promise<string | null> } | undefined]> = [
      ['no bridge at all', undefined],
      ['bridge with no retrieve', {}],
      ['retrieve returns null', { retrieve: async () => null }],
      ['retrieve returns whitespace', { retrieve: async () => '   ' }],
      [
        'retrieve throws',
        {
          retrieve: async () => {
            throw new Error('secure storage unavailable');
          },
        },
      ],
    ];

    for (const [label, bridge] of cases) {
      const identity = await resolveLockedIdentity(bridge);
      expect(identity, label).toEqual(UNKNOWN_LOCKED_IDENTITY);
    }
  });

  it('does not mistake an ordinary name for an identifier', () => {
    for (const name of ['jesse', 'rigrun-owner', 'j.morgan', 'admin', 'deadbeef']) {
      expect(looksLikeAnIdentifier(name), name).toBe(false);
    }
    // ...but a long unbroken hex run is a key however it got into the field.
    expect(looksLikeAnIdentifier('deadbeefdeadbeef')).toBe(true);
  });
});
