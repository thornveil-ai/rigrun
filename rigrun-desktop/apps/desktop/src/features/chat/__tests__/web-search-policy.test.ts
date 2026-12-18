// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The client statement of the server's two web-search egress gates
 * (FINISH.md P0-94, P3-134).
 *
 * These exist because the composer is allowed to be MORE conservative than
 * go-server and never less, so the table below has to keep matching
 * `webSearchEgressAllowed` (AC-4, ceiling UNCLASSIFIED) and the paranoid-mode
 * refusal in `performWebSearch` (SC-7).
 */

import { describe, it, expect } from 'vitest';
import { webSearchPolicy } from '../web-search-policy';
import { ROUTING_REASON } from '@/lib/routing-reasons';

describe('webSearchPolicy', () => {
  it('an unmarked, connected conversation with the control on reaches the network', () => {
    expect(webSearchPolicy({ requested: true, classification: null, airGapped: false }))
      .toEqual({ requested: true, blockedBy: null, effective: true });
  });

  it('the control being off is the whole answer — no policy needed', () => {
    expect(webSearchPolicy({ requested: false, classification: null, airGapped: false }))
      .toEqual({ requested: false, blockedBy: null, effective: false });
  });

  it('UNCLASSIFIED is the ceiling, not a block', () => {
    const r = webSearchPolicy({ requested: true, classification: 'UNCLASSIFIED', airGapped: false });
    expect(r.blockedBy).toBeNull();
    expect(r.effective).toBe(true);
  });

  it.each(['CUI', 'cui', ' Cui ', 'FOUO', 'SECRET', 'TOP_SECRET'])(
    'blocks %s — anything above UNCLASSIFIED, in any casing the backend hands back',
    (marking) => {
      const r = webSearchPolicy({ requested: true, classification: marking, airGapped: false });
      expect(r.blockedBy).toBe(ROUTING_REASON.CLASSIFICATION);
      expect(r.effective).toBe(false);
    },
  );

  it('air-gapped mode blocks an unmarked conversation', () => {
    const r = webSearchPolicy({ requested: true, classification: null, airGapped: true });
    expect(r.blockedBy).toBe(ROUTING_REASON.PARANOID);
    expect(r.effective).toBe(false);
  });

  it('reports the MARKING when both apply, because the marking travels with the content', () => {
    const r = webSearchPolicy({ requested: true, classification: 'CUI', airGapped: true });
    expect(r.blockedBy).toBe(ROUTING_REASON.CLASSIFICATION);
    expect(r.effective).toBe(false);
  });

  it('names the block even when the control is off, so a disabled row can say why', () => {
    const r = webSearchPolicy({ requested: false, classification: 'CUI', airGapped: false });
    expect(r.blockedBy).toBe(ROUTING_REASON.CLASSIFICATION);
    expect(r.effective).toBe(false);
  });

  it('never turns a blocked request into an allowed one', () => {
    for (const classification of [null, undefined, '', 'UNCLASSIFIED', 'CUI', 'SECRET']) {
      for (const airGapped of [true, false]) {
        for (const requested of [true, false]) {
          const r = webSearchPolicy({ requested, classification, airGapped });
          // `effective` is the only thing that reaches the wire, and it is
          // never true unless the user asked AND policy permits.
          expect(r.effective).toBe(requested && r.blockedBy === null);
        }
      }
    }
  });
});
