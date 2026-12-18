// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-55 — "Folders can be created from empty."
 *
 * `folder-tree.tsx:135` returned `null` for the whole Folders section at zero
 * folders, and the "+ New folder" button — the only unconditional entry point
 * to the feature — was inside it. The conversation context menu grows
 * 'Move to Folder' only once a folder exists, so from a clean install the
 * feature had no door: every new user starts at zero folders, which makes this
 * the ONLY case rather than an edge case.
 *
 * The class check is asserted here too. An empty state that hides its own
 * create affordance is a shape, not an incident, so the two other places on
 * this surface that have an empty state and a create affordance are pinned by
 * source reads: if either regresses into the folder-tree shape, this file
 * fails and names it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import fs from 'fs';
import path from 'path';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({ folders: [] })),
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

import { useFolderStore } from '../folderStore';
import { FolderTree } from '../folder-tree';

const SIDEBAR = path.resolve(__dirname, '..');

beforeEach(() => {
  useFolderStore.setState({ folders: [], selectedFolderId: null, expandedFolderIds: new Set() });
});

describe('P3-55 — the first folder can be created', () => {
  it('offers a create control with zero folders, and it calls back', async () => {
    const onCreateFolder = vi.fn();
    render(<FolderTree onCreateFolder={onCreateFolder} />);

    // The door exists from a clean install.
    const button = screen.getByTestId('create-folder-button');
    expect(button).toBeInTheDocument();
    expect(screen.getByTestId('folder-tree-empty')).toBeInTheDocument();

    await userEvent.click(button);
    // `null` parent — a top-level folder, which is the only kind a user with
    // no folders can make.
    expect(onCreateFolder).toHaveBeenCalledWith(null);
  });

  it('does not announce an empty tree as a tree', () => {
    render(<FolderTree />);
    // ARIA: a `role="tree"` whose only children are a heading and a button is
    // not a tree. The role arrives with the nodes.
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.queryByTestId('folder-tree-nodes')).toBeNull();

    useFolderStore.setState({
      folders: [
        {
          id: 'f1',
          name: 'Work',
          parent_id: null,
          color: '#fff',
          created_at: '',
          updated_at: '',
        },
      ] as never,
    });
    render(<FolderTree />);
    expect(screen.getAllByRole('tree').length).toBeGreaterThan(0);
  });
});

describe('P3-55 — the class, checked rather than assumed', () => {
  /**
   * These read source rather than render, because what is being asserted is a
   * STRUCTURAL property: "the create affordance is not inside the branch that
   * disappears when the collection is empty". Rendering each of these pulls in
   * their whole dependency trees for a claim about where one JSX node sits.
   */
  function read(rel: string): string {
    const p = path.resolve(SIDEBAR, rel);
    expect(fs.existsSync(p), `expected source at ${p}`).toBe(true);
    return fs.readFileSync(p, 'utf-8');
  }

  it('folder-tree no longer returns null for the whole section at zero folders', () => {
    const src = read('folder-tree.tsx');
    expect(src).not.toMatch(/if\s*\(folders\.length === 0\)\s*\{\s*return null;/);
    // And the create button is still outside every folders-length guard: it
    // appears before the first `folders.length > 0` in the returned tree.
    const button = src.indexOf('data-testid="create-folder-button"');
    const firstGuard = src.indexOf('{folders.length > 0 && (');
    expect(button).toBeGreaterThan(-1);
    expect(firstGuard).toBeGreaterThan(-1);
    expect(button).toBeLessThan(firstGuard);
  });

  it('the project dashboard still renders New Project after an empty map', () => {
    const src = read('../projects/project-dashboard.tsx');
    const map = src.indexOf('activeProjects.map(');
    const create = src.indexOf('aria-label="Create new project"');
    expect(map).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(map);
    // Nothing short-circuits the grid on an empty project list.
    expect(src).not.toMatch(/activeProjects\.length === 0[\s\S]{0,80}return null/);
  });

  it('the template picker still keeps New template outside the empty branch', () => {
    const src = read('template-picker.tsx');
    const create = src.indexOf('data-testid="template-new-button"');
    const emptyBranch = src.indexOf('filtered.length === 0 ?');
    expect(create).toBeGreaterThan(-1);
    expect(emptyBranch).toBeGreaterThan(-1);
    expect(create).toBeLessThan(emptyBranch);
  });
});
