// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P4-13 / P4-10 — the recoverable part of
// features/chat/components/__tests__/attachments.spec.ts.
//
// Eight Playwright blocks lived in a directory no runner collects. Run for the
// first time, all eight failed in `beforeEach`: they called `page.goto('/')`
// and waited for the input without bypassing onboarding, so every one of them
// sat on the setup wizard until it timed out. Five of the eight also
// duplicated coverage the seeded harness already drives with real assertions —
// helpers/surfaces.ts attaches three files and asserts the preview strip, the
// per-file thumbnails, the full-size preview and the rejection error for a
// disguised executable.
//
// One of the eight was P4-10's dead locator: it asserted on an attachment-button
// testid that nothing in this repo declares. The app's paperclip is
// `toggle-menu-button` and the input it opens is `file-input`. The assertion
// could not fail meaningfully — Playwright would have timed out hunting markup
// that was never written, inside a file nothing executed. It is deleted rather
// than repointed, because `file-input` is already driven by surfaces.ts and
// repointing would have bought a second copy of an existing assertion.
//
// What survives is the one behaviour nothing else covers: the full-screen drop
// overlay. It is a portal listening on `document`, so no other spec's clicking
// can reach it.
//
// THE STATED BOUNDARY HAS BEEN LIFTED (FINISH.md P3-17)
// -----------------------------------------------------
// This header used to say a "closes again on drop" test could not be written
// honestly, and it was right at the time. `RichInputContainer` was
// instantiated three separate times in the `isLoading ? … : isEmpty ? … : …`
// chain in chat-layout.tsx, once per arm and each under a different parent, so
// every transition between those states unmounted one subtree and mounted
// another — and DropZoneOverlay's `isDragOver` went with it. Measured then:
// after a dragenter the overlay opened and roughly 300ms later the portal's
// DOM node was REPLACED, with no dragleave and no drop, closing itself. A
// close-assertion would have passed whether or not the drop handler worked,
// which is worse than no assertion.
//
// P3-17 hoisted the composer to a single instance at a fixed child position,
// so the overlay is no longer torn down underneath itself, and the close path
// is observable. Two tests below, and they do different jobs:
//
//   'closes again when the files are dropped' — the assertion the boundary
//     forbade. It is guarded rather than trusted: it stamps the overlay's DOM
//     node before the drop and re-reads the stamp after, so a close that came
//     from a remount fails it instead of satisfying it. On a bare '/' load the
//     old remount did not reliably land inside this test's window, so this one
//     does NOT fail on the pre-P3-17 code — the guard is what makes it mean
//     something from here on, not a regression pin.
//   'stays open across a chat state transition' — that IS the regression pin,
//     and it fails on the pre-P3-17 code. It reproduces the measured symptom
//     from the ledger deterministically: a state flip with no dragleave and no
//     drop used to close the overlay on its own.

import { test, expect } from '@playwright/test';
import { bypassOnboarding } from './helpers/expose-stores';
import { seed, CONV_A_TITLE } from './helpers/seed';

const OVERLAY = '[data-testid="drop-zone-overlay"]';

/** A DataTransfer that advertises 'Files', which is what the guard reads. */
async function fileDrag(page: import('@playwright/test').Page) {
  return page.evaluateHandle(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['drop-zone e2e'], 'dropped.txt', { type: 'text/plain' }));
    return dt;
  });
}

test.beforeEach(async ({ page }) => {
  await bypassOnboarding(page);
  // Seeded for every test in the file, not just the state-transition one.
  // Routes have to be installed before the single navigation below (a second
  // page.reload() to install them later is a whole extra dev-server compile
  // and times out under a parallel run), and the other three tests are better
  // off deterministic than running against whatever backend happens to be up.
  await seed(page, 'populated');
  await page.goto('/');
  await page.waitForSelector('[data-testid="rich-input-container"]', { timeout: 20_000 });
});

test.describe('Feature: Drop zone overlay', () => {
  test('is transparent and inert until a drag arrives', async ({ page }) => {
    const overlay = page.locator(OVERLAY);
    await expect(overlay).toHaveCSS('opacity', '0');
    await expect(overlay).toHaveAttribute('aria-hidden', 'true');
    await expect(overlay).toHaveCSS('pointer-events', 'none');
  });

  test('opens when a drag carrying files enters the window', async ({ page }) => {
    const overlay = page.locator(OVERLAY);
    await expect(overlay).toHaveAttribute('aria-hidden', 'true');

    await page.dispatchEvent('body', 'dragenter', { dataTransfer: await fileDrag(page) });

    await expect(overlay).toHaveAttribute('aria-hidden', 'false');
    await expect(overlay).toHaveCSS('pointer-events', 'auto');
  });

  test('closes again when the files are dropped', async ({ page }) => {
    const overlay = page.locator(OVERLAY);

    await page.dispatchEvent('body', 'dragenter', { dataTransfer: await fileDrag(page) });
    await expect(overlay).toHaveAttribute('aria-hidden', 'false');

    // Stamp the open overlay's DOM node. If the close we are about to assert
    // came from the composer being remounted rather than from handleDrop, the
    // node is a different one and the stamp is gone — so the assertion below
    // measures the drop handler and nothing else.
    await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) throw new Error('overlay not on screen to stamp');
      el.dataset.dropProbe = 'same-node';
    }, OVERLAY);

    await page.dispatchEvent('body', 'drop', { dataTransfer: await fileDrag(page) });

    await expect(overlay).toHaveAttribute('aria-hidden', 'true');
    await expect(overlay).toHaveCSS('opacity', '0');
    await expect(overlay).toHaveCSS('pointer-events', 'none');

    const sameNode = await page.evaluate(
      (sel) => (document.querySelector(sel) as HTMLElement | null)?.dataset.dropProbe === 'same-node',
      OVERLAY,
    );
    expect(sameNode).toBe(true);
  });

  test('stays open across a chat state transition', async ({ page }) => {
    // The ledger's measured symptom, made deterministic. A drag is in flight
    // and the chat flips state underneath it — which happens for real when a
    // conversation finishes loading while the user is dragging a file in.
    // Clicking the already-open conversation is the reliable way to produce
    // exactly that flip (setActiveConversation on the same id sets isLoading
    // for the refetch) without racing the app's own startup.
    //
    // Nothing here is a dragleave and nothing here is a drop, so the overlay
    // has no business closing. Before P3-17 it closed anyway, because the
    // composer that owns it was destroyed and rebuilt.
    await page.click(`text=${CONV_A_TITLE}`);
    await expect(page.getByText('Debug this code and explain the issue')).toBeVisible();

    const overlay = page.locator(OVERLAY);
    await page.dispatchEvent('body', 'dragenter', { dataTransfer: await fileDrag(page) });
    await expect(overlay).toHaveAttribute('aria-hidden', 'false');

    // dispatchEvent rather than click: an open overlay legitimately covers the
    // window, so a real pointer cannot reach the sidebar while a drag is in
    // flight. The event still travels through React's delegated onClick, which
    // is the entry point that matters. The user's version of this needs no
    // click at all — their conversation simply finishes loading mid-drag — and
    // that is the state flip being reproduced here.
    await page.dispatchEvent(`text=${CONV_A_TITLE}`, 'click');
    await page.waitForTimeout(600);

    await expect(overlay).toHaveAttribute('aria-hidden', 'false');
  });

  test('ignores a drag that carries no files', async ({ page }) => {
    const overlay = page.locator(OVERLAY);

    // Dragging selected text happens constantly, and a full-screen "Drop files
    // here" curtain on each of those would be a bug. This is the
    // `types.includes('Files')` guard in drop-zone-overlay.tsx.
    const textOnly = await page.evaluateHandle(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'just some words');
      return dt;
    });

    await page.dispatchEvent('body', 'dragenter', { dataTransfer: textOnly });
    await page.waitForTimeout(250);
    await expect(overlay).toHaveAttribute('aria-hidden', 'true');
    await expect(overlay).toHaveCSS('opacity', '0');
  });
});
