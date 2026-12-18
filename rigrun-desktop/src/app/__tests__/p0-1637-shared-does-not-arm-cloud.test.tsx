// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-1637 — CHOOSING "SHARED — A RIGRUN SERVER ON YOUR LAN, NO TOKEN
// NEEDED" SILENTLY ARMED CLOUD ROUTING, AND THE ROW THAT SAID SO WAS UNDER THE
// FOOTER.
//
// WHAT WAS MEASURED, on a static production export driven at two window sizes:
//
//   start local/local; click Remote  -> `model-preference` becomes `auto`
//                      click Shared  -> `auto` PLUS an OpenRouter key field
//
//   1600x1000  the Auto row occupies y910-974; the sticky footer covers
//              y912-1000; `document.elementFromPoint` at the row's centre
//              returns the footer. The two routing rows a person CAN see
//              ("Local only", "Cloud") are both unchecked, so the screen reads
//              as "nothing is selected".
//   1366x768   the routing fieldset's own LEGEND is at y739 with the footer's
//              top edge at y680, and the OpenRouter key field is at y1042 —
//              274px below the bottom of the window. Clicking Shared does not
//              scroll. The state change is entirely off-screen.
//
// Auto's own visible sentence is "RigRun chooses local or cloud for each
// message. Messages it sends to cloud leave this computer", and the Welcome
// screen one click earlier promises "Nothing you type leaves this computer
// unless you point RigRun at a server or add a cloud API key... neither is on
// by default."
//
// [[P3-40]] fixed this for `local` only. Its own comment says it was filed to
// stop the wizard opening the OpenRouter panel by itself; it did that for one
// branch of a three-branch enum and left the other two.
//
// THE FIX IS `routingDefaultFor`, plus an egress notice that rides the sticky
// strip so the answer cannot be scrolled away from the button that saves it.
//
// SAFETY: fetch is replaced with a recorder that RECORDS then THROWS, so no
// case here can come to depend on a fabricated backend answer, and nothing
// reaches :8787 on this workstation.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { Onboarding } from '../onboarding';

let attempted: string[] = [];

function installOfflineFetch() {
  attempted = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      attempted.push(url);
      throw new Error('network blocked in tests: ' + url);
    }),
  );
}

function modeRadio(value: 'local' | 'remote' | 'shared'): HTMLInputElement | null {
  return document.querySelector(`input[name="backend-mode"][value="${value}"]`);
}

function routingRadio(value: 'local' | 'cloud' | 'auto'): HTMLInputElement | null {
  return document.querySelector(`input[name="model-preference"][value="${value}"]`);
}

/** The routing value the form would SAVE right now. */
function checkedRouting(): string | null {
  const el = document.querySelector<HTMLInputElement>('input[name="model-preference"]:checked');
  return el ? el.value : null;
}

function cloudKeyField(): HTMLElement | null {
  return document.getElementById('onboarding-cloud-key');
}

async function atConfigure() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: /Get started/i }));
  await waitFor(() => expect(modeRadio('shared')).not.toBeNull());
}

beforeEach(() => {
  installOfflineFetch();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('the deployment mode a stranger picks does not arm cloud routing (P0-1637)', () => {
  // The three cases are the three branches of the enum, asserted the same way,
  // because "a fix that special-cases one branch of an enum has not fixed the
  // enum" is the row's own lesson.
  for (const mode of ['local', 'remote', 'shared'] as const) {
    it(`leaves routing on the no-egress option under ${mode} mode`, async () => {
      await atConfigure();
      fireEvent.click(modeRadio(mode) as HTMLInputElement);

      await waitFor(() => expect(modeRadio(mode)?.checked).toBe(true));
      expect(checkedRouting(), `${mode} pre-selects a routing that can egress`).toBe('local');
      expect(routingRadio('auto')?.checked).toBe(false);
      expect(routingRadio('cloud')?.checked).toBe(false);
    });

    it(`does not open the OpenRouter key field under ${mode} mode`, async () => {
      await atConfigure();
      fireEvent.click(modeRadio(mode) as HTMLInputElement);
      await waitFor(() => expect(modeRadio(mode)?.checked).toBe(true));

      // The panel P3-40's comment says it was filed to stop the wizard opening
      // by itself. It opened on two of three branches.
      expect(cloudKeyField(), `${mode} revealed the cloud key field unasked`).toBeNull();
    });
  }

  it('does not tell the user the routing followed a mode it no longer follows', async () => {
    await atConfigure();
    fireEvent.click(modeRadio('shared') as HTMLInputElement);
    await waitFor(() => expect(modeRadio('shared')?.checked).toBe(true));

    // The old hint — "Set to match the deployment mode you chose above" — is
    // what made `auto` under a shared server read as the user's own choice.
    expect(document.body.textContent).not.toMatch(/match the deployment mode/i);
    expect(document.body.textContent).toMatch(/nothing you type leaves this computer/i);
  });

  it("describes the no-egress option truthfully when the backend is a server", async () => {
    await atConfigure();
    // Under local mode the sentence is about this computer.
    expect(routingRadio('local')?.closest('label')?.textContent).toMatch(
      /running on this computer/i,
    );

    fireEvent.click(modeRadio('shared') as HTMLInputElement);
    await waitFor(() => expect(modeRadio('shared')?.checked).toBe(true));

    // Under a LAN server it is not, and a default whose description is false
    // is the same defect one rung down.
    const label = routingRadio('local')?.closest('label')?.textContent ?? '';
    expect(label).not.toMatch(/running on this computer/i);
    expect(label).toMatch(/server you configured/i);
    expect(label).toMatch(/nothing is sent to a cloud provider/i);
  });

  it('saves the local routing preference a shared install was given', async () => {
    await atConfigure();
    fireEvent.click(modeRadio('shared') as HTMLInputElement);
    await waitFor(() => expect(modeRadio('shared')?.checked).toBe(true));

    const url = document.getElementById('onboarding-remote-url') as HTMLInputElement;
    fireEvent.change(url, { target: { value: 'http://192.0.2.10:8787' } });
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));

    // The preference store degrades to localStorage outside Electron.
    await waitFor(() =>
      expect(localStorage.getItem('rigrun_model_preference')).toBe('local'),
    );
    expect(attempted.some((u) => u.includes(':8787/') && u.includes('127.0.0.1'))).toBe(false);
  });
});

describe('a cloud routing choice is stated where the button that commits it lives (P0-1637)', () => {
  it('shows no egress notice while routing is local', async () => {
    await atConfigure();
    expect(screen.queryByTestId('onboarding-egress-notice')).toBeNull();
  });

  for (const routing of ['cloud', 'auto'] as const) {
    it(`states the egress, inside the sticky strip, once ${routing} is chosen`, async () => {
      await atConfigure();
      fireEvent.click(routingRadio(routing) as HTMLInputElement);

      const notice = await screen.findByTestId('onboarding-egress-notice');
      expect(notice.textContent).toMatch(/leave this computer/i);

      // INSIDE the strip that stays on screen, not merely above it. The
      // secret-store alert next door claims the same property and does not
      // have it: an element that is a previous SIBLING of a `sticky` footer
      // scrolls away exactly like the routing rows did.
      const sticky = notice.closest('.sticky');
      expect(sticky, 'the notice can be scrolled away from Continue').not.toBeNull();
      expect(sticky?.textContent).toMatch(/Continue/i);
    });
  }
});
