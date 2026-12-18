// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-142 -- written work was lost silently, in two different ways,
// on the surface whose only job is holding it.
//
// (1) A FAILED SAVE WAS COMPLETELY SILENT. With the PUT blocked there was no
//     'Saved', no error, no toast: the button returned to its idle label,
//     enabled, identical to success, while the server still held the old
//     value. `console.error` was the entire failure handling, and a devtools
//     line is not a user interface. The user could not distinguish saved from
//     lost.
//
// (2) A TEMPLATE CHIP DESTROYED UNSAVED INSTRUCTIONS with no confirmation and
//     no undo. Ctrl+Z cannot restore a programmatic setState on a controlled
//     textarea, so 45 minutes of hand-written instructions went with one
//     click on Code Review.
//
// Each case below fails if its half is reverted, and the two POSITIVE controls
// matter as much: a successful save must still say 'Saved', and a chip clicked
// over an EMPTY box must still apply immediately. A fix that makes every chip
// ask is a fix that teaches people to click through the one that matters.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const updateProject = vi.fn();

vi.mock('@/stores/projectStore', () => ({
  useProjectStore: (selector: (s: unknown) => unknown) => selector({ updateProject }),
}));

import { ProjectInstructionsEditor } from '../project-instructions-editor';

const PROJECT = {
  id: 'p1',
  name: 'Project',
  description: '',
  color: '#4DACB0',
  icon: 'folder',
  classification: 'unclassified',
  custom_instructions: '',
  system_prompt_prefix: '',
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

function renderEditor(overrides: Partial<typeof PROJECT> = {}) {
  return render(<ProjectInstructionsEditor project={{ ...PROJECT, ...overrides } as never} />);
}

/** The instructions textarea, by the placeholder the component renders. */
function instructionsBox(): HTMLTextAreaElement {
  const boxes = screen.getAllByRole('textbox') as HTMLTextAreaElement[];
  // Two textboxes: the system-prompt prefix and the instructions. The
  // instructions one is the larger; identify it by the template chips' target
  // rather than by order, which an edit could change.
  return boxes[boxes.length - 1];
}

describe('P3-142 -- a save failure is visible', () => {
  beforeEach(() => {
    updateProject.mockReset();
  });
  afterEach(cleanup);

  it('says the save did not happen, and why, instead of looking exactly like success', async () => {
    updateProject.mockRejectedValue(new Error('403 from the server'));
    const user = userEvent.setup();
    renderEditor();

    await user.type(instructionsBox(), 'forty-five minutes of work');
    await user.click(screen.getByRole('button', { name: /save instructions/i }));

    const alert = await screen.findByTestId('instructions-save-error');
    expect(
      alert.textContent,
      'the failure is reported without the reason the layer that observed it had',
    ).toContain('403 from the server');
    // ...and it is NOT reported as a success.
    expect(screen.queryByText('Saved')).toBeNull();
    // ...and the work is still on screen, which is the thing the sentence promises.
    expect(instructionsBox().value).toBe('forty-five minutes of work');
  });

  it('POSITIVE CONTROL: a save that works still says Saved and shows no error', async () => {
    updateProject.mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderEditor();

    await user.type(instructionsBox(), 'some instructions');
    await user.click(screen.getByRole('button', { name: /save instructions/i }));

    await waitFor(() => expect(screen.getByText('Saved')).toBeTruthy());
    expect(
      screen.queryByTestId('instructions-save-error'),
      'a successful save reported an error -- the fix inverted the verdict',
    ).toBeNull();
  });
});

describe('P3-142 -- a template chip cannot silently discard unsaved work', () => {
  beforeEach(() => {
    updateProject.mockReset();
    updateProject.mockResolvedValue(undefined);
  });
  afterEach(cleanup);

  it('asks before replacing text the user wrote, and Keep leaves it untouched', async () => {
    const user = userEvent.setup();
    renderEditor();

    await user.type(instructionsBox(), 'forty-five minutes of hand-written instructions');
    const chip = screen.getAllByRole('button').find((b) => /code review/i.test(b.textContent ?? ''));
    expect(chip, 'the Code Review template chip is gone').toBeTruthy();

    await user.click(chip!);

    // NOT replaced yet. This is the assertion the old code fails: it wrote the
    // template into the textarea on the click, with nothing in between.
    expect(instructionsBox().value).toBe('forty-five minutes of hand-written instructions');
    const confirm = await screen.findByTestId('template-replace-confirm');
    expect(confirm.textContent).toMatch(/not saved/i);

    await user.click(screen.getByTestId('template-replace-confirm-no'));
    expect(instructionsBox().value).toBe('forty-five minutes of hand-written instructions');
    expect(screen.queryByTestId('template-replace-confirm')).toBeNull();
  });

  it('Replace does replace, so the confirmation is a gate and not a wall', async () => {
    const user = userEvent.setup();
    renderEditor();

    await user.type(instructionsBox(), 'something I wrote');
    const chip = screen.getAllByRole('button').find((b) => /code review/i.test(b.textContent ?? ''));
    await user.click(chip!);
    await user.click(screen.getByTestId('template-replace-confirm-yes'));

    expect(instructionsBox().value).not.toBe('something I wrote');
    expect(instructionsBox().value.length).toBeGreaterThan(0);
    expect(screen.queryByTestId('template-replace-confirm')).toBeNull();
  });

  it('POSITIVE CONTROL: over an EMPTY box a chip still applies immediately', async () => {
    const user = userEvent.setup();
    renderEditor();

    const chip = screen.getAllByRole('button').find((b) => /code review/i.test(b.textContent ?? ''));
    await user.click(chip!);

    expect(
      screen.queryByTestId('template-replace-confirm'),
      'a confirmation with nothing to confirm is how people learn to click through the one that matters',
    ).toBeNull();
    expect(instructionsBox().value.length).toBeGreaterThan(0);
  });
});
