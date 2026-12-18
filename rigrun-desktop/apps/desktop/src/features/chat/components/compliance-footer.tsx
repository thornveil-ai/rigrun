// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React from 'react';
import { HAS_DOD_POSTURE } from '@/lib/dod-posture';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import { FeatureTierTag } from '@/components/feature-tier-tag';

// ---------------------------------------------------------------------------
// ComplianceFooter
//
// Classification-aware disclaimer below the chat input.
//
// The GENERIC line is always shown -- claude.ai carries an equivalent, and a
// user is entitled to one standing reminder that a model can be wrong.
//
// The CLASSIFICATION handling instructions are gated on the DoD posture
// (2026-09-24). 'Handle per ICD 503', 'SCI controls apply' and the rest are
// instructions for a government system, and a public AGPL build has no
// business printing them at whoever downloaded it. The comment here used to
// say 'Always visible in IL5 environments', which described a component that
// was in fact always visible in EVERY environment.
// ---------------------------------------------------------------------------

interface ComplianceFooterProps {
  /** Current classification level. */
  classification?: string | null;
}

const DISCLAIMERS: Record<string, string> = {
  UNCLASSIFIED:
    'Do not share CUI or classified information in this conversation.',
  CUI:
    'Controlled data handling active (built with federal controls in mind; not assessed or certified). Stays on this device — never sent to the cloud.',
  FOUO:
    'Do not distribute outside authorized channels.',
  SECRET:
    'SECRET — Handle per ICD 503. Do not process on unclassified systems. Stays on this device — never sent to the cloud.',
  TOP_SECRET:
    'TOP SECRET — Handle per ICD 503 / CNSSI 1253. SCI controls apply. Do not process on systems below TS/SCI accreditation.',
};

const DEFAULT_DISCLAIMER =
  'AI-generated responses may contain errors. Verify critical information before use.';

export const ComplianceFooter = React.memo(function ComplianceFooter({
  classification,
}: ComplianceFooterProps) {
  const [showExperimental] = useShowExperimentalFeatures();
  // No `?? DEFAULT_DISCLAIMER` here: this value is read ONLY inside the
  // branch guarded by `showClassificationWarning`, which already requires a
  // hit in DISCLAIMERS -- so the fallback could never be reached and only
  // suggested this variable might hold the generic line, which it cannot.
  const disclaimer = classification ? DISCLAIMERS[classification.toUpperCase()] : undefined;

  // Only show classification disclaimer for CUI/FOUO (not UNCLASSIFIED — badge is already in header)
  const showClassificationWarning =
    HAS_DOD_POSTURE &&
    showExperimental &&
    classification &&
    classification.toUpperCase() !== 'UNCLASSIFIED' &&
    DISCLAIMERS[classification.toUpperCase()];

  return (
    <div className="shrink-0 py-1.5 text-center">
      <p className="inline-flex flex-wrap items-center justify-center gap-1 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
        {showClassificationWarning && (
          <>
            <span
              className="mr-1 inline-flex rounded px-1 py-0.5 font-mono text-[10px] font-semibold uppercase"
              style={{
                backgroundColor: 'rgba(77, 172, 176, 0.1)',
                color: 'var(--c-accent)',
              }}
            >
              {classification}
            </span>
            <FeatureTierTag featureId="compliance-toolkit" />
            <span>{disclaimer}</span>
            {' · '}
          </>
        )}
        {DEFAULT_DISCLAIMER}
      </p>
    </div>
  );
});
