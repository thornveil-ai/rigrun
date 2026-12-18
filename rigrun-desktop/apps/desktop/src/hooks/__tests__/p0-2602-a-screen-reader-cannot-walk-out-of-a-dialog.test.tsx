// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-2602 — a modal that only half exists
// ---------------------------------------------------------------------------
//
// `use-focus-trap.ts` is a genuine Tab-cycling trap with focus restore, used by
// 15 dialogs. It was also the whole of this app's modal implementation, and a
// Tab cycle is not what makes a dialog modal for someone using a screen
// reader: NVDA's and JAWS's browse modes, VoiceOver's VO+arrow, and every
// headings/links/landmarks list are built from the accessibility tree and do
// not raise `keydown` at all. Nothing in this file's history ever applied
// `inert` or `aria-hidden` to the background, so that tree still contained the
// entire application while a dialog was open.
//
// These tests assert the ATTRIBUTES, not a simulated screen reader, because
// the attributes are the whole of the contract an AT reads. Every one of them
// FAILS against the code as it was: `expect(bg).toHaveAttribute('inert')` on a
// tree where the string `inert` did not appear anywhere in src/.
//
// The keyboard half is covered separately and deliberately: `it('still traps
// Tab')` is the positive control that says this change did not buy the AT half
// by breaking the half that already worked.
// ---------------------------------------------------------------------------

import React, { useRef } from 'react';
import { createPortal } from 'react-dom';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { useFocusTrap, __resetHiddenElementsForTest } from '../use-focus-trap';
import { __resetModalLayersForTest } from '../use-modal-layer';

afterEach(() => {
  cleanup();
  __resetHiddenElementsForTest();
  __resetModalLayersForTest();
});

/** A page with a background region and a dialog that traps focus when open. */
function Page({
  open,
  nested = false,
  withToast = false,
}: {
  open: boolean;
  nested?: boolean;
  withToast?: boolean;
}) {
  return (
    <div>
      <div data-testid="background">
        <button type="button">Background button</button>
        <h2>A heading a browse-mode cursor would land on</h2>
      </div>
      {withToast && (
        <div data-testid="toasts" data-rr-modal-exempt="" aria-live="polite">
          <span>Could not reach the model server</span>
        </div>
      )}
      <Dialog open={open} testId="outer" />
      {/* A SIBLING, not a child. Every dialog in this app portals to
          document.body, so the second one lands beside the first rather than
          inside it — which is exactly why the first is not protected by being
          an ancestor and has to be hidden explicitly. */}
      {nested && <Dialog open testId="inner" />}
    </div>
  );
}

function Dialog({
  open,
  testId,
  children,
}: {
  open: boolean;
  testId: string;
  children?: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, open);
  if (!open) return null;
  return (
    <div data-testid={`${testId}-backdrop`}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={testId} data-testid={testId}>
        <button type="button">{testId} first</button>
        <button type="button">{testId} last</button>
        {children}
      </div>
    </div>
  );
}

describe('P0-2602 — the background of an open dialog is hidden from assistive technology', () => {
  it('marks the background inert and aria-hidden while the dialog is open', () => {
    render(<Page open />);
    const background = screen.getByTestId('background');
    expect(background).toHaveAttribute('inert');
    expect(background).toHaveAttribute('aria-hidden', 'true');
  });

  it('leaves the dialog itself, and the backdrop it sits in, reachable', () => {
    render(<Page open />);
    expect(screen.getByTestId('outer')).not.toHaveAttribute('inert');
    // The backdrop is an ANCESTOR of the dialog, so it must stay on the path —
    // an inert backdrop swallows the click that closes the dialog.
    expect(screen.getByTestId('outer-backdrop')).not.toHaveAttribute('inert');
  });

  it('puts the background back when the dialog closes', () => {
    const { rerender } = render(<Page open />);
    expect(screen.getByTestId('background')).toHaveAttribute('inert');
    rerender(<Page open={false} />);
    const background = screen.getByTestId('background');
    expect(background).not.toHaveAttribute('inert');
    expect(background).not.toHaveAttribute('aria-hidden');
  });

  it('does not hide the background before a dialog opens', () => {
    render(<Page open={false} />);
    expect(screen.getByTestId('background')).not.toHaveAttribute('inert');
  });

  // Nesting is real in this app: Settings opens the connectors overlay on top
  // of itself, and template-picker opens the template editor. A boolean would
  // reveal the outer dialog the moment the inner one closed.
  it('a nested dialog hides the one beneath it, and gives it back on close', () => {
    const { rerender } = render(<Page open nested />);
    // The outer dialog is hidden by way of its own backdrop, which is what the
    // inner trap sees as a sibling at the top of the tree.
    expect(screen.getByTestId('outer-backdrop')).toHaveAttribute('inert');
    expect(screen.getByTestId('inner')).not.toHaveAttribute('inert');
    // ...and the background is held by BOTH traps, so one release is not enough.
    expect(screen.getByTestId('background')).toHaveAttribute('inert');

    rerender(<Page open nested={false} />);
    expect(screen.getByTestId('outer-backdrop')).not.toHaveAttribute('inert');
    expect(screen.getByTestId('background')).toHaveAttribute('inert');

    rerender(<Page open={false} />);
    expect(screen.getByTestId('background')).not.toHaveAttribute('inert');
  });

  // aria-hidden is inherited and a descendant cannot cancel it, so hiding the
  // app root silences every live region inside it. Toasts are how this app
  // reports a failure that happened while a dialog was open.
  it('leaves an opted-out live region announceable', () => {
    render(<Page open withToast />);
    const toasts = screen.getByTestId('toasts');
    expect(toasts).not.toHaveAttribute('inert');
    expect(toasts).not.toHaveAttribute('aria-hidden');
    // and the rest of the background is still hidden
    expect(screen.getByTestId('background')).toHaveAttribute('inert');
  });

  // Neither `tool-approval-dialog.tsx` nor `ExportDialog.tsx` portals: they
  // render where they sit in the tree. So the second dialog to open can mount
  // INSIDE the subtree the first one already made inert, and `inert` is
  // inherited — the new dialog would be unfocusable and absent from the
  // accessibility tree from the instant it appeared. `modal-keyboard-safety`'s
  // stacking test caught exactly this, by role, which is how a screen reader
  // would have met it.
  it('a dialog that mounts inside an already-hidden subtree is not swallowed by it', () => {
    // The shape that reproduces it, taken from the DOM the stacking test
    // printed: the FIRST dialog portals to <body>, so the app's own container
    // is a sibling of it and gets hidden whole. The SECOND dialog then renders
    // inline, inside that container, and inherits the inert.
    function PortalStack({ second }: { second: boolean }) {
      return (
        <div data-testid="app-root">
          <button type="button">Background button</button>
          {createPortal(<Dialog open testId="outer" />, document.body)}
          {second && <Dialog open testId="inner" />}
        </div>
      );
    }

    const { rerender } = render(<PortalStack second={false} />);
    // The container really is hidden — otherwise this test proves nothing.
    expect(screen.getByTestId('app-root').closest('[inert]')).not.toBeNull();

    rerender(<PortalStack second />);
    const inner = screen.getByTestId('inner');
    // Not just the element: nothing on the path down to it may be inert
    // either, because inert and aria-hidden are inherited and an unmarked leaf
    // under a marked ancestor is still gone from the accessibility tree.
    expect(inner.closest('[inert]')).toBeNull();
    expect(inner.closest('[aria-hidden="true"]')).toBeNull();
    // ...and the dialog it opened over is now the background, and is hidden.
    expect(screen.getByTestId('outer-backdrop')).toHaveAttribute('inert');

    // When the second closes, what it lifted goes back.
    rerender(<PortalStack second={false} />);
    expect(screen.getByTestId('outer-backdrop')).not.toHaveAttribute('inert');
    expect(screen.getByTestId('app-root').closest('[inert]')).not.toBeNull();
  });

  it('restores an aria-hidden value that was already there, rather than removing it', () => {
    function WithPriorValue({ open }: { open: boolean }) {
      return (
        <div>
          <div data-testid="decorative" aria-hidden="false">
            decorative
          </div>
          <Dialog open={open} testId="outer" />
        </div>
      );
    }
    const { rerender } = render(<WithPriorValue open />);
    expect(screen.getByTestId('decorative')).toHaveAttribute('aria-hidden', 'true');
    rerender(<WithPriorValue open={false} />);
    expect(screen.getByTestId('decorative')).toHaveAttribute('aria-hidden', 'false');
  });

  // POSITIVE CONTROL. The half that already worked still works.
  it('still traps Tab inside the dialog', async () => {
    const user = userEvent.setup();
    render(<Page open />);
    const first = screen.getByRole('button', { name: 'outer first' });
    const last = screen.getByRole('button', { name: 'outer last' });

    await act(async () => {
      first.focus();
    });
    await user.tab();
    expect(document.activeElement).toBe(last);
    await user.tab();
    expect(document.activeElement).toBe(first);
  });
});
