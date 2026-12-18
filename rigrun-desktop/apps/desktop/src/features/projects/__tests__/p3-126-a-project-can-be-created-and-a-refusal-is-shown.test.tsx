// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-126 -- PROJECTS COULD NOT BE CREATED AT ALL FROM THE DESKTOP UI,
// AND THE FAILURE WAS SILENT.
//
// The dialog offered `UNCLASSIFIED`, `CUI` and `FOUO`. The server validates
// against a case-sensitive lowercase map with no normalisation anywhere on the
// path, so EVERY value the dialog could send was refused. The user filled in
// New Project, clicked Create, the button flickered 'Saving...' and came back,
// the dialog stayed open, nothing was created, and there was no message --
// `console.error` was the only failure handling and the component had no error
// state at all. Clicking again repeated forever.
//
// WHY IT SURVIVED, and what this file does about it. Each half was tested
// against its own assumption and neither crossed the wire: the Go tests use
// lowercase, the desktop tests used uppercase plus `CLASSIFIED`, which is valid
// on NEITHER side. So the first test below does not hold a copied list -- it
// READS go-server/internal/storage/projects.go and compares. A floor added or
// respelled on either side now fails here instead of on a user's screen.
//
// The second block is the silence, which is the half that made this expensive:
// a refusal the user cannot see is indistinguishable from a save.
// ---------------------------------------------------------------------------

import React from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const createProject = vi.fn();
const updateProject = vi.fn();

vi.mock('@/stores/projectStore', () => ({
  useProjectStore: (selector: (s: unknown) => unknown) =>
    selector({ createProject, updateProject }),
}));

import { CreateProjectDialog, CLASSIFICATION_OPTIONS } from '../create-project-dialog';

/** The floors the server accepts, read from the Go source rather than copied. */
function serverFloors(): string[] {
  const go = readFileSync(
    join(process.cwd(), '..', 'go-server', 'internal', 'storage', 'projects.go'),
    'utf8',
  );
  const block = go.match(/var validClassificationFloors = map\[string\]bool\{([\s\S]*?)\n\}/);
  if (!block) throw new Error('validClassificationFloors not found in projects.go');
  return [...block[1].matchAll(/"([^"]+)":/g)].map((m) => m[1]);
}

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  createProject.mockResolvedValue(undefined);
});

describe('P3-126 the dialog speaks the vocabulary the server validates', () => {
  it('offers only floors the server accepts, byte for byte', () => {
    const accepted = serverFloors();
    expect(accepted.length).toBeGreaterThan(0);
    for (const opt of CLASSIFICATION_OPTIONS) {
      expect(accepted, `the dialog offers ${JSON.stringify(opt.value)}`).toContain(opt.value);
    }
  });

  it('sends a floor the server accepts when Create is clicked', async () => {
    render(<CreateProjectDialog isOpen onClose={() => {}} />);
    await userEvent.type(screen.getByPlaceholderText(/My Project/i), 'Cold storage');
    await userEvent.click(screen.getByRole('button', { name: /Create Project/i }));
    await waitFor(() => expect(createProject).toHaveBeenCalled());
    const sent = createProject.mock.calls[0][0] as { classification_floor: string };
    expect(serverFloors()).toContain(sent.classification_floor);
    // The exact defect: an upper-cased identifier the server has no key for.
    expect(sent.classification_floor).toBe(sent.classification_floor.toLowerCase());
  });
});

describe('P3-126 a refusal is shown', () => {
  it('renders the server message instead of returning to idle', async () => {
    createProject.mockRejectedValue(new Error('invalid classification floor "CUI"'));
    render(<CreateProjectDialog isOpen onClose={() => {}} />);
    await userEvent.type(screen.getByPlaceholderText(/My Project/i), 'Cold storage');
    await userEvent.click(screen.getByRole('button', { name: /Create Project/i }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('invalid classification floor');
  });

  it('shows nothing on a successful save', async () => {
    render(<CreateProjectDialog isOpen onClose={() => {}} />);
    await userEvent.type(screen.getByPlaceholderText(/My Project/i), 'Cold storage');
    await userEvent.click(screen.getByRole('button', { name: /Create Project/i }));
    await waitFor(() => expect(createProject).toHaveBeenCalled());
    // The mutation guard: "always render the alert" passes the case above.
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
