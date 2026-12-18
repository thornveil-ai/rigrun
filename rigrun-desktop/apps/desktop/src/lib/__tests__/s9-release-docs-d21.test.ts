// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import registryJson from '../feature-registry.json';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..', '..', '..');

const README_PATH = path.join(REPO_ROOT, 'README.md');
const RELEASE_NOTES_PATH = path.join(REPO_ROOT, 'docs', 'RELEASE-NOTES-0.3.0.md');

describe('S9: README.md and docs/RELEASE-NOTES-0.3.0.md match D21 and public release decisions', () => {
  const readme = fs.readFileSync(README_PATH, 'utf8');
  const notes = fs.readFileSync(RELEASE_NOTES_PATH, 'utf8');

  const coreCount = registryJson.features.filter((f) => f.tier === 'core').length;
  const previewCount = registryJson.features.filter((f) => f.tier === 'preview').length;
  const experimentalCount = registryJson.features.filter((f) => f.tier === 'experimental').length;

  it.each([
    ['README.md', readme],
    ['docs/RELEASE-NOTES-0.3.0.md', notes],
  ])('%s matches D21 counts (24 Core, 6 Preview, Experimental tagged)', (_name, text) => {
    expect(coreCount).toBe(24);
    expect(previewCount).toBe(6);
    expect(text).toMatch(new RegExp(`\\b${coreCount}\\s+Core\\b`, 'i'));
    expect(text).toMatch(new RegExp(`\\b${previewCount}\\s+Preview\\b`, 'i'));
    expect(text).toMatch(new RegExp(`\\b${experimentalCount}\\b[\\s\\S]{0,30}Experimental|Experimental`, 'i'));
  });

  it.each([
    ['README.md', readme],
    ['docs/RELEASE-NOTES-0.3.0.md', notes],
  ])('%s makes no IL5, NIST, DoD, or "certified" claim and never calls AGPL non-commercial', (_name, text) => {
    expect(text).not.toMatch(/\bIL5\b/i);
    expect(text).not.toMatch(/\bNIST\b/i);
    expect(text).not.toMatch(/\bDoD\b/i);
    expect(text).not.toMatch(/\bcertified\b/i);
    expect(text).not.toMatch(/\bnon-commercial\b/i);
  });

  it.each([
    ['README.md', readme],
    ['docs/RELEASE-NOTES-0.3.0.md', notes],
  ])('%s names thornveil-ai/rigrun, jesse@thornveil.ai, unsigned SmartScreen warning, and one-PC disclosure (U5)', (_name, text) => {
    expect(text).toContain('github.com/thornveil-ai/rigrun');
    expect(text).toContain('jesse@thornveil.ai');
    expect(text).toMatch(/unsigned/i);
    expect(text).toMatch(/SmartScreen/i);
    expect(text).toMatch(/run so far on one PC/i);
    expect(text).not.toMatch(/two PCs|second machine|Windows 11 x64 Sandbox/i);
    expect(text).toMatch(/tell us what happens on yours/i);
  });

  it('README.md shows the reviewer screenshot instead of a placeholder', () => {
    expect(readme).not.toContain('Screenshot placeholder');
    expect(readme).toContain('](docs/images/rigrun-chat.png)');
  });

  it('docs/RELEASE-NOTES-0.3.0.md reflects the v0.3.0 public beta instead of stale PR #46 notes', () => {
    expect(notes).not.toContain('fix/dumb-user-audit-sweep');
    expect(notes).not.toContain('550 Vitest');
    expect(notes).toContain('RigRun-0.3.0-win-x64.exe');
    expect(notes).toContain('SHA256SUMS');
  });
});
