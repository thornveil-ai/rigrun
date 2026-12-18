// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-130 -- FOUR PROJECT DEFECTS THAT LOSE OR MISREPORT USER WORK.
 *
 * This file covers (1) and (3). (2) -- the Context Preview -- is
 * p3-141-the-preview-is-the-server-assembly.test.tsx, because the fix for it
 * is the same fix. (4) -- System Mode -- is asserted in eliteStore's own
 * suite, since the panel that renders it needs a dozen store fields and the
 * defect is the READ, not the markup.
 *
 * (1) ARCHIVING WAS IRREVERSIBLE FROM THE UI AND UNCONFIRMED.
 *     The dashboard filtered archived projects out, the store never requested
 *     them, there was no Archived view and no unarchive call, while
 *     `POST /projects/{id}/unarchive` was implemented with ZERO client
 *     callers. Archive had no confirmation while Delete did -- the wrong way
 *     round, since Archive was the one with no way back.
 *
 * (3) PROJECT SETTINGS TOGGLES WERE ONE-WAY.
 *     The client omitted a switch whenever it matched the default, and the
 *     server reads an omitted key as "unchanged". Thinking could be turned on
 *     and never off; Tools off and never on.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';

const apiFetch = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...a: unknown[]) => apiFetch(...a),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { useProjectStore } from '@/stores/projectStore';
import { ProjectDashboard } from '../project-dashboard';
import { CreateProjectDialog } from '../create-project-dialog';

function project(id: string, archivedAt: string | null) {
  return {
    id,
    name: `project-${id}`,
    description: '',
    color: '#4DACB0',
    icon: 'folder',
    classification_floor: 'unclassified',
    custom_instructions: '',
    system_prompt_prefix: '',
    settings: {},
    archived_at: archivedAt,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

beforeEach(() => {
  apiFetch.mockReset();
  useProjectStore.setState({
    projects: new Map(),
    documents: new Map(),
    activeProjectId: null,
    isLoading: false,
    error: null,
  } as never);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('P3-130(1) archived work is reachable', () => {
  it('asks the server for archived projects, or nothing can list them', async () => {
    apiFetch.mockResolvedValue({ projects: [], total: 0 });

    await useProjectStore.getState().fetchProjects();

    const paths = apiFetch.mock.calls.map((c) => String(c[0]));
    expect(
      paths.some((p) => p.includes('include_archived=true')),
      `the project list was fetched without archived projects: ${paths.join(', ')}`,
    ).toBe(true);
  });

  it('lists an archived project and restores it through the server', async () => {
    useProjectStore.setState({
      projects: new Map([
        ['live', project('live', null)],
        ['old', project('old', '2026-02-01T00:00:00Z')],
      ]),
    } as never);

    apiFetch.mockImplementation(async (path: string) => {
      if (path === '/projects/old/unarchive') return project('old', null);
      return { projects: [], total: 0 };
    });

    render(<ProjectDashboard />);

    // It appears under its own heading, not in the grid.
    expect(screen.getByText(/Archived \(1\)/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /restore/i }));

    await waitFor(() => {
      expect(
        apiFetch.mock.calls.some((c) => String(c[0]) === '/projects/old/unarchive'),
        'Restore did not reach POST /projects/{id}/unarchive, which had zero callers before this row',
      ).toBe(true);
    });
  });

  // THE PROPERTY IS "IT ASKS", NOT "IT CALLS window.confirm".
  //
  // This used to stub `confirm` and assert the spy fired. That pinned the
  // MECHANISM, and the mechanism was the defect: a native modal blocks the
  // renderer (PARITY 5.6 sat blocked on the delete path for an entire audit),
  // renders outside the product and cannot offer an Undo. The confirmation
  // now happens in the app -- the menu item arms on the first press and acts
  // on the second -- so the question P3-130 asked is still answered, by a
  // control the user can see and a harness can drive.
  it('asks before archiving, because archiving used to be the unconfirmed one', async () => {
    useProjectStore.setState({ projects: new Map([['live', project('live', null)]]) } as never);
    apiFetch.mockResolvedValue({ projects: [], total: 0 });

    render(<ProjectDashboard />);
    fireEvent.click(screen.getByRole('button', { name: /project actions|more/i }));

    // First press: arms, and archives NOTHING.
    fireEvent.click(screen.getByText(/^Archive$/i));
    expect(
      apiFetch.mock.calls.some((c) => String(c[0]).endsWith('/archive')),
      'the first press archived the project, so nothing was asked',
    ).toBe(false);

    // And it SAYS it is armed, or the first press looks like a dead control.
    const armed = screen.getByText(/^Confirm archive$/i);
    expect(armed).toBeTruthy();

    // Second press: now it acts.
    fireEvent.click(armed);
    await waitFor(() =>
      expect(
        apiFetch.mock.calls.some((c) => String(c[0]).endsWith('/archive')),
        'the second press did not archive, so the confirmation has no way through',
      ).toBe(true),
    );
  });
});

describe('P3-130(3) a settings toggle moves both ways', () => {
  // DRIVEN THROUGH THE DIALOG, not through the store. The omission happened
  // where the payload is BUILT, so a test that hands `settings` in itself
  // proves nothing -- it would pass against the original code unchanged.
  function editing(thinking: boolean, tools: boolean) {
    return {
      ...project('p1', null),
      settings: { thinking_enabled: thinking, tools_enabled: tools },
    };
  }

  async function submitWith(
    edit: ReturnType<typeof editing>,
    flip: (label: RegExp) => void,
  ): Promise<Record<string, unknown>> {
    apiFetch.mockResolvedValue(project('p1', null));
    render(<CreateProjectDialog isOpen onClose={() => {}} editProject={edit as never} />);

    flip(/extended thinking/i);

    fireEvent.click(screen.getByRole('button', { name: /save|update|create/i }));

    await waitFor(() => {
      expect(apiFetch.mock.calls.some((c) => String(c[0]) === '/projects/p1')).toBe(true);
    });
    const call = apiFetch.mock.calls.find((c) => String(c[0]) === '/projects/p1')!;
    return JSON.parse(String((call[1] as { body: string }).body)) as Record<string, unknown>;
  }

  it('turning Extended thinking OFF sends thinking_enabled:false, not nothing', async () => {
    const body = await submitWith(editing(true, true), (label) => {
      fireEvent.click(screen.getByLabelText(label));
    });

    const settings = body.settings as Record<string, unknown>;
    // The server reads an omitted key as "leave it alone", so an omission here
    // is a switch that can be turned on and never off.
    expect(
      Object.keys(settings),
      'thinking_enabled was omitted, which the server reads as "unchanged"',
    ).toContain('thinking_enabled');
    expect(settings.thinking_enabled).toBe(false);
  });

  it('turning Tools ON sends tools_enabled:true, the other direction of the same defect', async () => {
    apiFetch.mockResolvedValue(project('p1', null));
    render(
      <CreateProjectDialog
        isOpen
        onClose={() => {}}
        editProject={editing(false, false) as never}
      />,
    );

    fireEvent.click(screen.getByLabelText(/tools enabled/i));
    fireEvent.click(screen.getByRole('button', { name: /save|update|create/i }));

    await waitFor(() => {
      expect(apiFetch.mock.calls.some((c) => String(c[0]) === '/projects/p1')).toBe(true);
    });
    const call = apiFetch.mock.calls.find((c) => String(c[0]) === '/projects/p1')!;
    const body = JSON.parse(String((call[1] as { body: string }).body));

    expect(Object.keys(body.settings)).toContain('tools_enabled');
    expect(body.settings.tools_enabled).toBe(true);
  });
});
