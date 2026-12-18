const fs = require('fs');
const path = require('path');

const reportFile = process.argv[2] || 'tests/model-quality/results/report-2026-02-27_07-57-38.json';
const r = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
const fails = r.models[0].results.filter(t => !t.passed);

console.log(`\n=== ${fails.length} FAILURES ===\n`);

for (const f of fails) {
  const resp = (f.response || '(empty)').slice(0, 200).replace(/\n/g, ' ');
  const failedAsserts = (f.assertions || []).filter(a => !a.passed).map(a => `${a.type}=${JSON.stringify(a.expected)}`).join(', ');
  console.log(`[${f.testId}] ${f.tokens} tok, ${(f.elapsedMs/1000).toFixed(1)}s`);
  console.log(`  Response: ${resp}`);
  if (failedAsserts) console.log(`  Failed: ${failedAsserts}`);
  if (f.error) console.log(`  Error: ${f.error.slice(0, 200)}`);
  console.log();
}
