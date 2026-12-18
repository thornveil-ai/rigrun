// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

export function isSettingsShortcut(
  e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'shiftKey' | 'key' | 'code'>,
): boolean {
  return (
    (e.ctrlKey || e.metaKey) &&
    e.shiftKey &&
    (e.code === 'Comma' || e.key === ',' || e.key === '<')
  );
}
