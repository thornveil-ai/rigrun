// Mycelium showcase walkthrough — drives the live RigRun desktop (demo mode) at
// :3456, opens the Mycelium 3-view, and records the Convergence gauge + living
// Mesh Map in BOTH sim and real-mesh postures. Screenshots land in
// tests/screenshots/mycelium/. Deliberately does NOT send chat to the model.
//
// Run: node tests/mycelium-showcase.mjs   (dev server + mesh nodes must be up)

import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const OUT = 'tests/screenshots/mycelium';
mkdirSync(OUT, { recursive: true });

const BASE = process.env.SHOWCASE_URL || 'http://localhost:3456';
const shot = async (page, name) => {
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
  console.log(`  shot: ${name}.png`);
};
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

const run = async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // Pre-seed the onboarding/auth flags so the app boots straight to the workspace
  // regardless of whether the build baked in DEMO_MODE. This makes the walkthrough
  // robust to env-inlining quirks and a stale .next cache.
  await context.addInitScript(() => {
    try {
      localStorage.setItem('rigrun_onboarding_completed', 'true');
      localStorage.setItem('onboarding_completed', 'true');
    } catch { /* non-browser ctx */ }
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('  PAGE ERROR:', e.message));
  const results = [];

  console.log(`opening ${BASE} ...`);
  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 60000 });
  await settle(2500);

  // If the onboarding wizard still shows (no demo mode + flag not yet honored),
  // click "I Acknowledge" through to completion so we reach the workspace.
  for (let i = 0; i < 8; i++) {
    const ack = page.getByRole('button', { name: /i acknowledge|get started|finish|continue|next/i }).first();
    if (await ack.count().catch(() => 0)) {
      await ack.click().catch(() => {});
      await settle(700);
    } else {
      break;
    }
  }
  await settle(1500);
  await shot(page, '00-app-loaded');

  // Open the Mycelium view from the sidebar nav. React may still be hydrating,
  // so retry the click until the overlay's tab bar (Convergence/Mesh Map) shows.
  const myc = page.getByRole('button', { name: /mycelium/i }).first();
  await myc.waitFor({ state: 'visible', timeout: 20000 });
  let opened = false;
  for (let i = 0; i < 10; i++) {
    await myc.click().catch(() => {});
    await settle(1200);
    const convTab = page.getByRole('tab', { name: /convergence/i });
    if (await convTab.count().catch(() => 0)) { opened = true; break; }
  }
  await settle(1500);
  results.push(['mycelium-overlay-opens', opened]);

  // Default tab is Convergence in SIM posture (self-driving). Let it animate.
  await settle(4000);
  await shot(page, '01-convergence-sim');

  // Read the live state label / energy off the DOM to prove it's live data.
  const simText = await page.locator('body').innerText();
  const simLive = /LIVE/.test(simText);
  const simState = /(CONVERGED|CONVERGING|DEGRADED)/.exec(simText)?.[1] ?? 'n/a';
  console.log(`  sim convergence: LIVE=${simLive} state=${simState}`);
  results.push(['sim-convergence-live', simLive]);

  // Switch to the Mesh Map tab.
  await page.getByRole('tab', { name: /mesh map/i }).click();
  await settle(4500); // let the gossip sparks + layout animate
  await shot(page, '02-mesh-map-sim');

  // Inject a partition on the sim and capture the degraded state.
  const partitionBtn = page.getByRole('button', { name: /inject partition/i }).first();
  if (await partitionBtn.count()) {
    await partitionBtn.click();
    await settle(2500);
    await shot(page, '03-mesh-map-sim-partitioned');
    const degradedText = await page.locator('body').innerText();
    results.push(['sim-shows-degraded-on-partition', /DEGRADED/.test(degradedText)]);
    // Heal it.
    const healBtn = page.getByRole('button', { name: /^heal$/i }).first();
    if (await healBtn.count()) {
      await healBtn.click();
      await settle(3000);
      await shot(page, '04-mesh-map-sim-healed');
    }
  }

  // Flip to REAL mesh posture.
  await page.getByRole('button', { name: /real mesh/i }).click();
  await settle(4000);
  await shot(page, '05-mesh-map-real');
  await page.getByRole('tab', { name: /convergence/i }).click();
  await settle(4000);
  await shot(page, '06-convergence-real');

  const realText = await page.locator('body').innerText();
  const realLive = /LIVE/.test(realText);
  // The real 2-node mesh reports the crdt+menger metric (honest, below floor).
  const realMetric = /crdt\+menger/.test(realText);
  console.log(`  real convergence: LIVE=${realLive} crdt+menger=${realMetric}`);
  results.push(['real-mesh-live', realLive]);

  await browser.close();

  console.log('\n=== RESULTS ===');
  let pass = 0;
  for (const [name, ok] of results) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
    if (ok) pass++;
  }
  console.log(`\n${pass}/${results.length} checks passed. Screenshots in ${OUT}/`);
  process.exit(pass === results.length ? 0 : 1);
};

run().catch((e) => {
  console.error('walkthrough failed:', e);
  process.exit(2);
});
