// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PARITY 7.5 and 7.6 -- two rows, one cause.
 *
 * 7.6: Customize was a full-screen `fixed inset-0 z-[9999]` overlay portalled
 * to the body, with its own left nav. Settings, its sibling, is a centred
 * modal. Two chromes for two halves of one idea; claude.ai has one modal.
 *
 * 7.5: Customize's left nav offered Skills and Connectors, and choosing
 * Connectors rendered a sentence -- "Connectors are managed in Settings, under
 * Connectors". P3-115 wrote that and was right to: it replaced a "coming soon"
 * that flatly contradicted the working CRUD panel Settings already had. But a
 * panel whose content is directions to another panel is a dead end, and the
 * user had to leave, find Settings, and find a tab.
 *
 * Folding Skills into Settings answers both at once: Skills and Connectors
 * become two rows of one list, in one modal, so there is no second chrome and
 * nothing left to point at.
 *
 * WHAT IS ASSERTED. That the overlay is gone (not merely unused), that Skills
 * is reachable as a tab, that the sidebar's Customize item opens the dialog
 * there rather than raising a surface of its own, and that the two tab-key
 * lists that had already drifted are now one.
 */

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

const apiFetch = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { useSidebarStore } from '@/stores/sidebarStore';
import { SettingsSkillsTab } from '../settings-skills-tab';

const SIDEBAR_DIR = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(SIDEBAR_DIR, f), 'utf8');

/**
 * The same file with its comments stripped.
 *
 * Both source scans below failed on their subject's own PROSE the first time
 * they ran: the skills tab's header comment quotes `fixed inset-0 z-[9999]`
 * and the sentence "managed in Settings" while explaining that both are gone.
 * Asserting against your own explanation is a trap this repository has hit
 * before -- no-native-modal-blocks-the-renderer.test.ts failed on two comments
 * reading "replaces window.prompt", and ports.test.ts strips comments for
 * exactly this reason.
 */
const codeOf = (f: string): string =>
  read(f)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join('\n');

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockResolvedValue({ skills: [], connectors: [], total: 0 });
});
afterEach(cleanup);

describe('there is one settings modal, not a modal and an overlay', () => {
  // Not "nothing renders it" -- gone. A component left behind is a component
  // someone mounts again.
  it('the full-screen Customize overlay no longer exists', () => {
    expect(
      fs.existsSync(path.join(SIDEBAR_DIR, 'customize-page.tsx')),
      'customize-page.tsx is back. It portalled a `fixed inset-0 z-[9999]` ' +
        'surface over the app as a second chrome beside the Settings modal.',
    ).toBe(false);
  });

  it('the skills tab claims no chrome of its own', () => {
    const src = codeOf('settings-skills-tab.tsx');
    expect(src).not.toMatch(/createPortal/);
    // The tab itself. Its nested Create-skill dialog is a real modal and
    // keeps its own positioning, so this looks at the ROOT element rather
    // than banning the class from the file.
    expect(src).not.toMatch(/customize-page[^`]*fixed/);
    // The dialog owns Escape. Two Escape owners is how a keypress closes the
    // wrong thing.
    expect(src).not.toMatch(/useModalEscape\(isOpen/);
  });

  it('renders as a plain pane the dialog can host', () => {
    render(<SettingsSkillsTab />);
    const root = screen.getByTestId('settings-skills-tab');
    expect(root.className).not.toMatch(/fixed/);
  });
});

describe('Skills and Connectors are siblings in one list', () => {
  const dialog = read('settings-dialog.tsx');

  it('both are declared as tabs', () => {
    expect(dialog).toMatch(/key: 'skills' as const/);
    expect(dialog).toMatch(/key: 'connectors' as const/);
  });

  it('the dialog renders the skills tab', () => {
    expect(dialog).toMatch(/activeTab === 'skills'/);
    expect(dialog).toMatch(/<SettingsSkillsTab \/>/);
  });

  // PARITY 7.5's subject: the panel that existed only to give directions.
  it('nothing points at Connectors any more, because it is right there', () => {
    expect(codeOf('settings-skills-tab.tsx')).not.toMatch(/managed in Settings/i);
  });
});

describe('the sidebar opens the dialog instead of a second surface', () => {
  const sidebar = read('sidebar.tsx');
  const code = sidebar
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join('\n');

  it('reads the file it thinks it does', () => {
    expect(code).toContain('handleNavChange');
  });

  it('the Customize nav item opens Settings on Skills', () => {
    expect(code).toMatch(/openSettings\('skills'\)/);
    expect(code).not.toMatch(/openCustomize/);
    expect(code).not.toMatch(/<CustomizePage/);
  });
});

describe('the settings tab keys are one list', () => {
  // They were two, and they had already drifted: the store's copy was missing
  // discovery, elite and agentic, so `openSettings('discovery')` did not
  // typecheck and three tabs the dialog renders could not be opened by name.
  it('the dialog takes its tab type from the store rather than restating it', () => {
    const dialog = read('settings-dialog.tsx');
    expect(dialog).toMatch(/type SettingsTabKey = SettingsTab;/);
  });

  it('every tab the dialog declares is nameable to openSettings', () => {
    const dialog = read('settings-dialog.tsx');
    // A tab is distinguished from a GROUP heading by its `group:` field --
    // both are written `{ key: 'x' as const, label: 'X' ... }`, so matching on
    // the key alone collects "app", "engine" and "you" as though they were
    // tabs and then reports the type for not naming them.
    const declared = [
      ...dialog.matchAll(/\{ key: '([a-z]+)' as const, label: '[^']*', group:/g),
    ].map((m) => m[1]);
    expect(declared.length).toBeGreaterThan(10);

    const storeSrc = fs.readFileSync(
      path.resolve(SIDEBAR_DIR, '..', '..', 'stores', 'sidebarStore.ts'),
      'utf8',
    );
    const union = storeSrc.slice(storeSrc.indexOf('export type SettingsTab ='));
    const body = union.slice(0, union.indexOf(';'));
    for (const key of declared) {
      expect(
        body,
        `the dialog renders a "${key}" tab that SettingsTab does not name, so ` +
          'nothing can open it by name',
      ).toContain(`'${key}'`);
    }
  });

  it('openSettings actually reaches one of the formerly unreachable tabs', () => {
    useSidebarStore.getState().openSettings('discovery');
    expect(useSidebarStore.getState().settingsTab).toBe('discovery');
    useSidebarStore.getState().openSettings('skills');
    expect(useSidebarStore.getState().settingsTab).toBe('skills');
    useSidebarStore.getState().closeSettings();
  });
});
