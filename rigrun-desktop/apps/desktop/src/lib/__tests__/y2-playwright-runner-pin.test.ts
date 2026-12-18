// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..', '..', '..');
const WORKFLOWS_DIR = path.join(REPO_ROOT, '.github', 'workflows');

describe('Y2: Playwright and nightly workflows pin a supported Ubuntu runner', () => {
  it('pins all four Playwright jobs in e2e.yml to ubuntu-24.04', () => {
    const text = fs.readFileSync(path.join(WORKFLOWS_DIR, 'e2e.yml'), 'utf8');
    const runsOn = [...text.matchAll(/^\s+runs-on:\s*(\S+)/gm)].map((m) => m[1]);
    expect(runsOn).toEqual(['ubuntu-24.04', 'ubuntu-24.04', 'ubuntu-24.04', 'ubuntu-24.04']);
  });

  it('pins fresh-clone-nightly.yml to ubuntu-24.04', () => {
    const text = fs.readFileSync(path.join(WORKFLOWS_DIR, 'fresh-clone-nightly.yml'), 'utf8');
    const runsOn = [...text.matchAll(/^\s+runs-on:\s*(\S+)/gm)].map((m) => m[1]);
    expect(runsOn).toEqual(['ubuntu-24.04']);
  });

  it('keeps Playwright browser installs off floating ubuntu-latest across all workflows', () => {
    const files = fs.readdirSync(WORKFLOWS_DIR).filter((f) => /\.ya?ml$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8');
      if (text.includes('playwright install')) {
        expect(text, `${file} installs Playwright browsers on floating ubuntu-latest`).not.toMatch(
          /^\s+runs-on:\s*ubuntu-latest\b/m,
        );
      }
    }
  });
});
