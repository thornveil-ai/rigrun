// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-5 — proof that a component gets real text, and that changing the
// language changes it.
//
// scripts/i18n-gate.mjs is a static check: it can see that a component calls
// `t('preview.badge')` and that `en` and `ar` both define that key. It cannot
// see whether i18next was ever INITIALISED. That failure is the quietest one in
// the whole subsystem — an uninitialised i18next returns the key, so the
// sidebar renders the literal text "preview.badge", which typechecks, renders,
// passes lint and passes every other gate in this repo.
//
// So note what this file does NOT import: `lib/i18n`. It reaches i18next
// through the plain `i18next` package, exactly as a component would, and the
// only thing that can have configured that singleton by the time the component
// renders is the side-effect import inside `lib/use-translation.ts`. Delete
// that one line and this file goes red. Import the initialiser here instead and
// the test would configure i18next itself and then congratulate the app for it,
// which is a test of nothing. (The language-preference helpers are exercised
// separately, in lib/__tests__/i18n-language.test.ts, because importing them
// here would reintroduce exactly that circularity — vitest gives each test file
// its own module registry, so the two stay honest.)
//
// PreviewNote is the subject because it is the one converted component with no
// store, no network and no portal: the test is about the translation pipeline,
// and a subject needing six mocks would be testing the mocks.
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import i18n from 'i18next';
import enSidebar from '../../../locales/en/sidebar.json';
import arSidebar from '../../../locales/ar/sidebar.json';
import { PreviewNote } from '../preview-note';

afterEach(async () => {
  cleanup();
  if (i18n.language !== 'en') {
    await act(async () => {
      await i18n.changeLanguage('en');
    });
  }
});

describe('i18n wiring', () => {
  it('has an initialised i18next by the time a component asks for t()', () => {
    // If this fails, nothing configured the singleton — see the header.
    expect(i18n.isInitialized).toBe(true);
  });

  it('renders the English string, not the key', () => {
    render(<PreviewNote />);
    expect(screen.getByText(enSidebar['preview.badge'])).toBeInTheDocument();
    expect(screen.queryByText('preview.badge')).not.toBeInTheDocument();
  });

  it('renders the Arabic string after changeLanguage', async () => {
    render(<PreviewNote />);
    expect(screen.getByText(enSidebar['preview.badge'])).toBeInTheDocument();

    await act(async () => {
      await i18n.changeLanguage('ar');
    });

    expect(screen.getByText(arSidebar['preview.badge'])).toBeInTheDocument();
    expect(screen.queryByText(enSidebar['preview.badge'])).not.toBeInTheDocument();
  });

  it('still prefers a caller-supplied detail over the translated default', () => {
    // The prop exists so a caller can be specific; translation must not eat it.
    render(<PreviewNote detail="Only this build." />);
    expect(screen.getByText('Only this build.')).toBeInTheDocument();
    expect(screen.queryByText(enSidebar['preview.defaultDetail'])).not.toBeInTheDocument();
  });
});
