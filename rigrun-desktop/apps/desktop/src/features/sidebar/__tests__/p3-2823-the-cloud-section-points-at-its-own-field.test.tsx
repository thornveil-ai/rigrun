// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-2823, clause (c): "the Cloud section sends the user to 'Routing
 * settings' for a key field that lives in the tab they are already in."
 *
 * MEASURED, and the row is right: `settings-models-tab.tsx` renders
 * `CloudAPIKeySection` — an `OpenRouter API Key` input — at its own section 6,
 * and about eight hundred lines below it the Cloud Models empty state read
 * *"Add your API key in Routing settings"*. One screen holding both the field
 * and an instruction to go and find it somewhere else.
 *
 * It is the owner's own principle in miniature ("RigRun does the setup itself
 * — never send the user elsewhere"), and the doctrine WAVES.md wave 60 records:
 * gate the PAIRING — an imperative with a control beside it — not the word. The
 * sentence is now the control.
 *
 * WHAT THIS FILE DOES NOT CLOSE, and the row is explicit that it needs a RUN
 * rather than a read: clauses (a) and (b) — the sidebar reading *"Local model
 * engine not running"* while the product answers from that engine, and the
 * "RECOMMENDED FOR YOUR GPU" card naming a model the list below tags
 * `oversized` on the same card. Both are live-app observations. This lane
 * launched no app, so they are exit 2 here, not a pass.
 */

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

function modelsTabSource(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i++) {
    const candidate = path.join(dir, 'settings-models-tab.tsx');
    if (fs.existsSync(candidate)) return fs.readFileSync(candidate, 'utf8');
    dir = path.dirname(dir);
  }
  throw new Error('could not locate settings-models-tab.tsx from the test file');
}

/**
 * The file with comments removed — see the note in the first test.
 *
 * BLOCK comments have to go as BLOCKS, not line by line. The first version of
 * this helper dropped lines beginning `//`, `*` or `{/*` and kept everything
 * between, so the prose inside a JSX comment survived — and the fix's own
 * explanation, which quotes the sentence it replaced, read exactly like the
 * defect still being present. A line filter cannot see a block.
 */
function code(): string {
  return modelsTabSource()
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');
}

describe('P3-2823 (c) — the Cloud section points at its own field', () => {
  it('does not send the reader to another tab for a field this tab renders', () => {
    // COMMENTS STRIPPED. The fix's own comment quotes the old sentence to say
    // what it used to be, which is the standing trap WAVES.md records: a check
    // that greps for the old string finds the documentation of the fix and
    // reports the fix as absent.
    expect(
      code(),
      'the Cloud empty state still names another tab for the OpenRouter key, while ' +
        'CloudAPIKeySection renders that very field in this one.',
    ).not.toContain('Add your API key in Routing settings');
  });

  it('renders the key field it now points at', () => {
    // The premise. Without this, the sentence could have been reworded to point
    // at a section that does not exist — a tidier defect, not a smaller one.
    const src = modelsTabSource();
    expect(src).toContain('CloudAPIKeySection');
    expect(src).toContain('OpenRouter API Key');
    expect(src.match(/id="openrouter-api-key"/g) ?? []).toHaveLength(1);
  });

  it('pairs the imperative with a control rather than leaving it a sentence', () => {
    const src = code();
    const at = src.indexOf('Add your API key above');
    expect(at, 'the replacement sentence is gone too, so nothing points anywhere').toBeGreaterThan(-1);

    // The element carrying the sentence must be something a person can press,
    // and it must aim at the field's id.
    const around = src.slice(Math.max(0, at - 700), at);
    expect(around).toContain('<button');
    expect(around).toContain("getElementById('openrouter-api-key')");
    expect(around).toContain('.focus()');
  });
});
