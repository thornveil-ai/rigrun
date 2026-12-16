// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-2748 — four of five live regions go silent while a dialog is
 * open, and the row's own suggested next step would have made it worse.
 *
 * THE ROW. "`aria-hidden` is inherited and a descendant cannot cancel it, so
 * hiding the app root silences every live region inside it... The candidates
 * to look at next are the chat-error offers banner and the streaming-phase
 * indicator, both of which can raise while a dialog is open."
 *
 * MEASURED, AND THE CANDIDATE IS THE WRONG ONE. `[data-rr-modal-exempt]` does
 * not mark a subtree "announceable". It removes the subtree from the walk
 * entirely, so it gets neither `aria-hidden` NOR `inert` — and `inert` is what
 * keeps the page behind a modal out of the tab order. The two cannot be
 * separated, because `inert` content is by definition also hidden from
 * assistive technology: a subtree that can speak during a modal is a subtree
 * the user can Tab into during a modal.
 *
 * For the toast container that trade is bought deliberately and costs one
 * dismiss button. THE CHAT-ERROR OFFERS BANNER IS NOT THAT SHAPE: its whole
 * point is the OFFERS, which are buttons, and it sits inside the chat surface
 * the modal exists to take the user away from. Exempting it hands a keyboard
 * user a path into controls that act on a conversation they cannot see, while
 * a dialog is open in front of them. That is a worse defect than the one being
 * fixed, and it is invisible in review because the attribute reads as "let
 * this speak".
 *
 * SO THE ANSWER IS NOT AN ATTRIBUTE ON THAT BANNER. A region that must speak
 * during a modal belongs OUTSIDE the hidden subtree — portalled, like
 * `Toast.tsx`, which is the one marker in the tree and is the mechanism the
 * app already has for "something happened while you were busy".
 *
 * This file records that, with the measurement, so the next wave does not
 * spend its budget adding the attribute and discovering the cost afterwards.
 * The row's acceptance is "either exempted or KNOWN to be silenced"; this is
 * the second branch, taken deliberately rather than by omission.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { hideOutside } from '@/hooks/use-focus-trap';

const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex="0"]';

function build(): { dialog: HTMLElement; app: HTMLElement; exempt: HTMLElement } {
  document.body.replaceChildren();

  const app = document.createElement('div');
  app.setAttribute('data-testid', 'app-root');
  app.innerHTML = `
    <div aria-live="polite" role="status" data-testid="stream-phase">Thinking</div>
    <div aria-live="polite" role="status" data-testid="chat-error">
      Something failed
      <button type="button">Retry</button>
      <button type="button">Switch model</button>
    </div>
  `;

  const exempt = document.createElement('div');
  exempt.setAttribute('data-rr-modal-exempt', '');
  exempt.setAttribute('aria-live', 'polite');
  exempt.innerHTML = '<span>Saved</span><button type="button">Dismiss</button>';

  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.innerHTML = '<button type="button">Close</button>';

  document.body.append(app, exempt, dialog);
  return { dialog, app, exempt };
}

/** aria-hidden is INHERITED, so ask the ancestors, not the node. */
function hiddenFromAT(el: Element): boolean {
  for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
    if (n.getAttribute('aria-hidden') === 'true') return true;
  }
  return false;
}

/** inert is inherited too, and is what removes a subtree from the tab order. */
function inert(el: Element): boolean {
  for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
    if (n.hasAttribute('inert')) return true;
  }
  return false;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('P3-2748 — what an exemption actually buys, and what it costs', () => {
  it('a live region inside the app root is silenced while a dialog is open', () => {
    const { dialog, app } = build();
    const release = hideOutside(dialog);

    for (const id of ['stream-phase', 'chat-error']) {
      const region = app.querySelector(`[data-testid="${id}"]`)!;
      expect(
        hiddenFromAT(region),
        `${id} was expected to be silenced: aria-hidden is inherited and a descendant cannot cancel it`,
      ).toBe(true);
    }

    release();
    expect(hiddenFromAT(app.querySelector('[data-testid="stream-phase"]')!)).toBe(false);
  });

  it('the exemption removes inert as well as aria-hidden — they are one decision', () => {
    const { dialog, exempt } = build();
    const release = hideOutside(dialog);

    expect(hiddenFromAT(exempt), 'an exempt subtree must stay announceable').toBe(false);

    // THE COST, and the reason the row's named candidates must not take it:
    // the same escape from the walk that leaves it announceable leaves it
    // FOCUSABLE. There is no third state — `inert` content is not exposed to
    // assistive technology, so "speaks but cannot be reached" is not
    // expressible with this mechanism.
    expect(
      inert(exempt),
      'an exempt subtree is not inert, so every control inside it is still in the tab order while a modal is open',
    ).toBe(false);
    expect(exempt.querySelectorAll(TABBABLE).length).toBeGreaterThan(0);

    release();
  });

  it('the app root, which the offers banner lives in, IS inert — and that is the point', () => {
    const { dialog, app } = build();
    const release = hideOutside(dialog);

    expect(inert(app)).toBe(true);
    // Exempting the banner would lift this for it, putting "Retry" and
    // "Switch model" — actions on a conversation the user cannot currently
    // see — back into the tab order behind an open dialog.
    expect(app.querySelector('[data-testid="chat-error"]')!.querySelectorAll(TABBABLE).length).toBe(2);

    release();
  });
});
