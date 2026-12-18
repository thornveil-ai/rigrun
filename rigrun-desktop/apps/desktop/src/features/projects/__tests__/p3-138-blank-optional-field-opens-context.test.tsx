// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-138 — "a project created with the documented optional field
 * left blank opens its context panel."
 *
 * Four steps from cold: create a project, leave *System Prompt Prefix* empty
 * (its own placeholder says "Optional"), click Manage Context, and the whole
 * window is replaced by "Something went wrong / Cannot read properties of
 * undefined (reading trim)".
 *
 * The load-bearing detail every one of these tests depends on is that the API
 * response OMITS the key. Go tags it `json:"system_prompt_prefix,omitempty"`
 * (go-server/internal/storage/projects.go:35), so a blank value is not `''`
 * and not `null` — the key is not in the payload. A fixture that sends `''`
 * reproduces nothing; the `omitsBlankFields` helper below is what makes these
 * tests real, and `pins-the-go-contract` fails if the Go tags stop omitting.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import fs from 'fs';
import path from 'path';

const { mockApiFetch } = vi.hoisted(() => ({ mockApiFetch: vi.fn() }));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

vi.mock('@/lib/use-translation', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

import { useProjectStore, normalizeProject } from '@/stores/projectStore';
import { ProjectContextPanel } from '../project-context-panel';

/**
 * What `encoding/json` actually puts on the wire for a project whose optional
 * fields are blank: the keys with `omitempty` are DELETED, not emptied.
 * `classification_floor`, `settings`, `created_at` and `updated_at` have no
 * `omitempty` and therefore survive.
 */
function omitsBlankFields(over: Record<string, unknown> = {}) {
  const wire: Record<string, unknown> = {
    id: 'proj-1',
    name: 'Cold storage',
    classification_floor: 'unclassified',
    settings: {},
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...over,
  };
  for (const k of [
    'description',
    'icon',
    'color',
    'custom_instructions',
    'system_prompt_prefix',
    'archived_at',
  ]) {
    if (!(k in over)) delete wire[k];
  }
  return wire;
}

beforeEach(() => {
  mockApiFetch.mockReset();
  useProjectStore.setState({
    projects: new Map(),
    documents: new Map(),
    activeProjectId: null,
    isLoading: false,
    error: null,
  });
});

describe('P3-138 — the wire really omits the field', () => {
  it('the payload has no system_prompt_prefix key at all', () => {
    const wire = omitsBlankFields();
    expect('system_prompt_prefix' in wire).toBe(false);
    // The distinction that matters: not null, not empty — absent.
    expect((wire as { system_prompt_prefix?: string }).system_prompt_prefix).toBeUndefined();
  });
});

describe('P3-138 — the list fetch is the one that populates the map', () => {
  it('repairs every omitted field on the way in', async () => {
    mockApiFetch.mockResolvedValue({ projects: [omitsBlankFields()], total: 1 });
    await act(async () => {
      await useProjectStore.getState().fetchProjects();
    });
    const p = useProjectStore.getState().projects.get('proj-1')!;
    expect(p.system_prompt_prefix).toBe('');
    expect(p.custom_instructions).toBe('');
    // Not only the crashing field. `color` was rendering the CSS value
    // "undefined40" into project-card.tsx, and `archived_at` was `undefined`
    // against a `string | null` declaration.
    expect(p.description).toBe('');
    expect(p.icon).toBe('');
    expect(p.color).toBe('');
    expect(p.archived_at).toBeNull();
  });

  it('getProjectContext does not throw for a project with a blank prefix', async () => {
    mockApiFetch.mockResolvedValue({ projects: [omitsBlankFields()], total: 1 });
    await act(async () => {
      await useProjectStore.getState().fetchProjects();
    });
    expect(() => useProjectStore.getState().getProjectContext('proj-1')).not.toThrow();
    expect(useProjectStore.getState().getProjectContext('proj-1')).toBe('');
  });

  it('still carries a prefix that the server DID send', async () => {
    mockApiFetch.mockResolvedValue({
      projects: [omitsBlankFields({ system_prompt_prefix: 'You are terse.' })],
      total: 1,
    });
    await act(async () => {
      await useProjectStore.getState().fetchProjects();
    });
    // The repair must not flatten real content — a normalization that returns
    // '' unconditionally would pass every other test in this file.
    expect(useProjectStore.getState().getProjectContext('proj-1')).toBe('You are terse.');
  });

  it('normalizes a project created through createProject too', async () => {
    mockApiFetch.mockResolvedValue(omitsBlankFields({ id: 'proj-new' }));
    const created = await act(async () =>
      useProjectStore.getState().createProject({ name: 'Cold storage' }),
    );
    expect(created.system_prompt_prefix).toBe('');
    expect(useProjectStore.getState().projects.get('proj-new')!.color).toBe('');
  });
});

describe('P3-138 — Manage Context opens', () => {
  it('renders the assembled-context preview instead of throwing', async () => {
    mockApiFetch.mockImplementation(async (p: string) =>
      p.includes('/documents') ? { documents: [] } : { projects: [omitsBlankFields()], total: 1 },
    );
    await act(async () => {
      await useProjectStore.getState().fetchProjects();
    });

    // The real panel, the real store — no hand-built project object.
    render(<ProjectContextPanel projectId="proj-1" />);
    const previewTab = await screen.findByRole('button', { name: 'Context Preview' });
    await userEvent.click(previewTab);
    // The preview tab is the one that calls getProjectContext — this is the
    // exact click that white-screened the app.
    await waitFor(() => {
      expect(screen.getByText('Assembled Context')).toBeInTheDocument();
    });
    expect(
      screen.getByText(/No context to inject/i),
      'a project with nothing configured should say so, not crash',
    ).toBeInTheDocument();
    // The defining symptom of the defect was the app being replaced wholesale.
    expect(document.body.textContent).not.toMatch(/Something went wrong/i);
    expect(document.body.textContent).not.toMatch(/reading 'trim'/i);
  });
});

describe('pins-the-go-contract', () => {
  const projectsGo = path.resolve(
    __dirname,
    '../../../../../../../go-server/internal/storage/projects.go',
  );

  it('the Go struct still omits these fields when blank', () => {
    expect(fs.existsSync(projectsGo), `expected go source at ${projectsGo}`).toBe(true);
    const src = fs.readFileSync(projectsGo, 'utf-8');
    for (const tag of [
      'json:"system_prompt_prefix,omitempty"',
      'json:"custom_instructions,omitempty"',
      'json:"description,omitempty"',
      'json:"icon,omitempty"',
      'json:"color,omitempty"',
      'json:"archived_at,omitempty"',
    ]) {
      expect(src, `${tag} is the reason normalizeProject exists`).toContain(tag);
    }
  });

  it('normalizeProject covers every omitempty field on the Go struct', () => {
    const src = fs.readFileSync(projectsGo, 'utf-8');
    const struct = src.slice(src.indexOf('type Project struct'));
    const body = struct.slice(0, struct.indexOf('\n}'));
    const omitted = [...body.matchAll(/json:"([a-z_]+),omitempty"/g)].map((m) => m[1]);
    expect(omitted.length).toBeGreaterThan(0);

    // Every field Go can drop must be repaired, or the next one added reaches
    // a consumer as `undefined` exactly the way system_prompt_prefix did.
    const repaired = normalizeProject({ id: 'x', name: 'y' } as never) as unknown as Record<string, unknown>;
    const missed = omitted.filter((f) => repaired[f] === undefined);
    expect(missed, `Go can omit these and normalizeProject leaves them undefined: ${missed}`)
      .toEqual([]);
  });
});
