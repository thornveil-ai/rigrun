// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

function collectMarkdownUnder(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectMarkdownUnder(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

describe('S4 — internal plans, demo scripts, and scratch design bundles do not ship in the tree', () => {
  const removedSegments: string[][] = [
    ['DEPLOY_PLAN.md'],
    ['design', 'Composer.dc.html'],
    ['design', 'Main.dc.html'],
    ['design', 'Rail.dc.html'],
    ['design', 'Workspace.dc.html'],
    ['design', 'agentic-build-interaction.html'],
    ['design', 'canvas.json'],
    ['docs', 'DEMO-ARC.md'],
    ['docs', 'VERSIONS.md'],
    ['docs', 'TEST-BASELINE.md'],
    ['rigrun-desktop', 'docs', 'claude-ai-parity-implementation-plan-2026-06-12.md'],
    ['rigrun-desktop', 'docs', 'claude-ai-parity-implementation-plan-v2-2026-06-12.md'],
    ['rigrun-desktop', 'docs', 'claude-ai-parity-implementation-plan-v3-2026-06-12.md'],
    ['rigrun-desktop', 'docs', 'claude-ai-parity-implementation-plan-v3.1-2026-06-12.md'],
    ['rigrun-desktop', 'docs', 'claude-ai-vs-rigrun-audit-2026-06-12.md'],
    ['rigrun-desktop', 'docs', 'dumb-user-audit-2026-06-15.md'],
    ['rigrun-desktop', 'docs', 'dumb-user-audit-2026-09-15.md'],
    ['rigrun-desktop', 'docs', 'fable-5-plan-review-2026-06-12.md'],
    ['rigrun-desktop', 'docs', 'rigrun-ux-review-2026-06-12.md'],
  ];

  for (const segs of removedSegments) {
    const label = segs.join('/');
    it(`does not ship ${label}`, () => {
      expect(fs.existsSync(path.join(REPO_ROOT, ...segs))).toBe(false);
    });
  }

  it('no top-level Markdown file or file under docs/ references internal demo/hardware/laptop paths', () => {
    const topMd = fs
      .readdirSync(REPO_ROOT, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => path.join(REPO_ROOT, e.name));
    const docsMd = collectMarkdownUnder(path.join(REPO_ROOT, 'docs'));
    const forbidden = [
      'demo.thornveil.ai',
      'RTX 6000',
      'gemma-4-31b-abliterated',
      'Mycelium-Setup',
      'C:\\projects-laptop',
    ];
    const hits: string[] = [];
    for (const file of [...topMd, ...docsMd]) {
      const content = fs.readFileSync(file, 'utf8');
      for (const token of forbidden) {
        if (content.includes(token)) {
          hits.push(`${path.relative(REPO_ROOT, file)}: ${token}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('CAPABILITY-SHEET.md omits the internal Why this team and Ask (pilot / Phase II) sections', () => {
    const capSheet = fs.readFileSync(
      path.join(REPO_ROOT, 'docs', 'compliance', 'CAPABILITY-SHEET.md'),
      'utf8',
    );
    expect(capSheet).not.toMatch(/^##\s+Why this team\b/m);
    expect(capSheet).not.toMatch(/antiterrorism officer|TS\/SCI/i);
    expect(capSheet).not.toMatch(/^##\s+Ask\b/m);
    expect(capSheet).not.toMatch(/\bPhase II\b/i);
  });
});
