// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');
const GATE_SCRIPT = path.join(REPO_ROOT, '.github', 'scripts', 'check-private-hosts.mjs');

describe('S6 (Gate G15) — check-private-hosts blocks private network, workbench, and email indicators via SHA-256', () => {
  it('fails (exit 1) on every hashed indicator planted in a temp git repository', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rigrun-s6-gate-'));
    try {
      const scriptsDir = path.join(tmp, '.github', 'scripts');
      fs.mkdirSync(scriptsDir, { recursive: true });
      fs.copyFileSync(GATE_SCRIPT, path.join(scriptsDir, 'check-private-hosts.mjs'));

      // Synthetic selftest sentinels whose SHA-256 digests are registered in
      // check-private-hosts.mjs alongside the real owner digests. Built from
      // parts so this tracked test file itself never triggers the live scan
      // and never carries any owner literal.
      const knownHost = ['100', '127', '255', '254'].join('.');
      const knownSlug = ['100', '127', '255', '254'].join('-');
      const serial = ['sn', '0000000000'].join('');
      const port = String(59800 + 76);
      const workbench = ['Fixture', 'Debugger'].join(' ');
      const repoName = ['selftest', 'workbench'].join('-');
      const lanHost = ['192', '168', '254', '2'].join('.');
      const tailnetId = ['tail', 'deadbeef'].join('');
      const personalMail = ['rigrun', '-', 'selftest', '@', 'gmail.com'].join('');

      fs.writeFileSync(
        path.join(tmp, 'leak.txt'),
        [
          `peer: http://${knownHost}:8080`,
          `slug: unknown-http-${knownSlug}-8080`,
          `host: ${serial}`,
          `http://127.0.0.1:${port}/hud`,
          `title: ${workbench}`,
          `skill: ${repoName}`,
          `rig: http://${lanHost}:8000`,
          `dns: host.${tailnetId}.ts.net`,
          `bare: ${tailnetId}`,
          `contact: ${personalMail}`,
        ].join('\n') + '\n',
        'utf8',
      );

      execFileSync('git', ['init', '-q'], { cwd: tmp });
      execFileSync('git', ['add', '.github/scripts/check-private-hosts.mjs', 'leak.txt'], {
        cwd: tmp,
      });

      const res = spawnSync(process.execPath, ['.github/scripts/check-private-hosts.mjs'], {
        cwd: tmp,
        encoding: 'utf8',
      });
      const combined = `${res.stdout}\n${res.stderr}`;
      expect(res.status, combined).toBe(1);
      expect(combined).toContain('known-private-host');
      expect(combined).toContain('machine-serial');
      expect(combined).toContain('personal-workbench-port');
      expect(combined).toContain('personal-workbench-ui');
      expect(combined).toContain('personal-workbench-repo');
      expect(combined).toContain('owner-lan-subnet');
      expect(combined).toContain('owner-tailnet-id');
      expect(combined).toContain('owner-personal-email');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('still fires on an indicator inside a longer hyphenated token, and on an address that ends a sentence', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rigrun-s6-gate-'));
    try {
      const scriptsDir = path.join(tmp, '.github', 'scripts');
      fs.mkdirSync(scriptsDir, { recursive: true });
      fs.copyFileSync(GATE_SCRIPT, path.join(scriptsDir, 'check-private-hosts.mjs'));
      const knownHost = ['100', '127', '255', '254'].join('.');
      const repoName = ['selftest', 'workbench'].join('-');
      fs.writeFileSync(
        path.join(tmp, 'evasion.txt'),
        [
          `skill: my-${repoName}-x`,
          `skill: use_${repoName.replace('-', '_')}_tool`,
          `It ran on ${knownHost}.`,
        ].join('\n') + '\n',
        'utf8',
      );
      execFileSync('git', ['init', '-q'], { cwd: tmp });
      execFileSync('git', ['add', '.github/scripts/check-private-hosts.mjs', 'evasion.txt'], {
        cwd: tmp,
      });
      const res = spawnSync(process.execPath, ['.github/scripts/check-private-hosts.mjs'], {
        cwd: tmp,
        encoding: 'utf8',
      });
      const combined = `${res.stdout}\n${res.stderr}`;
      expect(res.status, combined).toBe(1);
      expect(combined).toContain('personal-workbench-repo');
      expect(combined).toContain('known-private-host');
      expect(combined).toContain('evasion.txt:1');
      expect(combined).toContain('evasion.txt:2');
      expect(combined).toContain('evasion.txt:3');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('passes its built-in --selftest (exit 0)', () => {
    const res = spawnSync(process.execPath, [GATE_SCRIPT, '--selftest'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
  });

  it('passes (exit 0) against the live repository tree', () => {
    const res = spawnSync(process.execPath, [GATE_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
  });
});
