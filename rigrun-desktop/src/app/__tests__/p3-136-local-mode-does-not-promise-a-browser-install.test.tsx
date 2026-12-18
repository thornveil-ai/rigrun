// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-136.
 *
 * TWO OF THE THREE HALVES WERE ALREADY CLOSED, and are pinned here so they
 * cannot come back:
 *
 *   1. THE VOCABULARY. The row's load-bearing claim was that 'shared server'
 *      stored `remote`, so a user who chose it opened Settings and found
 *      **Remote** selected -- not cosmetic, because `getChatCompletionsBase()`
 *      branches on `backendMode === 'remote'`. P3-40 unified the three labels
 *      on Settings' own vocabulary and added a sentence saying they are the
 *      same three modes.
 *   2. THE CARRIED-OVER URL. P0-106 removed the effect that FILLED the field
 *      with `http://localhost:8787` on the way into local mode; the only
 *      remaining write is the one that EMPTIES it. Nothing is pre-filled, so
 *      nothing can carry.
 *
 * THE THIRD WAS STILL OPEN. In a browser build the Local option's description
 * reads "Installs Ollama and downloads models" -- an install that needs the
 * Electron setup bridge, which is not there. The option itself is RIGHT in a
 * browser (`backendBase('')` is relative, so Local means "the backend serving
 * this page", which is what `next dev` and the published demo both use), so
 * the fix is the sentence and not the option. Removing the option would have
 * stranded the two browser configurations that work.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { Onboarding } from '../onboarding';

const WELCOME_CONTINUE = /Get started|I acknowledge/i;

async function reachConfigure() {
  render(<Onboarding onComplete={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: WELCOME_CONTINUE }));
  await screen.findByRole('button', { name: /Continue/i });
}

/**
 * The deployment-mode radio with a given value.
 *
 * BY `name="backend-mode"`, not by accessible name. There are TWO radio
 * groups on this screen -- deployment and model routing -- and routing also
 * has an option whose label starts with "Local", so `getByRole('radio',
 * { name: /Local/i })` matches both and throws. That collision is itself
 * P3-1000's subject one row over; selecting on the group is what makes this
 * file about the deployment choice and nothing else.
 */
function modeRadio(value: string): HTMLInputElement {
  const el = document.querySelector<HTMLInputElement>(
    `input[name="backend-mode"][value="${value}"]`,
  );
  if (!el) throw new Error(`no deployment radio for ${value}`);
  return el;
}

/** The label element that contains a deployment option. */
function optionText(value: string): string {
  return modeRadio(value).closest('label')!.textContent ?? '';
}

beforeEach(() => {
  localStorage.clear();
  delete (window as unknown as Record<string, unknown>).rigrun;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('P3-136 - the deployment step describes what THIS build can do', () => {
  it('does not promise an Ollama install in a browser', async () => {
    // No `window.rigrun` at all: the browser build.
    await reachConfigure();

    const local = optionText('local');
    expect(
      local,
      'the browser build still claims it will install Ollama and download models',
    ).not.toMatch(/installs ollama/i);
    // And it says what Local DOES mean here, rather than going silent.
    expect(local).toMatch(/serves this page/i);
  });

  it('DOES promise it on the desktop, where it is true', async () => {
    // FALSIFICATION IN THE OTHER DIRECTION. A fix that simply deleted the
    // sentence would pass the case above and remove a true, useful statement
    // from the build that can act on it.
    (window as unknown as { rigrun: unknown }).rigrun = {
      setup: { isFirstRun: async () => true },
      platform: 'win32',
    };
    await reachConfigure();
    expect(optionText('local')).toMatch(/installs ollama/i);
  });

  it('still OFFERS Local in a browser -- the option is not the defect', async () => {
    await reachConfigure();
    expect(
      document.querySelector('input[name="backend-mode"][value="local"]'),
      'hiding the option strands `next dev` and the published demo, which both use it',
    ).not.toBeNull();
  });

  it('uses ONE vocabulary for the three modes', async () => {
    // P3-40's fix, pinned. The wizard must use the same three words as
    // Settings -> Backend, and say so.
    await reachConfigure();
    for (const value of ['local', 'remote', 'shared']) {
      expect(modeRadio(value).value).toBe(value);
    }
    await waitFor(() =>
      expect(document.body.textContent).toMatch(/same three modes, under the same names/i),
    );
  });

  it('pre-fills no address on the mode that needs none', async () => {
    // P0-106's fix, pinned: choosing Local must not leave a host in the field,
    // and must not put one there.
    await reachConfigure();
    fireEvent.click(modeRadio('shared'));
    const url = await screen.findByPlaceholderText(/192\.0\.2\.10/);
    expect((url as HTMLInputElement).value).toBe('');
  });
});
