// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-279 — an error names the value that caused it.
//
// 39B claimed the bad-port gate 'names the port'. 39D checked it in the
// packaged app with RIGRUN_BACKEND_PORT=not-a-port and refuted that half: the
// screen named `http://localhost:8787/health` first, then a randomly allocated
// port (49979), and never `not-a-port`. The rest of 39B's claim held — the gate
// appears in half a second with two live actions — so this is a wording-and-
// plumbing repair on a screen that is otherwise doing its job.
//
// WHY IT IS WORSE THAN SAYING NOTHING, which is the whole reason this is a
// defect rather than a nicety: 8787 is the port the base URL falls BACK to when
// port resolution fails. A reader sent to check it finds it perfectly healthy —
// or finds a completely unrelated program on it — and has learned nothing,
// except a false belief about where the problem is. A reader told only "the
// server did not start" at least still suspects their own configuration.
//
// THE RULE THESE PIN: when a supplied value is the reason, that value is what
// the screen says, and the address is not mentioned at all — because on that
// path no address was ever tried.
//
// These drive the COMPONENT. The other half — that page.tsx hands it the value
// — is in local-mode-never-asks-for-missing-credentials.test.tsx, because a
// component that renders correctly and is never given the data is this
// repository's signature defect and not something a component test can see.

import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

import { LocalOwnerGateScreen } from '../local-owner-gate-screen';

function renderGate(props: Partial<Parameters<typeof LocalOwnerGateScreen>[0]> = {}) {
  return render(
    <LocalOwnerGateScreen
      reason="server-absent"
      onPrimaryAction={() => {}}
      onUseAnotherServer={() => {}}
      {...props}
    />,
  );
}

function gateText(): string {
  return screen.getByTestId('local-owner-gate').textContent ?? '';
}

describe('P3-279 the bad-port screen names the value that failed', () => {
  afterEach(() => cleanup());

  it('names the supplied value and NOT the default address it fell back to', () => {
    // The exact pair 39D observed in the packaged app.
    renderGate({ url: 'http://localhost:8787/health', offendingPort: 'not-a-port' });

    const shown = gateText();
    expect(shown, 'the value the user supplied is absent from the error about it').toContain(
      'not-a-port',
    );
    expect(
      shown.replace(/not-a-port/g, ''),
      'the screen names 8787 — a port this run never tried and the user never ' +
        'mentioned — which sends them to investigate the wrong thing',
    ).not.toContain('8787');
    expect(
      shown,
      'the address was rendered alongside the failing value. On this path no address ' +
        'was ever tried; printing one invites the reader to go and look at it.',
    ).not.toContain('localhost:8787');
  });

  it('names a busy port the user pinned', () => {
    renderGate({ url: 'http://localhost:8787/health', offendingPort: '9999' });
    expect(gateText()).toContain('9999');
    expect(gateText()).not.toContain('8787');
  });

  it('names every port it tried when they were all busy', () => {
    renderGate({
      url: 'http://localhost:8787/health',
      offendingPort: '8787, 8800, 8801',
    });
    const shown = gateText();
    for (const port of ['8787', '8800', '8801']) {
      expect(shown, `the exhausted list omits ${port}`).toContain(port);
    }
  });

  // ------------------------------------------------------------------ the
  // NEGATIVE CONTROLS. The precedence must not become "never show an address":
  // where no value was supplied, the address IS the most useful fact there is,
  // and P0-175 put it there on purpose.

  it('still names the address when there is no supplied value to blame', () => {
    renderGate({ url: 'http://localhost:8901/health' });
    expect(
      gateText(),
      'the address disappeared from the case that has nothing else to offer — that ' +
        'is P0-175 regressing, not P3-279 being fixed',
    ).toContain('http://localhost:8901/health');
  });

  it('says neither when it knows neither, and never the word "undefined"', () => {
    renderGate({});
    const shown = gateText();
    expect(shown.length).toBeGreaterThan(40);
    expect(shown).not.toContain('undefined');
    expect(shown).not.toContain('{{');
  });

  it('leaves the other three reasons alone', () => {
    // offendingPort is about 'server-absent'. A port value must not leak into
    // the sentence for a state it has nothing to do with.
    for (const reason of ['signing-in', 'no-credential', 'signed-out'] as const) {
      cleanup();
      renderGate({ reason, offendingPort: 'not-a-port' });
      expect(gateText(), `${reason} rendered the port value`).not.toContain('not-a-port');
    }
  });

  it('keeps a next action under the new body', () => {
    // THE RULE this screen was built on: never only a spinner. A reworded body
    // must not have cost the button.
    renderGate({ url: 'http://localhost:8787/health', offendingPort: 'not-a-port' });
    expect(screen.getByTestId('local-owner-gate-primary')).toBeTruthy();
    expect(screen.getByTestId('local-owner-gate-use-another-server')).toBeTruthy();
  });
});
