// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-1160 — a control that offered narrowing and silently widened
// ---------------------------------------------------------------------------
//
// APIKeyManager offered five scopes — chat:read, chat:write, models:read,
// files:read, files:write — and the server could grant none of them. No route
// gate consults any (RequireScope / RequireScopeOrAdmin consult admin, apikeys,
// files, tools) and no login mints any (handleLogin sets Perms to
// ["read","write"]). `claims.Perms` is ONE wire field with three disjoint
// vocabularies written into it.
//
// Both halves were wrong and they were wrong in opposite directions:
//
//   * a non-administrator who ticked ANY box got 403;
//   * ticking NONE sent `scopes: []`, which authorizeRequestedScopes reads as
//     "inherit the caller's own scopes" — so the key came back carrying `read`
//     and `write`, BROADER than anything the checkboxes named, and nothing on
//     screen said so.
//
// The second is the dangerous one, and it is the one this file is mostly about.
//
// The first test READS THE GO DECLARATION rather than restating it. A list in a
// test is a third copy of the vocabulary and would rot the same way the second
// one did; go-server/internal/auth/scopes.go is the source, and
// .github/scripts/check-contract-enums.mjs gates the same link in CI. This test
// exists so the link also fails in the suite a renderer author actually runs.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';

const apiFetch = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { APIKeyManager } from '../APIKeyManager';

// apps/desktop/src/components/auth/__tests__ -> repo root
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', '..');
const SCOPES_GO = path.join(REPO_ROOT, 'go-server', 'internal', 'auth', 'scopes.go');

/** The members of `var GrantableScopes = map[string]bool{ ... }`. */
function grantableScopesFromGo(): string[] {
  if (!fs.existsSync(SCOPES_GO)) {
    // Could not check is not the same as clean. If the Go source has moved,
    // this test must say so rather than quietly stop testing anything.
    throw new Error(
      `the scope vocabulary's source is not at ${SCOPES_GO}. This test cannot ` +
        'check the link it exists to check; teach it the new path rather than deleting it.',
    );
  }
  const text = fs.readFileSync(SCOPES_GO, 'utf8');
  const open = text.indexOf('var GrantableScopes = map[string]bool{');
  if (open < 0) {
    throw new Error('cannot find `var GrantableScopes = map[string]bool{` in scopes.go');
  }
  const close = text.indexOf('\n}', open);
  const body = text.slice(open, close);
  const members = [...body.matchAll(/"([^"]+)"\s*:/g)].map((m) => m[1]);
  if (members.length === 0) {
    throw new Error('GrantableScopes parsed to zero members; the extractor is blind');
  }
  return members;
}

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockResolvedValue([]);
});
afterEach(() => cleanup());

async function openCreateModal() {
  render(<APIKeyManager embedded />);
  await waitFor(() => expect(screen.getByText('Create New Key')).toBeTruthy());
  fireEvent.click(screen.getByText('Create New Key'));
  await waitFor(() => expect(screen.getByText('Create New API Key')).toBeTruthy());
}

/** The scope checkboxes, by the label text beside each input. */
function scopeCheckboxes(): HTMLInputElement[] {
  const legend = screen.getByText('Scopes');
  const fieldset = legend.closest('fieldset');
  if (!fieldset) throw new Error('no fieldset around the Scopes legend');
  const boxes = [...fieldset.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
  if (boxes.length === 0) throw new Error('the Scopes fieldset rendered no checkboxes');
  return boxes;
}

describe('P0-1160: the panel offers only scopes the server can grant', () => {
  it('names no scope that auth.GrantableScopes does not contain', async () => {
    const grantable = grantableScopesFromGo();
    await openCreateModal();

    // Read the values the component will actually SEND, not its labels.
    const fieldset = screen.getByText('Scopes').closest('fieldset')!;
    const labels = [...fieldset.querySelectorAll('label')];
    expect(labels.length).toBeGreaterThan(0);

    // The component does not put the wire value in the DOM, so the check is
    // made on what it sends: tick every box and read the request body.
    for (const box of scopeCheckboxes()) fireEvent.click(box);

    fireEvent.change(screen.getByPlaceholderText('e.g., CI/CD Pipeline'), {
      target: { value: 'Scope vocabulary probe' },
    });
    apiFetch.mockResolvedValueOnce({ key: 'rr_live_x', key_info: {} });
    fireEvent.click(screen.getByText('Create Key'));

    await waitFor(() => {
      const post = apiFetch.mock.calls.find(
        (c) => (c[1] as { method?: string } | undefined)?.method === 'POST',
      );
      expect(post, 'the panel never POSTed a create request').toBeTruthy();
    });
    const post = apiFetch.mock.calls.find(
      (c) => (c[1] as { method?: string } | undefined)?.method === 'POST',
    )!;
    const body = JSON.parse((post[1] as { body: string }).body) as { scopes: string[] };

    expect(body.scopes.length).toBeGreaterThan(0);
    const bogus = body.scopes.filter((s) => !grantable.includes(s));
    expect(
      bogus,
      `the panel offers ${JSON.stringify(bogus)}, which auth.GrantableScopes ` +
        `(${JSON.stringify(grantable)}) does not contain. Every one of these is ` +
        'refused by the server, and an administrator who is NOT refused gets a key ' +
        'that reads as narrowed and opens nothing.',
    ).toEqual([]);
  });

  it('says what an empty selection will actually mint, and stops saying it once a box is ticked', async () => {
    await openCreateModal();

    // THE HALF THAT WAS SILENT. Sending `scopes: []` does not mint an unscoped
    // key: the server inherits the caller's own scopes, which are broader than
    // any single box above. Before this row nothing on screen said so.
    const notice = screen.getByTestId('apikey-inherits-notice');
    expect(notice.textContent ?? '').toMatch(/inherit/i);

    // The positive control: it is not a permanent banner that would pass this
    // test while telling the user nothing about their actual selection.
    fireEvent.click(scopeCheckboxes()[0]);
    await waitFor(() => expect(screen.queryByTestId('apikey-inherits-notice')).toBeNull());

    // And it comes back when the selection is emptied again.
    fireEvent.click(scopeCheckboxes()[0]);
    await waitFor(() => expect(screen.getByTestId('apikey-inherits-notice')).toBeTruthy());
  });
});
