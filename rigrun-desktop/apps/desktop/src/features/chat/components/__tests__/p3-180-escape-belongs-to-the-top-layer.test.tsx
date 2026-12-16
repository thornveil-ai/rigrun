// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-180 — TEN COMPONENTS OWNED ESCAPE OUTSIDE THE MODAL LAYER.
 *
 * The layer registry (`use-modal-layer.ts`) exists and works; ten components
 * had simply never been moved onto it, each one a latent instance of the
 * defect that let Enter approve a shell command ([[P0-91]]). The sharpest were
 * the CAPTURE-phase listeners — `keyboard-shortcuts-overlay.tsx` and two in
 * `customize-page.tsx` — because a capture listener beats the modal layer BY
 * DESIGN, so no amount of correctness inside `use-modal-layer` protected
 * against them.
 *
 * TWO ARMS, and the division is the point:
 *
 *   1. BEHAVIOUR. A stacked pair, driven. WAVES.md's own rule: a gate that
 *      greps proves a NAME, only a gate that RUNS proves a behaviour, and a
 *      census would have read the capture-phase overlay as healthy for as long
 *      as its identifier stayed spelled the same way.
 *
 *   2. CENSUS. The behavioural arm can only cover components a test can mount
 *      cheaply, and the row is about a CLASS across ten files. The census
 *      reads source for `document`/`window` keydown listeners that mention
 *      Escape, which is the right instrument for "has anyone added an
 *      eleventh" — and it says what it cannot see.
 *
 * WHAT THE CENSUS CANNOT SEE, stated because this repository keeps filing
 * gates that do not say it:
 *   - a listener whose Escape branch lives in a helper the scan does not
 *     inline (`use-chat-keyboard-shortcuts.ts` is such a file and consults
 *     `isModalOpen()`, which is why it is allowed);
 *   - a React `onKeyDown` on a subtree, which is not a global handler at all
 *     and is not this row's subject;
 *   - whether a component that DOES register a layer registers the right one.
 */

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';

import {
  pushModalLayer,
  popModalLayer,
  __resetModalLayersForTest,
} from '@/hooks/use-modal-layer';
import { KeyboardShortcutsOverlay } from '../keyboard-shortcuts-overlay';

beforeEach(() => {
  __resetModalLayersForTest();
});

afterEach(() => {
  cleanup();
  __resetModalLayersForTest();
});

// ---------------------------------------------------------------------------
// 1. BEHAVIOUR
// ---------------------------------------------------------------------------

describe('P3-180 — a capture-phase Escape owner now defers to the top layer', () => {
  it('does not close while something is stacked above it', () => {
    const onClose = vi.fn();
    render(<KeyboardShortcutsOverlay open onClose={onClose} />);

    // Something opens on top. It does not matter what: the registry is what
    // makes "on top" a fact rather than a phase-ordering accident.
    const above = pushModalLayer();
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(
      onClose,
      'the shortcuts overlay answered Escape while another surface was above it. At HEAD its ' +
        'listener was registered with { capture: true }, which runs before anything the modal ' +
        'layer can see — so the dialog on top stayed open and the one underneath closed.',
    ).not.toHaveBeenCalled();

    popModalLayer(above);
  });

  it('closes once it is the top layer again', () => {
    const onClose = vi.fn();
    render(<KeyboardShortcutsOverlay open onClose={onClose} />);

    const above = pushModalLayer();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    // The inverse arm. Without it, deleting the Escape handling altogether
    // would pass the test above while removing the behaviour entirely.
    popModalLayer(above);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(
      onClose,
      'with nothing above it, the overlay must still close on Escape. P3-180 asked for the key ' +
        'to go to the topmost surface, not for it to stop working.',
    ).toHaveBeenCalledTimes(1);
  });

  it('ignores keys that are not Escape', () => {
    const onClose = vi.fn();
    render(<KeyboardShortcutsOverlay open onClose={onClose} />);
    fireEvent.keyDown(document, { key: 'Enter' });
    fireEvent.keyDown(document, { key: 'a' });
    expect(onClose).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 2. CENSUS
// ---------------------------------------------------------------------------

function srcRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i++) {
    const candidate = path.join(dir, 'apps', 'desktop', 'src');
    if (fs.existsSync(path.join(candidate, 'hooks', 'use-modal-layer.ts'))) return candidate;
    dir = path.dirname(dir);
  }
  throw new Error('could not locate apps/desktop/src from the test file');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Files that bind a GLOBAL keydown listener AND mention Escape.
 *
 * The two conditions together are what makes a file a candidate: a global
 * listener that never looks at Escape is not this row's subject, and a
 * component that mentions Escape without a global listener is handling it on
 * its own subtree, which is correct.
 */
const GLOBAL_KEYDOWN = /\b(?:document|window)\.addEventListener\(\s*['"]keydown['"]/;

/** The registry, by any of the three ways a file can legitimately consult it. */
const CONSULTS_REGISTRY = /useModalEscape|isModalOpen|isTopModalLayer/;

describe('P3-180 — the census', () => {
  it('leaves no component owning Escape without consulting the registry', () => {
    const root = srcRoot();
    const offenders: string[] = [];

    for (const file of walk(root)) {
      const rel = path.relative(root, file).replace(/\\/g, '/');
      // The registry and the trap are the mechanism, not instances of the
      // defect: `use-modal-layer.ts` IS the listener every migrated component
      // now shares, and `use-focus-trap.ts`'s listener is about Tab.
      if (rel === 'hooks/use-modal-layer.ts' || rel === 'hooks/use-focus-trap.ts') continue;

      const src = fs.readFileSync(file, 'utf8');
      if (!GLOBAL_KEYDOWN.test(src)) continue;
      if (!/['"]Escape['"]/.test(src)) continue;
      if (CONSULTS_REGISTRY.test(src)) continue;
      offenders.push(rel);
    }

    // TWO KNOWN RESIDUALS, named rather than silently excused, because the
    // row's doctrine is that a fix lists the doors it did not close:
    //
    //  - `model-selector.tsx` is the same shape as the ten and was under a
    //    PEER LANE's live edit in the wave that closed this row. Editing a
    //    file another agent is mid-change in is the collision this project has
    //    filed repeatedly; it is left for whoever owns that file next.
    //  - `mention-autocomplete.tsx` is a deliberate NON-migration. It is an
    //    inline text completion over the composer, not a modal surface, and
    //    registering it as a layer would make every global shortcut in the app
    //    stand down while a user is mid-word — a much wider behaviour change
    //    than this row asks for, in exchange for an Escape that already works.
    //
    // This list may only SHRINK. A new name here is an eleventh instance.
    const KNOWN = [
      'features/chat/components/model-selector.tsx',
      'features/chat/components/mention-autocomplete.tsx',
    ];

    const unexpected = offenders.filter((f) => !KNOWN.includes(f));
    expect(
      unexpected,
      'a component binds a global keydown listener, acts on Escape, and never asks the modal ' +
        'layer whether it is on top. That is the P0-91 shape: the component decides for the ' +
        'whole page which surface a keystroke belongs to.',
    ).toEqual([]);

    // And the known list is not allowed to rot into an excuse for files that
    // no longer have the defect.
    const stale = KNOWN.filter((f) => !offenders.includes(f));
    expect(
      stale,
      'a file on the known-residual list no longer owns Escape. Remove it from KNOWN rather ' +
        'than leaving a standing exemption for a defect that is gone.',
    ).toEqual([]);
  });

  it('confirms the census can still see an offender', () => {
    // The calibration arm: a scan whose regex stopped matching would report
    // an empty offender list and read exactly like a clean tree.
    const planted = `
      useEffect(() => {
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') onClose();
        });
      }, []);
    `;
    expect(GLOBAL_KEYDOWN.test(planted)).toBe(true);
    expect(/['"]Escape['"]/.test(planted)).toBe(true);
    expect(CONSULTS_REGISTRY.test(planted)).toBe(false);
  });
});
