// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

/**
 * A public build shows no classification chrome.
 *
 * OBSERVED 2026-09-24 in the PACKAGED public build, on a profile created
 * seconds earlier: the chat header carried an UNCLASSIFIED pill whose dropdown
 * offered UNCLASSIFIED / CUI / FOUO / CONFIDENTIAL / SECRET / TOP SECRET, the
 * New Project dialog asked for a "Classification Floor", and every project card
 * wore an UNCLASSIFIED badge.
 *
 * That is US Government marking vocabulary in front of whoever downloaded a
 * local chat app. `P0-73` already took this decision for the AC-8 system-use
 * banner, and the owner restated it on 2026-09-23: it should not occur on the
 * public build.
 *
 * WHAT IS NOT BEING TESTED. Classification LOGIC is untouched and must stay so:
 * the guard, the defaults, the web-search policy and the export path all still
 * run. A public build simply never leaves UNCLASSIFIED and nothing asks about
 * it. This is about the chrome.
 *
 * Each case has its DoD control beside it, because "renders nothing" passes
 * just as well when the component is broken as when the gate works.
 */

const PROJECT = {
  id: 'proj_1',
  name: 'A project',
  description: 'desc',
  color: '#8B5CF6',
  icon: 'folder',
  classification_floor: 'unclassified',
  conversation_count: 0,
  updated_at: new Date().toISOString(),
  created_at: new Date().toISOString(),
} as never;

async function renderCard(dod: boolean) {
  vi.resetModules();
  vi.doMock('@/lib/dod-posture', () => ({
    HAS_DOD_POSTURE: dod,
    CONSENT_BANNER_POSTURE: dod ? 'dod' : undefined,
  }));
  const { ProjectCard } = await import('@/features/projects/project-card');
  const noop = () => {};
  render(
    <ProjectCard
      project={PROJECT}
      isActive={false}
      conversationCount={0}
      onSelect={noop}
      onArchive={noop}
      onDelete={noop}
      onSettings={noop}
    />,
  );
}

describe('a public build shows no classification chrome', () => {
  beforeEach(() => {
    cleanup();
    vi.resetModules();
  });

  it('project card: no marking badge', async () => {
    await renderCard(false);
    expect(screen.queryByText(/unclassified/i)).toBeNull();
  });

  // THE CONTROL. Same component, same project, posture declared: the badge is
  // there. Without this, the case above passes if ProjectCard renders nothing
  // at all.
  it('project card: the badge IS there for a DoD build', async () => {
    await renderCard(true);
    expect(screen.getByText(/unclassified/i)).toBeTruthy();
  });

  it('compliance footer: generic line stays, handling instructions do not', async () => {
    vi.resetModules();
    vi.doMock('@/lib/dod-posture', () => ({
      HAS_DOD_POSTURE: false,
      CONSENT_BANNER_POSTURE: undefined,
    }));
    const { ComplianceFooter } = await import('@/features/chat/components/compliance-footer');
    render(<ComplianceFooter classification="CUI" />);

    // The standing reminder is not classification chrome; claude.ai carries an
    // equivalent and it stays.
    expect(screen.getByText(/may contain errors/i)).toBeTruthy();
    // The handling instruction is.
    expect(screen.queryByText(/Controlled data handling active/i)).toBeNull();
    expect(screen.queryByText(/NIST 800-171/i)).toBeNull();
  });

  // This one was MISSED in the first gating pass and found by inventorying
  // every Settings tab mechanically instead of revisiting the surfaces
  // already suspected. It gets its own case for that reason.
  it('settings privacy: no default-classification control', async () => {
    vi.resetModules();
    vi.doMock('@/lib/dod-posture', () => ({
      HAS_DOD_POSTURE: false,
      CONSENT_BANNER_POSTURE: undefined,
    }));
    const { SettingsPrivacyTab } = await import('@/features/sidebar/settings-privacy-tab');
    render(<SettingsPrivacyTab />);
    expect(screen.queryByLabelText(/default classification level/i)).toBeNull();
  });

  it('settings privacy: a DoD build keeps the control', async () => {
    vi.resetModules();
    vi.doMock('@/lib/dod-posture', () => ({
      HAS_DOD_POSTURE: true,
      CONSENT_BANNER_POSTURE: 'dod',
    }));
    const { SettingsPrivacyTab } = await import('@/features/sidebar/settings-privacy-tab');
    render(<SettingsPrivacyTab />);
    expect(screen.getByLabelText(/default classification level/i)).toBeTruthy();
  });

  // Found in section 4 of the parity sweep, by opening the export dialog: the
  // header read "Export Conversation UNCLASSIFIED". Export was deliberately
  // left out of the first pass, and that was right for the FILE -- an exported
  // document carrying its own marking is provenance, and the JSON still has
  // its classification field. It was wrong for the DIALOG.
  it('export dialog: no marking badge on the header', async () => {
    vi.resetModules();
    vi.doMock('@/lib/dod-posture', () => ({
      HAS_DOD_POSTURE: false,
      CONSENT_BANNER_POSTURE: undefined,
    }));
    const src = await import('node:fs');
    const p = await import('node:path');
    const file = src.readFileSync(
      p.resolve(__dirname, '..', '..', 'features', 'sidebar', 'export-dialog.tsx'),
      'utf8',
    );
    // Read as SOURCE rather than rendered: the dialog needs a live
    // conversation store, a backend and an open state to render at all, and
    // the property here is one line -- that the badge is behind the gate.
    expect(
      /\{banner && \(HAS_DOD_POSTURE \|\| banner !== 'UNCLASSIFIED'\) && \(/.test(file),
      'the export dialog does not gate its UNCLASSIFIED badge, so a public build ' +
        'shows classification chrome in the header. The rule is deliberately narrow: ' +
        'a real marking (CUI and above) is ALWAYS shown, because suppressing one is ' +
        'the worse mistake - P0-107 and P3-150 both seed CUI and assert exactly that. ' +
        'Only the absence of a marking is hidden, and only off the DoD posture.',
    ).toBe(true);
  });

  it('compliance footer: a DoD build still gets the handling instruction when Experimental is ON', async () => {
    localStorage.clear();
    vi.resetModules();
    vi.doMock('@/lib/dod-posture', () => ({
      HAS_DOD_POSTURE: true,
      CONSENT_BANNER_POSTURE: 'dod',
    }));
    const { ComplianceFooter } = await import('@/features/chat/components/compliance-footer');
    render(<ComplianceFooter classification="CUI" />);
    expect(screen.getByText(/Controlled data handling active/i)).toBeTruthy();
    expect(screen.queryByText(/NIST 800-171/i)).toBeNull();
  });

  it('L9 (b): registers DoD posture and ComplianceFooter as Experimental and hides them when Experimental is OFF', async () => {
    const { getFeature, getFeatureForSurface, writeShowExperimentalFeatures } = await import(
      '@/lib/feature-registry'
    );
    const entry = getFeature('compliance-toolkit');
    expect(entry).toBeDefined();
    expect(entry?.tier).toBe('experimental');
    expect(getFeatureForSurface('compliance:dod-posture')?.id).toBe('compliance-toolkit');
    expect(getFeatureForSurface('compliance:footer')?.id).toBe('compliance-toolkit');

    writeShowExperimentalFeatures(false);
    vi.resetModules();
    vi.doMock('@/lib/dod-posture', () => ({
      HAS_DOD_POSTURE: true,
      CONSENT_BANNER_POSTURE: 'dod',
    }));

    const { ComplianceFooter } = await import('@/features/chat/components/compliance-footer');
    render(<ComplianceFooter classification="CUI" />);
    expect(screen.getByText(/may contain errors/i)).toBeTruthy();
    expect(screen.queryByText(/Controlled data handling active/i)).toBeNull();
    cleanup();

    await renderCard(true);
    expect(screen.queryByText(/unclassified/i)).toBeNull();
    cleanup();

    const { SettingsPrivacyTab } = await import('@/features/sidebar/settings-privacy-tab');
    render(<SettingsPrivacyTab />);
    expect(screen.queryByLabelText(/default classification level/i)).toBeNull();

    writeShowExperimentalFeatures(true);
  });
});
