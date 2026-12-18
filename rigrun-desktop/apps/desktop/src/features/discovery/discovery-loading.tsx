// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React from 'react';
import { useTranslation } from '@/lib/use-translation';

// ---------------------------------------------------------------------------
// Suspense fallback for the lazily-loaded ledger.
//
// A separate three-line module rather than an inline `<div>Loading...</div>` at
// the Suspense site, for one reason worth stating: settings-dialog.tsx is not
// i18n-converted and carries a frozen debt count of hardcoded strings. Adding a
// fallback string there grows that number and fails scripts/i18n-gate.mjs, and
// the correct response to that gate is to write the string through `t()`, not
// to regenerate the baseline. Statically importing this placeholder does not
// pull the ledger chunk in with it, so the lazy boundary still means what it
// says.
// ---------------------------------------------------------------------------

export function DiscoveryLedgerLoading() {
  const { t } = useTranslation('discovery');
  return (
    <div
      className="py-8 text-center text-xs"
      style={{ color: 'var(--c-text-secondary)' }}
      role="status"
      aria-live="polite"
    >
      {t('loading')}
    </div>
  );
}
