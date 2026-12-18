// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-89 and P3-171.
//
// P3-89: research state was persisted by the CLIENT, through a path that
// cannot work in the packaged app — a bare relative `fetch('/api/v1/...')`
// with no Authorization header. It worked in dev because the Next rewrite
// proxies /api/v1; in the packaged app the origin is app:// and resolves to
// static files under out/ with no passthrough. It also POSTed a NEW assistant
// message rather than updating the existing one, so wherever it did work it
// appended a duplicate full report.
//
// P3-171: research always ran DEEP with no control anywhere in the UI, and a
// missing trust verdict rendered one generic "audit n/a" badge for two
// different facts — the audit FAILED, and no audit was attempted.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { parseVerificationStatus, useResearchStore } from '@/stores/researchStore';
import {
  RESEARCH_DEPTH_KEY,
  readResearchDepth,
  writeResearchDepth,
} from '@/lib/capability-prefs';
import { DEFAULT_RESEARCH_DEPTH } from '../types';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// apps/desktop/src/features/chat/__tests__ -> apps/desktop/src
const SRC = path.resolve(HERE, '..', '..', '..');

const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8');

/**
 * Source with comments stripped.
 *
 * These checks look for CODE that does something, and the fix for each of these
 * defects deliberately left a comment naming what used to be there and why it
 * could never work. A scan that cannot tell code from commentary fails on its
 * own documentation, and the lesson learned would be "do not write the
 * comment".
 */
function code(rel: string): string {
  return read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

describe('P3-89: the client does not persist research', () => {
  const source = code(path.join('hooks', 'useSendMessage.ts'));

  it('has no bare relative fetch to the conversations API', () => {
    // The whole defect in one line: a relative URL means "whatever origin this
    // document has", and in the packaged app that is app://.
    expect(
      source.includes('fetch(`/api/v1/conversations/'),
      'a bare relative fetch to /api/v1 is dead in the packaged app (origin app://) ' +
        'and works only on a developer machine behind the Next rewrite',
    ).toBe(false);
  });

  it('no longer writes the zero-reader snapshot marker', () => {
    expect(source.includes('research_followup_snapshot')).toBe(false);
  });

  it('every request it does make goes through apiFetch', () => {
    // apiFetch resolves the backend URL and attaches the token. Counting `fetch(`
    // occurrences would catch the helper's own definition, so look for the
    // unauthenticated shape specifically.
    const bareFetches = source.match(/(?<![.\w])fetch\(\s*[`'"]\//g) ?? [];
    expect(
      bareFetches,
      'these calls use a relative URL and therefore carry no Authorization header',
    ).toEqual([]);
  });
});

describe('P3-171: research depth is a real control', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('the composer renders a depth selector when research is on', () => {
    const composer = code(path.join('features', 'chat', 'components', 'rich-input-container.tsx'));
    expect(
      composer.includes('data-testid="research-depth-selector"'),
      'there is no research depth control anywhere in the UI',
    ).toBe(true);
    // One radio per depth, each carrying its own test id.
    expect(composer.includes('data-testid={`research-depth-${depth}`}')).toBe(true);
    for (const key of ['research.depthQuick', 'research.depthStandard', 'research.depthDeep']) {
      expect(composer.includes(key), `the composer never renders ${key}`).toBe(true);
    }
  });

  it('the chosen depth reaches the wire on BOTH request paths', () => {
    const streaming = code(path.join('features', 'chat', 'useStreamingChat.ts'));
    const occurrences = streaming.match(/research_depth/g) ?? [];
    expect(
      occurrences.length,
      'research_depth must be sent on the streaming AND the non-streaming path; ' +
        'losing it on one means a request that says "quick" silently runs the full deep budget',
    ).toBe(2);
  });

  it('depth is only sent alongside research_mode', () => {
    // A field the server ignores, sent while the user believes it did
    // something, is worse than no field.
    const streaming = code(path.join('features', 'chat', 'useStreamingChat.ts'));
    for (const line of streaming.split('\n')) {
      if (!line.includes('research_depth')) continue;
      expect(line).toContain('metadata?.researchMode');
    }
  });

  it('the remembered depth round-trips and rejects junk', () => {
    expect(readResearchDepth(DEFAULT_RESEARCH_DEPTH)).toBe(DEFAULT_RESEARCH_DEPTH);

    writeResearchDepth('quick');
    expect(readResearchDepth(DEFAULT_RESEARCH_DEPTH)).toBe('quick');

    localStorage.setItem(RESEARCH_DEPTH_KEY, JSON.stringify('exhaustive'));
    expect(
      readResearchDepth(DEFAULT_RESEARCH_DEPTH),
      'an unrecognised stored depth must fall back, not be sent to the server',
    ).toBe(DEFAULT_RESEARCH_DEPTH);
  });

  it('defaults to standard rather than preview Deep (R3)', () => {
    expect(DEFAULT_RESEARCH_DEPTH).toBe('standard');
    expect(readResearchDepth(DEFAULT_RESEARCH_DEPTH)).toBe('standard');
  });
});

describe('P3-171: audit failure is distinguishable from audit absence', () => {
  it('the store parses and keeps the status the server sends', () => {
    useResearchStore.getState().hydrateFromMessageMetadata('conv_1', 'msg_1', {
      phase: 'complete',
      verificationStatus: 'failed',
    });
    expect(useResearchStore.getState().verificationStatus).toBe('failed');

    useResearchStore.getState().hydrateFromMessageMetadata('conv_2', 'msg_2', {
      phase: 'complete',
      verificationStatus: 'not_attempted',
    });
    expect(useResearchStore.getState().verificationStatus).toBe('not_attempted');
  });

  it('an unknown status is never read as a failure', () => {
    // Asserting a failure that may not have happened is the worse of the two
    // errors, so anything unrecognised is null and renders as "not attempted".
    for (const junk of [undefined, null, '', 'FAILED', 'errored', 42, {}]) {
      expect(parseVerificationStatus(junk)).toBeNull();
    }
    expect(parseVerificationStatus('failed')).toBe('failed');
    expect(parseVerificationStatus('completed')).toBe('completed');
    expect(parseVerificationStatus('not_attempted')).toBe('not_attempted');
  });

  it('the card renders a distinct badge for a failed audit', () => {
    const card = code(path.join('features', 'chat', 'components', 'research-card.tsx'));
    expect(card.includes("research.auditFailed")).toBe(true);
    expect(card.includes('auditFailed ?')).toBe(true);
  });

  it('both badge strings exist in en and ar', () => {
    for (const lang of ['en', 'ar']) {
      const bundle = JSON.parse(read(path.join('locales', lang, 'chat.json'))) as Record<string, string>;
      for (const key of ['research.auditFailed', 'research.auditFailedTitle', 'research.auditMissing']) {
        expect(bundle[key], `${lang}/chat.json is missing ${key}`).toBeTruthy();
      }
    }
  });
});
