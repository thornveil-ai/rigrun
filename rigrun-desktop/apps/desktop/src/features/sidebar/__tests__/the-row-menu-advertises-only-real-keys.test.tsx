// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A shortcut hint in the row menu must name a key that is actually bound.
 *
 * WHY. `use-keyboard-navigation.ts` binds `s` to pin/unpin the focused
 * conversation and Delete/Backspace to the two-press delete. Both work, both
 * are tested, and nothing in the interface said so -- so the row menu now
 * teaches them, the way claude.ai's does.
 *
 * The risk that creates is a NEW one, and it is this codebase's signature
 * defect pointed at the user: a label that promises behaviour nothing
 * implements. `Rename` is one keystroke away from looking like it deserves an
 * `R`, and an `R` hint would render perfectly, read convincingly, and do
 * nothing -- indistinguishable from the working ones until someone presses it.
 *
 * So the hint is checked against the handler that would have to honour it. Not
 * against a list repeated here: this reads `use-keyboard-navigation.ts` and
 * asks whether the key appears in a binding, which is the only version of this
 * check that cannot quietly agree with itself.
 *
 * WHAT IT CANNOT SEE: whether the binding does the RIGHT thing -- that `s`
 * pins rather than archives. p0-270 and the keyboard-navigation tests own that.
 * This is the narrower question of whether the advertised key exists at all.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

const SRC = path.resolve(__dirname, '..');
const menuSource = fs.readFileSync(path.join(SRC, 'conversation-context-menu.tsx'), 'utf8');
const handlerSource = fs.readFileSync(path.join(SRC, 'use-keyboard-navigation.ts'), 'utf8');

/** How a hint spells a key, and what the handler would compare against. */
const KEY_SPELLINGS: Record<string, string[]> = {
  S: ["'s'", "'S'"],
  Del: ["'Delete'", "'Backspace'"],
};

describe('the row menu advertises only keys that are bound', () => {
  const advertised = [...menuSource.matchAll(/shortcut:\s*'([^']+)'/g)].map((m) => m[1]);

  // Positive control. If the scan stops matching -- the field is renamed, the
  // hints move into the translation files -- this must fail here rather than
  // pass over a file it has stopped reading.
  it('finds the hints at all', () => {
    expect(
      advertised.length,
      'no `shortcut:` hint was found in conversation-context-menu.tsx. Either the hints ' +
        'moved, in which case teach this scan the new shape, or they were removed, in ' +
        'which case remove this file with them.',
    ).toBeGreaterThan(0);
  });

  it('every advertised key is bound in use-keyboard-navigation.ts', () => {
    const unbound: string[] = [];
    for (const hint of advertised) {
      const spellings = KEY_SPELLINGS[hint];
      if (!spellings) {
        unbound.push(
          `the menu advertises "${hint}" and this test does not know how the handler would ` +
            'spell it. Add it to KEY_SPELLINGS together with the binding, or drop the hint -- ' +
            'an unrecognised hint is not evidence that the key works.',
        );
        continue;
      }
      const bound = spellings.some((s) => handlerSource.includes(`e.key === ${s}`));
      if (!bound) {
        unbound.push(
          `the row menu advertises "${hint}", and use-keyboard-navigation.ts binds none of ` +
            `${spellings.join(' / ')}. A menu that promises a key nothing implements is a ` +
            'control that renders and does nothing, pointed at the user.',
        );
      }
    }
    expect(unbound, unbound.join('\n')).toEqual([]);
  });

  it('does not advertise a key for an action that has none', () => {
    // Rename, Archive, Export, Share and Use as template have no binding.
    // Named individually rather than by counting, so adding a real binding for
    // one of them is a deliberate edit here and not a silently passing diff.
    const mustStaySilent = ['rename', 'archive', 'export', 'share', 'use-as-template'];
    const offences: string[] = [];
    for (const action of mustStaySilent) {
      // The item block for this action, from its `action:` line to the next
      // item's opening brace.
      const at = menuSource.indexOf(`action: '${action}'`);
      if (at < 0) continue; // the action was removed; nothing to advertise
      const block = menuSource.slice(at, menuSource.indexOf('},', at));
      if (/shortcut:/.test(block)) {
        offences.push(
          `"${action}" advertises a shortcut, and use-keyboard-navigation.ts binds no key for ` +
            'it. If a binding was added, add it to KEY_SPELLINGS and remove this action from ' +
            'mustStaySilent in the same change.',
        );
      }
    }
    expect(offences, offences.join('\n')).toEqual([]);
  });
});
