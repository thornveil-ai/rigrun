#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');

export const REGISTRY_PATH = path.join(
  DESKTOP_ROOT,
  'apps',
  'desktop',
  'src',
  'lib',
  'feature-registry.json',
);
export const OPEN_WORK_PATH = path.join(REPO_ROOT, 'docs', 'OPEN-WORK.md');

export function renderOpenWorkMarkdown(registryData) {
  const rows = registryData.features
    .filter((f) => f.openWork !== null)
    .sort((a, b) => a.openWork.number - b.openWork.number);

  const lines = [
    '# Open Work: Things to Claim',
    '',
    'RigRun ships its proven local-assistant core by default and keeps unfinished or',
    'partially-proven capabilities visible in the tree so contributors can claim,',
    'drive, and finish them. Both this document and the in-app **Preview** /',
    '**Experimental** badges read from one source:',
    '[`rigrun-desktop/apps/desktop/src/lib/feature-registry.json`](../rigrun-desktop/apps/desktop/src/lib/feature-registry.json).',
    '',
    'How to read a row:',
    '- **Tier** matches the badge shown in the app (`Preview` stays visible with its stated limit; `Experimental` can be hidden in **Settings -> Capabilities -> Show experimental features**).',
    '- **Starting file** is the entry point in this repository to read first.',
    '- **State** is what the live review actually observed in the packaged build, not what the code is hoped to do.',
    '- **Done means** is the end-to-end check in the built app required to graduate the feature and remove its badge.',
    '',
    '| # | Feature | Tier | Starting file | State | Done means | Size |',
    '|---|---|---|---|---|---|---|',
  ];

  for (const f of rows) {
    const ow = f.openWork;
    const tierLabel =
      f.tier === 'core' ? 'Core (known limit)' : f.tier === 'preview' ? 'Preview' : 'Experimental';
    const fileLink = `[\`${f.startingFile}\`](../${f.startingFile})`;
    lines.push(
      `| <a id="${ow.anchor}"></a>${ow.number} | **${f.name}** | ${tierLabel} | ${fileLink} | ${ow.state} | ${ow.doneMeans} | ${ow.size} |`,
    );
  }

  lines.push(
    '',
    '_Note: the Flutter mobile app lives in its own separate repository and is not part of this desktop release._',
    '',
    '## How claiming works',
    '',
    '- Pick any row above and open or comment on its matching GitHub issue (`experimental` / `help wanted`).',
    '- Read the **Starting file**, build the desktop app ([docs/FORKING.md](FORKING.md)), and drive the **Done means** check in the packaged build.',
    '- Open a pull request with the fix (if any), a short log or recording of the live check, and the matching update in `rigrun-desktop/apps/desktop/src/lib/feature-registry.json` + regenerated `docs/OPEN-WORK.md` (`node rigrun-desktop/scripts/sync-open-work.mjs`).',
    '- Nothing graduates until someone has driven it in the built app.',
    '',
  );

  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const data = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  const md = renderOpenWorkMarkdown(data);
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(OPEN_WORK_PATH)
      ? fs.readFileSync(OPEN_WORK_PATH, 'utf8').replace(/\r\n/g, '\n')
      : '';
    if (current !== md) {
      console.error('docs/OPEN-WORK.md is out of sync with feature-registry.json. Run: node scripts/sync-open-work.mjs');
      process.exit(1);
    }
    console.log(`sync-open-work: docs/OPEN-WORK.md matches feature-registry.json (${data.features.length} features).`);
    process.exit(0);
  }
  fs.writeFileSync(OPEN_WORK_PATH, md, 'utf8');
  console.log(`Wrote ${OPEN_WORK_PATH}`);
}
