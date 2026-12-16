// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1845 / P3-2883 — THE CAPABILITIES LINE OVERSTATED THE SERVER'S
 * OWN REASON, ON THE SAME SCREEN AS THE REASON.
 *
 * `sandboxTone` returns 'host' the moment `isolated === false`, and the server
 * sets that for BOTH of two different facts:
 *
 *   - there is no container engine on this machine, and
 *   - there is one, and it did not answer.
 *
 * The measured case was the second: Docker installed, running and healthy, with
 * only the endpoint wrong. The server said so correctly -- "the container engine
 * this server would use is not responding" -- and `settings-capabilities-tab`
 * renders that sentence verbatim, directly beneath a large line that read "No
 * container engine is available, so code runs directly on this machine."
 *
 * The three-state design (isolated / host / unknown, with unknown deliberately
 * first and not a fallthrough) is right. The `host` copy was the one piece that
 * re-collapsed it, by paraphrasing a measured reason into a stronger claim than
 * it makes.
 *
 * Part 1 proves the unreachable-engine case really does land on this string.
 * Part 2 holds the string to posture only: the cause is the server's to state,
 * and it is already on screen.
 */

import { describe, it, expect } from 'vitest';
import { sandboxTone, sandboxReason } from '@/lib/sandbox-posture';
import en from '@/locales/en/sidebar.json';
import ar from '@/locales/ar/sidebar.json';

const HOST_KEY = 'capabilities.sandbox.host';

describe('P3-1845 the posture line does not outrank the reason', () => {
  it('routes a REACHABLE-BUT-UNRESPONSIVE engine to the same string as an absent one', () => {
    const unresponsive = {
      isolated: false,
      reason: 'the container engine this server would use is not responding',
    } as Parameters<typeof sandboxTone>[0];

    expect(sandboxTone(unresponsive)).toBe('host');
    expect(sandboxReason(unresponsive)).toContain('not responding');
  });

  it('does not let the host posture line state a cause', () => {
    // One string serves two causes, so it may assert neither. "engine" is the
    // tell: any sentence naming the engine is making a claim about it, and the
    // only honest claim is the server's, rendered directly beneath this line.
    const strings: Array<[string, string]> = [
      ['en', en[HOST_KEY]],
      ['ar', ar[HOST_KEY]],
    ];
    for (const [locale, s] of strings) {
      expect(s, `${locale} is missing ${HOST_KEY}`).toBeTruthy();
      expect(s.toLowerCase(), `${locale} names the engine`).not.toContain('engine');
      // Arabic for "container engine".
      expect(s, `${locale} names the engine`).not.toContain('محرك');
    }
  });

  it('still says where code runs', () => {
    // The mutation guard: blanking the string would pass the test above.
    expect(en[HOST_KEY].toLowerCase()).toContain('this machine');
    expect(ar[HOST_KEY]).toContain('الجهاز');
  });
});
