// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MetadataFooter, routingFromMetadata } from '../metadata-footer';

/**
 * FINISH.md P0-104 — every turn shows where it went, and still shows it after a
 * reload.
 *
 * The footer was never the broken part. It has always been able to render a
 * tier badge and a model name; what it could not do was render a tier, because
 * TIER_COLORS was keyed `fast`/`balanced`/`quality` -- three words the server
 * has never emitted. router.Tier produces Cache/Local/Auto/Cloud/Haiku/Sonnet/
 * Opus/GPT-4o, so the lookup always missed and the badge, guarded on
 * `tier && tierColor`, rendered nothing for every tier the product can produce.
 *
 * The routing REASON is new. It reads persisted message metadata, which is the
 * whole point: the four-second toast it duplicates lives only on the machine
 * that happened to be watching the stream, and only when `override` is set --
 * which P0-90 proved is empty on the default auto path every new chat uses.
 */
describe('P0-104 — per-message routing provenance', () => {
  it('renders a tier the server actually emits', () => {
    render(<MetadataFooter tier="Cloud" model="gemma4:e4b" tokenCount={393} />);
    expect(screen.getByText('Cloud')).toBeTruthy();
  });

  // Owner, 2026-09-23. A turn that LEFT this machine still says so without
  // being hovered -- that is the half of P0-104 that matters, and it is
  // untouched.
  it.each(['Auto', 'Cloud', 'Haiku', 'Sonnet', 'Opus', 'GPT-4o'])(
    'renders the %s badge',
    (tier) => {
      render(<MetadataFooter tier={tier} />);
      expect(screen.getByText(tier)).toBeTruthy();
    },
  );

  // ...and the unremarkable case spends no pixels saying what is true of
  // nearly every message in the product.
  it.each(['Cache', 'Local'])('does not paint the %s badge', (tier) => {
    render(<MetadataFooter tier={tier} />);
    expect(screen.queryByText(tier)).toBeNull();
  });

  // The model identity is not destroyed by that, only demoted: it is the
  // row's title. A footer with nothing else to say still renders nothing,
  // so this asserts it on a row that has a reason to exist.
  it('keeps the model identity reachable without painting a chip', () => {
    render(<MetadataFooter tier="Local" model="gemma4:e4b" tokenCount={393} />);
    expect(screen.queryByText('gemma4:e4b')).toBeNull();
    expect(screen.getByTitle('gemma4:e4b')).toBeTruthy();
  });

  // A Local turn with nothing else to report is a blank row, not an empty
  // bordered strip under every answer.
  it('renders nothing at all for a bare Local turn', () => {
    const { container } = render(<MetadataFooter tier="Local" model="gemma4:e4b" />);
    expect(container.firstChild).toBeNull();
  });

  it('names why the turn was overridden, from persisted metadata', () => {
    render(
      <MetadataFooter
        tier="Local"
        model="gemma4:e4b"
        routing={{ tier: 'Local', reason: 'classification_override', override: true }}
      />,
    );
    const line = screen.getByTestId('message-routing-reason');
    expect(line.textContent).toMatch(/cloud models were not used/i);
  });

  it('says nothing about routing when the server did not override anything', () => {
    render(
      <MetadataFooter
        tier="Local"
        model="gemma4:e4b"
        routing={{ tier: 'Local', reason: '', override: false }}
      />,
    );
    expect(screen.queryByTestId('message-routing-reason')).toBeNull();
  });

  it('carries an unrecognised reason through rather than inheriting another decision’s sentence', () => {
    render(
      <MetadataFooter
        tier="Cloud"
        routing={{ tier: 'Cloud', reason: 'some_future_token', override: true }}
      />,
    );
    expect(screen.getByTestId('message-routing-reason').textContent).toContain('some_future_token');
  });
});

/**
 * Metadata comes off the store as untyped JSON. A message whose bag is a
 * string, an array, or carries a `routing` of the wrong shape must produce no
 * routing line -- not a crash, and not "[object Object]" under someone's answer.
 */
describe('routingFromMetadata', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'routing'],
    ['an array', [{ reason: 'x' }]],
    ['no routing key', { ttftMs: 12 }],
    ['routing as a string', { routing: 'classification_override' }],
    ['routing as an array', { routing: ['classification_override'] }],
    ['routing with no usable fields', { routing: { nope: 1 } }],
  ])('returns null for %s', (_name, input) => {
    expect(routingFromMetadata(input)).toBeNull();
  });

  it('reads a well-formed bag', () => {
    expect(
      routingFromMetadata({
        ttftMs: 100,
        routing: { tier: 'Local', reason: 'paranoid_mode', override: true },
      }),
    ).toEqual({ tier: 'Local', reason: 'paranoid_mode', override: true });
  });

  it('drops individual fields of the wrong type instead of trusting them', () => {
    expect(
      routingFromMetadata({ routing: { tier: 7, reason: 'paranoid_mode', override: 'yes' } }),
    ).toEqual({ tier: undefined, reason: 'paranoid_mode', override: undefined });
  });
});
