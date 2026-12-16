# Recipe: Add a Settings Tab

How to add a new tab (`notes`) to the desktop Settings dialog while keeping `typecheck`, `i18n:gate`, and `orphan-check` green.

## 1. Add the locale keys

New `.tsx` files have a zero hardcoded-string allowance in `rigrun-desktop/i18n-baseline.json`, and `npm run i18n:gate` checks key parity across `en` and `ar`. Add your keys to both:

- `rigrun-desktop/apps/desktop/src/locales/en/settings.json`
- `rigrun-desktop/apps/desktop/src/locales/ar/settings.json`

```json
  "notes.title": "Notes",
  "notes.description": "Local scratchpad settings."
```

## 2. Create the settings pane component

Create `rigrun-desktop/apps/desktop/src/features/settings/notes-settings.tsx`:

```tsx
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React from 'react';
import { useTranslation } from '@/lib/use-translation';

export function NotesSettings() {
  const { t } = useTranslation('settings');
  return (
    <div data-testid="notes-settings-pane" className="space-y-2 text-sm">
      <h3 className="font-semibold" style={{ color: 'var(--c-text-primary)' }}>
        {t('notes.title')}
      </h3>
      <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
        {t('notes.description')}
      </p>
    </div>
  );
}
```

Register the new converted file in two places so `npm run i18n:gate` accounts for it:
1. Add `'apps/desktop/src/features/settings/notes-settings.tsx'` to `I18N_CONVERTED` in `rigrun-desktop/scripts/i18n-gate.mjs`.
2. Increment `"convertedFiles"` by `1` in `rigrun-desktop/i18n-baseline.json`.

## 3. Add the tab key to `SettingsTab` and `SettingsDialog`

1. Edit `rigrun-desktop/apps/desktop/src/stores/sidebarStore.ts` and add `'notes'` to the `SettingsTab` union (`export type SettingsTab = ... | 'notes' | 'about';`).
2. Edit `rigrun-desktop/apps/desktop/src/features/sidebar/settings-dialog.tsx`:
   - Import `NotesSettings` from `@/features/settings/notes-settings`.
   - Add `{ key: 'notes' as const, label: 'Notes', group: 'app' as const }` to the `tabs` array (`'app'`, `'engine'`, `'you'`, or `null`).
   - Render `{activeTab === 'notes' && <NotesSettings />}` inside `tabContent` (`<SettingsPanelBoundary>`).

## 4. Verify

From `rigrun-desktop/`:

```bash
npx tsc --noEmit
npx vitest run --project unit apps/desktop/src/features/sidebar/__tests__/one-modal-holds-the-settings.test.tsx
npm run i18n:gate
```
