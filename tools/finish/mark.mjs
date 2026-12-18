// Set an item's status, and optionally append a note, without corrupting the row.
//
// This exists because I corrupted a row by hand. The update was
// `cells[5] = ' done '`, which assumes every row has exactly six cells — and one
// item's text quoted a log record containing raw `|` characters, so that row had
// fourteen. The write landed in the middle of the item text and the real status
// stayed `todo`, which is the worst of both outcomes: the ledger looked edited
// and reported the wrong thing.
//
// Two rules, both enforced below. The status is the LAST cell, found from the
// right, never a fixed index. And any `|` in an appended note is escaped, so a
// note can never add a column.
//
// Usage:
//   node tools/finish/mark.mjs P0-23 done
//   node tools/finish/mark.mjs P0-23 done "note appended to the item column"
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEDGER = path.resolve(HERE, '..', '..', 'FINISH.md');
const STATUSES = ['todo', 'doing', 'done', 'blocked', 'dropped'];

const [id, status, note] = process.argv.slice(2);

if (!id || !status) {
  console.error('usage: node tools/finish/mark.mjs <id> <status> [note]');
  process.exit(1);
}
if (!STATUSES.includes(status)) {
  console.error(`status must be one of: ${STATUSES.join(', ')}`);
  process.exit(1);
}

const lines = fs.readFileSync(LEDGER, 'utf8').split('\n');
let hits = 0;

for (let i = 0; i < lines.length; i++) {
  if (!lines[i].startsWith(`| ${id} |`)) continue;
  hits++;

  const line = lines[i].replace(/\s+$/, '');
  // A table row starts and ends with a delimiter, so the split has an empty
  // first and last element. The status is the cell before the trailing empty.
  const cells = line.split('|');
  const statusIdx = cells.length - 2;
  const before = cells[statusIdx].trim();

  cells[statusIdx] = ` ${status} `;

  if (note) {
    // The item column is index 2. Escaping the note is what keeps a quoted log
    // line — the thing that broke this in the first place — from adding cells.
    const safe = note.replace(/\|/g, '\\|').trim();
    cells[2] = `${cells[2].replace(/\s+$/, '')} ${safe} `;
  }

  lines[i] = cells.join('|');
  console.log(`${id}: ${before} -> ${status}${note ? ' (+note)' : ''}`);
}

if (hits === 0) {
  console.error(`no row with id ${id}`);
  process.exit(1);
}
if (hits > 1) {
  console.error(`! ${hits} rows share the id ${id}; all were updated`);
}

fs.writeFileSync(LEDGER, lines.join('\n'));
