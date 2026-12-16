// Have the local models review the captured app, and write the report.
//
// The capture stage gathers evidence and decides nothing. This stage judges it,
// and the judging is done by whatever model server the operator points it at
// rather than by a cloud model, for the same reason the build loop works that
// way: the expensive part is looking at sixteen screenshots carefully, and
// looking is cheap on your own hardware.
//
// TWO REVIEWERS, DELIBERATELY DIFFERENT QUESTIONS. Both are configured through
// the environment — see resolveEndpoint() below, and FINISH.md P0-151 for why
// this file no longer names a host, a model or a port. It used to describe one
// maintainer's private serving layout, which is a network map, not
// documentation.
//
//   RIGRUN_QA_VISION_*  must be a MULTIMODAL model. It is shown the SCREENSHOT
//   and asked only what eyes can judge — is anything unreadable, misaligned,
//   clipped, or does the screen look broken. It is not asked about anything the
//   DOM already states, because a model guessing at markup from pixels invents
//   defects.
//
//   RIGRUN_QA_ANALYST_* is shown the STRUCTURAL findings, console errors and
//   failed requests as text, and asked which of them actually matter to a user.
//   A list of forty accessibility notes nobody triages is noise; the value is in
//   the ranking. A text-only model is fine here.
//
// Then the findings are merged into one report a person can act on. Nothing here
// invents a defect: every line traces to a screenshot or a recorded fact.
//
// FINISH.md P4-2. That last sentence used to be an aspiration this file did not
// enforce, and it was false twice over:
//
//   - The prose was written beside the data instead of out of it. A published
//     report claimed "Model: Auto on 15 of 16 screens" where its own shots.json
//     said 2, and "Conversation actions on all 16" where the data said 8.
//     Nothing checked, so nothing complained.
//   - Every count was over `shots.length`, which included shots that were never
//     captured. A screen the collector failed to reach arrived as a zero and
//     was averaged in as clean.
//
// So `summarize()` in ./evidence.mjs is now the ONLY source of a number about
// this run, and `verifyClaims()` reads the finished markdown back and checks
// every "N of M" in it against that source before the file is written. A
// generated claim that fails is a bug in this file and throws. A claim in the
// reviewer's own prose that fails is struck through and listed, because the
// reviewer did say it, and the reader has to be able to see both that it was
// said and that the evidence does not carry it.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { openEnvelope, summarize, verifyClaims, annotateClaims, coverageLines } from './evidence.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const ROOT = process.argv[2] || path.resolve(HERE, '..', '..');
const EVIDENCE = path.join(ROOT, 'qa-reports', 'evidence');
const REPORT = path.join(ROOT, 'qa-reports', 'frontend-qa.md');

/**
 * The model endpoints this tool reviews against are the OPERATOR'S, not the
 * project's. They used to be two hardcoded literals pointing at a maintainer's
 * private tailnet address, with the internal serving layout (which model on
 * which port) published alongside them -- see FINISH.md P0-151. A contributor
 * who ran `npm run qa:review` fired at someone else's machine and got a
 * confusing failure.
 *
 * There is deliberately NO DEFAULT HOST. A default here would be the exact
 * shape this repo bans: a hardcoded value that makes an unconfigured tool look
 * configured. Unset config is not a degraded run, it is a run that cannot
 * happen, and it exits 2 -- the code this project reserves for 'could not
 * check', distinct from 1 ('checked, and your code is wrong').
 *
 * @param {string} role   human name for the endpoint, used in the message
 * @param {string} prefix env-var prefix, e.g. RIGRUN_QA_VISION
 * @param {Record<string, string | undefined>} [env] the environment to read.
 *   Typed as a plain string map rather than inferred from the `process.env`
 *   default: a caller passing `{}` to prove the unconfigured case is the
 *   POINT of this function, and NodeJS.ProcessEnv requires NODE_ENV, so the
 *   inferred type rejected exactly the test that matters.
 */
export function resolveEndpoint(role, prefix, env = process.env) {
  const url = env[prefix + '_URL'];
  const model = env[prefix + '_MODEL'];
  const missing = [];
  if (!url) missing.push(prefix + '_URL');
  if (!model) missing.push(prefix + '_MODEL');
  if (missing.length) {
    const e = new Error(
      'qa-review: the ' + role + ' endpoint is not configured. Set ' +
        missing.join(' and ') +
        '. This tool reviews against your own model server and ships no default host.',
    );
    e.code = 'QA_ENDPOINT_UNSET';
    throw e;
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    const e = new Error('qa-review: ' + prefix + '_URL is not a URL: ' + JSON.stringify(url));
    e.code = 'QA_ENDPOINT_BAD_URL';
    throw e;
  }
  if (parsed.protocol !== 'http:') {
    const e = new Error(
      'qa-review: ' + prefix + '_URL must be http:// because this client speaks plain http; got ' +
        parsed.protocol,
    );
    e.code = 'QA_ENDPOINT_BAD_SCHEME';
    throw e;
  }
  return { host: parsed.hostname, port: Number(parsed.port) || 80, model };
}

let VISION;
let ANALYST;

function chat(ep, messages, maxTokens = 1200) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      model: ep.model,
      messages,
      max_tokens: maxTokens,
      temperature: 0.2,
    });
    const req = http.request(
      {
        host: ep.host,
        port: ep.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: 300000,
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(buf);
            if (parsed.error) return reject(new Error(parsed.error.message || 'model error'));
            resolve((parsed.choices?.[0]?.message?.content || '').trim());
          } catch {
            reject(new Error(`bad response: ${buf.slice(0, 200)}`));
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.write(body);
    req.end();
  });
}

const VISION_SYSTEM = `You review screenshots of a desktop application and report ONLY what is visible.

You are one half of a review. Everything the page's markup states — missing labels, heading order, tap target sizes — is being checked separately by a tool that reads the DOM, and you must not guess at any of it from pixels. Your half is what only eyes can judge.

Report a problem when you can see it:
- text that is unreadable against its background, or too low contrast to read comfortably
- text or controls clipped, overlapping, or running off the edge
- layout that is visibly broken, misaligned, or lopsided
- an element that looks unfinished, empty where content was clearly intended, or like a loading state that never resolved
- anything that would make a user think the application is broken

Rules:
- Report what you SEE. If you are unsure whether something is a defect, say so plainly rather than asserting it.
- Do not invent problems to fill a list. "Nothing visibly wrong" is a valid and useful answer, and a short honest report is worth more than a long speculative one.
- Do not comment on colour taste, branding, or wording style. Broken, unreadable, or unfinished only.
- Be specific about WHERE: name the region and what is in it.

Answer in at most 5 short bullet points. If nothing is wrong, reply exactly: CLEAN`;

const ANALYST_SYSTEM = `You triage frontend defects for an engineer who has limited time.

You are given machine-detected findings from a real application: controls with no accessible name, tap targets below the minimum size, skipped heading levels, horizontal overflow, console errors, and failed network requests. All of them are FACTS — a tool measured them. Your job is not to verify them; it is to say which ones matter and why.

For each group of findings, decide:
- who it hurts and how badly (a keyboard or screen reader user, a touch user, everyone)
- whether it is one root cause appearing many times, or many separate problems
- what the fix probably is, in one line

Rank ruthlessly. An engineer who reads the first three items should be fixing the three things that matter most. Say plainly when something is cosmetic or not worth fixing — an unranked list of everything is the same as no list.

Do not repeat the raw findings back. Interpret them.`;

/**
 * Flatten one observation into the shape the reviewers are given.
 *
 * Only ever called on an OBSERVED one. `data` is null when a shot's readbacks
 * disagreed with what it was asked to be, and spreading null here would quietly
 * produce an object with an id, an intent and no measurements — which is
 * precisely the "confident zero" this pipeline exists to stop making.
 */
function asShot(o) {
  if (!o.observed || !o.data) {
    throw new Error(`qa-review: ${o.id} was not observed and has no measurements to read`);
  }
  return { id: o.id, ...o.meta, ...o.data };
}

async function reviewScreenshot(shot) {
  const file = path.join(ROOT, shot.file);
  if (!shot.file || !fs.existsSync(file)) {
    // The evidence says this was captured and the file is gone. Not
    // "(not captured)" — that reads like a known, tidy absence. Something is
    // wrong between the collector and here, and it should look wrong.
    throw new Error(`qa-review: ${shot.id} is recorded as observed but ${file} does not exist`);
  }
  const b64 = fs.readFileSync(file).toString('base64');

  const visual = await chat(
    VISION,
    [
      { role: 'system', content: VISION_SYSTEM },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              `This is the "${shot.state}" screen of a desktop AI application, ` +
              `in ${shot.theme} theme at ${shot.viewport} size.\n\n` +
              `WHAT THIS SCREEN IS FOR: ${shot.intent}\n\n` +
              `Judge it against that purpose. What, if anything, is visibly wrong?`,
          },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
        ],
      },
    ],
    700,
  ).catch((e) => `(review failed: ${e.message})`);

  return { id: shot.id, visual };
}

async function main() {
  try {
    VISION = resolveEndpoint('vision', 'RIGRUN_QA_VISION');
    ANALYST = resolveEndpoint('analyst', 'RIGRUN_QA_ANALYST');
  } catch (e) {
    if (String(e.code || '').startsWith('QA_ENDPOINT_')) {
      console.error(e.message);
      process.exit(2);
    }
    throw e;
  }
  const shotsPath = path.join(EVIDENCE, 'shots.json');
  if (!fs.existsSync(shotsPath)) {
    console.error(`no evidence at ${shotsPath} — run the capture spec first`);
    process.exit(1);
  }
  const env = openEnvelope(JSON.parse(fs.readFileSync(shotsPath, 'utf8')));
  const facts = summarize(env);

  // Nothing observed is not a clean report, and it must not be able to become
  // one. Writing "0 findings" out of an empty capture is the single cheapest
  // way this pipeline could lie.
  if (facts.observed === 0) {
    console.error(
      `every one of the ${facts.total} planned screens failed its readbacks — there is nothing to review.\n` +
        Object.entries(facts.byUnmetReason)
          .map(([k, n]) => `  ${n}x ${k}`)
          .join('\n'),
    );
    process.exit(1);
  }

  const shots = env.observations.filter((o) => o.observed).map(asShot);
  const missed = env.observations.filter((o) => !o.observed);
  console.log(`reviewing ${shots.length} of ${facts.total} screens with ${VISION.model} + ${ANALYST.model}`);
  for (const m of missed) console.log(`  skipping ${m.id} — not observed: ${m.unmet.join('; ')}`);

  // Visual pass, one screen at a time.
  //
  // Serial rather than parallel: three roles already share one card, and a
  // burst of sixteen vision requests would queue anyway while making the
  // failure modes harder to read.
  const visuals = [];
  for (const shot of shots) {
    process.stdout.write(`  looking at ${shot.id} ... `);
    const r = await reviewScreenshot(shot);
    const clean = /^CLEAN\b/i.test(r.visual.trim());
    console.log(clean ? 'clean' : `${r.visual.split('\n').filter((l) => l.trim()).length} note(s)`);
    visuals.push({ ...r, clean });
  }

  // Structural pass: one call over everything, because the ranking question is
  // about the SET — which of these is one root cause repeated sixteen times.
  const structural = {};
  for (const s of shots) {
    for (const issue of s.structural) {
      const key = `${issue.kind}: ${issue.detail}`;
      structural[key] = (structural[key] || 0) + 1;
    }
  }
  // Errors from the DELIBERATELY broken state are not evidence about the app.
  //
  // One state exists to check how the interface behaves with its backend
  // unreachable, so every request in it fails on purpose. Pooling those with
  // the rest told the reviewer the backend was down, and it ranked "App is
  // broken for everyone" as the top finding — of an app whose health endpoints
  // both answer 200. The model was not wrong; it was given a false fact, the
  // same way the skip-link measurement was false.
  //
  // Counted separately and labelled, so a genuine failure in a working state
  // still surfaces and an intentional one cannot masquerade as it.
  const OFFLINE = 'backend-offline';
  const consoleErrors = {};
  const failures = {};
  let offlineNoise = 0;
  for (const s of shots) {
    if (s.state === OFFLINE) {
      offlineNoise += s.consoleErrors.length + s.failedRequests.length;
      continue;
    }
    for (const e of s.consoleErrors) consoleErrors[e] = (consoleErrors[e] || 0) + 1;
    for (const f of s.failedRequests) failures[f] = (failures[f] || 0) + 1;
  }

  const evidenceText = [
    // The denominator is derived, not typed. It used to read "of the 16
    // captured screens" as a literal, which stayed 16 while the real number
    // moved — telling the reviewer that a finding on 2 screens was rarer than
    // it was.
    `STRUCTURAL FINDINGS (count = how many of the ${shots.length} observed screens showed it):`,
    ...Object.entries(structural)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `  ${n}x  ${k}`),
    '',
    'CONSOLE ERRORS:',
    ...Object.entries(consoleErrors)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([k, n]) => `  ${n}x  ${k}`),
    '',
    `(${offlineNoise} further errors came from the deliberately offline test state and are excluded — they are expected, not defects.)`,
    '',
    'FAILED REQUESTS (from states where the backend was reachable):',
    ...Object.entries(failures)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([k, n]) => `  ${n}x  ${k}`),
  ].join('\n');

  console.log('  triaging structural findings ...');
  const triage = await chat(
    ANALYST,
    [
      { role: 'system', content: ANALYST_SYSTEM },
      { role: 'user', content: evidenceText },
    ],
    1800,
  ).catch((e) => `(triage failed: ${e.message})`);

  // ---- claim check -------------------------------------------------------
  //
  // Two populations, judged differently on purpose.
  //
  // The reviewers' own prose is quoted, so an unsupported count in it is struck
  // through and listed rather than deleted: the reader needs to see both that
  // it was said and that the evidence does not carry it. Editing a quote until
  // it is defensible produces a document that looks authored and is not.
  //
  // Anything THIS file generates is different. A wrong number here is not an
  // opinion, it is a bug in the report writer, and the only correct response is
  // to refuse to write the file.
  const noted = visuals.filter((v) => !v.clean && !v.visual.startsWith('('));

  // Every count this run legitimately produced. The checker needs them, or a
  // true sentence gets struck through — and a checker that cries wolf is one
  // more thing people learn to skip.
  const derivedCounts = [
    shots.length,
    missed.length,
    noted.length,
    visuals.length,
    offlineNoise,
    ...Object.values(structural),
    ...Object.values(consoleErrors),
    ...Object.values(failures),
  ];

  const authored = [triage, ...visuals.map((v) => v.visual)].join('\n\n');
  const authoredProblems = verifyClaims(authored, facts, derivedCounts);
  for (const p of authoredProblems) {
    console.warn(`  unsupported claim in review prose: "${p.claim}" — ${p.why}`);
  }
  const fix = (text) => annotateClaims(text, authoredProblems);

  // ---- report ------------------------------------------------------------
  const lines = [];
  // Everything this file writes itself, kept separately so its arithmetic can
  // be checked without the reviewers' quoted text getting in the way.
  const generated = [];
  const say = (line) => {
    lines.push(line);
    generated.push(line);
  };
  const quote = (text) => lines.push(text);

  say('# RigRun frontend QA');
  say('');
  for (const l of coverageLines(facts)) say(l);
  say('');
  // The MODEL names are reported because a reader has to know what judged the
  // screenshots. The HOSTS are not: this report is a publishable artefact, and
  // where the operator runs their model server is theirs (FINISH.md P0-151).
  say(
    `Visual review by \`${VISION.model}\`; triage by \`${ANALYST.model}\`. ` +
      'Both served by the endpoints RIGRUN_QA_VISION_URL and RIGRUN_QA_ANALYST_URL name.'
  );
  say('');
  say(
    '> Every line below traces to a screenshot or a recorded fact. The visual reviewer ' +
      'was shown only pixels and told not to guess at markup; the triage reviewer was shown ' +
      'only measurements and told not to re-verify them. Counts are derived from the evidence ' +
      'file and checked back against it before this report is written.',
  );
  say('');

  if (missed.length > 0) {
    say('## Not observed — no measurements exist for these');
    say('');
    say(
      'Each of these failed a readback: the collector asked the page what state it was actually in ' +
        'and got a different answer than the one it had asked for. They are listed because an ' +
        'unmeasured screen is unknown, and the one thing it must never be recorded as is clean.',
    );
    say('');
    for (const m of missed) {
      say(`- **${m.id}** — ${m.unmet.join('; ')}`);
    }
    say('');
  }

  say('## What to fix first');
  say('');
  quote(fix(triage));
  say('');
  say(`## Visual review — ${noted.length} of ${visuals.length} screens had notes`);
  say('');
  for (const v of visuals) {
    const shot = shots.find((s) => s.id === v.id);
    say(`### ${v.id}`);
    say('');
    say(`_${shot.intent}_`);
    say('');
    if (v.clean) say('Nothing visibly wrong.');
    else quote(fix(v.visual));
    if (shot.file) {
      say('');
      say(`![${v.id}](evidence/${path.basename(shot.file)})`);
    }
    say('');
  }
  say('## Raw evidence');
  say('');
  say('```');
  say(evidenceText);
  say('```');

  if (authoredProblems.length > 0) {
    say('');
    say('## Claims the evidence does not support');
    say('');
    say(
      'These appeared in the reviewers’ own words above and are struck through where they occur. ' +
        'They are kept rather than removed so a reader can see what was said and why it does not stand.',
    );
    say('');
    for (const p of authoredProblems) say(`- "${p.claim}" — ${p.why}`);
  }

  // The report writer's own arithmetic, checked before anything is written.
  const generatedProblems = verifyClaims(generated.join('\n'), facts, derivedCounts);
  if (generatedProblems.length > 0) {
    throw new Error(
      'this report states counts its own evidence does not support, which is a bug here and not a ' +
        'finding about the app:\n' +
        generatedProblems.map((p) => `  "${p.claim}" — ${p.why}`).join('\n'),
    );
  }

  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.writeFileSync(REPORT, lines.join('\n'));
  console.log(`\nreport written to ${REPORT}`);
  console.log(`${noted.length} of ${visuals.length} observed screens had visual notes`);
  if (missed.length > 0) console.log(`${missed.length} screens were not observed and were not reviewed`);

  // A pass where no reviewer answered is not a clean pass.
  //
  // `chat()` failures were caught per screen and written into the report as
  // "(review failed: …)" — which is right, because losing fourteen good reviews
  // to one timeout would be worse. But with the rig down, every screen gets
  // that string, the report is written, the process exits zero, and a build
  // records `ran: true` for a review nobody performed. The report is still
  // written first, so the evidence survives; the exit code is what stops it
  // being called a pass.
  const failedVisuals = visuals.filter((v) => v.visual.startsWith('(review failed'));
  const triageFailed = triage.startsWith('(triage failed');
  if (failedVisuals.length === visuals.length && triageFailed) {
    console.error(
      `\nno reviewer answered: all ${visuals.length} visual calls and the triage call failed. ` +
        `The evidence is on disk and the report is at ${REPORT}, but nothing has judged it — ` +
        'this is not a clean pass.',
    );
    process.exit(1);
  }
  if (failedVisuals.length > 0 || triageFailed) {
    console.warn(
      `\n${failedVisuals.length} of ${visuals.length} visual reviews failed` +
        (triageFailed ? ' and the triage call failed' : '') +
        ' — those screens are unjudged, not clean.',
    );
  }
}

/** Importing this module must not run the review -- the test imports it. */
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly)
main().catch((e) => {
  console.error('FATAL ' + e.message);
  process.exit(1);
});
