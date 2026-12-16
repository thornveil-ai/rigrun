// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PARITY 3.9 -- drag and drop. Nothing had ever driven it.
 *
 * `DropZoneOverlay` registers four listeners on `document` and hands whatever
 * is dropped to `attachmentStore.addFiles`. No test in the repository
 * mentioned `onDrop`, `dragover` or `DragEvent`, so the row had been scored
 * from the source: the file exists, it is imported by
 * `rich-input-container.tsx`, therefore drag and drop works. That is the same
 * reasoning that scored five artifact types on the strength of a case label.
 *
 * WHAT THIS ASSERTS
 *
 *  1. Dropping files calls addFiles WITH THEM. The visible half (an overlay
 *     appearing) is worthless if the drop does nothing, and the overlay is
 *     what a reader would have checked.
 *  2. A drag that carries no files does not raise the overlay. Dragging
 *     selected text across the window must not blank the app behind a
 *     "Drop files here" panel.
 *  3. The counter survives nested elements. `dragenter`/`dragleave` fire for
 *     every child crossed, which is why the component keeps a depth count --
 *     without it the overlay flickers off the moment the pointer moves over
 *     anything inside the window.
 *  4. The listeners are removed on unmount. Four document-level listeners
 *     that outlive their component keep a dead store binding alive and
 *     swallow every later drop.
 *
 * jsdom has no DataTransfer, so the events are built by hand. That is a
 * harness limitation, stated: what is exercised is the component's handling
 * of the event shape the browser delivers, not the browser's delivery of it.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';

const addFiles = vi.fn();
vi.mock('@/features/chat/stores/attachmentStore', () => ({
  useAttachmentStore: (selector: (s: unknown) => unknown) => selector({ addFiles }),
}));

import { DropZoneOverlay } from '@/features/chat/components/drop-zone-overlay';

/** A drag event of the shape the browser delivers, which jsdom will not build. */
function dragEvent(type: string, opts: { files?: File[]; types?: string[] } = {}) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'dataTransfer', {
    value: {
      types: opts.types ?? (opts.files ? ['Files'] : []),
      files: opts.files ?? [],
      dropEffect: '',
    },
  });
  return e;
}

const fire = (e: Event) => act(() => { document.dispatchEvent(e); });

const overlay = () => document.querySelector('[data-testid="drop-zone-overlay"]');
const isShowing = () => overlay()?.getAttribute('aria-hidden') === 'false';

beforeEach(() => addFiles.mockReset());
afterEach(cleanup);

describe('a dropped file reaches the composer', () => {
  it('mounts an overlay at all', () => {
    render(<DropZoneOverlay />);
    expect(overlay(), 'the drop zone did not render, so nothing below is measuring it').toBeTruthy();
    expect(isShowing(), 'the overlay is showing before any drag started').toBe(false);
  });

  // THE PROPERTY. Everything else here is about not getting in the way.
  it('hands the dropped files to the attachment store', () => {
    render(<DropZoneOverlay />);
    const files = [
      new File(['name,qty\nbolt,4'], 'parts.csv', { type: 'text/csv' }),
      new File(['xx'], 'hull.png', { type: 'image/png' }),
    ];

    fire(dragEvent('dragenter', { files }));
    expect(isShowing(), 'a file drag did not raise the overlay').toBe(true);

    fire(dragEvent('drop', { files }));

    expect(
      addFiles,
      'the drop was accepted, the overlay closed, and nothing was attached',
    ).toHaveBeenCalledTimes(1);
    const handed = addFiles.mock.calls[0][0] as File[];
    expect(handed.map((f) => f.name)).toEqual(['parts.csv', 'hull.png']);
    expect(isShowing(), 'the overlay stayed up after the drop').toBe(false);
  });

  it('ignores a drag that carries no files', () => {
    render(<DropZoneOverlay />);
    fire(dragEvent('dragenter', { types: ['text/plain'] }));
    expect(
      isShowing(),
      'dragging selected text across the window covered the app with a ' +
        '"Drop files here" panel',
    ).toBe(false);
  });

  it('drops nothing when the drop carries no files', () => {
    render(<DropZoneOverlay />);
    fire(dragEvent('drop', { types: ['text/plain'] }));
    expect(addFiles).not.toHaveBeenCalled();
  });

  // dragenter/dragleave fire for every child the pointer crosses. Without a
  // depth count the overlay disappears the moment the drag moves over any
  // element inside the window -- which is most of it.
  it('stays up while the drag moves over nested elements', () => {
    render(<DropZoneOverlay />);
    const files = [new File(['x'], 'a.txt', { type: 'text/plain' })];

    fire(dragEvent('dragenter', { files }));   // window
    fire(dragEvent('dragenter', { files }));   // a child
    fire(dragEvent('dragleave', { files }));   // leaving the child
    expect(
      isShowing(),
      'the overlay closed while the drag was still inside the window',
    ).toBe(true);

    fire(dragEvent('dragleave', { files }));   // leaving the window
    expect(isShowing()).toBe(false);
  });

  it('removes its document listeners on unmount', () => {
    const { unmount } = render(<DropZoneOverlay />);
    unmount();

    const files = [new File(['x'], 'after.txt', { type: 'text/plain' })];
    fire(dragEvent('drop', { files }));
    expect(
      addFiles,
      'a drop was handled after the component unmounted: four document-level ' +
        'listeners outlived it, holding a dead store binding',
    ).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The strings, which existed in both locales and were reached by nothing.
// ---------------------------------------------------------------------------

describe('the drop zone reads the translations written for it', () => {
  it('shows the translated prompt rather than a hardcoded one', () => {
    render(<DropZoneOverlay />);
    const text = overlay()?.textContent ?? '';
    // en resolves to these; the point is that they come from the catalogue,
    // which the source-level check below is what actually pins.
    expect(text).toMatch(/Drop files here/i);
    expect(text).toMatch(/Images, documents, and code files/i);
  });

  it('holds no hardcoded copy of them', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '..', 'drop-zone-overlay.tsx'),
      'utf8',
    );
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\*)/.test(l))
      .join('\n');

    expect(code).toContain("t('dropZone.dropFilesHere')");
    expect(code).toContain("t('dropZone.fileTypes')");
    expect(code).toContain("t('dropZone.ariaLabel')");
    expect(
      code,
      'the English is back in the component, and the catalogue keys written for ' +
        'this surface go unread again',
    ).not.toMatch(/>\s*Drop files here\s*</);
  });
});
