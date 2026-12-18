#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PRIVATE-HOST GATE — no maintainer's own network in a public repository.
//
// ---------------------------------------------------------------------------
// WHY (FINISH.md P0-151)
// ---------------------------------------------------------------------------
// One private Tailscale address appeared in 21 files. Two of them were
// functional — tools/qa/qa-review.mjs fired HTTP requests at it by default, and
// go-server/openapi.yaml carried it as a published `example:` that
// packages/shared/src/generated/api-types.ts inherited. The other nineteen were
// test fixtures, where it was inert.
//
// Inert is not the same as harmless. Taken together the tree published a map of
// one person's private tailnet: four live CGNAT addresses, their Tailscale IPv6
// counterparts, the tailnet's own DNS suffix, and the hostnames of a
// workstation, a phone, an MDM host and the rig — plus, in qa-review.mjs, which
// model was being served on which port of it.
//
// Each of those was individually defensible and the aggregate was not, which is
// exactly the shape a one-file review never catches. So the rule is enforced
// over the whole tracked tree at once.
//
// ---------------------------------------------------------------------------
// THE CONVENTION THIS ENFORCES, AND WHY IT IS NOT "USE A DOCUMENTATION ADDRESS"
// ---------------------------------------------------------------------------
// The obvious convention is RFC 5737 (192.0.2.0/24, 198.51.100.0/24,
// 203.0.113.0/24) and RFC 3849 (2001:db8::/32): reserved, never routable, so a
// fixture that escapes into a live probe reaches nothing. That IS the rule for
// a generic remote example, and this repository already used it that way --
// the SSRF blocklist in go-server/internal/tools/web.go, the audit-record
// client IP in internal/auth/audit_events_test.go, and the two backend-URL
// placeholders in the desktop UI.
//
// It is the WRONG rule for a fixture that stands in for a TAILNET PEER, and
// applying it there is a defect this gate exists partly to remember.
//
//   packages/network/src/sse-client.ts:136-140 permits plain http for exactly
//   three host classes: localhost, the Tailscale CGNAT range 100.64.0.0/10,
//   and RFC1918. Substituting 192.0.2.64 into the test named "still permits
//   https, localhost, Tailscale and private-network hosts" made the client
//   reject it -- correctly -- so the test asserted the opposite of its name.
//
//   internal/server/auth_exposure_guard_test.go says in its own comment that
//   "a tailnet address is the realistic version of this". It stayed green with
//   a documentation address only because that guard happens to classify by
//   loopback rather than by range: a fixture that no longer means what it says,
//   one refactor away from meaning nothing.
//
// FINISH.md P3-234 is the same class -- e2e/helpers/seed.ts minted conversation
// ids the product's own validator rejected, and export looked silently dead for
// an entire wave. The rule that came out of it, and the rule here:
//
//   A FIXTURE MUST BE MINTED IN THE CLASS IT IS STANDING IN FOR, in a form the
//   product accepts. Ask what the address is standing in for before replacing
//   it:
//
//     a Tailscale peer          -> 100.64.0.1 .. 100.64.0.254  (see below)
//     a LAN / private host      -> RFC1918: 192.168.x.x, 10.x.x.x
//     a generic remote example  -> RFC 5737: 192.0.2.x
//     a string only ever compared, never parsed -> anything unambiguous
//
// THE SYNTHETIC TAILNET BLOCK IS 100.64.0.0/24, and 100.64.0.x IS PERMITTED.
// That is deliberate and it is the part most likely to be "tidied up" by
// someone who reads only the rule name. The whole CGNAT range cannot be banned:
// the legitimate replacements live inside it, and a gate that forbade them
// would push the next person back to a documentation address and re-break the
// SSE test. So the range is banned EXCEPT its first /24 -- the first 254
// addresses, which no tailnet realistically hands out and which read as
// synthetic at a glance -- and the failure message steers there by name.
//
// IPv6 follows Tailscale's own scheme so the fixtures stay faithful: the
// fd7a:115c:a1e0::/48 ULA prefix plus the last four bytes of the v4 in hex, so
// 100.64.0.1 is fd7a:115c:a1e0::6440:1. Same shape of rule: the prefix is
// banned except that synthetic block.
//
// Hostnames name a ROLE (rig-01, workstation, mdm-host, handset), not a serial
// number.
//
// Owner-specific identifiers (the four machine addresses, hardware serial,
// private LAN prefix, bare tailnet ID, personal email, and private-build
// tokens) are NEVER stored in plaintext in this script: each rule matches the
// general syntactic shape and compares the SHA-256 digest of the normalised
// match against a stored hash set, so this gate never publishes the values it
// exists to keep private.
// ---------------------------------------------------------------------------
// WHAT IT LOOKS AT, AND WHY THAT IS `git ls-files`
// ---------------------------------------------------------------------------
// A scan that walks the filesystem reports on build products, node_modules and
// a developer's scratch files — none of which are published — and misses the
// point, which is what a reader of the REPOSITORY can see. `git ls-files` is
// the authoritative answer to "what ships", and the only one. A P0 sat on the
// critical path for five waves claiming 51 MB of binaries would go public; they
// were gitignored the whole time and nobody asked git.
//
// Three exit codes:
//   0  checked, clean
//   1  checked, a private identifier is in the tree
//   2  COULD NOT CHECK — git refused, or the scan enumerated nothing
//
// Usage: node .github/scripts/check-private-hosts.mjs [--report] [--selftest]

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPORT = process.argv.includes('--report');
const SELFTEST = process.argv.includes('--selftest');

const hashCache = new Map();
function sha256(value) {
  let digest = hashCache.get(value);
  if (digest === undefined) {
    digest = createHash('sha256').update(value).digest('hex');
    hashCache.set(value, digest);
  }
  return digest;
}

// ---------------------------------------------------------------------------
// SHA-256 digest sets for owner-specific values (plus one synthetic selftest
// sentinel digest per set so `--selftest` exercises the real hash path without
// ever placing a real owner literal in the repository).
// ---------------------------------------------------------------------------
const KNOWN_PRIVATE_HOST_HASHES = new Set([
  // Four owner tailnet IPv4 addresses (dotted form; slug form normalised to dots)
  '11b6af858b349a113f054365b1be29d6b83cae2e9918ee77ea8bb50f16af7f74',
  '5ca2133f484b1931eed2fbc0db0c6163bd8cd7d517b9d2cd943dec5cf3abf381',
  '751136324d0b6b35987b07aed09c99aecb351fbf58ae36b52a905a120efc8353',
  '8e1217c51641bdeebb37b28e2b2c4ee8ee463f83032b0f2c571775eff759ec1a',
  // Synthetic selftest sentinel
  '8160b689c8825f3b2bd3c94e601febb64f427e0fdc98d4043b6c1883d7b07ff3',
]);

const MACHINE_SERIAL_HASHES = new Set([
  '347b22e1ad145059ac1fa0f731c614fb5e6dc9a4f53af121dc01fb1c28af61e7',
  // Synthetic selftest sentinel
  'bca347dff4d1614dced80c18d0638b6146dc1aa84cf768ea6068428918f0d0c4',
]);

const PERSONAL_WORKBENCH_PORT_HASHES = new Set([
  '19f97769ca894113c3650cd77530cad18a5b081a79adec195b0db2eb4ce06c42',
  // Synthetic selftest sentinel
  'bb6d93c33c54e8b93251d240d01d8e0b8d17abbada9710b8ca1f3bf6995fb318',
]);

const PERSONAL_WORKBENCH_UI_HASHES = new Set([
  '532fbcd5cdef7bcec8b89a3523852c3242ca35c30ae5d46d748a6233604d9cc0',
  // Synthetic selftest sentinel
  'ad94d441b6ace090cdc52e29b3908eb8ebfa1db111f764532681fadfa64f48d2',
]);

const PERSONAL_WORKBENCH_REPO_HASHES = new Set([
  '5f6182b265f417285f4e803246fd2da09d82073d2094fd27e5499cbbc109c34f',
  // Synthetic selftest sentinel
  'b71e52ed32599128dea76cde328c2e4f648ee656a3d4b739a41fefdfaca6f07d',
]);

const OWNER_LAN_SUBNET_HASHES = new Set([
  'f0c1709c27df64d11db064e6e16990cc8af7cbadf84e99845cbf8669c7419c19',
  // Synthetic selftest sentinel
  'd002149ec86497ca05538d0a2d59edea050754330672762ba09280ef7f8895a8',
]);

const OWNER_TAILNET_ID_HASHES = new Set([
  '1d82edda02843b50a3c5c4e4c133df5fc325b81475b5ead4d30ddf97efd21fa7',
  // Synthetic selftest sentinel
  '1e19c6b62ab4ecee278dc92e478f0319819c6abc009772d0e29a946d22666be3',
]);

const OWNER_EMAIL_HASHES = new Set([
  'c598a8d242f141c495222c9421fb00264bb9671891102927f0ee433bbe1957b4',
  // Synthetic selftest sentinel
  '416a8e80ff62988faaa069c451dc62de37094fd468f7226084ed596fd1095f0c',
]);

// ---------------------------------------------------------------------------
// RULES. Each carries the reason, because a gate whose message is only "banned
// pattern found" teaches the next person to work around it.
// ---------------------------------------------------------------------------
// The synthetic block a fixture is allowed to use, stated once so the rules and
// the failure messages cannot drift apart. See the convention note above for
// why this is a carve-out inside the CGNAT range rather than a documentation
// address: the product classifies hosts BY RANGE, so a tailnet fixture has to
// be a tailnet address.
const SYNTHETIC_V4 = /^100\.64\.0\.\d{1,3}$/;
const SYNTHETIC_V4_SLUG = /^100-64-0-\d{1,3}$/;
const SYNTHETIC_V6_PREFIX = /^fd7a:115c:a1e0::6440:[0-9a-f]{1,4}$/i;

const RULES = [
  {
    id: 'known-private-host',
    // General CGNAT shape (dotted quad or slugified with dashes); matched
    // candidates are normalised to dotted form and compared by SHA-256 with no
    // allowlist path, so widening the synthetic block can never re-admit them.
    quick: /100[.-]/,
    re: /(?:(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?!\d|\.\d)|(?<!\d)100-(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])-\d{1,3}-\d{1,3}(?!\d))/g,
    match: (hit) => KNOWN_PRIVATE_HOST_HASHES.has(sha256(hit.replace(/-/g, '.'))),
    what: "one of the four addresses the owner's own machines carried",
    why:
      'These are not a class, they are four specific machines on one person\'s\n' +
      '      tailnet, and they are banned by digest with no exemption path. Use the\n' +
      '      synthetic block: 100.64.0.1 (rig), .2 (this machine), .3 (handset),\n' +
      '      .4 (mdm-host).',
  },
  {
    id: 'cgnat-ipv4',
    // 100.64.0.0/10 — second octet 64..127. Matched as a whole dotted quad so
    // "100.64" inside a version string or a percentage cannot trip it.
    quick: /100\./,
    re: /(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?!\d|\.\d)/g,
    what: 'a Tailscale / CGNAT IPv4 address outside the synthetic fixture block',
    why:
      'Every address in that range is a real machine on somebody\'s real tailnet.\n' +
      '      A fixture standing in for a tailnet peer still needs to BE a tailnet\n' +
      '      address -- the product classifies by range (sse-client.ts:136-140) -- so\n' +
      '      use the synthetic block 100.64.0.1 .. 100.64.0.254 rather than a\n' +
      '      documentation address, which the client would reject.',
    // 100.64.0.x is the designated synthetic block; 100.64.0.0 is also the base
    // of the CIDR literal itself, which appears in the SSRF blocklist and in
    // comments that name the range.
    allow: (hit) => SYNTHETIC_V4.test(hit),
  },
  {
    id: 'cgnat-ipv4-slug',
    // The same address with its dots turned into dashes. Not hypothetical:
    // rigrun-desktop's discovery ledger builds `data-testid` attributes by
    // slugifying the endpoint, so the address was ALSO in eight test ids in one
    // file, in a spelling the dotted-quad rule above cannot see.
    //
    // The lookarounds reject a neighbouring DIGIT, not a neighbouring dash. A
    // dash is what a slug is MADE of: the real id is
    // "unknown-http-100-64-0-1-8087", so a (?<![\d-]) lookbehind could never
    // match one. Caught by falsification, not by reading -- the first version of
    // this rule passed its own mutation test because it could not fire at all.
    quick: /100-/,
    re: /(?<!\d)100-(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])-\d{1,3}-\d{1,3}(?!\d)/g,
    what: 'a Tailscale / CGNAT IPv4 address written with dashes (a slugified host)',
    why:
      'Usually a DOM id, a filename or a test fixture built by slugifying an\n' +
      '      endpoint. Same address, same disclosure. Slugify the synthetic block\n' +
      '      instead: 100-64-0-1.',
    allow: (hit) => SYNTHETIC_V4_SLUG.test(hit),
  },
  {
    id: 'tailscale-ula',
    // The prefix alone is public knowledge and may be named in prose; an ADDRESS
    // under it identifies one node. So match the prefix, then allow a bare
    // mention and the synthetic block, and fail on anything else.
    quick: /fd7a:115c:a1e0/i,
    re: /fd7a:115c:a1e0(?:::[0-9a-f:]+)?/gi,
    what: "an address under Tailscale's IPv6 ULA prefix (fd7a:115c:a1e0::/48)",
    why:
      'Tailscale assigns every node an address under this prefix, so any literal\n' +
      '      under it identifies one real machine. Naming the prefix in prose is fine.\n' +
      '      Fixtures use fd7a:115c:a1e0::6440:N, which is Tailscale\'s own scheme\n' +
      '      (the last four bytes of the v4 in hex) over the synthetic v4 block.',
    allow: (hit) => !hit.includes('::') || SYNTHETIC_V6_PREFIX.test(hit),
  },
  {
    id: 'tailnet-name',
    // Tailscale hands out tailnets as tailXXXXXX.ts.net. The random suffix is
    // the identifier; `tailnet-example.ts.net` is not.
    quick: /\.ts\.net/i,
    re: /\btail[0-9a-f]{6,}\.ts\.net\b/gi,
    what: 'a real tailnet DNS suffix (tailXXXXXX.ts.net)',
    why:
      "That suffix names one account's private network and is enough to probe it.\n" +
      '      Fixtures use tailnet-example.ts.net.',
  },
  {
    id: 'machine-serial',
    // A hardware serial-number hostname (`sn<digits>`), checked by SHA-256.
    quick: /\bsn\d{8,14}\b/i,
    re: /\bsn\d{8,14}\b/gi,
    match: (hit) => MACHINE_SERIAL_HASHES.has(sha256(hit.toLowerCase())),
    what: "a specific machine's serial-number hostname",
    why:
      'Fixtures name a ROLE (rig-01, workstation, mdm-host, handset), not a\n' +
      '      serial. A role reads better in a test AND identifies nobody.',
  },
  // Private maintainer-local build identifiers, LAN subnet, bare tailnet ID,
  // and personal email address — matched by general shape and SHA-256 digest.
  {
    id: 'personal-workbench-port',
    re: /(?<!\d)[1-9]\d{3,4}(?!\d)/g,
    match: (hit) => PERSONAL_WORKBENCH_PORT_HASHES.has(sha256(hit)),
    what: 'a reserved private maintainer-local listener port',
    why:
      'This port belongs to a private maintainer-local tool and must not appear\n' +
      '      in the public RigRun release.',
  },
  {
    id: 'personal-workbench-ui',
    quick: /\bdebugger\b/i,
    re: /\b[a-z]+\s+debugger\b/gi,
    match: (hit) =>
      PERSONAL_WORKBENCH_UI_HASHES.has(sha256(hit.toLowerCase().replace(/\s+/g, ' '))),
    what: 'a private maintainer-local workbench UI name',
    why:
      'Private maintainer-local tooling names must not ship in the public\n' +
      '      RigRun tree.',
  },
  {
    id: 'personal-workbench-repo',
    // Whole hyphen/underscore-joined token, so a reference embedded in a longer
    // compound (a prefixed skill folder, a path segment) is still seen. The
    // match step hashes every contiguous run of 1 to 3 segments.
    re: /\b[a-z]{2,16}(?:[-_][a-z]{2,16})+\b/gi,
    match: (hit) => {
      const segs = hit.toLowerCase().split(/[-_]/);
      for (let i = 0; i < segs.length; i++) {
        for (let n = 1; n <= 3 && i + n <= segs.length; n++) {
          if (PERSONAL_WORKBENCH_REPO_HASHES.has(sha256(segs.slice(i, i + n).join('-')))) {
            return true;
          }
        }
      }
      return false;
    },
    what: 'a private maintainer-local tooling reference',
    why:
      'Private maintainer-local tooling references must not ship in the public\n' +
      '      RigRun release.',
  },
  {
    id: 'owner-lan-subnet',
    quick: /192\.168\./,
    re: /(?<![\d.])192\.168\.\d{1,3}\./g,
    match: (hit) => OWNER_LAN_SUBNET_HASHES.has(sha256(hit)),
    what: "the maintainer's private LAN subnet prefix",
    why:
      'A private home/lab LAN subnet prefix must not appear in the public\n' +
      '      repository. Use RFC 5737 documentation addresses (192.0.2.x) or generic\n' +
      '      RFC 1918 examples (192.168.1.x / 10.0.0.x) in fixtures.',
  },
  {
    id: 'owner-tailnet-id',
    quick: /\btail[0-9a-f]{6,}\b/i,
    re: /\btail[0-9a-f]{6,}\b/gi,
    match: (hit) => OWNER_TAILNET_ID_HASHES.has(sha256(hit.toLowerCase())),
    what: "the maintainer's private tailnet identifier",
    why:
      'Even without the .ts.net suffix, a real tailnet identifier names one\n' +
      '      private network. Use tailnet-example in fixtures.',
  },
  {
    id: 'owner-personal-email',
    quick: /@gmail\.com/i,
    re: /\b[A-Za-z0-9._%+-]+@gmail\.com\b/gi,
    match: (hit) => OWNER_EMAIL_HASHES.has(sha256(hit.toLowerCase())),
    what: "the maintainer's personal email address",
    why:
      'Personal email addresses must not appear in the public repository tree.\n' +
      '      Use jesse@thornveil.ai or licensing@thornveil.ai for public project\n' +
      '      contact.',
  },
];

// ---------------------------------------------------------------------------
// Files exempt from the scan, each with the reason. Deliberately tiny: an
// allowlist is where a gate goes to die.
// ---------------------------------------------------------------------------
const EXEMPT = new Map([
  [
    '.github/scripts/check-private-hosts.mjs',
    'this file — holds rule documentation and --selftest fixtures',
  ],
  [
    '.github/scripts/check-private-material.mjs',
    'peer check script — holds adversarial --selftest fixtures for the patterns it bans',
  ],
]);

/** Compute 1-based line number and trimmed line text for an offset in `text`. */
function lineAt(text, index) {
  let lineNum = 1;
  let lineStart = 0;
  for (let pos = text.indexOf('\n'); pos !== -1 && pos < index; pos = text.indexOf('\n', pos + 1)) {
    lineNum++;
    lineStart = pos + 1;
  }
  let lineEnd = text.indexOf('\n', lineStart);
  if (lineEnd === -1) lineEnd = text.length;
  return {
    line: lineNum,
    text: text.slice(lineStart, lineEnd).replace(/\r$/, '').trim().slice(0, 160),
  };
}

/**
 * Scan a git working tree (tracked + untracked-not-ignored) with all RULES.
 * Returns { failures, blocked, scanned, binary, deleted, untrackedCount }.
 */
function scanRepo(root, exempt = EXEMPT) {
  const failures = [];
  const blocked = [];

  // FINISH.md P0-2502 — THE `git add` WAS THE SCAN, AND THAT IS ONE STEP TOO LATE.
  //
  // 66A lifted 307 lines of first-party adjudication out of the gitignored audit
  // corpus into a tracked ADR. The owner's real Tailscale address travelled with
  // it, quoted twice, and this gate — which bans it with no exemption path —
  // could not see it until the run AFTER the file was tracked, because
  // `git ls-files` is the whole of what it enumerated. The general form the row
  // states: material leaving private space has been subject to NO content gate,
  // so it must pass every one of them ON THE WAY rather than after arrival.
  //
  // So the enumeration is now two lists, not one:
  //
  //   git ls-files                              what ships today
  //   git ls-files --others --exclude-standard  what is one `git add -A` from
  //                                             shipping: present in the working
  //                                             tree and NOT gitignored
  //
  // The second list is deliberately a FAILURE and not a notice. A notice would be
  // honest about what it saw and would still let the material be committed, which
  // is the exact window this row is about. A file the author wants outside the
  // gate has a place to be — the scratchpad, or `.gitignore` — and choosing one
  // is the decision the gate is asking for.
  //
  // It does NOT walk the filesystem: gitignored paths (the audit corpus, node_
  // modules, build output, FINISH.md) stay invisible, which is what keeps the
  // gate about publication rather than about a developer's disk. `--exclude-
  // standard` is what draws that line, and it is the same line git itself draws.
  let files;
  let untrackedCount = 0;
  try {
    const tracked = execFileSync('git', ['ls-files'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
      .split(/\r?\n/)
      .filter(Boolean);
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
      .split(/\r?\n/)
      .filter(Boolean);
    untrackedCount = untracked.length;
    files = [...tracked, ...untracked];
  } catch (err) {
    console.error(
      '[check:private-hosts] COULD NOT CHECK: `git ls-files` failed.\n' +
        `  ${err.message}\n` +
        '  A scan that enumerated nothing has not found the tree clean.'
    );
    process.exit(2);
  }

  if (files.length === 0) {
    console.error(
      '[check:private-hosts] COULD NOT CHECK: `git ls-files` returned zero files.\n' +
        '  Either this is not a checkout of the repository, or the index is empty.\n' +
        '  Reporting "nothing found" here would mean "looked nowhere", so: exit 2.'
    );
    process.exit(2);
  }

  // A file that cannot be read is not a clean file. Binary blobs are skipped by
  // content sniff, not by extension guess, and the count is reported.
  let scanned = 0;
  let binary = 0;
  let deleted = 0;

  for (const rel of files) {
    if (exempt.has(rel)) continue;

    let buf;
    try {
      buf = readFileSync(join(root, rel));
    } catch (err) {
      // ENOENT means the file is in the index but not in the working tree — a
      // deletion that has not been committed yet. There is nothing to scan, and
      // once the deletion lands it leaves the index too, so this is genuinely
      // "no content", not "could not read content". Every OTHER error (EACCES,
      // EISDIR, I/O) is a file this gate failed to inspect, and that is exit 2.
      if (err.code === 'ENOENT') {
        deleted++;
        continue;
      }
      blocked.push(`${rel}: ${err.message}`);
      continue;
    }
    // NUL in the first 8 KB is git's own binary heuristic.
    if (buf.subarray(0, 8192).includes(0)) {
      binary++;
      continue;
    }
    scanned++;

    const text = buf.toString('utf8');

    // Run each rule directly against `text` with its optional cheap `quick`
    // pre-filter, computing line numbers only when a match actually trips.
    // Note on slug matching (`100[.-]` not `100\.`): the slug rule matches
    // `100-64-99-1`, so a pre-filter narrower than the rule would make it
    // vacuous.
    for (const rule of RULES) {
      if (rule.quick && !rule.quick.test(text)) continue;
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(text)) !== null) {
        if (rule.allow && rule.allow(m[0])) {
          if (m[0].length === 0) rule.re.lastIndex++;
          continue;
        }
        if (rule.match && !rule.match(m[0])) {
          if (m[0].length === 0) rule.re.lastIndex++;
          continue;
        }
        const loc = lineAt(text, m.index);
        failures.push({
          rule: rule.id,
          file: rel,
          line: loc.line,
          hit: m[0],
          what: rule.what,
          why: rule.why,
          text: loc.text,
        });
        if (m[0].length === 0) rule.re.lastIndex++;
      }
    }
  }

  return { failures, blocked, scanned, binary, deleted, untrackedCount };
}

function runSelftest() {
  const root = mkdtempSync(join(tmpdir(), 'rigrun-private-hosts-selftest-'));
  try {
    // Build synthetic planted positives at runtime from parts so this script
    // never embeds real owner values and never leaves literal sentinels around.
    const synthKnownHost = ['100', '127', '255', '254'].join('.');
    const synthKnownSlug = ['100', '127', '255', '254'].join('-');
    const synthCgnat = ['100', '65', '1', '2'].join('.');
    const synthCgnatSlug = ['100', '65', '1', '2'].join('-');
    const synthUla = ['fd7a:115c:a1e0', '1234:5678'].join('::');
    const synthTailnet = ['tail', 'deadbeef', '.ts.net'].join('');
    const synthSerial = ['sn', '0000000000'].join('');
    const synthPort = String(59800 + 76);
    const synthUi = ['fixture', 'debugger'].join(' ');
    const synthRepo = ['selftest', 'workbench'].join('-');
    const synthLan = ['192', '168', '254', '2'].join('.');
    const synthTailId = ['tail', 'deadbeef'].join('');
    const synthEmail = ['rigrun', '-', 'selftest', '@', 'gmail.com'].join('');

    writeFileSync(
      join(root, 'planted.txt'),
      [
        `known-dotted: http://${synthKnownHost}:8080`,
        `known-slug: unknown-http-${synthKnownSlug}-8080`,
        `cgnat: http://${synthCgnat}:8080`,
        `cgnat-slug: unknown-http-${synthCgnatSlug}-8080`,
        `ula: [${synthUla}]`,
        `dns: node.${synthTailnet}`,
        `serial: ${synthSerial}`,
        `port: http://127.0.0.1:${synthPort}/hud`,
        `ui: ${synthUi}`,
        `repo: ${synthRepo}`,
        `lan: http://${synthLan}:8000`,
        `bare-tailnet: ${synthTailId}`,
        `email: ${synthEmail}`,
      ].join('\n') + '\n',
      'utf8',
    );
    mkdirSync(join(root, 'clean'), { recursive: true });
    writeFileSync(
      join(root, 'clean', 'ok.txt'),
      [
        'synthetic-v4: 100.64.0.1',
        'synthetic-slug: unknown-http-100-64-0-1-8087',
        'synthetic-v6: fd7a:115c:a1e0::6440:1',
        'example-tailnet: host.tailnet-example.ts.net',
        'generic-lan: 192.168.1.10',
        'public-email: jesse@thornveil.ai',
        'other-gmail: example-user@gmail.com',
      ].join('\n') + '\n',
      'utf8',
    );

    // Evasion controls: a reference inside a longer hyphenated or underscored
    // token, and an address that ends a sentence.
    writeFileSync(
      join(root, 'evasion.txt'),
      [
        `prefixed: my-${synthRepo}-x`,
        `underscored: use_${synthRepo.replace('-', '_')}_tool`,
        `sentence: it ran on ${synthKnownHost}.`,
      ].join('\n') + '\n',
      'utf8',
    );

    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', 'planted.txt', 'evasion.txt', 'clean/ok.txt'], {
      cwd: root,
      stdio: 'ignore',
    });

    const { failures, blocked } = scanRepo(root, new Map());
    if (blocked.length) {
      console.error(`[check:private-hosts] SELFTEST COULD NOT CHECK: ${blocked.join('; ')}`);
      process.exit(2);
    }
    const cleanHits = failures.filter((f) => f.file === 'clean/ok.txt');
    if (cleanHits.length) {
      console.error(
        `[check:private-hosts] SELFTEST FAILED: false positive(s) on clean control:\n` +
          cleanHits.map((h) => `  ${h.rule} at ${h.file}:${h.line} (${h.hit})`).join('\n'),
      );
      process.exit(2);
    }

    const evasionLines = new Set(
      failures.filter((f) => f.file === 'evasion.txt').map((f) => `${f.line}:${f.rule}`),
    );
    const evasionWant = [
      '1:personal-workbench-repo',
      '2:personal-workbench-repo',
      '3:known-private-host',
    ];
    const evasionMissing = evasionWant.filter((w) => !evasionLines.has(w));
    if (evasionMissing.length) {
      console.error(
        `[check:private-hosts] SELFTEST FAILED: evasion control(s) not caught: ${evasionMissing.join(', ')}`,
      );
      process.exit(2);
    }

    const expectedRules = RULES.map((r) => r.id);
    const missing = expectedRules.filter((id) => !failures.some((f) => f.rule === id));
    const knownCount = failures.filter((f) => f.rule === 'known-private-host').length;
    if (missing.length || knownCount < 2) {
      console.error(
        `[check:private-hosts] SELFTEST FAILED: missing rule(s): ${missing.join(', ') || '(none)'}; ` +
          `known-private-host hits=${knownCount} (want >=2 for dotted+slug).`,
      );
      process.exit(2);
    }

    console.log(
      `[check:private-hosts] SELFTEST OK — all ${expectedRules.length}/${expectedRules.length} ` +
        `rule(s) fired on synthetic fixtures (${failures.length} hits), 0 false positives on clean control.`,
    );
    process.exit(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (SELFTEST) {
  runSelftest();
}

const { failures, blocked, scanned, binary, deleted, untrackedCount } = scanRepo(repoRoot);

if (blocked.length) {
  console.error(
    `\n[check:private-hosts] COULD NOT CHECK — ${blocked.length} tracked file(s) unreadable:\n` +
      blocked.map((b) => `    ${b}`).join('\n') +
      '\n  Unread is not clean.\n'
  );
  process.exit(2);
}

if (scanned === 0) {
  console.error(
    '[check:private-hosts] COULD NOT CHECK: every tracked file was skipped as binary.\n' +
      '  That cannot be right, and a zero-file scan proves nothing. Exit 2.'
  );
  process.exit(2);
}

if (failures.length) {
  console.error(`\n[check:private-hosts] FAILED — ${failures.length} private identifier(s)\n`);
  const byRule = new Map();
  for (const f of failures) {
    if (!byRule.has(f.rule)) byRule.set(f.rule, []);
    byRule.get(f.rule).push(f);
  }
  for (const [id, hits] of byRule) {
    console.error(`  ${id} — ${hits[0].what}`);
    console.error(`      ${hits[0].why}\n`);
    for (const h of hits) {
      console.error(`      ${h.file}:${h.line}  ${h.hit}`);
      console.error(`          ${h.text}`);
    }
    console.error('');
  }
  console.error(
    '  This repository is going public. A maintainer\'s own address, tailnet or\n' +
      '  machine name in a fixture is still a published address, tailnet or machine\n' +
      '  name — see FINISH.md P0-151.\n\n' +
      '  Convention: RFC 5737 (192.0.2.x / 198.51.100.x / 203.0.113.x) for IPv4,\n' +
      '  RFC 3849 (2001:db8::/32) for IPv6, role names for hosts.\n\n' +
      '  If the file above is UNTRACKED, this is P0-2502 catching it on the way in\n' +
      '  rather than after arrival: material lifted out of the gitignored audit\n' +
      '  corpus has passed no content gate. Fix the content, or put the file where\n' +
      '  it belongs (the scratchpad, or .gitignore) — do not commit it first.\n'
  );
  process.exit(1);
}

// The denominator names BOTH lists. P0-2502 added the untracked-but-not-ignored
// half, and a summary that still said "tracked" would be claiming a smaller
// scope than it measured -- which is the same defect in the other direction as
// claiming a larger one.
console.log(
  `[check:private-hosts] OK — ${scanned} text file(s) scanned ` +
    `(${untrackedCount} of them untracked-and-not-ignored, i.e. one \`git add -A\` ` +
    `from publication; ${binary} binary, ${deleted} deleted-in-worktree, ` +
    `${EXEMPT.size} exempt skipped), ` +
    `${RULES.length} rules, no private host, tailnet or machine identifier found.`
);

if (REPORT) {
  console.log('\n  Rules:');
  for (const r of RULES) console.log(`    ${r.id.padEnd(24)} ${r.what}`);
}
