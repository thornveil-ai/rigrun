// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { useTranslation } from '@/lib/use-translation';

// Honest-labeling note (PR#46 review): some settings persist a preference
// that nothing in the runtime reads yet. Rather than shipping switches/rows
// that silently do nothing, unwired surfaces carry this shared note so the
// "Preview" styling lives in exactly one place (was duplicated between the
// capabilities and connectors tabs).
export function PreviewNote({ detail }: { detail?: string }) {
  const { t } = useTranslation('sidebar');
  return (
    <div
      role="note"
      className="flex items-center gap-2 px-4 py-2 text-[10px]"
      style={{
        borderBottom: '1px solid var(--c-border)',
        color: '#F59E0B',
        backgroundColor: 'color-mix(in srgb, #F59E0B 6%, transparent)',
      }}
    >
      <span
        className="inline-flex items-center rounded-full px-1.5 py-0.5 font-semibold uppercase tracking-wide"
        style={{ backgroundColor: 'color-mix(in srgb, #F59E0B 18%, transparent)' }}
      >
        {t('preview.badge')}
      </span>
      <span>
        {detail ?? t('preview.defaultDetail')}
      </span>
    </div>
  );
}
