// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-156 — a spec that can produce a non-GET must not be runnable
 * under a config that can reach a real backend.
 *
 * ==========================================================================
 * WHAT WENT WRONG
 * ==========================================================================
 * `playwright.config.ts` ran `next dev` with RIGRUN_SERVER_URL unset;
 * next.config.mjs rewrites that to `http://localhost:8787`; and
 * `e2e/helpers/seed.ts` shapes GETs while deliberately passing every other
 * method through ("A seeded POST would fabricate a success"). So a Download
 * click in the default suite posted `/conversations/{id}/export/record` into
 * whatever RigRun server was running on the developer's machine — a
 * hash-chained audit log which, by design, cannot be edited or cleaned up.
 *
 * 37.5D found this while writing that test, recorded it in the header of
 * apps/desktop/e2e/feature-export-share.spec.ts, and left the test out rather
 * than ship something it could not run safely. The same rewrite also serves
 * reachability.spec.ts, which clicks every control it can find — deletes,
 * saves, "New conversation" — against the same real backend.
 *
 * ==========================================================================
 * WHY THIS GATE CHECKS CONFIGS AND NOT SPECS
 * ==========================================================================
 * The rule as stated names two halves — "a spec that can produce a non-GET"
 * and "a config that can reach a real backend" — and only one of them is
 * decidable. Whether a spec can provoke a non-GET depends on what the product
 * does when a button is clicked; no static check can answer it, and a
 * conservative approximation ("does this file contain the word POST") is both
 * wrong and easy to route around.
 *
 * Worse, a rule about specs is enforced against THE NEW FILE, which is the
 * artefact whose author has not read the warning. The hazard here is not that
 * somebody defied a comment; it is that the default config LOOKS like the
 * obvious home for a new e2e spec, so the hazard renews itself with every file
 * added. A gate that only catches people who already knew catches nobody.
 *
 * So the other half is made false instead. A config's backend destination is a
 * property of the config, written in the config, and enumerable from disk:
 *
 *   RULE 1  Every `next dev` webServer in every playwright config must set
 *           RIGRUN_SERVER_URL, and it must resolve to a port tools/qa/ports.json
 *           declares as `write-guard` or `backend-stub`. Unset is the historical
 *           defect, and unset is what next.config.mjs turns into :8787.
 *   RULE 2  The destination must come from tools/qa/ports.json, not from a
 *           number typed into the config. Four copies of one port number is the
 *           P4-8 defect; a hardcoded 8787 here would be this one.
 *   RULE 3  Any OTHER webServer command must be a declared harness program.
 *           Default-deny: a new kind of server — a proxy, a mock, a tunnel —
 *           fails until somebody says what it is, rather than being waved
 *           through because it is not `next dev`.
 *
 * ==========================================================================
 * WHY ADDING A FILE CANNOT BYPASS IT
 * ==========================================================================
 * Because no new file changes the answer.
 *
 *   - A new SPEC in apps/desktop/e2e is collected by a config that is already
 *     pinned to the guard, so its writes are refused by a process the spec
 *     cannot see, cannot register a route ahead of, and did not have to know
 *     about. Safety is inherited, not opted into. (Playwright routes registered
 *     inside a test take precedence over ones registered outside it, which is
 *     exactly why the enforcement is NOT a Playwright fixture — a fixture could
 *     be overridden by the very file it was protecting the world from.)
 *   - A new CONFIG is enumerated here by pattern, not by a hand-maintained
 *     list, and fails RULE 1 until it is pinned. The thing people reach for
 *     when a gate is wrong is a way to turn it off, so the list it reads is
 *     the filesystem.
 *   - DELETING the env line from an existing config fails RULE 1 too, which is
 *     what keeps the fix from decaying back into the defect.
 *
 * ==========================================================================
 * WHAT THIS GATE CANNOT SEE — stated, not left to be discovered
 * ==========================================================================
 * It reads files. It cannot see a server that was ALREADY RUNNING when
 * Playwright started, and `reuseExistingServer` accepts any listener on the
 * port: a `next dev` left over from `npm run dev` proxies to :8787 no matter
 * what this file says. That case is caught at run time by guardsWrites() in
 * tools/qa/ports.mjs, called from tools/qa/warm-dev.mjs — it asks the running
 * dev server, through its own rewrites, whether the guard's header comes back,
 * and kills the run when it does not.
 *
 * It also does not, and must not, rely on an environment variable being set by
 * whoever launches the suite. RIGRUN_BACKEND_PORT is fatal when it disagrees
 * with `-port`, and RIGRUN_SERVER_URL marks onboarding complete, so neither is
 * a free safety knob — and a harness that forgot to export one would be
 * unguarded and silent. The pins checked here are written IN the configs, and
 * the configs pass them to the servers they start themselves.
 *
 * Finally: it says nothing about specs a config collects. That is
 * scripts/spec-gate.mjs CHECK 1, and the two are complementary — one asks
 * which runner owns a file, this one asks what that runner is allowed to reach.
 *
 * Usage:
 *   node scripts/e2e-write-gate.mjs            # 0 clean, 1 a config is unsafe, 2 cannot check
 *   node scripts/e2e-write-gate.mjs --report   # print every webServer and its destination
 */

import { printCoverageNote } from './lib/coverage-note.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

/** Kinds of backend a harness dev server is allowed to be pointed at. */
export const SAFE_KINDS = new Set(['write-guard', 'backend-stub']);

/**
 * Commands a webServer may run other than `next dev`.
 *
 * A denylist would pass anything nobody thought of, which is the shape of
 * defect this whole item is about. Each entry says why it cannot reach a real
 * backend.
 */
export const DECLARED_HARNESS_COMMANDS = [
  {
    match: /tools\/qa\/serve-static\.mjs/,
    why: 'serves a finished static export from disk; it has no rewrites and no upstream',
  },
  {
    match: /tools\/qa\/stub-backend\.mjs/,
    why: 'IS the fixture backend (P0-61); it answers requests rather than forwarding them',
  },
  {
    match: /tools\/qa\/write-guard\.mjs/,
    why: 'IS the guard (P0-156); it forwards GET/HEAD and refuses every other method',
  },
];

/**
 * Remove `//` and block comments from a source fragment.
 *
 * Crude on purpose and only ever applied to an expression this gate is about to
 * pattern-match. It exists because getText() carries trivia, and every check
 * here that reads text rather than the tree can be satisfied by a comment —
 * which is how the first version of RULE 1 passed a pin that had been commented
 * out.
 */
export function stripComments(text) {
  return (
    text
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      // NOT a bare `//`. Every value this is applied to is, or contains, a URL,
      // and `http://127.0.0.1:8797` would lose its host and its port to a naive
      // line-comment rule — turning a correctly pinned config into a finding,
      // which is the way a gate gets switched off. A `//` that opens a comment
      // is never preceded by the `:` of a scheme.
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
  );
}

/** Thrown when the gate cannot READ its subject. Never a finding — exit 2. */
export class CannotCheck extends Error {
  constructor(message) {
    super(message);
    this.name = 'CannotCheck';
  }
}

/**
 * Audit every playwright config under `root`.
 *
 * Parameterised so tools/qa/__tests__/e2e-write-gate.test.ts can point it at a
 * fixture tree instead of spawning this file as a program — a gate whose own
 * test needs a child process ends up in the system lane, and a safety check
 * nobody runs is worth nothing.
 *
 * @param {string} root
 * @returns {{ configs: string[], rows: object[], findings: string[] }}
 */
export function audit(root = REPO_ROOT) {
  let PORTS;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'tools/qa/ports.json'), 'utf8'));
    PORTS = Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('$')));
  } catch (err) {
    throw new CannotCheck('tools/qa/ports.json could not be read: ' + String(err));
  }

  if (!Object.values(PORTS).some((e) => e.kind === 'write-guard')) {
    throw new CannotCheck(
      'tools/qa/ports.json declares no "write-guard" port, so RULE 1 could never pass. Either ' +
        'the guard was removed without removing this gate, or ports.json is the wrong file.',
    );
  }
  if (!fs.existsSync(path.join(root, 'tools/qa/write-guard.mjs'))) {
    throw new CannotCheck(
      'tools/qa/write-guard.mjs is missing; the pins checked below would point at nothing.',
    );
  }

  /**
   * Every `playwright.config.ts` / `playwright.<name>.config.ts` at the root.
   *
   * Enumerated, never listed. A new config nobody remembered to add to a
   * hand-written array would be exactly the unguarded one.
   */
  const configs = fs
    .readdirSync(root)
    .filter((f) => /^playwright(\.[\w-]+)?\.config\.ts$/.test(f))
    .sort();

  if (configs.length === 0) {
    throw new CannotCheck(
      'no playwright config found under ' + root + '. A gate that enumerated nothing has not ' +
        'found the suite clean.',
    );
  }

  const parsed = new Map();
  function parse(file) {
    if (!parsed.has(file)) {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      parsed.set(file, {
        text,
        sf: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
      });
    }
    return parsed.get(file);
  }

  /**
   * `const NAME = <expr>` in one module, as source text, plus where each
   * imported name came from. Both are what the resolver below walks.
   */
  const FACTS = new Map();
  function factsFor(file) {
    if (FACTS.has(file)) return FACTS.get(file);
    const { sf } = parse(file);
    const consts = new Map();
    const imports = new Map();
    (function visit(node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        consts.set(node.name.text, node.initializer.getText(sf));
      }
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        const clause = node.importClause;
        if (clause?.name) imports.set(clause.name.text, spec);
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) imports.set(el.name.text, spec);
        }
      }
      ts.forEachChild(node, visit);
    })(sf);
    const facts = { consts, imports };
    FACTS.set(file, facts);
    return facts;
  }

  /** A relative import specifier resolved to a file this gate can read, or null. */
  function resolveModule(fromFile, spec) {
    if (!spec.startsWith('.')) return null;
    const base = path.join(path.dirname(path.join(root, fromFile)), spec);
    for (const cand of [base, base + '.ts', base + '.mjs', base + '.js', base + '.json']) {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return path.relative(root, cand).split(path.sep).join('/');
      }
    }
    return null;
  }

  /**
   * Expand an expression's source text by substituting identifiers with their
   * declarations, following relative imports.
   *
   * Deliberately textual. A full type-checker pass would be heavier and would
   * still land on the same question — "which declared port does this end up
   * naming" — and the shapes involved are a template literal and a property
   * access. `depth` bounds a circular import rather than trusting there is none.
   */
  function expand(file, text, depth = 6, seen = new Set()) {
    if (depth <= 0) return text;
    const { consts, imports } = factsFor(file);
    let out = text;
    for (const ident of new Set(text.match(/\b[A-Za-z_$][\w$]*\b/g) || [])) {
      const key = file + '#' + ident;
      if (seen.has(key)) continue;
      const sub = (owner, body) => {
        seen.add(key);
        out = out.replace(
          new RegExp('\\b' + ident + '\\b', 'g'),
          '(' + expand(owner, body, depth - 1, seen) + ')',
        );
      };
      if (consts.has(ident)) {
        sub(file, consts.get(ident));
      } else if (imports.has(ident)) {
        const target = resolveModule(file, imports.get(ident));
        if (!target || target.endsWith('.json')) continue;
        const theirs = factsFor(target);
        if (!theirs.consts.has(ident)) continue;
        sub(target, theirs.consts.get(ident));
      }
    }
    return out;
  }

  /**
   * Object-literal properties, by name, as { text, node }.
   *
   * The NODE is kept, and that is not tidiness. The first version of this gate
   * asked `/RIGRUN_SERVER_URL/.test(envObjectSourceText)` — and TypeScript's
   * getText() includes leading trivia, so a pin COMMENTED OUT
   *
   *     // FALSIFY RIGRUN_SERVER_URL: WRITE_GUARD_URL,
   *
   * still matched, and the gate reported the suite clean while that config's
   * `next dev` was pointed straight back at :8787. Found by falsifying the fix
   * the way every fix here is falsified; it would otherwise have passed review
   * as a green gate. Properties are read from the AST now, so a commented pin
   * is what it looks like: absent.
   */
  function props(sf, obj) {
    const out = new Map();
    for (const p of obj.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null;
      if (name) out.set(name, { text: p.initializer.getText(sf), node: p.initializer, sf });
    }
    return out;
  }

  const findings = [];
  const rows = [];

  /**
   * @param {string} file       the config the entry appears in
   * @param {string} ownerFile  the module the entry's text lives in
   * @param {string|null} via   the shared-constant name, when it came from one
   * @param {Map<string,{text:string}>} p
   */
  function checkEntry(file, ownerFile, via, p) {
    const label = via ? `${file} (via ${via})` : file;
    const command = p.get('command')?.text ?? '';

    if (!command) {
      findings.push(`${label}: a webServer entry has no \`command\`; nothing can be said about it.`);
      return;
    }

    if (!/next\s+dev/.test(command)) {
      const declared = DECLARED_HARNESS_COMMANDS.find((c) => c.match.test(command));
      if (!declared) {
        findings.push(
          `${label}: webServer command ${command.trim()} is not a declared harness program. ` +
            'RULE 3 is default-deny — a server this gate has never heard of might forward ' +
            'anything anywhere. Add it to DECLARED_HARNESS_COMMANDS with the reason it cannot ' +
            'reach a real backend, or point it at the write guard.',
        );
        return;
      }
      rows.push({ file: label, entry: command.trim().slice(0, 62), verdict: declared.why });
      return;
    }

    // RULE 1 — a `next dev` server must be pinned.
    //
    // Read from the AST, never from source text: see the note on props() for
    // the commented-out pin that slipped past the first version of this check.
    const env = p.get('env');
    const envProps =
      env && ts.isObjectLiteralExpression(env.node) ? props(env.sf, env.node) : new Map();
    const pin = envProps.get('RIGRUN_SERVER_URL');
    if (!pin) {
      findings.push(
        `${label}: starts \`next dev\` without RIGRUN_SERVER_URL in its webServer env.\n` +
          "    next.config.mjs turns that into http://localhost:8787 — the developer's own " +
          'running RigRun — and e2e/helpers/seed.ts passes non-GETs through, so one Download ' +
          'click writes a permanent record into a tamper-evident audit chain (P0-156).\n' +
          "    Fix: import { WRITE_GUARD_SERVER, WRITE_GUARD_URL } from './playwright.write-guard', " +
          'add WRITE_GUARD_SERVER to webServer, and set RIGRUN_SERVER_URL: WRITE_GUARD_URL.',
      );
      return;
    }

    // RULE 1/2 — and it must be pinned to a declared safe port.
    //
    // Comments are stripped from the VALUE too, for the same reason the key is
    // read from the AST: `RIGRUN_SERVER_URL: X, // was PORTS.e2eWriteGuard`
    // must not satisfy the port check by mentioning one.
    const value = stripComments(pin.node.getText(pin.sf)).trim();
    const expanded = stripComments(expand(ownerFile, value));
    const named = [...new Set([...expanded.matchAll(/PORTS\.(\w+)/g)].map((m) => m[1]))];

    if (named.length === 0) {
      findings.push(
        `${label}: RIGRUN_SERVER_URL is \`${value}\`, which does not resolve to any ` +
          'tools/qa/ports.json entry.\n' +
          '    RULE 2: the destination is read from that file, never typed here. Four ' +
          'independent copies of one port number is what P4-8 cost, and a hardcoded 8787 in a ' +
          'harness config is that defect with the worst possible value.',
      );
      return;
    }

    const unsafe = named.filter((n) => !PORTS[n] || !SAFE_KINDS.has(PORTS[n].kind));
    if (unsafe.length > 0) {
      findings.push(
        `${label}: RIGRUN_SERVER_URL resolves to ${unsafe
          .map((n) => `PORTS.${n} (${PORTS[n] ? PORTS[n].kind : 'not declared'})`)
          .join(', ')}. A \`next dev\` harness server may only be pointed at a ` +
          '"write-guard" or "backend-stub" port.',
      );
      return;
    }

    rows.push({
      file: label,
      entry: 'next dev',
      verdict: `pinned to ${named.map((n) => `${n}:${PORTS[n].port} (${PORTS[n].kind})`).join(', ')}`,
    });
  }

  for (const file of configs) {
    const { sf } = parse(file);
    const { imports, consts } = factsFor(file);

    const entries = [];
    (function visit(node) {
      if (
        ts.isPropertyAssignment(node) &&
        ((ts.isIdentifier(node.name) && node.name.text === 'webServer') ||
          (ts.isStringLiteral(node.name) && node.name.text === 'webServer'))
      ) {
        const v = node.initializer;
        if (ts.isArrayLiteralExpression(v)) entries.push(...v.elements);
        else entries.push(v);
      }
      ts.forEachChild(node, visit);
    })(sf);

    if (entries.length === 0) {
      // A config with no webServer starts nothing and can reach nothing of its
      // own. Recorded rather than passed over in silence.
      rows.push({ file, entry: '(no webServer)', verdict: 'starts nothing' });
      continue;
    }

    for (const entry of entries) {
      // An identifier entry is a shared declaration. Allowed only when it
      // resolves to a module this gate can read, and then checked THERE — so
      // `webServer: [SOMETHING_FROM_ELSEWHERE]` cannot smuggle a server past.
      if (ts.isIdentifier(entry)) {
        const spec = imports.get(entry.text);
        const target = spec ? resolveModule(file, spec) : null;
        const text = target ? factsFor(target).consts.get(entry.text) : consts.get(entry.text);
        if (!text) {
          findings.push(
            `${file}: webServer entry \`${entry.text}\` could not be resolved to a declaration, ` +
              'so what it starts and where it proxies is unknown. RULE 3 is default-deny: ' +
              'declare it somewhere this gate can read.',
          );
          continue;
        }
        const wrapped = ts.createSourceFile(
          'x.ts',
          '(' + text + ')',
          ts.ScriptTarget.Latest,
          true,
        );
        const st = wrapped.statements[0];
        const inner =
          st && ts.isExpressionStatement(st) && ts.isParenthesizedExpression(st.expression)
            ? st.expression.expression
            : null;
        if (!inner || !ts.isObjectLiteralExpression(inner)) {
          findings.push(
            `${file}: webServer entry \`${entry.text}\` does not resolve to an object literal.`,
          );
          continue;
        }
        checkEntry(file, target || file, entry.text, props(wrapped, inner));
        continue;
      }

      if (!ts.isObjectLiteralExpression(entry)) {
        findings.push(`${file}: a webServer entry is not an object literal and cannot be read.`);
        continue;
      }
      checkEntry(file, file, null, props(sf, entry));
    }
  }

  return { configs, rows, findings };
}

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

function main() {
  const report = process.argv.includes('--report');
  let result;
  try {
    result = audit(REPO_ROOT);
  } catch (err) {
    console.error('e2e-write-gate: COULD NOT CHECK — ' + (err?.message ?? String(err)));
    console.error('A gate that could not read its subject has not found it clean. Exit 2.');
    process.exit(2);
  }

  console.log(
    `e2e-write-gate: subject: ${result.configs.length} playwright config(s) — ` +
      result.configs.join(', '),
  );
  if (report || result.findings.length > 0) {
    for (const r of result.rows) console.log(`  ok  ${r.file} — ${r.entry}: ${r.verdict}`);
  }

  if (result.findings.length > 0) {
    console.error('');
    for (const f of result.findings) console.error('e2e-write-gate: ' + f);
    console.error('');
    console.error(
      `e2e-write-gate: ${result.findings.length} unsafe webServer declaration(s). ` +
        'Exit 1 — the code is wrong.',
    );
    process.exit(1);
  }

  console.log(
    `e2e-write-gate: ${result.rows.length} webServer declaration(s) checked; every \`next dev\` ` +
      'is pinned to a guard or a stub.',
  );
  printCoverageNote('e2e-write-gate', [
    'A SERVER THAT WAS ALREADY RUNNING. This gate reads files, so a pre-existing `next dev` accepted\n'
      + 'by reuseExistingServer is invisible here -- guardsWrites() is what catches that, at run time.',
    'WHICH SPECS A CONFIG COLLECTS. That is spec-gate.mjs CHECK 1; a config can be perfectly pinned\n'
      + 'and collect nothing.',
  ]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
