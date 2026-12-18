// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FINISH.md P0-90, the client half.
//
// The routing toast mapped `classification_override` to a sentence and EVERY
// OTHER token to "Cloud unavailable, using local model". Three of the four
// were mislabelled, and two of those three are not outages at all:
//
//   paranoid_mode      the user's own air-gapped setting, working
//   audit_unavailable  AC-4 fail-closed -- cloud was REFUSED because the
//                      tamper-evident logger is down, so the request would
//                      have run unaudited. A compliance event, reported to
//                      the user as a network hiccup.
//
// The tokens are also asserted verbatim, because they are a wire contract with
// go-server: internal/router/router_v2.go declares two of them and
// internal/server/server.go aliases those and adds the other two. A rename on
// either side that is not made on both turns every override into the default
// branch, and the user is told a tier instead of a reason.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  ROUTING_REASON,
  ROUTING_REASON_KEYS,
  routingOverrideMessage,
  routingReasonCopy,
} from '../routing-reasons';

describe('routing override reasons', () => {
  it('uses the exact tokens go-server emits', () => {
    // Mirrors, in order:
    //   router.PolicyOverrideClassification
    //   router.PolicyOverrideParanoid
    //   server.routingReasonAuditUnavailable
    //   server.routingReasonCloudNotConfigured
    expect(ROUTING_REASON).toEqual({
      CLASSIFICATION: 'classification_override',
      PARANOID: 'paranoid_mode',
      AUDIT_UNAVAILABLE: 'audit_unavailable',
      CLOUD_NOT_CONFIGURED: 'cloud_not_configured',
    });
  });

  it('names each reason distinctly', () => {
    const messages = Object.values(ROUTING_REASON).map((r) => routingOverrideMessage(r, 'Local'));
    expect(new Set(messages).size).toBe(messages.length);
  });

  it('does not call the user\'s own air-gapped setting an outage', () => {
    const msg = routingOverrideMessage(ROUTING_REASON.PARANOID, 'Local');
    expect(msg).toMatch(/air-gapped/i);
    expect(msg).not.toMatch(/unavailable/i);
  });

  it('says a fail-closed audit refusal was a refusal, not an outage', () => {
    const msg = routingOverrideMessage(ROUTING_REASON.AUDIT_UNAVAILABLE, 'Local');
    expect(msg).toMatch(/audit/i);
    expect(msg).toMatch(/refus/i);
  });

  it('says classified content stayed on-device', () => {
    const msg = routingOverrideMessage(ROUTING_REASON.CLASSIFICATION, 'Local');
    expect(msg).toMatch(/classified/i);
    expect(msg).toMatch(/on-device|local/i);
  });

  it('falls back to naming the tier rather than guessing at an unknown reason', () => {
    // A reason this client has not been taught must NOT inherit a sentence
    // written for a different one -- that is the defect, one release later.
    const msg = routingOverrideMessage('some_future_reason', 'Local');
    expect(msg).toContain('some_future_reason');
    expect(msg).toContain('Local');
  });
});

/**
 * FINISH.md P0-104 — the per-message routing line and the toast must not word
 * the same decision two ways.
 *
 * They cannot share a rendering path: the toast in src/app/page.tsx renders
 * plain strings, the footer renders through t(). So they share a TABLE, and
 * these assert the two exits from it stay in step -- plus the one thing the
 * i18n gate cannot check for itself, which is that the component actually
 * writes out a literal t() call for every key this module can hand it.
 */
describe('P0-104 — routingReasonCopy', () => {
  it('gives every recognised reason a key and the toast’s exact wording', () => {
    for (const reason of Object.values(ROUTING_REASON)) {
      const copy = routingReasonCopy(reason, 'Local');
      expect(copy.key).not.toBe('routing.unknown');
      expect(copy.key).not.toBe('routing.unknownWithTier');
      expect(copy.fallback).toBe(routingOverrideMessage(reason, 'Local'));
    }
  });

  it('carries an unrecognised reason through as data instead of guessing', () => {
    const withTier = routingReasonCopy('some_future_reason', 'Cloud');
    expect(withTier.key).toBe('routing.unknownWithTier');
    expect(withTier.values.reason).toBe('some_future_reason');
    expect(withTier.values.tier).toBe('Cloud');

    const withoutTier = routingReasonCopy('some_future_reason');
    expect(withoutTier.key).toBe('routing.unknown');
    expect(withoutTier.values.tier).toBe('');
  });

  it('is covered key-for-key by the literal t() calls in MetadataFooter', () => {
    // The i18n gate is an AST pass over .tsx and cannot follow `t(copy.key)`,
    // so metadata-footer.tsx writes each key out as a literal. That duplication
    // is deliberate and this is what stops it drifting: add a reason to
    // ROUTING_REASON_COPY, forget the component, and this fails rather than
    // rendering the raw key string to a user.
    const source = readFileSync(
      resolve(process.cwd(), 'apps/desktop/src/features/chat/components/metadata-footer.tsx'),
      'utf8',
    );
    for (const key of ROUTING_REASON_KEYS) {
      expect(source, `metadata-footer.tsx has no literal t('${key}')`).toContain(`'${key}': t('${key}'`);
    }
  });
});
