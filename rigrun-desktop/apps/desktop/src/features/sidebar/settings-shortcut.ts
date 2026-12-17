// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: Apache-2.0

export function isSettingsShortcut(
  e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'shiftKey' | 'key' | 'code'>,
): boolean {
  return (
    (e.ctrlKey || e.metaKey) &&
    e.shiftKey &&
    (e.code === 'Comma' || e.key === ',' || e.key === '<')
  );
}
