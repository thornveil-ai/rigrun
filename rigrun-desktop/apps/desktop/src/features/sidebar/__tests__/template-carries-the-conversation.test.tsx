// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-147 — templates ignored the classification default, and then
// made the result shareable.
//
// With Settings → Privacy → Default classification set to CUI:
//
//   New Conversation      → classification: cui        (correct)
//   Start from Template   → classification: unclassified
//
// and an unclassified conversation is then shareable and exportable with no
// passphrase, because the export gate keys on the marking. The picker passed
// title, model, system prompt and project id and never read the preference.
//
// Grouped with it: "Use as Template" threw the conversation away (the created
// template's whole system prompt was a boilerplate sentence NAMING the source
// conversation), gave no toast, no dialog and no navigation, and templates
// could not be deleted at all — templateStore.deleteTemplate had zero callers.
//
// Driven through the REAL picker: the real component is rendered against a
// stubbed /v1/templates, a real click lands on a real template card, and the
// request the conversation store would send is read off the create call. A test
// against classificationForNewConversation() alone would have passed before the
// fix too — the helper was never the broken half; the CALLER was.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

import { TemplatePicker } from '../template-picker';
import { useTemplateStore, type Template } from '../templateStore';
import { useConversationStore } from '@/stores/conversationStore';
import {
  DEFAULT_CLASSIFICATION_KEY,
  classificationForNewConversation,
} from '@/lib/default-classification';

// apps/desktop/src/features/sidebar/__tests__ -> rigrun-desktop
const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', '..', '..', '..', '..',
);

const CUI_TEMPLATE: Template = {
  id: 'tmpl_cui',
  title: 'CUI review',
  description: 'For controlled unclassified material',
  system_prompt: 'You review controlled unclassified material.',
  tags: ['cui'],
  model: 'gemma4:26b',
  classification: 'cui',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

const PLAIN_TEMPLATE: Template = {
  id: 'tmpl_plain',
  title: 'General assistant',
  description: 'Everyday questions',
  system_prompt: 'You are a helpful assistant.',
  tags: [],
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

/** Put templates in the store without going near the network. */
function seedStore(templates: Template[]) {
  useTemplateStore.setState({ templates, isLoading: false, error: null, searchQuery: '' });
  useTemplateStore.setState({ fetchTemplates: async () => {} });
}

describe('P3-147: a template carries the conversation and the classification default', () => {
  let createCalls: Record<string, unknown>[] = [];

  beforeEach(() => {
    createCalls = [];
    localStorage.clear();
    useConversationStore.setState({
      createConversation: (async (req: Record<string, unknown>) => {
        createCalls.push(req);
        return { id: 'conv_new' };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('Start from Template inherits the account default classification', async () => {
    // The exact configuration the row describes.
    localStorage.setItem(DEFAULT_CLASSIFICATION_KEY, JSON.stringify('CUI'));
    seedStore([PLAIN_TEMPLATE]);

    render(<TemplatePicker isOpen onClose={() => {}} />);

    fireEvent.click(await screen.findByTestId(`template-card-${PLAIN_TEMPLATE.id}`));

    await waitFor(() => expect(createCalls).toHaveLength(1));
    expect(
      createCalls[0].classification,
      'Start from Template created an UNCLASSIFIED conversation under a CUI default; ' +
        'it is then shareable and exportable with no passphrase',
    ).toBe('CUI');
  });

  it("a template's own marking beats the account default", async () => {
    // A marking that travelled with the content is a stronger statement than a
    // preference — and a template made from a CUI conversation must not be
    // downgraded by a user whose default happens to be UNCLASSIFIED.
    localStorage.setItem(DEFAULT_CLASSIFICATION_KEY, JSON.stringify('UNCLASSIFIED'));
    seedStore([CUI_TEMPLATE]);

    render(<TemplatePicker isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId(`template-card-${CUI_TEMPLATE.id}`));

    await waitFor(() => expect(createCalls).toHaveLength(1));
    expect(createCalls[0].classification).toBe('CUI');
  });

  it('carries the template model instead of hardcoding auto', async () => {
    seedStore([CUI_TEMPLATE]);

    render(<TemplatePicker isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId(`template-card-${CUI_TEMPLATE.id}`));

    await waitFor(() => expect(createCalls).toHaveLength(1));
    expect(
      createCalls[0].model,
      "the picker hardcoded 'auto', so a template made from a conversation pinned to a model started on a different one",
    ).toBe('gemma4:26b');
    expect(createCalls[0].system_prompt).toBe(CUI_TEMPLATE.system_prompt);
  });

  it('a template with no marking omits the field rather than asserting UNCLASSIFIED', async () => {
    // Omitting lets the server apply its own default; sending 'UNCLASSIFIED'
    // ASSERTS a marking. Those are different requests, and the second is the one
    // that launders.
    seedStore([PLAIN_TEMPLATE]);

    render(<TemplatePicker isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId(`template-card-${PLAIN_TEMPLATE.id}`));

    await waitFor(() => expect(createCalls).toHaveLength(1));
    expect('classification' in createCalls[0]).toBe(false);
  });

  it('deleteTemplate has a caller: the picker can delete a template', async () => {
    seedStore([PLAIN_TEMPLATE]);
    const deleted: string[] = [];
    useTemplateStore.setState({
      deleteTemplate: async (id: string) => {
        deleted.push(id);
      },
    });

    render(<TemplatePicker isOpen onClose={() => {}} />);

    const button = await screen.findByTestId(`template-delete-${PLAIN_TEMPLATE.id}`);
    // Armed, then confirmed — a destructive control should take two clicks.
    fireEvent.click(button);
    expect(deleted, 'the first click deleted without confirmation').toHaveLength(0);
    fireEvent.click(screen.getByTestId(`template-delete-${PLAIN_TEMPLATE.id}`));

    await waitFor(() => expect(deleted).toEqual([PLAIN_TEMPLATE.id]));
  });

  it('shows the marking and model a template will apply', async () => {
    seedStore([CUI_TEMPLATE]);
    render(<TemplatePicker isOpen onClose={() => {}} />);

    const card = await screen.findByTestId(`template-card-${CUI_TEMPLATE.id}`);
    expect(card.textContent).toContain('cui');
    expect(card.textContent).toContain('gemma4:26b');
  });
});

describe('P3-147: the default-classification read has one reader', () => {
  afterEach(() => localStorage.clear());

  it('returns undefined rather than UNCLASSIFIED when nothing is set', () => {
    localStorage.clear();
    expect(classificationForNewConversation()).toEqual({});
  });

  it('ignores a stored value outside the vocabulary', () => {
    localStorage.setItem(DEFAULT_CLASSIFICATION_KEY, JSON.stringify('BANANA'));
    expect(classificationForNewConversation()).toEqual({});
  });

  // The STRUCTURAL half, and the half that matters. Reading the preference was
  // open-coded in exactly one conversation-creation path, so every other path
  // created UNCLASSIFIED conversations. A behavioural test per creation path is
  // a test per path, and the next path added would have neither.
  // The files allowed to name the storage key. This list may SHRINK freely.
  // It must not GROW: a new conversation-creation path that resolves the
  // preference privately is the exact defect P3-147 is about, and adding a
  // line here to silence the failure is a decision somebody has to type out.
  const ALLOWED_TO_NAME_THE_KEY = [
    // Writes it.
    'features/sidebar/settings-privacy-tab.tsx',
    // Reads it. The one reader.
    'lib/default-classification.ts',
    // RECORDED DEBT, not an exemption. src/app/page.tsx open-codes the same
    // read TWICE — handleNewChat, and the implicit conversation created when a
    // message is sent with none active. Both currently do it CORRECTLY, so
    // this is duplication rather than a live bug, and src/app/ belongs to
    // another lane this wave. It should collapse onto
    // classificationForNewConversation() and this entry should disappear.
    'src/app/page.tsx',
  ];

  it('no conversation-creation path re-implements the localStorage read', () => {
    const roots = [path.join(ROOT, 'apps', 'desktop', 'src'), path.join(ROOT, 'src')];
    const offenders: string[] = [];

    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name)) continue;
        const rel = path.relative(ROOT, full).replace(/\\/g, '/');
        if (ALLOWED_TO_NAME_THE_KEY.some((allowed) => rel.endsWith(allowed))) continue;
        if (fs.readFileSync(full, 'utf8').includes('privacy:defaultClassification')) {
          offenders.push(rel);
        }
      }
    };
    roots.forEach(walk);

    expect(
      offenders,
      'these files resolve the default classification privately; that is how "Start from Template" ' +
        'ended up creating UNCLASSIFIED conversations under a CUI default',
    ).toEqual([]);
  });
});
