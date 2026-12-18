// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P0-73 / P3-39 / P3-40 / P3-43 / P3-151 — the first run told the
// user three untrue things and swallowed a fourth.
//
// WHAT HAPPENED
// -------------
//   P0-73  Screen one, above any sentence explaining the product, rendered a
//          full AC-8 consent banner: "You are accessing a U.S. Government
//          information system... Unauthorized or improper use may result in
//          disciplinary action, civil and criminal penalties." One control,
//          reading `I ACKNOWLEDGE`. RigRun ships publicly under AGPL; for
//          almost everyone who downloads it that screen is simply false.
//   P3-39  Remote mode jumped Configure -> Ready and the six-step rail drew
//          green checkmarks over Engine, Model and Download -- three steps the
//          wizard had just decided to skip. Back from Ready then landed on a
//          local-download screen, so a mistyped server URL could not be fixed.
//          And skipping a FAILED setup dropped the user into a chat view that
//          looks exactly like a working install.
//   P3-40  The option LABELLED "Connect to a shared server" stored `remote`,
//          so Settings showed Remote to a user who had chosen shared. And
//          picking "Run everything on this computer -- Fully offline capable"
//          left Model Routing on Auto, which revealed an OpenRouter key field:
//          the offline install's default was a cloud-routing install.
//   P3-43  Four distinct failures produced 'Failed to fetch' (twice), a bare
//          'Connection failed', and five silent 401s. None named the address.
//   P3-151 `ConfigureStep` SET `cloudKeyStatus` and `cloudKeyError` on every
//          path and RENDERED neither, then advanced -- so a rejected key left
//          the user believing it was configured and validated.
//
// SAFETY
// ------
// :8787 on this workstation may be a live backend belonging to the developer.
// jsdom issues no requests by itself, and `fetch` is replaced below with a
// recorder that RECORDS then THROWS. Rejecting rather than resolving a stubbed
// response is deliberate (30G's rule): no case here can come to depend on a
// fabricated backend answer, and every case asserts on what the UI does with a
// failure, which is the subject. `attempted` is asserted to contain nothing on
// port 8787 in the case that navigates furthest.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { Onboarding, HAS_DOD_CONSENT_BANNER } from '../onboarding';
import { readSetupIncomplete, SETUP_INCOMPLETE_KEY } from '../setup-status';

/** Every URL anything under test tried to reach during a case. */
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

/** The deployment-mode radio that STORES `value` — see P3-40 above. */
async function modeRadio(value: 'local' | 'remote' | 'shared'): Promise<HTMLInputElement> {
  const sel = `input[name="backend-mode"][value="${value}"]`;
  await waitFor(() => expect(document.querySelector(sel)).not.toBeNull());
  return document.querySelector(sel) as HTMLInputElement;
}

/** The routing radio that STORES `value`. */
function routingRadio(value: 'local' | 'cloud' | 'auto'): HTMLInputElement | null {
  return document.querySelector(`input[name="model-preference"][value="${value}"]`);
}

/**
 * The visible NAME of a deployment option — the first line of its label, not
 * the description under it. P3-40 is a defect about the name specifically: the
 * option storing `remote` was NAMED "Connect to a shared server".
 */
function modeNameOf(input: HTMLInputElement): string {
  const label = input.closest('label');
  const name = label?.querySelector('div > div');
  return (name?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** The whole label, name and description together. */
function labelTextOf(input: HTMLInputElement): string {
  return (input.closest('label')?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function startWizard() {
  render(<Onboarding onComplete={() => {}} />);
}

/** Screen one's single primary control, whichever build this is. */
function welcomeButton(): HTMLElement {
  return screen.getByRole('button', { name: /Get started|I acknowledge/i });
}

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
  installOfflineFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

// ---------------------------------------------------------------------------
// P0-73
// ---------------------------------------------------------------------------

describe('screen one does not tell a stranger their laptop is a government system (P0-73)', () => {
  it('carries no U.S. Government consent banner on the general-release build', () => {
    // The default build declares no banner. That is the whole fix: an AC-8
    // notice is a property of a DEPLOYMENT, and the public release is not one.
    expect(HAS_DOD_CONSENT_BANNER).toBe(false);

    startWizard();

    // Every load-bearing phrase of the banner, so a partial revert fails too.
    expect(screen.queryByText(/U\.S\. Government information system/i)).toBeNull();
    expect(screen.queryByText(/civil and criminal penalties/i)).toBeNull();
    expect(screen.queryByText(/you consent to monitoring/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /^I ACKNOWLEDGE$/ })).toBeNull();
  });

  it('says what the product is, and offers a way forward that asks for nothing', () => {
    startWizard();

    // The total product explanation used to be the four words
    // 'Local-First AI Assistant' in 13px secondary colour.
    expect(screen.getByText(/runs on your own computer/i)).not.toBeNull();
    expect(screen.getByText(/keeps your conversations on this machine/i)).not.toBeNull();

    const button = welcomeButton();
    expect(button.textContent).toMatch(/Get started/i);
    // ...and it moves, without a decision having been demanded first.
    fireEvent.click(button);
    return waitFor(() => expect(screen.getByText('Configuration')).not.toBeNull());
  });

  it('draws no language picker while the build offers one language', () => {
    // P3-43 put the picker on this screen, because Settings cannot be opened
    // until setup is finished. 16 Nov 2026: the build offers English only for
    // now (OFFERED_LANGUAGE_CODES in lib/i18n.ts), so there is no choice to
    // make and a picker with one button would be a control that does nothing.
    // On the day a second language is offered this fails, and the assertion it
    // replaced comes back: both `language-option-en` and `language-option-ar`
    // present on this screen.
    startWizard();
    expect(document.querySelectorAll('[data-testid^="language-option-"]').length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// P3-40
// ---------------------------------------------------------------------------

describe('onboarding and Settings name the three modes the same way (P3-40)', () => {
  it('puts the Remote label on the option that stores remote, and Shared on shared', async () => {
    startWizard();
    fireEvent.click(welcomeButton());

    // settings-backend-tab.tsx: local -> 'Local', remote -> 'Remote',
    // shared -> 'Shared'. Before the fix, value=remote read "Connect to a
    // shared server" and value=shared read "Connect to a server on this
    // network" -- the two were swapped in words while correct in storage.
    expect(modeNameOf(await modeRadio('local'))).toBe('Local');
    expect(modeNameOf(await modeRadio('remote'))).toBe('Remote');
    expect(modeNameOf(await modeRadio('shared'))).toBe('Shared');

    // And the option storing `remote` must not describe itself as shared.
    expect(labelTextOf(await modeRadio('remote'))).not.toMatch(/shared server/i);
  });

  it('leaves the local install routing locally, with no cloud key field', async () => {
    startWizard();
    fireEvent.click(welcomeButton());
    await modeRadio('local');

    // Local is the default mode, so this is what a user who touches nothing
    // gets. It used to be Auto, which revealed the OpenRouter key panel.
    expect(routingRadio('local')?.checked, 'local routing is the default under local mode').toBe(true);
    expect(routingRadio('auto')?.checked).toBe(false);
    expect(document.getElementById('onboarding-cloud-key'), 'no cloud key field under a local install').toBeNull();
  });

  it('keeps the routing a user chose for themselves across a mode change', async () => {
    // WAS: "follows the mode until the user gives a routing answer of their
    // own", and its first assertion was `remote -> auto`. FINISH.md P0-1637
    // measured what that meant on screen -- clicking Shared checked `auto` at
    // y910 under a sticky footer covering y912-1000, and revealed the
    // OpenRouter key field at y1042, below the window -- so the default is
    // now `local` in every mode and there is no "follows the mode" left to
    // test. The half of this case that still matters, and always did, is that
    // a mode change must not revise an answer the user gave.
    startWizard();
    fireEvent.click(welcomeButton());

    fireEvent.click(await modeRadio('remote'));
    await waitFor(() => expect(routingRadio('local')?.checked).toBe(true));
    expect(routingRadio('auto')?.checked, 'remote mode still arms cloud routing').toBe(false);

    // An explicit choice is a choice, and switching modes must not revise it.
    fireEvent.click(routingRadio('auto') as HTMLInputElement);
    fireEvent.click(await modeRadio('shared'));
    await waitFor(() => expect(routingRadio('auto')?.checked).toBe(true));
  });

  it('does not promise that no data leaves the machine', async () => {
    startWizard();
    fireEvent.click(welcomeButton());
    // The engine step asserted 'No data leaves your machine' flatly, which the
    // routing default on the previous screen could already have made false.
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    await waitFor(() => expect(screen.queryByText(/Local AI engine/i)).not.toBeNull());
    expect(screen.queryByText(/No data leaves your machine/i)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// P3-39
// ---------------------------------------------------------------------------

describe('no step is marked complete that did not run (P3-39)', () => {
  async function goRemoteToReady() {
    startWizard();
    fireEvent.click(welcomeButton());
    fireEvent.click(await modeRadio('remote'));
    const url = document.getElementById('onboarding-remote-url') as HTMLInputElement;
    fireEvent.change(url, { target: { value: 'https://rigrun.example.org:4443' } });
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    // The HEADING, not the text 'Ready' -- the step rail carries that word too,
    // and on this path it carries it while Configure is still on screen.
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Ready' })).not.toBeNull());
  }

  it('does not draw Engine, Model and Download for a remote install', async () => {
    await goRemoteToReady();

    // These three rail entries used to render with completed checkmarks the
    // instant remote mode jumped step 2 to step 6.
    expect(screen.queryByText('Engine')).toBeNull();
    expect(screen.queryByText('Model')).toBeNull();
    expect(screen.queryByText('Download')).toBeNull();
    // The steps that did run are still there.
    expect(screen.queryByText('Welcome')).not.toBeNull();
    expect(screen.queryByText('Configure')).not.toBeNull();
  });

  it('sends Back from Ready to the step that led there', async () => {
    await goRemoteToReady();

    fireEvent.click(screen.getByRole('button', { name: /^Back$/i }));

    // Back was hardcoded to 'model-select', stranding a remote user on a
    // local-download screen with no route to the URL they mistyped.
    await waitFor(() =>
      expect(document.getElementById('onboarding-remote-url')).not.toBeNull(),
    );
    expect(screen.queryByText(/Choose your AI model/i)).toBeNull();
  });

  it('records WHY when the user finishes a setup that did not work', async () => {
    await goRemoteToReady();

    // Wait for the probe to actually FAIL rather than for the button, which
    // is on screen from the first render: apiFetch retries a GET three times,
    // so `tested` only flips after the last attempt.
    await waitFor(
      () => expect(screen.getByText(/Setup is not finished/i)).not.toBeNull(),
      { timeout: 25_000 },
    );
    const skip = screen.getByRole('button', { name: /finish setup later/i });

    expect(localStorage.getItem(SETUP_INCOMPLETE_KEY)).toBeNull();
    fireEvent.click(skip);

    // The whole finding: this used to be indistinguishable from success.
    await waitFor(() => expect(readSetupIncomplete()).toBe('backend-unreachable'));
  }, 40_000);

  it('reaches no address on the default local path, and none on :8787', async () => {
    startWizard();
    fireEvent.click(welcomeButton());
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));
    await waitFor(() => expect(localStorage.getItem('rigrun_backend_mode')).toBe('local'));

    expect(attempted.filter((u) => u.includes('8787'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// P3-43
// ---------------------------------------------------------------------------

describe('a failure names its cause and its remedy (P3-43)', () => {
  it('names the address that was tried instead of reporting Failed to fetch', async () => {
    startWizard();
    fireEvent.click(welcomeButton());
    fireEvent.click(await modeRadio('remote'));
    const url = document.getElementById('onboarding-remote-url') as HTMLInputElement;
    fireEvent.change(url, { target: { value: 'https://rigrun.example.org:4443' } });

    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }));

    const alert = await screen.findByRole('alert', {}, { timeout: 15_000 });
    const text = (alert.textContent ?? '').replace(/\s+/g, ' ');

    // The address. Not one of the four old messages named it.
    expect(text).toContain('https://rigrun.example.org:4443/health');
    // A remedy. 'Failed to fetch' is the platform talking to a programmer.
    expect(text).toMatch(/Check the address|offline/i);
    expect(text).not.toMatch(/Failed to fetch/i);
    expect(text).not.toMatch(/^Connection failed$/i);
  }, 30_000);

  it('does not claim to be skipping a step it is waiting on the user for', async () => {
    startWizard();
    fireEvent.click(welcomeButton());
    fireEvent.click(await screen.findByRole('button', { name: /Continue/i }));

    // Browser mode. This said "Ollama management requires the desktop app.
    // Skipping..." above a button the user then had to press, so anyone who
    // believed the ellipsis waited forever.
    await waitFor(() => expect(screen.queryByText(/Local AI engine/i)).not.toBeNull());
    expect(screen.queryByText(/Skipping\.\.\./)).toBeNull();
    expect(screen.getByText(/only the desktop app can do/i)).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// P3-151
// ---------------------------------------------------------------------------

describe('a failed cloud-key save is visible, and does not pass for validated (P3-151)', () => {
  it('shows the failure and stays on the step instead of advancing in silence', async () => {
    startWizard();
    fireEvent.click(welcomeButton());
    fireEvent.click(await modeRadio('remote'));

    const url = document.getElementById('onboarding-remote-url') as HTMLInputElement;
    fireEvent.change(url, { target: { value: 'https://rigrun.example.org:4443' } });

    // P0-1637: the key field is no longer on screen because a deployment mode
    // put it there. This case is about what happens to a key the user DID
    // supply, so the user supplies one -- by choosing the routing that uses
    // it, which is the only way the panel opens now.
    fireEvent.click(
      document.querySelector('input[name="model-preference"][value="auto"]') as HTMLInputElement,
    );
    const key = await waitFor(() => {
      const el = document.getElementById('onboarding-cloud-key') as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.change(key, { target: { value: 'sk-or-v1-test-key' } });

    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));

    // `cloudKeyStatus` and `cloudKeyError` were set here and rendered nowhere.
    await waitFor(
      () => expect(screen.queryByText(/did not confirm your cloud key/i)).not.toBeNull(),
      { timeout: 15_000 },
    );
    const alerts = screen.getAllByRole('alert').map((a) => (a.textContent ?? '').replace(/\s+/g, ' '));
    expect(alerts.join(' ')).toMatch(/saved on this computer/i);

    // It did NOT advance past the step whose message it just printed.
    expect(document.getElementById('onboarding-remote-url')).not.toBeNull();
    // The rail carries the word 'Ready' on this path, so the HEADING is what
    // says whether the step advanced.
    expect(screen.queryByRole('heading', { name: 'Ready' })).toBeNull();

    // The key is still the user's (31G's inversion fix) -- what changed is
    // that nothing now represents it as validated.
    expect(localStorage.getItem('rigrun_openrouter_api_key')).toBe('sk-or-v1-test-key');

    // And there is an explicit way past, rather than an automatic one.
    expect(screen.getByRole('button', { name: /Continue without confirming/i })).not.toBeNull();
  }, 30_000);
});
