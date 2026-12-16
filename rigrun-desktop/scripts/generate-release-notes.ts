// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Release Notes Generator
//
// Reads git log between two tags (or between a tag and HEAD) and groups
// commits by conventional commit type into a Markdown-formatted changelog.
//
// Usage:
//   npx tsx scripts/generate-release-notes.ts [from-tag] [to-ref]
//
// If no arguments are provided, uses the two most recent tags.
// If one argument is provided, uses that tag to HEAD.
//
// Examples:
//   npx tsx scripts/generate-release-notes.ts                 # between two latest tags
//   npx tsx scripts/generate-release-notes.ts v0.1.0          # v0.1.0 → HEAD
//   npx tsx scripts/generate-release-notes.ts v0.1.0 v0.2.0   # v0.1.0 → v0.2.0
// ---------------------------------------------------------------------------

import { execSync } from 'child_process';

// ---------------------------------------------------------------------------
// Conventional commit type → section mapping
// ---------------------------------------------------------------------------

interface CommitGroup {
  title: string;
  emoji: string;
  commits: string[];
}

const TYPE_MAP: Record<string, { title: string; emoji: string }> = {
  feat: { title: 'Features', emoji: '###' },
  fix: { title: 'Bug Fixes', emoji: '###' },
  perf: { title: 'Performance', emoji: '###' },
  docs: { title: 'Documentation', emoji: '###' },
  refactor: { title: 'Code Improvements', emoji: '###' },
  test: { title: 'Testing', emoji: '###' },
  chore: { title: 'Maintenance', emoji: '###' },
  ci: { title: 'Maintenance', emoji: '###' },
  style: { title: 'Code Improvements', emoji: '###' },
  build: { title: 'Maintenance', emoji: '###' },
};

// Ordered for output
const SECTION_ORDER = [
  'Features',
  'Bug Fixes',
  'Performance',
  'Code Improvements',
  'Documentation',
  'Testing',
  'Maintenance',
];

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

function exec(cmd: string): string {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch {
    return '';
  }
}

function getTags(): string[] {
  const output = exec('git tag --sort=-version:refname');
  if (!output) return [];
  return output.split('\n').filter(Boolean);
}

function getCommitsBetween(from: string, to: string): string[] {
  // Use %H|%s format: hash|subject
  const range = from ? `${from}..${to}` : to;
  const output = exec(`git log ${range} --pretty=format:"%H|%s" --no-merges`);
  if (!output) return [];
  return output.split('\n').filter(Boolean);
}

function getTagDate(tag: string): string {
  // Try annotated tag date first, fall back to commit date
  const date = exec(`git log -1 --format=%ci ${tag}`);
  if (!date) return new Date().toISOString().slice(0, 10);
  return date.slice(0, 10);
}

function getCurrentDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function getRepoUrl(): string {
  const remote = exec('git remote get-url origin');
  if (!remote) return '';
  // Convert SSH to HTTPS
  return remote
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/\.git$/, '');
}

// ---------------------------------------------------------------------------
// Commit parsing
// ---------------------------------------------------------------------------

interface ParsedCommit {
  hash: string;
  type: string;
  scope: string | null;
  subject: string;
  breaking: boolean;
}

function parseCommit(raw: string): ParsedCommit | null {
  // Remove surrounding quotes if present
  const cleaned = raw.replace(/^"|"$/g, '');
  const pipeIdx = cleaned.indexOf('|');
  if (pipeIdx === -1) return null;

  const hash = cleaned.slice(0, pipeIdx);
  const subject = cleaned.slice(pipeIdx + 1);

  // Match conventional commit format: type(scope)!: description
  const match = subject.match(/^(\w+)(?:\(([^)]*)\))?(!)?\s*:\s*(.+)/);
  if (!match) {
    // Non-conventional commit — put in "Other"
    return {
      hash: hash.slice(0, 8),
      type: '_other',
      scope: null,
      subject: subject,
      breaking: false,
    };
  }

  return {
    hash: hash.slice(0, 8),
    type: match[1].toLowerCase(),
    scope: match[2] || null,
    subject: match[4],
    breaking: match[3] === '!',
  };
}

// ---------------------------------------------------------------------------
// Markdown generation
// ---------------------------------------------------------------------------

function generateMarkdown(
  version: string,
  date: string,
  groups: Map<string, CommitGroup>,
  breakingChanges: ParsedCommit[],
  repoUrl: string,
): string {
  const lines: string[] = [];

  lines.push(`# ${version} (${date})`);
  lines.push('');

  // Breaking changes section (always first if present)
  if (breakingChanges.length > 0) {
    lines.push('### BREAKING CHANGES');
    lines.push('');
    for (const commit of breakingChanges) {
      const scopePrefix = commit.scope ? `**${commit.scope}:** ` : '';
      const hashLink = repoUrl
        ? `([${commit.hash}](${repoUrl}/commit/${commit.hash}))`
        : `(${commit.hash})`;
      lines.push(`- ${scopePrefix}${commit.subject} ${hashLink}`);
    }
    lines.push('');
  }

  // Grouped sections
  for (const sectionTitle of SECTION_ORDER) {
    const group = groups.get(sectionTitle);
    if (!group || group.commits.length === 0) continue;

    lines.push(`### ${sectionTitle}`);
    lines.push('');
    for (const line of group.commits) {
      lines.push(line);
    }
    lines.push('');
  }

  // Other commits (non-conventional)
  const other = groups.get('Other');
  if (other && other.commits.length > 0) {
    lines.push('### Other');
    lines.push('');
    for (const line of other.commits) {
      lines.push(line);
    }
    lines.push('');
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): void {
  const args = process.argv.slice(2);

  let fromRef: string;
  let toRef: string;
  let version: string;
  let date: string;

  const tags = getTags();

  if (args.length >= 2) {
    // Explicit from and to
    fromRef = args[0];
    toRef = args[1];
    version = toRef;
    date = getTagDate(toRef);
  } else if (args.length === 1) {
    // From tag to HEAD
    fromRef = args[0];
    toRef = 'HEAD';
    version = 'Unreleased';
    date = getCurrentDate();
  } else if (tags.length >= 2) {
    // Between the two most recent tags
    toRef = tags[0];
    fromRef = tags[1];
    version = toRef;
    date = getTagDate(toRef);
  } else if (tags.length === 1) {
    // From first tag to HEAD
    fromRef = tags[0];
    toRef = 'HEAD';
    version = 'Unreleased';
    date = getCurrentDate();
  } else {
    // No tags at all — show all commits
    console.error('No git tags found. Showing all commits on current branch.');
    fromRef = '';
    toRef = 'HEAD';
    version = 'Unreleased';
    date = getCurrentDate();
  }

  const repoUrl = getRepoUrl();
  const rawCommits = getCommitsBetween(fromRef, toRef);

  if (rawCommits.length === 0) {
    console.log(`# ${version} (${date})\n\nNo commits found between ${fromRef || '(start)'} and ${toRef}.\n`);
    return;
  }

  // Parse all commits
  const parsed = rawCommits.map(parseCommit).filter(Boolean) as ParsedCommit[];

  // Group commits
  const groups = new Map<string, CommitGroup>();
  const breakingChanges: ParsedCommit[] = [];

  for (const commit of parsed) {
    if (commit.breaking) {
      breakingChanges.push(commit);
    }

    const mapping = TYPE_MAP[commit.type];
    const sectionTitle = mapping ? mapping.title : 'Other';

    if (!groups.has(sectionTitle)) {
      groups.set(sectionTitle, { title: sectionTitle, emoji: '###', commits: [] });
    }

    const group = groups.get(sectionTitle)!;
    const scopePrefix = commit.scope ? `**${commit.scope}:** ` : '';
    const hashLink = repoUrl
      ? `([${commit.hash}](${repoUrl}/commit/${commit.hash}))`
      : `(${commit.hash})`;

    group.commits.push(`- ${scopePrefix}${commit.subject} ${hashLink}`);
  }

  // Generate and output markdown
  const markdown = generateMarkdown(version, date, groups, breakingChanges, repoUrl);
  process.stdout.write(markdown);
}

main();
