// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DEMO_MODE } from '@/lib/demo-mode';
import { onWebLLMProgress } from '@/lib/demo-webllm';

type BadgeState = 'loading' | 'ready' | 'fallback';

export function DemoBadge() {
  if (!DEMO_MODE) return null;
  return <DemoBadgeInner />;
}

function DemoBadgeInner() {
  const [state, setState] = useState<BadgeState>('fallback');
  const [progress, setProgress] = useState(0);

  useEffect(() => {
    const unsub = onWebLLMProgress((info) => {
      if (info.status === 'loading') {
        setState('loading');
        setProgress(info.progress);
      } else if (info.status === 'ready') {
        setState('ready');
        setProgress(1);
      } else {
        setState('fallback');
      }
    });
    return unsub;
  }, []);

  // FINISH.md P3-36 / P3-42. "INTERACTIVE DEMO" was the label for the state in
  // which nothing is interactive: no model is loaded and every reply comes from
  // a fixed script. It read as a feature. "SCRIPTED DEMO" is the same number of
  // words and says which of the two states the visitor is in, which is the only
  // thing this badge is for.
  //
  // "LIVE AI DEMO" is now reachable. Until P3-36 it was not: MODEL_ID named a
  // model that does not exist, so `initWebLLM` always threw and `state` could
  // never leave 'fallback'.
  const label =
    state === 'loading'
      ? `AI MODEL ${Math.round(progress * 100)}%`
      : state === 'ready'
        ? 'LIVE AI DEMO'
        : 'SCRIPTED DEMO';

  const color =
    state === 'ready'
      ? '#10b981'
      : state === 'loading'
        ? '#6366f1'
        : 'var(--c-accent)';

  return (
    <div
      style={{
        position: 'fixed',
        top: 12,
        right: 12,
        zIndex: 9999,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-end',
        gap: 6,
        pointerEvents: 'none',
      }}
    >
      <BadgePill label={label} color={color} state={state} progress={progress} />
      <GetRigRunLink />
    </div>
  );
}

/**
 * The one conversion path on the marketing surface.
 *
 * FINISH.md P3-42: the published demo had "no download link, no Get RigRun, no
 * CTA anywhere" — a marketing page with nothing to click.
 *
 * It renders ONLY when NEXT_PUBLIC_DEMO_DOWNLOAD_URL is set at build time, and
 * renders nothing at all when it is not. That is deliberate and it is the whole
 * design of this component: at the time of writing there is no published
 * release URL, `rigrun.dev` does not resolve, and the repository is private.
 * Hardcoding any of those would ship a dead link to every visitor — a demo that
 * cannot complete the round trip offering it anyway, which is the failure this
 * whole wave is about. An absent button is honest; a 404 is not.
 *
 * To turn it on, set the variable in .github/workflows/deploy-demo.yml beside
 * NEXT_PUBLIC_DEMO_MODE. Nothing else has to change.
 */
function GetRigRunLink() {
  const { t } = useTranslation('common');
  const href = process.env.NEXT_PUBLIC_DEMO_DOWNLOAD_URL;
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      style={{
        pointerEvents: 'auto',
        padding: '5px 14px',
        borderRadius: '999px',
        backgroundColor: 'var(--c-accent)',
        color: 'var(--c-bg-primary)',
        fontSize: '11px',
        fontWeight: 700,
        letterSpacing: '0.04em',
        textDecoration: 'none',
        border: '1px solid transparent',
      }}
    >
      {t('demoGetRigRun')}
    </a>
  );
}

function BadgePill({
  label,
  color,
  state,
  progress,
}: {
  label: string;
  color: string;
  state: BadgeState;
  progress: number;
}) {
  return (
    <div
      style={{
        position: 'relative',
        padding: '4px 12px',
        borderRadius: '999px',
        backgroundColor: `color-mix(in srgb, ${color} 15%, transparent)`,
        color,
        fontSize: '11px',
        fontWeight: 600,
        letterSpacing: '0.05em',
        border: `1px solid color-mix(in srgb, ${color} 30%, transparent)`,
        backdropFilter: 'blur(8px)',
        userSelect: 'none',
        pointerEvents: 'none',
        overflow: 'hidden',
      }}
    >
      {state === 'loading' && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            background: `linear-gradient(90deg, transparent, color-mix(in srgb, ${color} 20%, transparent), transparent)`,
            transform: `translateX(${(progress - 1) * 100}%)`,
            transition: 'transform 0.3s ease',
          }}
        />
      )}
      <span style={{ position: 'relative' }}>{label}</span>
    </div>
  );
}
