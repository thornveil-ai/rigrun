// Read FINISH.md and report where the work stands.
//
// The ledger is the source of truth and it is markdown, because it has to be
// readable by a person mid-session and editable without tooling. This just
// parses it back out so progress can be checked in one command instead of
// re-reading a long document and re-deriving the same summary — which is
// exactly the drift this file exists to prevent.
//
// Usage:
//   node tools/finish/status.mjs            rollup by phase
//   node tools/finish/status.mjs --next     the next few items to pick up
//   node tools/finish/status.mjs --open     every unfinished item
//   node tools/finish/status.mjs P0         one phase in detail
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEDGER = path.resolve(HERE, '..', '..', 'FINISH.md');

const STATUSES = ['todo', 'doing', 'done', 'blocked', 'dropped'];

function parse() {
  if (!fs.existsSync(LEDGER)) {
    console.error(`no ledger at ${LEDGER}`);
    process.exit(1);
  }
  const lines = fs.readFileSync(LEDGER, 'utf8').split('\n');
  const items = [];
  const malformed = [];
  const misfiled = [];
  const PHASE_TITLES = {};
  let phase = null;
  let phaseTitle = null;

  for (const line of lines) {
    const head = line.match(/^##\s+(P\d)\s+—\s+(.+)$/);
    if (head) {
      phase = head[1];
      phaseTitle = head[2].trim();
      PHASE_TITLES[phase] = phaseTitle;
      continue;
    }
    // A row: | P0-1 | item | where | verify | status |
    const row = line.match(/^\|\s*(P\d-\d+)\s*\|(.+)\|\s*([a-z]+)\s*\|\s*$/);
    if (!row) {
      // A row that looks like an item but does not parse must never be dropped
      // in silence. An agent once wrote a whole caveat paragraph into the status
      // cell; the row stopped matching and the item vanished from the ledger
      // entirely, which is worse than showing a wrong status. Prose belongs in
      // the item column; the status column is one bare word.
      const looksLikeItem = line.match(/^\|\s*(P\d-\d+)\s*\|/);
      if (looksLikeItem) {
        malformed.push(looksLikeItem[1]);
      }
      continue;
    }
    const id = row[1];
    const cols = row[2].split('|').map((c) => c.trim());
    const status = row[3];
    if (!STATUSES.includes(status)) {
      console.error(`  ! ${id} has an unrecognised status "${status}"`);
    }
    // Phase comes from the ID, not from where the row happens to sit.
    //
    // It used to come from the last heading seen while scanning, which is fine
    // until a follow-up item is filed next to the item that produced it —
    // exactly what happens when fixing one thing uncovers another. Several
    // P1 rows were filed inside the P0 section and silently counted as P0,
    // so the rollup reported a phase that was larger and less finished than
    // it really was. The ID is the fact; the position is a convenience.
    const idPhase = id.split('-')[0];
    if (phase && idPhase !== phase) {
      misfiled.push(`${id} sits under ${phase}`);
    }
    items.push({
      id,
      phase: idPhase,
      phaseTitle: PHASE_TITLES[idPhase] ?? phaseTitle,
      // The first column is the item; keep it short for the rollup.
      what: (cols[0] || '').replace(/\s+/g, ' ').trim(),
      where: (cols[1] || '').trim(),
      verify: (cols[2] || '').trim(),
      status,
    });
  }
  // Titles resolve in a second pass: a row filed under another phase's heading
  // is parsed before its own heading has been seen, so the map is only complete
  // once the whole file has been read.
  for (const item of items) {
    if (PHASE_TITLES[item.phase]) item.phaseTitle = PHASE_TITLES[item.phase];
  }

  if (misfiled.length > 0) {
    // Not an error — the ID wins and the count is right. But say it, because a
    // row filed under the wrong heading is hard to find by eye.
    console.error(`
  note: ${misfiled.length} row(s) filed under another phase's heading: ${misfiled.join(', ')}
`);
  }
  if (malformed.length > 0) {
    console.error(
      `
  ! ${malformed.length} row(s) do not parse and are NOT counted: ${malformed.join(', ')}` +
        `
    The status column must be one bare word (todo|doing|done|blocked|dropped).
`,
    );
  }
  return items;
}

function bar(done, total, width = 24) {
  const filled = total === 0 ? 0 : Math.round((done / total) * width);
  return '█'.repeat(filled) + '·'.repeat(width - filled);
}

const items = parse();
const arg = process.argv[2];

if (arg === '--next') {
  // Phase order is priority order; within a phase, ledger order.
  const next = items.filter((i) => i.status === 'doing').concat(items.filter((i) => i.status === 'todo'));
  console.log('\nNext up:\n');
  for (const i of next.slice(0, 5)) {
    console.log(`  ${i.id}  [${i.status}]  ${i.what.slice(0, 96)}`);
    console.log(`         where:  ${i.where.slice(0, 96)}`);
    console.log(`         proof:  ${i.verify.slice(0, 96)}\n`);
  }
  process.exit(0);
}

if (arg === '--open') {
  const open = items.filter((i) => i.status !== 'done' && i.status !== 'dropped');
  console.log(`\n${open.length} open of ${items.length}\n`);
  for (const i of open) console.log(`  ${i.id}  [${i.status}]  ${i.what.slice(0, 100)}`);
  console.log();
  process.exit(0);
}

if (arg && /^P\d$/.test(arg)) {
  const inPhase = items.filter((i) => i.phase === arg);
  if (inPhase.length === 0) {
    console.error(`no phase ${arg}`);
    process.exit(1);
  }
  console.log(`\n${arg} — ${inPhase[0].phaseTitle}\n`);
  for (const i of inPhase) {
    console.log(`  ${i.id}  [${i.status}]`);
    console.log(`    ${i.what}`);
    console.log(`    where: ${i.where}`);
    console.log(`    proof: ${i.verify}\n`);
  }
  process.exit(0);
}

// Default: rollup.
const phases = [...new Set(items.map((i) => i.phase))];
console.log('\nRigRun — finishing\n');
let allDone = 0;
for (const p of phases) {
  const inPhase = items.filter((i) => i.phase === p);
  const counted = inPhase.filter((i) => i.status !== 'dropped');
  const done = counted.filter((i) => i.status === 'done').length;
  const doing = inPhase.filter((i) => i.status === 'doing').length;
  const blocked = inPhase.filter((i) => i.status === 'blocked').length;
  allDone += done;
  const extra = [
    doing ? `${doing} in flight` : '',
    blocked ? `${blocked} blocked` : '',
  ].filter(Boolean).join(', ');
  console.log(
    `  ${p}  ${bar(done, counted.length)}  ${String(done).padStart(2)}/${counted.length}  ` +
      `${inPhase[0].phaseTitle}${extra ? `  (${extra})` : ''}`,
  );
}
const counted = items.filter((i) => i.status !== 'dropped');
console.log(`\n  total ${allDone}/${counted.length}\n`);
console.log('  node tools/finish/status.mjs --next   what to pick up');
console.log('  node tools/finish/status.mjs --open   everything unfinished');
console.log('  node tools/finish/status.mjs P0       one phase in detail\n');
