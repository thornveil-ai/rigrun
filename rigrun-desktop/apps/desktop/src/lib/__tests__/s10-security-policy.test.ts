// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..', '..', '..');
const SECURITY_MD = path.join(REPO_ROOT, 'SECURITY.md');

describe('S10: SECURITY.md provides working private reporting routes with no placeholders', () => {
  const text = fs.readFileSync(SECURITY_MD, 'utf8');

  it('names GitHub private vulnerability reporting on thornveil-ai/rigrun and jesse@thornveil.ai', () => {
    expect(text).toContain('https://github.com/thornveil-ai/rigrun/security');
    expect(text).toContain('jesse@thornveil.ai');
    expect(text).not.toMatch(/deliberately no security email/i);
    expect(text).not.toContain('licensing@thornveil.ai');
  });

  it('has no placeholder tokens and lists 0.3.x as the current supported version', () => {
    expect(text).not.toMatch(/OWNER_DECISION|TODO|TBD|<email>|example\.com/i);
    expect(text).toContain('0.3.x (current)');
    expect(text).not.toContain('0.2.x (current)');
  });
});
