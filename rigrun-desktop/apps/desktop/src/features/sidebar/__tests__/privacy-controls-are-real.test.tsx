// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-97 -- the privacy panel's two placebos, plus the P3-115 pair
// that live in the same tree.
//
// (1) 'Save conversation history' had ZERO readers. The key appeared at exactly
//     three lines repo-wide, all in the tab that wrote it, under the caption
//     "Persist chat messages to local storage between sessions" and with no
//     PREVIEW badge. Someone in a sensitive environment switched off history,
//     watched the switch move, and nothing changed.
//
// (2) EVERY auto-lock choice DISABLED auto-lock. The tab wrote through
//     JSON.stringify -- '"5"', with the quotes -- and src/app/page.tsx read the
//     raw string, testing `raw === 'never'` and `parseInt(raw, 10)`.
//     parseInt('"5"', 10) is NaN, so both branches fell through to a 24.8-day
//     delay. The only configuration in which auto-lock worked was the one where
//     the user never opened the control.
//
// Driven through the real entry points: the real Privacy tab is rendered, the
// real <select> is changed by a real change event, and the value is read back
// through the SAME function src/app/page.tsx calls to arm the timer. Asserting
// on localStorage alone would have passed before this fix too -- the write was
// never the broken half.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

import { SettingsPrivacyTab } from '../settings-privacy-tab';
import {
  AUTO_LOCK_NEVER_MS,
  AUTO_LOCK_STORAGE_KEY,
  autoLockDelayMs,
  readAutoLockSetting,
} from '@/hooks/useInactivity';
import { applyChatFont, setChatFont, storedChatFont } from '@/lib/chat-font';

// apps/desktop/src/features/sidebar/__tests__ -> rigrun-desktop
const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', '..', '..', '..', '..',
);

/**
 * The delay src/app/page.tsx would arm for a signed-in session, computed the
 * way that file computes it. If this and the panel ever disagree again, they
 * disagree here first.
 */
function armedDelayMs(): number {
  return autoLockDelayMs(readAutoLockSetting().value);
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('P0-97 (2): the auto-lock control configures the auto-lock timer', () => {
  it('arms a real delay for every choice the panel offers', async () => {
    render(<SettingsPrivacyTab />);
    const select = await screen.findByTestId('auto-lock-select');

    for (const [value, expected] of [
      ['1', 60_000],
      ['15', 15 * 60_000],
      ['30', 30 * 60_000],
      ['5', 5 * 60_000],
    ] as const) {
      fireEvent.change(select, { target: { value } });
      await waitFor(() => expect(armedDelayMs()).toBe(expected));
    }
  });

  it('re-selecting the value already shown does not turn auto-lock off', async () => {
    // The exact sequence that broke it: open the panel, pick the default that
    // is already displayed, and the feature switches itself off.
    render(<SettingsPrivacyTab />);
    const select = await screen.findByTestId('auto-lock-select');
    expect((select as HTMLSelectElement).value).toBe('5');

    fireEvent.change(select, { target: { value: '5' } });

    await waitFor(() => expect(armedDelayMs()).toBe(5 * 60_000));
    expect(armedDelayMs()).not.toBe(AUTO_LOCK_NEVER_MS);
  });

  it('"Never" is the only choice that disables it', async () => {
    render(<SettingsPrivacyTab />);
    const select = await screen.findByTestId('auto-lock-select');

    fireEvent.change(select, { target: { value: 'never' } });
    await waitFor(() => expect(armedDelayMs()).toBe(AUTO_LOCK_NEVER_MS));
  });

  it('heals a profile written by the old JSON writer instead of staying off', () => {
    // Exactly what shipped builds left on disk.
    localStorage.setItem(AUTO_LOCK_STORAGE_KEY, JSON.stringify('15'));

    const setting = readAutoLockSetting();
    expect(setting.status).toBe('stored');
    expect(autoLockDelayMs(setting.value)).toBe(15 * 60_000);
    // And the broken encoding is gone, not merely tolerated.
    expect(localStorage.getItem(AUTO_LOCK_STORAGE_KEY)).toBe('15');
  });

  it('says so when the stored value cannot be read, instead of drawing a default', async () => {
    localStorage.setItem(AUTO_LOCK_STORAGE_KEY, 'forty-two');

    render(<SettingsPrivacyTab />);

    const alert = await screen.findByTestId('auto-lock-unreadable');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.textContent).toContain('forty-two');
    // The timer still locks -- failing towards locking is the safe direction.
    expect(armedDelayMs()).toBe(5 * 60_000);
  });
});

describe('P0-97 (1): the panel has no placebo history switch', () => {
  it('renders no toggle claiming to stop conversations being saved', async () => {
    render(<SettingsPrivacyTab />);
    await screen.findByTestId('auto-lock-select');

    expect(screen.queryByLabelText('Toggle save conversation history')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('removes the dead preference from a profile that still holds it', async () => {
    localStorage.setItem('rigrun:privacy:saveHistory', 'false');

    render(<SettingsPrivacyTab />);
    await screen.findByTestId('auto-lock-select');

    await waitFor(() =>
      expect(localStorage.getItem('rigrun:privacy:saveHistory')).toBeNull(),
    );
  });
});

describe('P3-115: the chat font preference survives a restart', () => {
  it('restores the stored face rather than the default', () => {
    setChatFont('dyslexic');
    // A fresh launch: the document has no data-font until something applies it.
    document.documentElement.removeAttribute('data-font');

    applyChatFont(storedChatFont());

    expect(document.documentElement.getAttribute('data-font')).toBe('dyslexic');
  });

  it('is actually called at launch, not merely callable', () => {
    // The defect was never that a helper did not work -- there was no helper,
    // and nothing restored the preference at all. This repository's signature
    // failure is a mechanism that is built and joined to nothing, so the
    // assertion that matters is the JOIN. It is a source assertion because the
    // subject is a mount-time effect in the App Router root, which a unit test
    // cannot reach without standing up auth, the sidebar and the chat layout.
    const page = fs.readFileSync(path.join(ROOT, 'src/app/page.tsx'), 'utf8');
    expect(page).toMatch(/applyChatFont\(\s*storedChatFont\(\)\s*\)/);
  });
});
