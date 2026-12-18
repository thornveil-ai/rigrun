// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { isSettingsShortcut } from '../settings-shortcut';

describe('B42 — Settings shortcut matches the key a keyboard sends', () => {
  it('Ctrl+Shift+comma is recognised the way a keyboard sends it', () => {
    expect(
      isSettingsShortcut({
        ctrlKey: true,
        metaKey: false,
        shiftKey: true,
        key: '<',
        code: 'Comma',
      }),
    ).toBe(true);

    expect(
      isSettingsShortcut({
        ctrlKey: false,
        metaKey: true,
        shiftKey: true,
        key: ',',
        code: 'KeyM',
      }),
    ).toBe(true);

    expect(
      isSettingsShortcut({
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        key: ',',
        code: 'Comma',
      }),
    ).toBe(false);
  });
});
