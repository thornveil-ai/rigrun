#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CONTRACT GATE — one vocabulary, one declaration, or the build fails.
//
// ===========================================================================
// WHY THIS EXISTS (FINISH.md: GATE-CONTRACT, wave 36)
// ===========================================================================
// Client/server contract drift is one of this project's two dominant defect
// classes, and ten waves have fixed INSTANCES of it one at a time. Every one
// of those instances is the same shape: a set of allowed string values,
// written down more than once, maintained in one copy.
//
//   P3-126  a reclassify dialog offering UPPERCASE values to a server that
//           validates LOWERCASE ones. Every value the dialog could send was
//           refused. Nothing failed to compile; nothing failed to build.
//   P0-99   the same dialog's FOUO entry mapped onto the server's
//           `confidential`. A user picked a dissemination control and the
//           conversation came back stamped with a national-security level.
//   P3-158  the TypeScript enum had FOUO and Go did not; Go has `confidential`
//           and TypeScript does not. Divergence by MEMBERSHIP.
//   P1-33   the routing panel sent lowercase tier ids under the wrong key. The
//           save returned 200 and changed nothing.
//
// And the vocabularies themselves are copied, not shared. The tier names exist
// FOUR times in Go alone (router.Tier.String, routingapi.validTierNames,
// chat.ValidMessageTiers, plus openapi.yaml twice) and they agree today by
// luck. `chat.ValidMessageTiers` even says so in its own comment: "the drift is
// pinned instead of trusted".
//
// ===========================================================================
// THE SHAPE OF THE FIX: GENERATE WHERE POSSIBLE, GATE THE ONE LINK THAT CANNOT
// ===========================================================================
// Half the pipeline was already right and nobody had joined it to the other
// half. `npm run generate:api` produces packages/shared/src/generated/
// api-types.ts from go-server/openapi.yaml, and
// packages/shared/src/__tests__/api-types-generated.test.ts fails if the
// committed file is not what the generator produces right now (P1-42). So the
// TypeScript types CANNOT drift from the spec: they are generated.
//
// What nothing checked is the link BEFORE that one:
//
//     Go declarations  --???-->  openapi.yaml  --generated-->  api-types.ts
//
// openapi.yaml is hand-written. Its `enum:` lists were typed by a person from
// a Go declaration they were reading at the time, and there is no test in the
// tree that compares them. Measured on the tree this gate was written against:
//
//   * UpdateConversationRequest.classification omitted `fouo`, which
//     chat.ValidClassifications gained under P0-99 and which the desktop's
//     reclassify control SENDS. The published contract said the one value the
//     UI was built to send was invalid.
//   * RoutingDecisionRequest.classification omitted FOUO, which
//     routingapi.IsValidClassification accepts and whose own 400 message
//     ADVERTISES ("valid levels: UNCLASSIFIED, CUI, FOUO, SECRET, TOP_SECRET").
//
// Both are the P3-158 shape, in the file that is supposed to be the contract,
// and both were invisible because the only thing generated FROM the spec was
// generated faithfully.
//
// So: Go is the source of truth, openapi.yaml is gated against it, and the
// client is generated from openapi.yaml. Three links, none of them a diff kept
// in a person's head.
//
// ===========================================================================
// THE RULES
// ===========================================================================
// RULE 1  SOURCE. Every vocabulary's Go declaration parses and is non-empty.
//         A parse that returns nothing is a FAILURE, never a pass: this gate
//         reads source with anchored patterns, and the failure mode of that
//         technique is silence. P0-88's lesson (a test that could not fail)
//         applies double to a gate.
//
// RULE 2  GO COPIES. Every registered Go re-declaration equals its source,
//         member for member and case for case.
//
// RULE 3  SPEC. Every registered openapi.yaml `enum:` equals its source
//         vocabulary — or is a declared SUBSET, in which case every member it
//         does list must still be a real member with the exact casing. A
//         subset declaration names what it leaves out and why, so GROWING the
//         source forces a decision rather than silently widening the gap.
//
// RULE 4  PAIRING. The lowercase stored vocabulary and the uppercase marking
//         vocabulary are the same concept in two spellings. Marking must equal
//         upper(stored) modulo the exceptions table below. This is the rule
//         that would have caught P3-126 and P0-99 at the source instead of at
//         the eighth instance.
//
// RULE 5  DISCOVERY. No NEW hand-written copy. Every enum-shaped literal in
//         the tracked tree — a YAML `enum:`, a TS union alias, a TS `as const`
//         array or object, a `z.enum([...])`, a Go `map[...]bool{...}` — is
//         extracted and matched against the vocabularies. A literal that is
//         mostly one vocabulary must either be REGISTERED above or be an
//         exact-cased subset of it. A case-variant or an invented near-member
//         inside such a literal fails.
//
// RULE 6  GENERATED FRESHNESS. packages/shared/src/generated/enums.ts holds
//         the RUNTIME arrays (openapi-typescript emits types only, and a
//         TypeScript union cannot be enumerated at runtime, so a dropdown that
//         needs the list needs values). It is generated from openapi.yaml by
//         this script and compared byte for byte.
//
// ===========================================================================
// WHAT THIS GATE DELIBERATELY DOES NOT COVER — read before trusting it
// ===========================================================================
//   * ONLY string enums. Numeric enums, object SHAPES, field presence and
//     required-ness are untouched. P3-193 (a create-response literal omitting
//     four fields convToResponse returns; PUT and PATCH disagreeing about
//     which fields exist) and P3-177 (two export handlers answering one URL
//     with different JSON shapes) are the same defect CLASS and this gate does
//     not see either. A shape gate is a bigger job than one wave.
//   * ONLY the vocabularies registered below. `[healthy, degraded, unhealthy]`,
//     `[admin, analyst, operator, viewer]`, `[ollama, anthropic, openai]` and
//     roughly thirty other openapi enums have no registered Go source, so
//     RULE 3 says nothing about them. RULE 5 still forbids a second copy of a
//     REGISTERED vocabulary; it says nothing about a second copy of an
//     unregistered one.
//   * NO dataflow. This gate cannot tell that a value produced here is sent
//     there. RULE 4 covers the ONE conversion this repository actually
//     performs (uppercase display form to lowercase stored form); a second
//     conversion added elsewhere would be invisible to it.
//   * NOT the Go side of the wire beyond the registered maps. A handler that
//     switches on a string literal rather than consulting a map is outside
//     every rule here.
//   * GO VALUE-MAPS. RULE 5's Go extractor reads `map[...]bool{...}` validation
//     sets and typed const blocks. It does NOT read `map[string]T{...}` where T
//     is anything else, and one such map is a real second declaration of the
//     marking vocabulary: `security.ValidClassificationValues`, the
//     X-Classification header allow-list. Measured rather than assumed, the two
//     Go allow-lists for one concept DISAGREE IN BOTH DIRECTIONS today --
//     routingapi accepts FOUO and the header does not, and until this wave the
//     header accepted CONFIDENTIAL and routingapi did not.
//
//     That relationship is pinned by a Go TEST instead of by this gate:
//     internal/server/routingapi/classification_vocabulary_test.go,
//     TestHeaderAndBodyAllowListsAgreeExceptOnFOUO, which fails on any new
//     member either side gains alone and documents FOUO as the one permitted
//     asymmetry (security.ParseClassification canonicalises FOUO to CUI Basic
//     per 32 CFR Part 2002, so the level does not exist in that package at all).
//     A test that compares the two DECLARATIONS is stronger here than a regex
//     that finds a third one, and widening the extractor was measured to add
//     false positives without adding a finding.
//
//   * PROSE THAT ENUMERATES A VOCABULARY. Until this wave the routing 400 said
//     `valid levels: UNCLASSIFIED, CUI, FOUO, SECRET, TOP_SECRET` as a literal
//     string, in THREE places -- three more copies, in the one place a caller
//     is told what is allowed, and invisible to RULE 5 because a format string
//     is not an enum-shaped literal. They are now rendered from the map
//     (routingapi.validClassificationList). Nothing stops a fourth being typed
//     out somewhere else, and this gate would not see it.
//
//   * WHAT RULE 5's SUBJECT EXCLUDES -- FINISH.md P0-207, and this bullet is the
//     repair. The subject was `SCAN_EXT = /\.(ts|tsx|go|ya?ml)$/`, tested with a
//     bare `continue` placed ABOVE `filesScanned++`, so `.mjs`, `.cjs`, `.js`,
//     `.jsx`, `.mts`, `.cts` and `.json` reached no counter at all and the
//     success line's "N tracked file(s)" counted only what this gate had chosen
//     to open. 66 files and 71 enum-shaped literals were outside the sweep and
//     nothing on screen said so.
//
//     It is a DENYLIST now. A tracked file is READ unless a NAMED bucket claims
//     it, a NUL sniff catches any binary the extension list misses, and the
//     arithmetic must close or the gate exits 2. Every bucket count is printed
//     on the RULE 5 line, pass or fail. `.json` gained a real extractor rather
//     than merely being admitted: an array of strings under one key is the same
//     declaration shape as `const X = [...]`, and a vocabulary copied into a
//     fixture or a seed file is exactly the copy this rule exists to find.
//     Both directions were verified by planting a drifted copy -- one in a
//     tracked `.mjs`, one in a tracked `.json` -- and watching RULE 5 fail.
//
//     STILL NOT READ, each with a name and a printed count: `prose` (a fenced
//     union type in a document is an EXAMPLE, and reading it as a declaration
//     makes every document explaining the vocabulary a violation of it);
//     `gate-script` (a gate quotes the vocabulary it enforces -- this file's own
//     comments carry the classification markings verbatim, which is why `SELF`
//     was exempt long before this change, and widening to `.mjs` turned that
//     one-file exemption into a class); `other-language` (Dart, Rust, Python,
//     PowerShell, shell -- Go and YAML are read, no other language's
//     declaration shapes are known); `stylesheet-or-markup`; `binary`;
//     `lockfile`; `build-output`; `no-extension-or-dotfile`.
//
// Narrow and always true beats broad and switched off. Grow the REGISTRY, not
// the exceptions.
//
// Usage:
//   node .github/scripts/check-contract-enums.mjs            # gate
//   node .github/scripts/check-contract-enums.mjs --report    # census, exit 0
//   node .github/scripts/check-contract-enums.mjs --write     # regenerate enums.ts

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
// Resolved relative to THIS file, so the import is stable whatever the cwd is.
import { printCoverageNote } from '../../rigrun-desktop/scripts/lib/coverage-note.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const argv = process.argv.slice(2);
const REPORT = argv.includes('--report');
const WRITE = argv.includes('--write');

const GO = 'go-server';
const SPEC = 'go-server/openapi.yaml';
const DESKTOP = 'rigrun-desktop';
const GENERATED = `${DESKTOP}/packages/shared/src/generated/enums.ts`;

const failures = [];
const fail = (rule, msg) => failures.push({ rule, msg });
const notes = [];

const read = (rel) => {
  const p = join(ROOT, rel);
  if (!existsSync(p)) return null;
  return readFileSync(p, 'utf8');
};

// ---------------------------------------------------------------------------
// EXTRACTORS
//
// Each one is anchored on a NAMED declaration and throws when it cannot find
// it. Throwing matters: the alternative — returning [] — turns a renamed
// variable into a silent pass, which is how the four instrument failures of
// this effort (P0-88, P3-185, P0-128, P0-130) all read.
// ---------------------------------------------------------------------------

/** The body of a brace-delimited block starting at `from`, brace-balanced. */
function blockAt(text, from) {
  const open = text.indexOf('{', from);
  if (open < 0) throw new Error('no opening brace');
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  throw new Error('unbalanced braces');
}

/** `func (t Tier) String() string { ... case X: return "Name" ... }` */
function goStringSwitchReturns(text, where, funcHeader) {
  const at = text.indexOf(funcHeader);
  if (at < 0) throw new Error(`${where}: cannot find ${funcHeader}`);
  const body = blockAt(text, at);
  // Only the `case` arms. The `default:` arm of router.Tier.String returns a
  // fmt.Sprintf, not a literal, so it drops out for free — but slice at
  // `default:` anyway so a future default that DOES return a literal ("Cache",
  // say) cannot smuggle a member in.
  const d = body.indexOf('default:');
  const arms = d < 0 ? body : body.slice(0, d);
  const out = [...arms.matchAll(/return\s+"([^"]*)"/g)].map((m) => m[1]);
  if (!out.length) throw new Error(`${where}: ${funcHeader} yielded no return literals`);
  return out;
}

/** `var Name = map[string]bool{ "a": true, ... }` */
function goStringKeyMap(text, where, varName) {
  const re = new RegExp(`\\bvar\\s+${varName}\\s*=\\s*map\\[string\\]bool\\s*\\{`);
  const m = re.exec(text);
  if (!m) throw new Error(`${where}: cannot find var ${varName} = map[string]bool{`);
  const body = blockAt(text, m.index);
  const out = [...body.matchAll(/"([^"]*)"\s*:/g)].map((x) => x[1]);
  if (!out.length) throw new Error(`${where}: ${varName} yielded no string keys`);
  return out;
}

/** Every `Ident TypeName = "value"` const in a file, in declaration order. */
function goTypedConsts(text, where, typeName) {
  const re = new RegExp(`^\\s*[A-Za-z_]\\w*\\s+${typeName}\\s*=\\s*"([^"]*)"`, 'gm');
  const out = [...text.matchAll(re)].map((m) => m[1]);
  if (!out.length) throw new Error(`${where}: no consts of type ${typeName}`);
  return out;
}

/**
 * `var Name = map[T]bool{ ConstIdent: true, ... }` where the idents are
 * declared `ConstIdent T = "VALUE"` in a const block in the same file.
 */
function goConstKeyMap(text, where, varName) {
  const re = new RegExp(`\\bvar\\s+${varName}\\s*=\\s*map\\[[^\\]]+\\]bool\\s*\\{`);
  const m = re.exec(text);
  if (!m) throw new Error(`${where}: cannot find var ${varName} = map[...]bool{`);
  const body = blockAt(text, m.index);
  const idents = [...body.matchAll(/^\s*([A-Za-z_]\w*)\s*:/gm)].map((x) => x[1]);
  if (!idents.length) throw new Error(`${where}: ${varName} yielded no identifier keys`);
  const out = idents.map((id) => {
    const cm = new RegExp(`\\b${id}\\s+[A-Za-z_]\\w*\\s*=\\s*"([^"]*)"`).exec(text);
    if (!cm) throw new Error(`${where}: ${varName} key ${id} has no string const in this file`);
    return cm[1];
  });
  return out;
}

/**
 * The `enum: [...]` inside one property of one openapi component schema.
 *
 * Anchored on BOTH names, because "the first enum after this word" is how a
 * checker ends up describing a different schema than it says it does.
 */
function yamlSchemaEnum(text, schemaName, propName) {
  const sm = new RegExp(`^ {4}${schemaName}:\\s*$`, 'm').exec(text);
  if (!sm) throw new Error(`${SPEC}: no components.schemas.${schemaName}`);
  const rest = text.slice(sm.index + sm[0].length);
  const end = /^ {4}\S/m.exec(rest);
  const schema = end ? rest.slice(0, end.index) : rest;

  const pm = new RegExp(`^ {8}${propName}:\\s*$`, 'm').exec(schema);
  if (!pm) throw new Error(`${SPEC}: ${schemaName} has no property ${propName}`);
  const pRest = schema.slice(pm.index + pm[0].length);
  const pEnd = /^ {8}\S/m.exec(pRest);
  const prop = pEnd ? pRest.slice(0, pEnd.index) : pRest;

  const em = /^\s*enum:\s*\[([^\]]*)\]/m.exec(prop);
  if (!em) throw new Error(`${SPEC}: ${schemaName}.${propName} has no inline enum: [...]`);
  return splitYamlList(em[1]);
}

/** A component schema that IS an enum, e.g. `DiscoverySource: {type, enum}`. */
function yamlSchemaLevelEnum(text, schemaName) {
  const sm = new RegExp(`^ {4}${schemaName}:\\s*$`, 'm').exec(text);
  if (!sm) throw new Error(`${SPEC}: no components.schemas.${schemaName}`);
  const rest = text.slice(sm.index + sm[0].length);
  const end = /^ {4}\S/m.exec(rest);
  const schema = end ? rest.slice(0, end.index) : rest;
  const em = /^ {6}enum:\s*\[([^\]]*)\]/m.exec(schema);
  if (!em) throw new Error(`${SPEC}: ${schemaName} has no schema-level enum: [...]`);
  return splitYamlList(em[1]);
}

function splitYamlList(s) {
  return s
    .split(',')
    .map((x) => x.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

/** `export const NAME = { KEY: 'value', ... } as const;` -> the values. */
function tsConstObjectValues(text, where, varName) {
  const re = new RegExp(`\\bconst\\s+${varName}\\s*=\\s*\\{`);
  const m = re.exec(text);
  if (!m) throw new Error(`${where}: cannot find const ${varName} = {`);
  const body = blockAt(text, m.index);
  const out = [...body.matchAll(/:\s*'([^']*)'/g)].map((x) => x[1]);
  if (!out.length) throw new Error(`${where}: ${varName} yielded no string values`);
  return out;
}

/**
 * The `[...]` that follows a `const NAME ... = ` declaration, brace-balanced.
 *
 * The `=` matters. `const CLASSIFICATION_ORDER: readonly ClassificationLevel[]
 * = [...]` contains a `[` in its TYPE, and a first-bracket search finds that
 * one and reads an empty array — the extractor then reports "no members" for a
 * declaration that has five. Both of the first two extractors written here had
 * that bug, and both reported it as a failure rather than a pass, which is the
 * only reason it was noticed.
 */
function tsArrayAfterAssign(text, where, varName) {
  const re = new RegExp(`\\bconst\\s+${varName}\\b[^=\\n]*=\\s*`);
  const m = re.exec(text);
  if (!m) throw new Error(`${where}: cannot find const ${varName} = `);
  const open = text.indexOf('[', m.index + m[0].length - 1);
  if (open < 0) throw new Error(`${where}: ${varName} has no array literal`);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '[') depth++;
    else if (text[i] === ']') {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  throw new Error(`${where}: ${varName} array is unterminated`);
}

/** `export const NAME: readonly T[] = [ A.B, 'x', ... ];` resolved through an
 *  `as const` object when the entries are `Obj.KEY` member expressions. */
function tsConstArrayMembers(text, where, varName, objName) {
  const body = tsArrayAfterAssign(text, where, varName);
  const lits = [...body.matchAll(/'([^']*)'/g)].map((x) => x[1]);
  if (lits.length) return lits;
  const refs = [...body.matchAll(new RegExp(`${objName}\\.(\\w+)`, 'g'))].map((x) => x[1]);
  if (!refs.length) throw new Error(`${where}: ${varName} yielded neither literals nor ${objName}.* refs`);
  // Resolve each KEY through `const objName = { KEY: 'value' }`.
  const objRe = new RegExp(`\\bconst\\s+${objName}\\s*=\\s*\\{`);
  const om = objRe.exec(text);
  if (!om) throw new Error(`${where}: ${varName} references ${objName} which is not declared here`);
  const objBody = blockAt(text, om.index);
  return refs.map((k) => {
    const km = new RegExp(`\\b${k}\\s*:\\s*'([^']*)'`).exec(objBody);
    if (!km) throw new Error(`${where}: ${objName}.${k} has no string value`);
    return km[1];
  });
}

/** `z.enum([ A.B, 'x' ])` inside a named const, resolved like the above. */
function tsZodEnumMembers(text, where, varName, objName) {
  const re = new RegExp(`\\bconst\\s+${varName}\\s*=\\s*z\\.enum\\(\\[`);
  const m = re.exec(text);
  if (!m) throw new Error(`${where}: cannot find const ${varName} = z.enum([`);
  const open = text.indexOf('[', m.index);
  const close = text.indexOf(']', open);
  const body = text.slice(open + 1, close);
  const lits = [...body.matchAll(/'([^']*)'/g)].map((x) => x[1]);
  if (lits.length) return lits;
  const refs = [...body.matchAll(new RegExp(`${objName}\\.(\\w+)`, 'g'))].map((x) => x[1]);
  if (!refs.length) throw new Error(`${where}: ${varName} yielded no members`);
  const om = new RegExp(`\\bconst\\s+${objName}\\s*=\\s*\\{`).exec(text);
  if (!om) throw new Error(`${where}: ${varName} references ${objName} which is not declared here`);
  const objBody = blockAt(text, om.index);
  return refs.map((k) => {
    const km = new RegExp(`\\b${k}\\s*:\\s*'([^']*)'`).exec(objBody);
    if (!km) throw new Error(`${where}: ${objName}.${k} has no string value`);
    return km[1];
  });
}

/** `const NAME: T[] = [ { id: 'X', ... }, ... ]` -> every `field:` literal. */
function tsObjectArrayField(text, where, varName, field) {
  const body = tsArrayAfterAssign(text, where, varName);
  const out = [...body.matchAll(new RegExp(`\\b${field}\\s*:\\s*'([^']*)'`, 'g'))].map((x) => x[1]);
  if (!out.length) throw new Error(`${where}: ${varName} yielded no ${field}: '...' entries`);
  return out;
}

/** `const NAME = ['a', 'b'] as const;` */
function tsStringArray(text, where, varName) {
  const body = tsArrayAfterAssign(text, where, varName);
  const out = [...body.matchAll(/'([^']*)'/g)].map((x) => x[1]);
  if (!out.length) throw new Error(`${where}: ${varName} yielded no string literals`);
  return out;
}

// ===========================================================================
// THE REGISTRY
//
// Every declaration of a registered vocabulary in this repository, and how it
// is allowed to relate to the source. Adding a declaration and not adding it
// here is caught by RULE 5, which is the point: the registry cannot rot by
// omission, only by someone choosing to write an exception.
// ===========================================================================

const VOCABULARIES = {
  'tier.name': {
    what: 'router tier names, as they travel on the wire',
    emit: { konst: 'ROUTING_TIER_NAMES', type: 'RoutingTierName' },
    source: {
      file: `${GO}/internal/router/types.go`,
      what: 'router.Tier.String()',
      read: (t, w) => goStringSwitchReturns(t, w, 'func (t Tier) String() string'),
    },
    copies: [
      {
        file: `${GO}/internal/server/routingapi/service.go`,
        what: 'routingapi.validTierNames',
        mode: 'exact',
        read: (t, w) => goStringKeyMap(t, w, 'validTierNames'),
      },
      {
        file: `${GO}/internal/chat/validate.go`,
        what: 'chat.ValidMessageTiers',
        mode: 'exact',
        read: (t, w) => goStringKeyMap(t, w, 'ValidMessageTiers'),
      },
      {
        file: SPEC,
        what: 'RoutingConfig.enabled_tiers',
        mode: 'exact',
        read: (t) => yamlSchemaEnum(t, 'RoutingConfig', 'enabled_tiers'),
      },
      {
        file: SPEC,
        what: 'RoutingConfigUpdate.enabled_tiers',
        mode: 'exact',
        read: (t) => yamlSchemaEnum(t, 'RoutingConfigUpdate', 'enabled_tiers'),
      },
      {
        file: `${DESKTOP}/apps/desktop/src/features/settings/routing-settings.tsx`,
        what: 'the Routing panel\'s TIERS switch list',
        mode: 'subset',
        // Cache and Cloud are backend tiers the panel deliberately renders no
        // switch for -- see the comment above TIERS and FINISH.md P0-105. The
        // subset is a product decision; what is NOT allowed is a member the
        // backend does not have, or one spelled differently, which is exactly
        // what P1-33 was ('local', 'gpt-4o' against a capitalised allow-list).
        omits: ['Cache', 'Cloud'],
        read: (t, w) => tsObjectArrayField(t, w, 'TIERS', 'id'),
      },
    ],
  },

  'classification.stored': {
    what: 'classification markings in the lowercase form the conversation store persists',
    emit: { konst: 'STORED_CLASSIFICATIONS', type: 'StoredClassification' },
    source: {
      file: `${GO}/internal/chat/types.go`,
      what: 'chat.ValidClassifications',
      read: (t, w) => goStringKeyMap(t, w, 'ValidClassifications'),
    },
    copies: [
      {
        file: SPEC,
        what: 'UpdateConversationRequest.classification',
        mode: 'exact',
        read: (t) => yamlSchemaEnum(t, 'UpdateConversationRequest', 'classification'),
      },
      {
        file: SPEC,
        what: 'CreateConversationRequest.classification',
        mode: 'exact',
        // P0-266. The field was live on the wire and absent from the spec, so
        // this vocabulary had a hole rather than a copy: a client generated
        // from openapi.yaml could not mark a conversation at create time at
        // all, and P0-127 is the record of what the server does when the
        // marking does not arrive. Documenting it adds a copy, so the copy is
        // registered in the same change.
        read: (t) => yamlSchemaEnum(t, 'CreateConversationRequest', 'classification'),
      },
      {
        file: SPEC,
        what: 'Conversation.classification',
        mode: 'exact',
        // The READ side of the same marking (P0-111). Registered for the same
        // reason as the two above: a new copy of a registered vocabulary is
        // registered in the commit that creates it, or RULE 5 is the only
        // thing standing between it and silent drift.
        read: (t) => yamlSchemaEnum(t, 'Conversation', 'classification'),
      },
      {
        file: `${GO}/internal/storage/projects.go`,
        what: 'storage.validClassificationFloors',
        mode: 'exact',
        // The floor a PROJECT may set. It was already an exact match, and that
        // is the reason to register it rather than a reason not to: RULE 5 lets
        // an exact-cased full match through as a benign subset, so this
        // declaration was passing because it happened to agree. Registered, it
        // fails the moment it stops agreeing -- which is what "the four copies
        // of the tier names agree today by luck" means, said about this one.
        read: (t, w) => goStringKeyMap(t, w, 'validClassificationFloors'),
      },
    ],
  },

  'classification.marking': {
    what: 'the same markings in the uppercase form the routing and auth APIs speak',
    emit: { konst: 'CLASSIFICATION_MARKINGS', type: 'ClassificationMarking' },
    source: {
      file: `${GO}/internal/server/routingapi/service.go`,
      what: 'routingapi.ValidClassificationLevels',
      read: (t, w) => goConstKeyMap(t, w, 'ValidClassificationLevels'),
    },
    copies: [
      {
        file: SPEC,
        what: 'RoutingDecisionRequest.classification',
        mode: 'exact',
        read: (t) => yamlSchemaEnum(t, 'RoutingDecisionRequest', 'classification'),
      },
      {
        file: SPEC,
        what: 'UserInfo.classification_level',
        mode: 'subset',
        // A USER'S CLEARANCE, not a document marking. FOUO is a dissemination
        // control and is not a clearance level anybody holds, so it is absent
        // on purpose. CONFIDENTIAL is a clearance somebody does hold, so when
        // the marking vocabulary gained it this entry gained it too -- which is
        // the subset rule doing its job: growing the source forced a decision
        // here instead of widening the gap by default.
        //
        // Worth knowing while reading this: NOTHING IN GO EVER POPULATES THE
        // FIELD. `auth.UserInfo` is constructed nowhere outside tests, so this
        // enum is documentation rather than a description of observed traffic.
        // Reported in the wave notes; not this gate's to fix.
        omits: ['FOUO'],
        read: (t) => yamlSchemaEnum(t, 'UserInfo', 'classification_level'),
      },
      {
        file: SPEC,
        what: 'ClassificationResult.level',
        mode: 'subset',
        // The output of the marker DETECTOR (internal/server admin classify).
        // FOUO is absent for a stronger reason than UserInfo's: the detector
        // CANNOT emit it. security.ParseClassification canonicalises "FOUO" to
        // CUI Basic (32 CFR Part 2002, EM-11), so no input produces an FOUO
        // answer. CONFIDENTIAL it can and does emit, hence the addition.
        //
        // TWO REAL DEFECTS AROUND THIS SCHEMA THAT THIS GATE CANNOT SEE, both
        // reported in the wave notes rather than fixed here. (a) The schema has
        // ZERO $ref -- no operation returns it. (b) If one did, it would not
        // match: the handler returns `ContentClassificationResponse`
        // {classification, confidence, reason} while this schema declares
        // {level, confidence, markers}, and the value it puts there is
        // `security.ClassificationLevel.String()`, whose top member is the
        // BANNER text "TOP SECRET" -- with a space, not the "TOP_SECRET" every
        // wire vocabulary in this repository uses. That is a shape defect and a
        // dataflow defect, and the header of this file says plainly that it
        // covers neither.
        omits: ['FOUO'],
        read: (t) => yamlSchemaEnum(t, 'ClassificationResult', 'level'),
      },
      {
        file: `${GO}/internal/config/config.go`,
        what: 'config.ValidConfigClassifications',
        mode: 'exact',
        // What `security.classification` in config.toml may say. Until this
        // wave it was a map literal INSIDE Validate() -- invisible to RULE 5,
        // which reads package-level `var name = map[string]bool{...}` and not a
        // `:=` in a function body -- and it disagreed with every other layer in
        // both directions: it spelled the top level "TOP SECRET" with a SPACE,
        // so the canonical `TOP_SECRET` token was REJECTED by the config
        // loader, and it had no FOUO at all. A deployment could not declare the
        // marking its own server accepts on every request.
        //
        // Hoisting it to a package-level var is what put it under this gate.
        // `internal/security` imports `internal/config`, so config cannot call
        // ParseClassification; the copy is unavoidable and being gated is the
        // substitute for not having one.
        read: (t, w) => goStringKeyMap(t, w, 'ValidConfigClassifications'),
      },
      {
        file: `${DESKTOP}/packages/shared/src/classification.ts`,
        what: '@rigrun/shared ClassificationLevel',
        mode: 'exact',
        read: (t, w) => tsConstObjectValues(t, w, 'ClassificationLevel'),
      },
      {
        file: `${DESKTOP}/packages/shared/src/classification.ts`,
        what: '@rigrun/shared ClassificationLevelSchema (zod)',
        mode: 'exact',
        read: (t, w) => tsZodEnumMembers(t, w, 'ClassificationLevelSchema', 'ClassificationLevel'),
      },
      {
        file: `${DESKTOP}/packages/shared/src/classification.ts`,
        what: '@rigrun/shared CLASSIFICATION_ORDER',
        mode: 'exact',
        // Order is deliberately NOT checked -- this list is sorted by
        // sensitivity, not by declaration order, and that is a different fact
        // about the same members.
        read: (t, w) => tsConstArrayMembers(t, w, 'CLASSIFICATION_ORDER', 'ClassificationLevel'),
      },
      {
        file: `${DESKTOP}/apps/desktop/src/features/chat/components/conversation-header.tsx`,
        what: 'the reclassify control\'s RECLASSIFY_LEVELS',
        // DERIVED, not compared. The control no longer writes the names down:
        // `const RECLASSIFY_LEVELS = CLASSIFICATION_MARKINGS`, imported from
        // the generated module. There is nothing left to diff, and this entry
        // is what stops somebody quietly turning it back into a literal --
        // which is how all five of the existing copies started.
        mode: 'derived',
        expect: [
          /import\s*\{[^}]*\bCLASSIFICATION_MARKINGS\b[^}]*\}\s*from\s*'@rigrun\/shared'/,
          /const\s+RECLASSIFY_LEVELS\s*=\s*CLASSIFICATION_MARKINGS\s*;/,
        ],
      },
    ],
  },

  // -------------------------------------------------------------------------
  // The two vocabularies below have no client copy to gate today. They are
  // registered anyway, and that is not decoration: RULE 5 picks the vocabulary
  // a literal belongs to by EXACT match first, so registering a concept is how
  // its literals stop being read as mis-cased copies of a neighbouring one.
  // Before `discovery.source` was here, `['local', 'configured', 'cloud']` was
  // reported as a lowercase copy of the tier names. Registering the real
  // concept fixed that properly; an exemption would have hidden it.
  // -------------------------------------------------------------------------
  'discovery.source': {
    what: 'where a discovered inference endpoint came from',
    emit: { konst: 'DISCOVERY_SOURCES', type: 'DiscoverySourceName' },
    source: {
      file: `${GO}/internal/discovery/types.go`,
      what: 'discovery.Source consts',
      read: (t, w) => goTypedConsts(t, w, 'Source'),
    },
    copies: [
      {
        file: SPEC,
        what: 'DiscoverySource',
        mode: 'exact',
        read: (t) => yamlSchemaLevelEnum(t, 'DiscoverySource'),
      },
    ],
  },

  'discovery.contentfield': {
    what: 'which completion field carried the probe answer',
    emit: { konst: 'PROBE_CONTENT_FIELDS', type: 'ProbeContentField' },
    source: {
      file: `${GO}/internal/discovery/types.go`,
      what: 'discovery.ContentField consts',
      read: (t, w) => goTypedConsts(t, w, 'ContentField'),
    },
    copies: [
      {
        file: SPEC,
        what: 'ProbedModel.content_field',
        mode: 'exact',
        read: (t) => yamlSchemaEnum(t, 'ProbedModel', 'content_field'),
      },
    ],
  },

  'model.virtualname': {
    what:
      'the non-model identifiers the UI may put in the `model` field to mean '
      + '"you choose" -- routing HINTS, lowercase, resolved server-side',
    source: {
      file: `${GO}/internal/server/server.go`,
      what: 'server.virtualModelNames',
      // These are the tier names in a different spelling ("gpt4o", not
      // "GPT-4o") for a different field, and nothing links the two. That is
      // worth knowing and is reported rather than fixed here: joining them is a
      // change to the chat request path.
      read: (t, w) => goStringKeyMap(t, w, 'virtualModelNames').filter(Boolean),
    },
    copies: [],
  },

  // FINISH.md P0-1160 — THE ENUM THAT WAS UNREGISTERED, SO THE GATE SAID
  // NOTHING.
  //
  // `claims.Perms` is ONE wire field and this product had been writing THREE
  // disjoint vocabularies into it: what the desktop OFFERED (chat:read,
  // chat:write, models:read, files:read, files:write), what a login MINTS
  // (read, write, admin) and what a route CONSULTS (admin, apikeys, files,
  // tools). The first and the third did not intersect at all.
  //
  // That is this gate's own shape -- P3-126 and P1-33 with different strings --
  // and it survived nine clean runs for one reason only: nobody had registered
  // it, and RULE 5 forbids a second copy of a REGISTERED vocabulary and says
  // nothing about an unregistered one. The gate's own "NOT CHECKED" section
  // names that limit in as many words. Registering it is the durable half of
  // the fix; the Go-side membership check is the immediate half.
  //
  // NO `emit` AND NO SPEC COPY, deliberately. authapi.CreateAPIKeyRequest --
  // the /api/v1 body that actually carries `scopes` -- has no schema in
  // openapi.yaml at all, so there is nothing there to gate yet and inventing
  // one here would mean regenerating api-types.ts and enums.ts in a wave where
  // another lane owns the auth schemas. The Go->TSX link is the one that was
  // broken and it is the one gated. Adding the spec copy is follow-on work and
  // is recorded as such rather than half-done.
  'apikey.scope': {
    what:
      'the scopes an API key or a token may carry in claims.Perms -- the only '
      + 'strings for which a route gate or a login path does anything',
    source: {
      file: `${GO}/internal/auth/scopes.go`,
      what: 'auth.GrantableScopes',
      read: (t, w) => goStringKeyMap(t, w, 'GrantableScopes'),
    },
    copies: [
      {
        file: `${DESKTOP}/apps/desktop/src/components/auth/APIKeyManager.tsx`,
        what: "the API-key panel's scope checkboxes",
        mode: 'subset',
        // `admin` is omitted because a checkbox that hands its bearer
        // administrator is not a checkbox; the server still refuses it to a
        // non-administrator, and an administrator who genuinely wants one can
        // ask the API by name. `manage_users` is omitted because it is minted
        // only by the OIDC role mapping and NO route consults it, so a box for
        // it would be a box that does nothing -- which is the defect this
        // whole entry exists to end, in miniature.
        //
        // Both omissions are declared rather than merely absent, so GROWING
        // auth.GrantableScopes fails here until somebody decides about the new
        // member instead of widening the gap by default.
        omits: ['admin', 'manage_users'],
        read: (t, w) => tsObjectArrayField(t, w, 'AVAILABLE_SCOPES', 'value'),
      },
    ],
  },
};

// ---------------------------------------------------------------------------
// RULE 4's exceptions: where `marking` and `stored` are allowed to disagree.
//
// This is an EXCUSE TABLE, not a member list, and it is printed on every run.
// The distinction is the one CI_STEPS_NOT_RUN_HERE draws in
// check-fresh-clone.mjs: an entry here is a recorded decision somebody has to
// defend, and a member that is merely absent is a FAILURE.
//
// An entry that is no longer needed also fails, so this table cannot outlive
// the drift it describes.
// ---------------------------------------------------------------------------
const PAIRING_EXCEPTIONS = [
  // EMPTY, and that is the finished state, not an unfinished one.
  //
  // It held one entry when this gate was written: CONFIDENTIAL was a member of
  // the STORED vocabulary (chat.ValidClassifications) and of no other layer.
  // 36C added it to the shared TypeScript enum, this gate's RULE 2 went red on
  // the next run because that made TypeScript disagree with
  // routingapi.ValidClassificationLevels, and the remaining half was closed by
  // adding CONFIDENTIAL to routingapi and to the three openapi.yaml enums that
  // describe a classification. FINISH.md P3-158 is finished.
  //
  // Leave the table here. RULE 4 fails on an entry that no longer describes a
  // real divergence, so an empty table costs nothing and is the honest shape
  // for the next person who needs one.
];

// ---------------------------------------------------------------------------
// RULE 5's registered literals.
//
// A literal listed here has been LOOKED AT and is not a copy of a vocabulary.
// Each entry names the file, the identifier and why. This list is short on
// purpose; a long one means the rule is being worked around instead of used.
// ---------------------------------------------------------------------------
const DISCOVERY_EXEMPT = [
  {
    file: `${DESKTOP}/apps/desktop/src/components/ui/classification-banner.tsx`,
    ident: 'ClassificationLevel',
    why:
      'THREE DISPLAY BUCKETS, NOT A WIRE VOCABULARY: UNCLASSIFIED | CUI | '
      + 'CLASSIFIED, where CLASSIFIED is a colour band covering everything at '
      + 'CONFIDENTIAL and above and is a member of no server enum. It also '
      + 'SHADOWS the canonical @rigrun/shared type of the same name, which is '
      + 'the exact readability hazard this gate is about -- but the component '
      + 'has ZERO callers (grep ClassificationBanner outside its own file), so '
      + 'renaming or deleting it is dead-export work and belongs to the wave '
      + 'that gates first-party exports with no caller. Reported, not fixed here.',
  },
  {
    file: `${DESKTOP}/apps/desktop/src/features/sidebar/settings-privacy-tab.tsx`,
    ident: 'ClassificationLevel',
    why:
      'The Privacy tab\'s session-marking selector offers UNCLASSIFIED | CUI | '
      + 'FOUO -- a real subset of the marking vocabulary with exact casing, '
      + 'which RULE 5 would accept on its own. It is listed because it too '
      + 'shadows the canonical @rigrun/shared name and a reader should find that '
      + 'written down rather than rediscover it.',
  },
];

// ===========================================================================
// RESOLUTION
// ===========================================================================
const eq = (a, b) => {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((x, i) => x === sb[i]);
};
const fmt = (xs) => `[${[...xs].map((x) => JSON.stringify(x)).join(', ')}]`;

const resolved = {};

// ---------------------------------------------------------------- RULE 1
for (const [id, v] of Object.entries(VOCABULARIES)) {
  const text = read(v.source.file);
  if (text === null) {
    fail(1, `${id}: source file ${v.source.file} does not exist. This gate is anchored on it.`);
    continue;
  }
  try {
    const members = v.source.read(text, v.source.file);
    resolved[id] = members;
  } catch (e) {
    fail(
      1,
      `${id}: could not read its SOURCE (${v.source.what}, ${v.source.file}).\n`
      + `        ${e.message}\n`
      + '      This is a failure and not a skip on purpose. The declaration was renamed,\n'
      + '      moved or reshaped; until this extractor is taught the new shape the gate\n'
      + '      is blind, and a blind gate that exits 0 is the defect this repository has\n'
      + '      filed five times (P0-88, P3-185, P0-128, P0-130, P3-195).'
    );
  }
}
if (!failures.some((f) => f.rule === 1)) {
  const lines = Object.entries(resolved).map(
    ([id, m]) => `${id} = ${m.length} member(s) ${fmt(m)}`
  );
  console.log(`  RULE 1  ok   ${lines.length} vocabulary source(s) read from Go`);
  for (const l of lines) console.log(`               ${l}`);
}

// ---------------------------------------------------------- RULES 2 and 3
let copiesChecked = 0;
for (const [id, v] of Object.entries(VOCABULARIES)) {
  const src = resolved[id];
  if (!src) continue;
  for (const c of v.copies) {
    const rule = c.file === SPEC ? 3 : 2;
    const text = read(c.file);
    if (text === null) {
      fail(rule, `${id}: registered copy ${c.what} lives in ${c.file}, which does not exist.`);
      continue;
    }
    // mode 'derived': the declaration IS the generated one. Nothing to compare
    // -- what has to hold is that the derivation is still in place.
    if (c.mode === 'derived') {
      copiesChecked++;
      const missing = c.expect.filter((re) => !re.test(text));
      if (missing.length) {
        fail(
          rule,
          `${id}: ${c.what} (${c.file}) is registered as DERIVED from the generated\n`
          + '      vocabulary, and it is not. Expected but did not find:\n'
          + missing.map((re) => `        ${re}`).join('\n') + '\n'
          + '      Somebody has replaced a generated list with a hand-written one. That is how\n'
          + '      every copy this gate exists to prevent got started. Restore the import, or --\n'
          + '      if the divergence is real -- change this entry to mode exact/subset and say why.'
        );
      }
      continue;
    }

    let got;
    try {
      got = c.read(text, c.file);
    } catch (e) {
      fail(
        rule,
        `${id}: could not read the registered copy ${c.what} (${c.file}).\n`
        + `        ${e.message}\n`
        + '      Teach the extractor the new shape, or delete the registry entry if the\n'
        + '      declaration is gone. Do not leave it unreadable.'
      );
      continue;
    }
    copiesChecked++;

    const bogus = got.filter((m) => !src.includes(m));
    if (bogus.length) {
      const nearly = bogus.filter((m) =>
        src.some((s) => s.toLowerCase().replace(/[-_ ]/g, '') === m.toLowerCase().replace(/[-_ ]/g, ''))
      );
      fail(
        rule,
        `${id}: ${c.what} (${c.file}) declares ${fmt(bogus)}, which ${v.source.what} does not.\n`
        + (nearly.length
          ? `        ${fmt(nearly)} differ from a real member only in case or separator.\n`
            + '        That is FINISH.md P3-126 exactly: an uppercase dialog against a\n'
            + '        lowercase server, where every value the control could send was refused.\n'
          : '')
        + `      Source: ${fmt(src)}`
      );
      continue;
    }

    if (c.mode === 'exact') {
      if (!eq(got, src)) {
        const missing = src.filter((m) => !got.includes(m));
        fail(
          rule,
          `${id}: ${c.what} (${c.file}) is registered EXACT and is missing ${fmt(missing)}.\n`
          + `        it has  ${fmt(got)}\n`
          + `        source  ${fmt(src)} (${v.source.what})\n`
          + '      Either add the members, or -- if the difference is deliberate -- change the\n'
          + '      registry entry to mode: \'subset\' and say in `omits` what it leaves out and why.'
        );
      }
      continue;
    }

    // subset
    const omits = c.omits ?? [];
    const actuallyMissing = src.filter((m) => !got.includes(m));
    const undeclared = actuallyMissing.filter((m) => !omits.includes(m));
    if (undeclared.length) {
      fail(
        rule,
        `${id}: ${c.what} (${c.file}) is a registered SUBSET and silently omits ${fmt(undeclared)}.\n`
        + `        declared omissions: ${fmt(omits)}\n`
        + `        source: ${fmt(src)} (${v.source.what})\n`
        + '      A subset has to name what it leaves out, so that GROWING the source forces a\n'
        + '      decision here instead of widening the gap by default. Add the member, or add\n'
        + '      it to `omits` with the reason on the line above.'
      );
    }
    const stale = omits.filter((m) => got.includes(m) || !src.includes(m));
    if (stale.length) {
      fail(
        rule,
        `${id}: ${c.what} (${c.file}) declares omissions ${fmt(stale)} that are not omissions.\n`
        + '      Either the member came back or the source dropped it. Delete the stale entry:\n'
        + '      an excuse that outlives its reason is how an exception table becomes a wall.'
      );
    }
  }
}
if (!failures.some((f) => f.rule === 2)) {
  console.log(`  RULE 2  ok   every registered Go re-declaration equals its source`);
}
if (!failures.some((f) => f.rule === 3)) {
  console.log(`  RULE 3  ok   every registered openapi.yaml enum agrees with Go (${copiesChecked} copies checked in total)`);
}

// ---------------------------------------------------------------- RULE 4
const stored = resolved['classification.stored'];
const marking = resolved['classification.marking'];
if (stored && marking) {
  const upper = stored.map((s) => s.toUpperCase());
  const usedExceptions = new Set();

  const missingFromMarking = upper.filter((m) => !marking.includes(m));
  for (const m of missingFromMarking) {
    const ex = PAIRING_EXCEPTIONS.find(
      (e) => e.member === m && e.missingFrom === 'classification.marking'
    );
    if (ex) { usedExceptions.add(ex); continue; }
    fail(
      4,
      `classification: the stored vocabulary has ${JSON.stringify(m.toLowerCase())} and the marking\n`
      + `      vocabulary has no ${JSON.stringify(m)}.\n`
      + '      These are one concept in two spellings. A member on one side and not the other is\n'
      + '      FINISH.md P3-158, and the two ways it has already been paid for are P0-99 (the\n'
      + '      client mapped its extra member onto a DIFFERENT server member and stamped\n'
      + '      CONFIDENTIAL on a FOUO conversation) and a plain 400 the user cannot act on.\n'
      + `      Fix: add it to routingapi.ValidClassificationLevels and to\n`
      + `      ${DESKTOP}/packages/shared/src/classification.ts, or record a\n`
      + '      PAIRING_EXCEPTIONS entry in this file saying why it may not exist.'
    );
  }

  const missingFromStored = marking.filter((m) => !upper.includes(m));
  for (const m of missingFromStored) {
    const ex = PAIRING_EXCEPTIONS.find(
      (e) => e.member === m && e.missingFrom === 'classification.stored'
    );
    if (ex) { usedExceptions.add(ex); continue; }
    fail(
      4,
      `classification: the marking vocabulary has ${JSON.stringify(m)} and the stored vocabulary\n`
      + `      has no ${JSON.stringify(m.toLowerCase())}. A marking the API accepts and the store\n`
      + '      cannot persist is a value that round-trips into a 400 after the user has already\n'
      + '      been told it is valid.'
    );
  }

  for (const ex of PAIRING_EXCEPTIONS) {
    if (!usedExceptions.has(ex)) {
      fail(
        4,
        `stale PAIRING_EXCEPTIONS entry: ${ex.member} is no longer missing from ${ex.missingFrom}.\n`
        + '      The drift it excused has been fixed. Delete the entry -- a gate whose excuse table\n'
        + '      outlives its excuses is one nobody reads.'
      );
    }
  }

  if (!failures.some((f) => f.rule === 4)) {
    console.log(
      `  RULE 4  ok   stored and marking are the same ${stored.length - PAIRING_EXCEPTIONS.length} member(s) in two spellings`
    );
    for (const ex of PAIRING_EXCEPTIONS) {
      console.log(`               EXCEPTION  ${ex.member} is in ${ex.inVocabulary} and not ${ex.missingFrom}`);
      console.log(`                          ${ex.why.replace(/\s+/g, ' ').slice(0, 500)}`);
    }
  }
}

// ---------------------------------------------------------------- RULE 5
//
// Extract every enum-shaped literal in the tracked tree and check it against
// the vocabularies. `git ls-files` rather than a walk, for the same reason
// check-licence.mjs gives: the question is about what is PUBLISHED, and a walk
// drags in node_modules and build output.
let tracked = [];
try {
  tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 128 * 1024 * 1024 })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
} catch (e) {
  fail(
    5,
    'could not run `git ls-files`, so RULE 5 could not scan anything.\n'
    + `        ${e.message}\n`
    + '      Reported as a FAILURE rather than a skip: a discovery rule that silently\n'
    + '      scans zero files is the same lie as a test that cannot fail.'
  );
}

// ---------------------------------------------------------------------------
// RULE 5 SUBJECT SELECTION -- FINISH.md P0-207.
//
// This used to be
//
//     const SCAN_EXT = /\.(ts|tsx|go|ya?ml)$/;
//     ...
//     if (!SCAN_EXT.test(rel) || SKIP_PATH.test(rel)) continue;   // BEFORE filesScanned++
//
// an ALLOWLIST of four extensions, skipped with a bare `continue` placed above
// the counter. So `.mjs`, `.cjs`, `.js`, `.jsx`, `.mts`, `.cts` and `.json`
// were not merely unscanned: they reached no counter, and RULE 5 then reported
// "N enum-shaped literal(s) in M tracked file(s)" where M was the number of
// files it had chosen to open. A reader finishes that line believing the tree
// was swept.
//
// It is a DENYLIST now, the shape .github/scripts/check-dangling-refs.mjs was
// repaired into last wave: a tracked file is READ unless a NAMED bucket claims
// it, every bucket is counted, every count prints, and the arithmetic has to
// close or RULE 5 reports that it could not check.
//
// WHAT THE BUCKETS EXCLUDE, stated rather than left to be discovered:
//
//   prose         a fenced `type Tier = 'a' | 'b'` in a Markdown document is an
//                 EXAMPLE. Reading it as a declaration makes every document
//                 that explains the vocabulary a violation of it.
//   gate-script   a gate quotes the vocabulary it enforces -- this file's own
//                 comments carry ["UNCLASSIFIED", "CUI", "FOUO", "SECRET",
//                 "TOP_SECRET"] verbatim, which is why `SELF` was exempt long
//                 before this change. Widening to `.mjs` made that one-file
//                 exemption a class, and a class needs a name and a count, not
//                 a longer list of filenames.
//   other-lang    Dart, Rust, Python, PowerShell, shell. The Go and YAML halves
//                 ARE read; every other language's enum declarations are
//                 outside every pattern `literalGroups` knows.
//   binary        containers whose bytes are not text, plus a NUL sniff for
//                 anything the extension list does not name.
//   build-output  node_modules, dist, .next, generated/ -- the old SKIP_PATH,
//                 now counted instead of silent. A generated copy of a
//                 vocabulary is its generator's problem (RULE 6 owns it).
// ---------------------------------------------------------------------------

const SELF = '.github/scripts/check-contract-enums.mjs';

/** @type {Array<{name: string, why: string, test: (rel: string) => boolean}>} */
const SCAN_SKIPS = [
  {
    name: 'build-output',
    why: 'dependencies, build products and generated sources; RULE 6 owns the generated copy',
    test: (r) => /(^|\/)(node_modules|dist|\.next|generated)(\/|$)/.test(r),
  },
  {
    name: 'binary',
    why: 'a container whose bytes are not text',
    test: (r) =>
      /\.(png|jpe?g|gif|bmp|ico|webp|avif|pdf|zip|gz|tgz|7z|xz|bz2|woff2?|ttf|otf|eot|mp[34]|wav|ogg|webm|mov|exe|dll|so|dylib|node|wasm|class|jar|bin|pptx?|docx?|xlsx?|db|sqlite3?|pyc|keystore|jks|p12|pfx|der|icns)$/i.test(
        r,
      ),
  },
  {
    name: 'lockfile',
    why: 'machine-written dependency pins',
    test: (r) => /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|Cargo\.lock)$/i.test(r),
  },
  {
    name: 'gate-script',
    why:
      'a gate quotes the vocabulary it enforces; reading its quotations as declarations '
      + 'makes every gate a violation of its own rule',
    test: (r) => r === SELF || /^\.github\/scripts\/|^rigrun-desktop\/scripts\//.test(r),
  },
  {
    name: 'prose',
    why: 'documentation. A fenced union type is an example, not a second declaration',
    test: (r) => /\.(md|mdx|markdown|txt|tex|rst|adoc)$/i.test(r),
  },
  {
    name: 'stylesheet-or-markup',
    why: 'CSS, HTML and SVG declare no enums',
    test: (r) => /\.(css|scss|sass|less|styl|html?|svg|ejs|hbs)$/i.test(r),
  },
  {
    name: 'other-language',
    why:
      'Dart, Rust, Python, PowerShell, shell and friends. Go and YAML ARE read; no other '
      + "language's declaration shapes are known to literalGroups",
    test: (r) =>
      /\.(sh|bash|zsh|ps1|psm1|bat|cmd|py|rb|rs|dart|java|kt|swift|cs|c|h|hpp|cc|cpp|m|mm|sql|pl|lua|r|nsh|nsi|proto|graphql|service|socket|timer|patch|diff|snap|log|mod|sum|plist|toml|ini|properties|csv|tsv|xml)$/i.test(
        r,
      )
      || /(^|\/)(Dockerfile|Makefile|Containerfile)(\.|$)/i.test(r),
  },
  {
    name: 'no-extension-or-dotfile',
    why: 'LICENSE, CODEOWNERS, .gitignore, .prettierrc -- settings and notices, not source',
    test: (r) => !r.split('/').pop().includes('.') || /(^|\/)\.[\w-]+$/.test(r),
  },
];

/** All enum-shaped literals in one file, as { ident, members }. */
function literalGroups(rel, text) {
  const groups = [];
  const push = (ident, members) => {
    const uniq = [...new Set(members.filter(Boolean))];
    if (uniq.length >= 2) groups.push({ ident, members: uniq });
  };

  // P0-207. `.json` reached this function for the first time when the subject
  // became a denylist. A JSON array of strings under one key is the same
  // declaration shape as a TypeScript `const X = [...]`, and it is how a
  // vocabulary gets copied into a fixture, a config or a seed file -- which is
  // exactly the copy RULE 5 exists to find. Objects are read for their VALUES
  // only, never their keys: a key is a field name, not a member.
  if (/\.jsonc?5?$/.test(rel)) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return groups; // a JSON file that does not parse is somebody else's gate
    }
    const visit = (node, ident) => {
      if (Array.isArray(node)) {
        push(ident, node.filter((x) => typeof x === 'string'));
        for (const x of node) if (x && typeof x === 'object') visit(x, ident);
        return;
      }
      if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) visit(v, k);
      }
    };
    visit(parsed, 'json');
    return groups;
  }

  if (/\.ya?ml$/.test(rel)) {
    for (const m of text.matchAll(/^(\s*)enum:\s*\[([^\]]*)\]/gm)) {
      push('enum', m[2].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')));
    }
    return groups;
  }

  if (/\.go$/.test(rel)) {
    for (const m of text.matchAll(/\bvar\s+(\w+)\s*=\s*map\[[^\]]*\]bool\s*\{/g)) {
      try {
        const body = blockAt(text, m.index);
        push(m[1], [...body.matchAll(/"([^"]*)"\s*:/g)].map((x) => x[1]));
      } catch { /* unbalanced: nothing to say about it here */ }
    }
    // Go `[]string{...}` is DELIBERATELY not scanned. It was, for one run, and
    // it produced 30 findings of which zero were defects: in Go this shape is
    // overwhelmingly a test table ("UNCLASSIFIED", "CUI", "SECRET",
    // "TOP SECRET" as INPUTS to ParseClassification, which is case-insensitive
    // and takes spaces). A rule whose output is thirty false positives is a
    // rule that gets deleted. Go's authoritative vocabularies are map[T]bool
    // validation sets and typed const blocks, and those are both read.
    return groups;
  }

  // TypeScript
  for (const m of text.matchAll(/\btype\s+(\w+)\s*=\s*((?:\s*'[^']*'\s*\|)+\s*'[^']*')/g)) {
    push(m[1], [...m[2].matchAll(/'([^']*)'/g)].map((x) => x[1]));
  }
  for (const m of text.matchAll(/\bconst\s+(\w+)\b[^=\n]*=\s*\[/g)) {
    let body;
    try {
      body = tsArrayAfterAssign(text, rel, m[1]);
    } catch {
      continue;
    }
    // An array OF OBJECTS is a value/label table, and its labels are prose. A
    // scan that read the labels too diluted the group below the majority
    // threshold and skipped it -- so CLASSIFICATION_OPTIONS, which is exactly
    // the kind of list this rule exists for, was silently not checked. Read
    // only the value-shaped fields.
    if (/\{\s*\w+\s*:/.test(body)) {
      const vals = [...body.matchAll(/\b(?:value|id|level|key|tier|classification)\s*:\s*'([^']*)'/g)]
        .map((x) => x[1]);
      push(m[1], vals);
      continue;
    }
    push(m[1], [...body.matchAll(/'([^']*)'/g)].map((x) => x[1]));
  }
  for (const m of text.matchAll(/\bconst\s+(\w+)\s*=\s*\{/g)) {
    try {
      const body = blockAt(text, m.index);
      const after = text.slice(m.index);
      if (!/\}\s*as const/.test(after.slice(0, body.length + 40))) continue;
      push(m[1], [...body.matchAll(/:\s*'([^']*)'/g)].map((x) => x[1]));
    } catch { /* unbalanced */ }
  }
  for (const m of text.matchAll(/z\.enum\(\[([^\]]*)\]\)/g)) {
    push('z.enum', [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]));
  }
  return groups;
}

const norm = (s) => s.toLowerCase().replace(/[-_ ]/g, '');
const registeredFiles = new Set();
for (const v of Object.values(VOCABULARIES)) {
  registeredFiles.add(v.source.file);
  for (const c of v.copies) registeredFiles.add(c.file);
}
const exemptKey = new Set(DISCOVERY_EXEMPT.map((e) => `${e.file}|${e.ident}`));

let groupsScanned = 0;
let filesScanned = 0;
/** P0-207. Every skip lands in a named bucket and every bucket prints. */
const scanSkips = new Map();
let scanUnreadable = 0;
let scanBinaryBytes = 0;
const bumpSkip = (n) => scanSkips.set(n, (scanSkips.get(n) ?? 0) + 1);
const exemptSeen = new Set();
for (const rel of tracked) {
  const hit = SCAN_SKIPS.find((b) => b.test(rel));
  if (hit) {
    bumpSkip(hit.name);
    continue;
  }
  const text = read(rel);
  if (text === null) {
    // In the index, unreadable in the working tree. Counted, because a file
    // that vanishes between `ls-files` and `readFileSync` is exactly the path
    // that would otherwise leave the arithmetic short with nothing said.
    scanUnreadable++;
    continue;
  }
  // The extension list above is an optimisation; this is the guarantee. A text
  // file this gate has never heard of is READ, and only actual NUL bytes stop
  // it -- which is the difference between a denylist and an allowlist wearing
  // one's clothes.
  if (text.includes('\x00')) {
    scanBinaryBytes++;
    continue;
  }
  filesScanned++;
  for (const g of literalGroups(rel, text)) {
    groupsScanned++;
    // WHICH vocabulary is this group MOSTLY made of?
    //
    // EXACT case wins over a normalised match, and that ordering is the whole
    // difference between a usable rule and a noisy one. `["UNCLASSIFIED",
    // "CUI", "FOUO", "SECRET", "TOP_SECRET"]` is an exact copy of the MARKING
    // vocabulary and a case-variant copy of the STORED one; scoring on
    // normalised hits alone reported every correct marking list in the tree as
    // a mis-cased classification bug. Only a group that matches NOTHING exactly
    // falls through to the normalised pass, and that is the group that has
    // genuinely drifted.
    let best = null;
    for (const [id, members] of Object.entries(resolved)) {
      const hits = g.members.filter((x) => members.includes(x)).length;
      if (hits >= 2 && hits * 2 >= g.members.length && (!best || hits > best.hits)) {
        best = { id, hits, members };
      }
    }
    if (!best) {
      for (const [id, members] of Object.entries(resolved)) {
        const set = new Set(members.map(norm));
        const hits = g.members.filter((x) => set.has(norm(x))).length;
        if (hits >= 2 && hits * 2 >= g.members.length && (!best || hits > best.hits)) {
          best = { id, hits, members };
        }
      }
    }
    if (!best) continue;

    const key = `${rel}|${g.ident}`;
    if (exemptKey.has(key)) { exemptSeen.add(key); continue; }
    if (registeredFiles.has(rel)) continue;   // RULES 2/3 already own this file

    const wrong = g.members.filter((x) => !best.members.includes(x));
    if (!wrong.length) continue;              // exact-cased subset: allowed

    const caseVariants = wrong.filter((x) => best.members.some((m) => norm(m) === norm(x)));
    fail(
      5,
      `${rel}: \`${g.ident}\` is a second declaration of the ${best.id} vocabulary and\n`
      + `        it does not agree with it. Offending members: ${fmt(wrong)}\n`
      + (caseVariants.length
        ? `        ${fmt(caseVariants)} differ from a real member only in case or separator.\n`
          + '        Every value that control can produce will be refused by the server. That is\n'
          + '        FINISH.md P3-126, and it shipped.\n'
        : '')
      + `      Vocabulary: ${fmt(best.members)}\n`
      + '      Fix, in order of preference:\n'
      + `        1. import the type from the GENERATED client (${GENERATED} or\n`
      + '           @rigrun/shared) instead of writing the values out again;\n'
      + '        2. register it in VOCABULARIES in this file, with mode exact or subset;\n'
      + '        3. if it genuinely is not this vocabulary, add a DISCOVERY_EXEMPT entry\n'
      + '           saying so -- and expect to defend it, the list is meant to stay short.'
    );
  }
}
for (const e of DISCOVERY_EXEMPT) {
  const key = `${e.file}|${e.ident}`;
  if (!exemptSeen.has(key)) {
    fail(
      5,
      `stale DISCOVERY_EXEMPT entry: ${e.ident} in ${e.file} no longer matches any\n`
      + '      vocabulary-shaped literal. It was renamed, deleted, or brought into line.\n'
      + '      Delete the entry.'
    );
  }
}
// P0-207. The count must equal the work: every tracked path is read, in a named
// bucket, unreadable, or NUL-bearing. If it does not close, a path is being
// dropped by no rule that says so and RULE 5 must not report a result.
{
  let accounted = filesScanned + scanUnreadable + scanBinaryBytes;
  for (const n of scanSkips.values()) accounted += n;
  if (accounted !== tracked.length) {
    console.error(
      `[check:contract-enums] COULD NOT CHECK: RULE 5 enumerated ${tracked.length} tracked
`
      + `  file(s) but accounted for ${accounted}. A path is being skipped by no rule that
`
      + '  says so, so the scanned total below would overstate the sweep. Exit 2.'
    );
    process.exit(2);
  }
}

/** The denominator, printed on every run. A total without one is a claim. */
const RULE5_SWEEP =
  `${filesScanned} read of ${tracked.length} tracked (`
  + [...scanSkips].map(([k, v]) => `${v} ${k}`).join(', ')
  + (scanUnreadable ? `, ${scanUnreadable} unreadable` : '')
  + (scanBinaryBytes ? `, ${scanBinaryBytes} binary-bytes` : '')
  + ')';

if (!failures.some((f) => f.rule === 5)) {
  console.log(
    `  RULE 5  ok   ${groupsScanned} enum-shaped literal(s) in ${RULE5_SWEEP}; `
    + 'no unregistered copy of a registered vocabulary'
  );
  for (const e of DISCOVERY_EXEMPT) {
    console.log(`               EXEMPT  ${e.ident} in ${e.file}`);
  }
}

// ---------------------------------------------------------------- RULE 6
//
// The runtime arrays. openapi-typescript emits TYPES, and a TypeScript union
// cannot be enumerated at runtime, so anything that has to RENDER the list --
// a dropdown, a set of switches -- needs values. Generating them from the same
// openapi.yaml keeps that list on the generated side of the line instead of
// starting copy number five.
function generate(specText) {
  const body = [];
  for (const [id, v] of Object.entries(VOCABULARIES)) {
    if (!v.emit) continue;
    const specCopy = v.copies.find((c) => c.file === SPEC && c.mode === 'exact');
    if (!specCopy) continue;
    let members;
    try {
      members = specCopy.read(specText, SPEC);
    } catch {
      return null;
    }
    const { konst, type } = v.emit;
    body.push(
      `/**\n`
      + ` * ${v.what}.\n`
      + ` *\n`
      + ` * Generated from ${SPEC} (${specCopy.what}), which\n`
      + ` * .github/scripts/check-contract-enums.mjs gates against ${v.source.what}.\n`
      + ` */\n`
      + `export const ${konst} = [\n`
      + members.map((m) => `  ${JSON.stringify(m)},`).join('\n')
      + `\n] as const;\n\n`
      + `export type ${type} = (typeof ${konst})[number];\n`
    );
  }
  // Built as an array of lines rather than concatenated `...\n` strings, and
  // that is not style. check-licence.mjs RULE 2 reads every
  // SPDX-License-Identifier in every tracked file, and its identifier pattern
  // stops at a quote but not at a backslash -- so `'...AGPL-3.0-or-later\n'`
  // was read as a file declaring the licence `AGPL-3.0-or-later\n`, which
  // matches nothing, and the licence gate went red on this generator. A line
  // array puts a quote where the identifier ends.
  const header = [
    '// Copyright (c) 2024-2026 Jesse Morgan',
    '// SPDX-License-Identifier: AGPL-3.0-or-later',
    '//',
    '// GENERATED FILE -- DO NOT EDIT.',
    '//',
    '// Regenerate:  node .github/scripts/check-contract-enums.mjs --write',
    `// Source:      ${SPEC}`,
    '//',
    '// packages/shared/src/generated/api-types.ts already carries these as UNION',
    '// TYPES. This file carries the same values at RUNTIME, because a TypeScript',
    '// union cannot be enumerated and a control that renders one option per member',
    '// needs an array. Hand-writing that array is how this repository ended up with',
    '// four copies of the tier names and three of the classification markings.',
    '',
    '',
  ];
  return header.join('\n') + body.join('\n');
}

const specText = read(SPEC);
if (specText === null) {
  fail(6, `${SPEC} does not exist.`);
} else {
  const fresh = generate(specText);
  if (fresh === null) {
    fail(6, 'the generator could not read one of the spec enums it emits. See RULE 3.');
  } else if (WRITE) {
    writeFileSync(join(ROOT, GENERATED), fresh, 'utf8');
    console.log(`  RULE 6  ..   wrote ${GENERATED}`);
  } else {
    const committed = read(GENERATED);
    const normLf = (s) => (s ?? '').replace(/\r\n/g, '\n');
    if (committed === null) {
      fail(6, `${GENERATED} is missing. Run: node ${SELF} --write`);
    } else if (normLf(committed) !== normLf(fresh)) {
      fail(
        6,
        `${GENERATED} is not what the generator produces from ${SPEC} right now.\n`
        + `      Run:  node ${SELF} --write\n`
        + '      A generated file that has drifted from its source is the P1-42 defect, and it\n'
        + '      is invisible without this check: the file compiles, the types resolve, and it\n'
        + '      simply describes a server from some earlier week.'
      );
    } else {
      console.log(`  RULE 6  ok   ${GENERATED} matches its source`);
    }
  }
}

// ===========================================================================
console.log('');
if (REPORT) {
  console.log('[check:contract-enums] --report: findings printed, exit 0 by request');
  for (const f of failures) console.log(`  RULE ${f.rule}  !!   ${f.msg}`);
  process.exit(0);
}
if (failures.length) {
  console.error(`[check:contract-enums] FAILED -- ${failures.length} violation(s)\n`);
  for (const f of failures) console.error(`  RULE ${f.rule}  FAIL  ${f.msg}\n`);
  console.error(
    'One vocabulary, one declaration. Ten waves have fixed instances of this defect\n'
    + 'class one at a time; this gate is what stops the eleventh.'
  );
  process.exit(1);
}
console.log('[check:contract-enums] OK -- every REGISTERED STRING vocabulary has one source and no silent copy.');
for (const n of notes) console.log(n);

// FINISH.md P0-1013. The limits below are copied from this file's own header,
// where they have been correct and unread since the gate was written. Every
// field-level finding in the wave 56 cold review lives inside the first bullet.
// A header comment is read once, by whoever edits the gate; the OK line is read
// every run, by everyone, and it is the line that forms the belief.
printCoverageNote('check:contract-enums', [
  'ONLY STRING ENUMS. Object SHAPES, field presence and required-ness are untouched.\n'
    + 'P3-193 (a create-response literal omitting four fields convToResponse returns; PUT and\n'
    + 'PATCH disagreeing about which fields exist) and P3-177 (two export handlers answering\n'
    + 'one URL with different JSON shapes) are the same defect CLASS and pass this gate.',
  'ONLY THE REGISTERED VOCABULARIES. [healthy, degraded, unhealthy], [admin, analyst,\n'
    + 'operator, viewer], [ollama, anthropic, openai] and roughly thirty other openapi enums\n'
    + 'have no registered Go source, so RULE 3 says nothing about them.',
  'NUMERIC ENUMS, everywhere.',
  'A SECOND COPY OF AN UNREGISTERED VOCABULARY. RULE 5 forbids a second copy of a\n'
    + 'REGISTERED one only.',
]);
