// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-3223 -- and the row's stated MECHANISM does not reproduce at
// HEAD. That is the finding, and this file is the guard that keeps it true.
//
// The row says: "Testing-library's `cleanup()` does NOT remove its own
// container when a focus trap is live at teardown; the container stays in the
// document carrying the trap's `inert` and `aria-hidden`, so the NEXT test
// renders beside a hidden sibling and every query misses." It cost that lane
// four debugging cycles, so it is worth knowing whether it is still true.
//
// MEASURED, three ways, all clean:
//
//   1. An INLINE dialog left open at teardown. Auto-cleanup removed its
//      container; the next test started with `document.body.children.length`
//      of 0.
//   2. A PORTALLED dialog left open at teardown -- the case that matters,
//      because a portal puts the dialog outside the RTL container, so
//      `hideOutside` genuinely DOES hide that container: observed
//      `DIV[inert=true,ah=true]` while the test was running. Cleanup still
//      removed it, and the next test started clean.
//   3. `cleanup()` called EXPLICITLY mid-test with the trap live. Body went
//      from 2 children to 0.
//
// So `cleanup()` does remove an inert container, and `useFocusTrap`'s effect
// teardown runs during `root.unmount()` and reveals what it hid. What the row
// describes would be a real trap if it happened; at HEAD it does not.
//
// WHY THIS FILE EXISTS ANYWAY, rather than the row simply being struck: the
// property is worth an assertion because nothing else asserts it, the
// behaviour depends on two libraries' teardown ordering rather than on
// anything this repository controls, and a workaround for it is already
// carried in the tree -- `p3-161-settings-escape-is-registered-not-raced`
// calls `document.body.replaceChildren()` in `beforeEach`. Somebody paid for
// that line. This file is the instrument that would tell a future lane
// whether they still have to.
//
// WHAT THIS FILE CANNOT SEE: whichever component the original lane was
// actually driving. It reproduces the row's SHAPE -- a live focus trap at
// teardown, portalled and inline -- with the smallest component that has one,
// not the specific dialog. If the trap returns in one real dialog and not in
// this shape, this file will report green over it.
// ---------------------------------------------------------------------------

import React, { useRef } from 'react';
import { createPortal } from 'react-dom';
import { describe, it, expect, beforeAll } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { useFocusTrap } from '../use-focus-trap';

/** Every element under <body> that a trap is currently holding hidden. */
function hiddenChildren(): string[] {
  return [...document.body.children]
    .filter((c) => c.hasAttribute('inert') || c.getAttribute('aria-hidden') === 'true')
    .map((c) => `${c.tagName}[inert=${c.hasAttribute('inert')},aria-hidden=${c.getAttribute('aria-hidden')}]`);
}

function InlineDialog() {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true);
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label="inline">
      <button type="button">inside inline</button>
    </div>
  );
}

function PortalDialog() {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true);
  return createPortal(
    <div ref={ref} role="dialog" aria-modal="true" aria-label="portalled">
      <button type="button">inside portal</button>
    </div>,
    document.body,
  );
}

// No `afterEach(cleanup)` in this file ON PURPOSE. The subject IS what the
// automatic teardown does with a modal that was never closed, and a manual
// cleanup would close it first and measure nothing.

describe('P3-3223 -- a modal left open at teardown does not poison the next test', () => {
  beforeAll(() => {
    // Calibration. If the suite ever starts this file with a dirty body, every
    // "clean" assertion below would be measuring the wrong document.
    expect(document.body.children.length).toBe(0);
  });

  it('1: leaves an INLINE dialog open and never cleans up', () => {
    render(<InlineDialog />);
    expect(screen.getByRole('dialog', { name: 'inline' })).toBeTruthy();
  });

  it('2: the next test starts on an empty body and can see its own content', () => {
    expect(
      hiddenChildren(),
      'a container the previous test left open is still under <body>, carrying the trap state',
    ).toEqual([]);
    expect(document.body.children.length).toBe(0);

    render(<button type="button">plain after inline</button>);
    expect(screen.getByRole('button', { name: 'plain after inline' })).toBeTruthy();
  });

  it('3: leaves a PORTALLED dialog open -- the case where the trap really does hide the RTL container', () => {
    render(<PortalDialog />);
    expect(screen.getByRole('dialog', { name: 'portalled' })).toBeTruthy();

    // This is the arm that makes the file non-vacuous. With a portal, the RTL
    // container is OUTSIDE the dialog, so `hideOutside` hides it -- if this
    // were empty the next assertion would prove nothing, because there would
    // be no trap state to survive teardown in the first place.
    expect(
      hiddenChildren().length,
      'the portalled dialog did not cause the RTL container to be hidden, so arm 4 tests nothing',
    ).toBeGreaterThan(0);
  });

  it('4: the next test starts clean again, inert container and all', () => {
    expect(
      hiddenChildren(),
      'the inert RTL container from the portalled dialog outlived cleanup()',
    ).toEqual([]);
    expect(document.body.children.length).toBe(0);

    render(<button type="button">plain after portal</button>);
    expect(screen.getByRole('button', { name: 'plain after portal' })).toBeTruthy();
  });

  it('5: an explicit cleanup() with the trap live removes the container too', () => {
    render(<PortalDialog />);
    expect(document.body.children.length).toBeGreaterThan(0);
    cleanup();
    expect(
      document.body.children.length,
      'cleanup() left something behind while a focus trap was active',
    ).toBe(0);
  });
});
