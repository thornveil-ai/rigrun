// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P4-6 — the surfaces a data state cannot reach on its own.
//
// WHERE THIS SITS
// ---------------
// helpers/seed.ts answers the network so that list components have rows,
// empty lists, or errors to render. That closed the branches decided by DATA.
// It left everything decided by an ACTION: forty-eight declared `data-testid`s
// had still never appeared in any crawl — the whole export dialog, the share
// dialog, the attachment strip, the bulk-action bar, the template editor.
//
// Every one of those is behind something a person does. No amount of fixture
// makes a dialog open. And the blind sweep in reachability.spec.ts cannot get
// there either: it clicks visible controls once each, in whatever order it
// finds them, inside a 60–120 second budget — so a surface that needs
// right-click, then a menu item, then a checkbox is not something it will ever
// stumble into, and if it did, nothing would notice that it had.
//
// So these are driven deliberately, and — this is the part that matters — each
// one DECLARES the testids it must put on screen. The driver checks them
// immediately after the interaction and records a miss. reachability.spec.ts
// fails the run on any miss, exactly as it already does for SEEDED_MUST_RENDER.
//
// WHY DECLARE THE OUTPUT INSTEAD OF JUST CLICKING
// -----------------------------------------------
// Because a driver that clicks and moves on is indistinguishable from a driver
// whose selector stopped matching. Both leave the same trace: a crawl that
// finished, a report with a smaller number in it, and nobody looking. That is
// FINISH.md P1-37 restated — the Settings phase logged "not visible" for eight
// of twelve tabs for weeks while reporting a clean sheet. Every soft `if
// (visible) …` in a measurement tool is a place a number can quietly fall.
//
// visitTemplateSurfaces() in reachability.spec.ts was that shape and had
// already failed that way: it opened the template picker only `if (await
// templates.isVisible())`, the button lives in the sidebar HEADER which is not
// rendered while the sidebar is collapsed, and the crawl runs collapsed. So it
// silently did nothing on every run, and all ten template testids were counted
// among the 48. Nothing was broken; nothing had ever been checked.
//
// WHAT IS DELIBERATELY NOT HERE
// -----------------------------
// See NOT_REACHED_BY_CRAWL in reachability.spec.ts. Two surfaces need
// something this instrument genuinely cannot supply, and they are written down
// with the reason rather than quietly dropped.
import { expect, type Page } from '@playwright/test';
import { clearOnboarding } from './crawl';
import { CONV_A_TITLE, CONV_B_TITLE, SEED_FOLDER_ID } from './seed';

/** One driven surface, and the evidence it must leave behind. */
export type Surface = {
  /** Human name, used in the report and in the failure message. */
  what: string;
  /** testids that MUST be in the DOM when `drive` returns. */
  produces: string[];
  /** What gates this surface, so the next person knows why it needs driving. */
  why: string;
  drive: (page: Page) => Promise<void>;
};

export type SurfaceMiss = { what: string; missing: string[]; why: string };

const SETTLE = 400;

/** Back to a clean app shell, with the sidebar open. */
async function shell(page: Page): Promise<void> {
  await page.goto('/');
  await clearOnboarding(page);
  await page
    .locator('[data-testid="message-textarea"]')
    .first()
    .waitFor({ state: 'visible', timeout: 60_000 });
  const expand = page.getByRole('button', { name: /expand sidebar/i }).first();
  if (await expand.isVisible().catch(() => false)) {
    await expand.click({ timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(700);
  }
}

/** Right-click a row and wait for its menu. */
async function contextMenu(page: Page, rowText: string, menuName: RegExp): Promise<void> {
  const row = page.getByText(rowText, { exact: false }).first();
  await row.waitFor({ state: 'visible', timeout: 20_000 });
  await row.click({ button: 'right', timeout: 15_000 });
  await page
    .getByRole('menu', { name: menuName })
    .first()
    .waitFor({ state: 'visible', timeout: 15_000 });
}

/** Click a menu item by its visible label. */
async function menuItem(page: Page, label: RegExp): Promise<void> {
  await page.getByRole('menuitem', { name: label }).first().click({ timeout: 15_000 });
  await page.waitForTimeout(SETTLE);
}

/**
 * A real 1x1 PNG, magic bytes and all.
 *
 * attachmentStore runs `verifyFileSignature` over the first sixteen bytes and
 * removes anything whose header does not match its declared type, so a file of
 * zeroes named `.png` would be silently dropped and the strip would never
 * render. Which is the correct behaviour and would have made this driver
 * measure nothing.
 */
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * A Windows executable wearing a `.png` name.
 *
 * Passes the synchronous checks — the extension and the MIME type are both
 * fine — and fails the magic-byte pass, which is the only way to make
 * `attachment-error` render. That branch is the security control CHAT-C01
 * exists for, and it had never been on screen in any crawl.
 */
const DISGUISED_EXE = Buffer.concat([
  Buffer.from([0x4d, 0x5a]), // "MZ"
  Buffer.alloc(30, 0),
]);

export const INTERACTIVE_SURFACES: Surface[] = [
  {
    what: 'the template picker and its editor',
    why:
      'the picker is opened from a sidebar-header button that does not exist while the sidebar ' +
      'is collapsed, and the grid needs the /v1/templates fixture that the old route pattern ' +
      'never served',
    produces: [
      'template-picker',
      'template-search-input',
      'template-grid',
      'template-new-button',
      'template-editor',
      'template-title-input',
      'template-description-input',
      'template-system-prompt-input',
      'template-tags-input',
      'template-save-button',
    ],
    drive: async (page) => {
      await shell(page);
      await page
        .getByRole('button', { name: /start from template/i })
        .first()
        .click({ timeout: 20_000 });
      await page
        .locator('[data-testid="template-picker"]')
        .waitFor({ state: 'visible', timeout: 20_000 });
      await page.locator('[data-testid="template-new-button"]').click({ timeout: 15_000 });
      await page
        .locator('[data-testid="template-editor"]')
        .waitFor({ state: 'visible', timeout: 20_000 });
    },
  },
  {
    what: 'the folder create dialog',
    why: 'opened from a button inside the folder tree, which itself only renders when /folders has rows',
    produces: [
      'folder-create-dialog',
      'folder-name-input',
      'folder-parent-select',
      'folder-color-picker',
      'folder-create-submit',
    ],
    drive: async (page) => {
      await shell(page);
      await page.locator('[data-testid="create-folder-button"]').first().click({ timeout: 20_000 });
      await page
        .locator('[data-testid="folder-create-dialog"]')
        .waitFor({ state: 'visible', timeout: 20_000 });
    },
  },
  {
    what: 'renaming a folder in place',
    why: 'the rename input replaces the folder row, and only after Rename is chosen from its context menu',
    produces: ['folder-rename-input'],
    drive: async (page) => {
      await shell(page);
      const node = page.locator(`[data-testid="folder-node-${SEED_FOLDER_ID}"]`).first();
      await node.waitFor({ state: 'visible', timeout: 20_000 });
      await node.click({ button: 'right', timeout: 15_000 });
      await page
        .getByRole('menu', { name: /folder actions/i })
        .first()
        .waitFor({ state: 'visible', timeout: 15_000 });
      await menuItem(page, /^rename$/i);
      await page
        .locator('[data-testid="folder-rename-input"]')
        .waitFor({ state: 'visible', timeout: 15_000 });
    },
  },
  {
    what: 'the bulk-action bar',
    why: 'renders only while selection mode is on AND at least one conversation is selected',
    produces: [
      'bulk-action-bar',
      'bulk-select-toggle',
      'bulk-move-button',
      'bulk-archive-button',
      'bulk-export-button',
      'bulk-delete-button',
    ],
    drive: async (page) => {
      await shell(page);
      await page
        .getByRole('button', { name: /select conversations/i })
        .first()
        .click({ timeout: 20_000 });
      await page.waitForTimeout(SETTLE);
      await page.getByText(CONV_A_TITLE, { exact: false }).first().click({ timeout: 15_000 });
      await page
        .locator('[data-testid="bulk-action-bar"]')
        .waitFor({ state: 'visible', timeout: 15_000 });
    },
  },
  {
    what: 'the export dialog, unclassified',
    why: 'opened from the conversation context menu, and its preview needs the conversation active',
    produces: ['export-dialog', 'export-preview', 'export-download-button'],
    drive: async (page) => {
      await shell(page);
      await contextMenu(page, CONV_A_TITLE, /conversation actions/i);
      await menuItem(page, /^export$/i);
      await page
        .locator('[data-testid="export-dialog"]')
        .waitFor({ state: 'visible', timeout: 20_000 });
    },
  },
  {
    what: 'the export dialog at CUI, which demands a passphrase',
    why:
      'the passphrase pair is behind classificationResult.requiresEncryption, which only a CUI ' +
      'or higher conversation sets — every conversation the crawl had ever seen was unclassified',
    produces: ['export-passphrase-input', 'export-passphrase-confirm-input'],
    drive: async (page) => {
      await shell(page);
      await contextMenu(page, CONV_B_TITLE, /conversation actions/i);
      await menuItem(page, /^export$/i);
      await page
        .locator('[data-testid="export-passphrase-input"]')
        .waitFor({ state: 'visible', timeout: 20_000 });
    },
  },
  {
    what: 'the share dialog, including its password branch',
    why: 'context menu again, and the password field only exists once "Require password" is ticked',
    produces: ['share-dialog', 'share-expiry-select', 'share-generate-button', 'share-password-input'],
    drive: async (page) => {
      await shell(page);
      await contextMenu(page, CONV_A_TITLE, /conversation actions/i);
      await menuItem(page, /^share$/i);
      await page
        .locator('[data-testid="share-dialog"]')
        .waitFor({ state: 'visible', timeout: 20_000 });
      await page
        .locator('[data-testid="share-dialog"] input[type="checkbox"]')
        .first()
        .check({ timeout: 15_000 });
      await page
        .locator('[data-testid="share-password-input"]')
        .waitFor({ state: 'visible', timeout: 15_000 });
    },
  },
  {
    what: 'the attachment strip, its rejection notice and the full-size preview',
    why:
      'needs files on the composer. The rejection notice needs one that passes the extension and ' +
      'MIME checks and fails the magic-byte pass; "Clear all" needs more than one attachment; the ' +
      'preview overlay needs a click on an image thumbnail',
    produces: [
      'attachment-preview-strip',
      'attachment-error',
      'attachment-clear-all',
      'attachment-full-preview',
    ],
    drive: async (page) => {
      await shell(page);
      await page.locator('[data-testid="file-input"]').first().setInputFiles([
        { name: 'seeded-one.png', mimeType: 'image/png', buffer: PNG_1PX },
        { name: 'seeded-two.png', mimeType: 'image/png', buffer: PNG_1PX },
        { name: 'not-really-an-image.png', mimeType: 'image/png', buffer: DISGUISED_EXE },
      ]);
      await page
        .locator('[data-testid="attachment-preview-strip"]')
        .waitFor({ state: 'visible', timeout: 20_000 });
      // The rejection arrives from an async signature pass, not from the
      // setInputFiles call.
      await page
        .locator('[data-testid="attachment-error"]')
        .waitFor({ state: 'visible', timeout: 20_000 });
      // The click handler is on the 64px image box, not on the card that
      // carries the testid — the card also contains the filename and its size,
      // and a click at its centre can land on the text instead.
      await page
        .locator('[data-testid^="attachment-thumbnail-"]')
        .first()
        .locator('div')
        .first()
        .click({ timeout: 15_000 });
      await page
        .locator('[data-testid="attachment-full-preview"]')
        .waitFor({ state: 'visible', timeout: 15_000 });
    },
  },
  {
    what: 'the @-mention autocomplete',
    why: 'appears only while the composer text has an @ token at a word boundary',
    produces: ['mention-autocomplete'],
    drive: async (page) => {
      await shell(page);
      await page.locator('[data-testid="message-textarea"]').first().click({ timeout: 15_000 });
      await page.keyboard.type('@');
      await page
        .locator('[data-testid="mention-autocomplete"]')
        .waitFor({ state: 'visible', timeout: 15_000 });
    },
  },
  {
    what: 'the microphone button and its waveform',
    why:
      'the button is behind `voiceAvailable`, which reads whisper status from /health — seeded ' +
      'here because no backend on this workstation has transcription on. The waveform then needs ' +
      'a live MediaStream, which is why the crawl project runs Chromium with a fake capture device',
    produces: ['voice-input-button', 'waveform-visualizer'],
    drive: async (page) => {
      await shell(page);
      const mic = page.locator('[data-testid="voice-input-button"]').first();
      await mic.waitFor({ state: 'visible', timeout: 20_000 });
      await mic.click({ timeout: 15_000 });
      await page
        .locator('[data-testid="waveform-visualizer"]')
        .waitFor({ state: 'visible', timeout: 20_000 });
      // Left RECORDING on purpose. The first version clicked the microphone
      // again here to stop it, which unmounted the waveform — and the driver
      // then reported `waveform-visualizer` missing, having just watched it
      // appear. The check runs after `drive` returns, so a driver must leave
      // its surface on screen.
      //
      // Nothing leaks: the next thing to touch this page is a navigation,
      // which tears down the JS context, the MediaRecorder, the 120s auto-stop
      // timer and both fake microphone streams with it.
    },
  },
  {
    what: 'the image-generation prompt panel',
    why:
      'FINISH.md P0-59. `imagegen-generate` was reported as a testid that renders in NO crawl ' +
      'state, and it is the Generate button of a headline feature. It is neither a dead testid ' +
      'nor a dead feature: rich-input-container.tsx opens the panel from the composer toggle ' +
      'menu, and imagegen-prompt-panel.tsx renders the button with that exact testid. What was ' +
      'missing was a DRIVER. The other two routes in — the gallery panel and an imagegen ' +
      'message block — both require a generation to already exist, so no data state reaches it ' +
      'either; the toggle-menu checkbox is the only entry a crawl can take. Adding it to ' +
      'NOT_RENDERED_BY_CRAWL would have recorded "unreachable" about a control a user reaches ' +
      'in two clicks.',
    produces: ['imagegen-generate'],
    drive: async (page) => {
      await shell(page);
      await page.locator('[data-testid="toggle-menu-button"]').first().click({ timeout: 20_000 });
      await page
        .getByRole('menu', { name: /toggle menu/i })
        .first()
        .waitFor({ state: 'visible', timeout: 15_000 });
      // A `menuitemcheckbox`, not a `menuitem` — toggle-menu.tsx renders the
      // toggling entries through MenuCheckboxItem, and getByRole('menuitem')
      // does not match it.
      await page
        .getByRole('menuitemcheckbox', { name: /image gen/i })
        .first()
        .click({ timeout: 15_000 });
      await page
        .locator('[data-testid="imagegen-generate"]')
        .waitFor({ state: 'visible', timeout: 20_000 });
      // Left OPEN, and the toggle left ON, for the same reason the microphone
      // driver is left recording: the produces[] check runs after this returns.
    },
  },
];

/**
 * Drive every surface, and report the ones that did not appear.
 *
 * A driver that throws — a selector that no longer matches, a dialog that
 * never opened — is caught and turned into a miss naming what was expected,
 * because one broken driver must not cost the other nine their measurement.
 * The misses are fatal to the run at the end, in reachability.spec.ts, where
 * all of them can be reported at once.
 */
export async function visitInteractiveSurfaces(
  page: Page,
  deadline: number,
  onSurfaceDone: () => Promise<void>,
  log: (m: string) => void = () => {},
): Promise<SurfaceMiss[]> {
  const misses: SurfaceMiss[] = [];

  for (const s of INTERACTIVE_SURFACES) {
    if (Date.now() > deadline) {
      // Out of time is not the same as broken, and must not be reported as a
      // surface that failed to render — but it is not nothing either, so it is
      // a miss with the reason on it.
      misses.push({
        what: s.what,
        missing: s.produces,
        why: 'the interaction phase ran out of its time budget before reaching this surface',
      });
      continue;
    }

    const started = Date.now();
    let failure: string | null = null;
    try {
      await s.drive(page);
    } catch (err) {
      failure = (err as Error)?.message?.split('\n')[0] ?? String(err);
    }

    const missing: string[] = [];
    for (const testid of s.produces) {
      const there = await page
        .locator(`[data-testid="${testid}"]`)
        .first()
        .count()
        .then((n) => n > 0)
        .catch(() => false);
      if (!there) missing.push(testid);
    }
    // Harvest while the surface is still on screen. The crawl's census reads
    // the live DOM, so collecting after the next `goto` would throw away
    // everything this interaction just proved.
    await onSurfaceDone();

    if (missing.length > 0) {
      misses.push({
        what: s.what,
        missing,
        why: failure ? `${s.why} — driver failed: ${failure}` : s.why,
      });
      log(`surface MISS ${s.what}: ${missing.join(', ')}`);
    } else {
      log(`surface ok ${s.what} (${Math.round((Date.now() - started) / 1000)}s)`);
    }

    // Leave nothing open for the next driver. Each one re-enters through
    // shell() anyway; this is belt and braces for the sweep that follows.
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(200);
  }

  return misses;
}

/**
 * Every testid these drivers claim to produce, for the census report.
 *
 * Exported so reachability.spec.ts can print who was responsible for each one
 * rather than a bare number.
 */
export function surfaceTestIds(): Set<string> {
  const out = new Set<string>();
  for (const s of INTERACTIVE_SURFACES) for (const t of s.produces) out.add(t);
  return out;
}

/** Guard against a surface declaring an output nobody could ever see. */
export function assertSurfacesDeclareOutputs(): void {
  for (const s of INTERACTIVE_SURFACES) {
    expect(s.produces.length, `${s.what} declares no testids, so driving it proves nothing`).toBeGreaterThan(0);
  }
}
