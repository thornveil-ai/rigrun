// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React from 'react';

// ---------------------------------------------------------------------------
// SourceFavicon
//
// FINISH.md P3-107. Research previously drew its source icons from
// `https://www.google.com/s2/favicons?domain=${domain}` at four call sites. That
// is one request to Google per domain the user researched — a partial index of
// the research subject itself, leaving a product whose footer reads "Stays on
// this device", and the subject of a research query is frequently more sensitive
// than any single document in it. In an air-gapped install the same requests are
// simply broken images.
//
// This renders the icon locally instead: a monogram tile whose colour is derived
// from the domain string. No network request, identical appearance offline and
// online, and the same domain always gets the same tile so the icons stay
// recognisable across a session.
// ---------------------------------------------------------------------------

/** FNV-1a, so a domain always maps to the same hue without a lookup table. */
function hashDomain(domain: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < domain.length; i++) {
    h ^= domain.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Strip "www." and any protocol/path a caller may have passed in. */
export function normalizeDomain(domain: string): string {
  return domain
    .trim()
    .replace(/^[a-z]+:\/\//i, '')
    .replace(/^www\./i, '')
    .split('/')[0]
    .toLowerCase();
}

/** First letter of the registrable-ish label, e.g. "arxiv.org" -> "A". */
function monogram(domain: string): string {
  const clean = normalizeDomain(domain).replace(/[^a-z0-9.]/g, '');
  const first = clean.split('.')[0] ?? '';
  return (first.charAt(0) || '?').toUpperCase();
}

export interface SourceFaviconProps {
  domain: string;
  /** Rendered box size in px. Defaults to 16. */
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}

export const SourceFavicon = React.memo(function SourceFavicon({
  domain,
  size = 16,
  className,
  style,
}: SourceFaviconProps) {
  const clean = normalizeDomain(domain);
  const hue = hashDomain(clean) % 360;

  return (
    <span
      className={className}
      title={clean}
      aria-hidden="true"
      data-testid="source-favicon"
      data-domain={clean}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        flexShrink: 0,
        fontSize: Math.max(7, Math.round(size * 0.6)),
        fontWeight: 700,
        lineHeight: 1,
        letterSpacing: 0,
        userSelect: 'none',
        color: `hsl(${hue} 70% 88%)`,
        backgroundColor: `hsl(${hue} 45% 32%)`,
        ...style,
      }}
    >
      {monogram(clean)}
    </span>
  );
});

export default SourceFavicon;
