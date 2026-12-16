// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Metadata } from 'next';
import { Inter, JetBrains_Mono } from 'next/font/google';
// FINISH.md P0-255 -- THIS IMPORT IS FIRST ON PURPOSE.
//
// `demo-mount` pulls in `app/demo-init`, which installs the demo's fetch
// interceptor as a MODULE-SCOPE side effect (P0-242: an awaited dynamic import
// got its own webpack chunk, hydration did not wait for it, and with that chunk
// delayed 1500 ms -- a cold first visit to GitHub Pages -- NINE API calls
// escaped to the network while the same build on localhost looked healthy).
//
// ES modules evaluate in source order, so "no request leaves the page" -- the
// one hard guarantee the published demo makes -- reduces to this import being
// ahead of every other first-party module in this file. It was ninth.
// `__tests__/p0-255-nothing-runs-before-the-interceptor.test.ts` now fails if
// it slips again, which is what 46G named and could not close.
import { DemoInitMount, DemoBadgeMount, DemoWelcomeModalMount } from '@/components/demo-mount';
import { ThemeProvider } from '@/providers/theme-provider';
import { ElectronProvider } from '@/providers/electron-provider';
import { ApiInit } from '@/app/api-init';
import { I18nProvider } from '@/providers/i18n-provider';
import { SentryInit } from '@/app/sentry-init';
import { PageTransition } from '@/components/page-transition';
import { AnalyticsInit } from '@/app/analytics-init';
import { THEME_BOOT_SCRIPT } from '@/app/theme-boot';
import './globals.css';

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-inter',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-mono',
  display: 'swap',
});

// FINISH.md P0-256 — the favicon 404s on every GitHub Pages visit.
//
// `next.config.mjs` sets `basePath: '/rigrun'` and `assetPrefix: '/rigrun/'`
// when NEXT_PUBLIC_DEMO_MODE is true, and Next rewrites `<script>`, `<link>`
// and `next/image` URLs for both. It does NOT rewrite `metadata.icons`. That is
// not a guess: `next/dist/lib/metadata/resolvers/resolve-icons.js` is four lines
// long and `resolveIcon` returns `{ url: icon }` verbatim, with no basePath
// anywhere in the file. So `/favicon.svg` was emitted as `/favicon.svg` and the
// published demo asked `https://<host>/favicon.svg` for an asset that lives at
// `https://<host>/rigrun/favicon.svg`.
//
// READ FROM THE SAME VARIABLE next.config.mjs READS, not from a copied literal.
// Two files holding one contract and never comparing it is P0-97, and the test
// beside this one reads next.config.mjs to check the two still agree.
const BASE_PATH = process.env.NEXT_PUBLIC_DEMO_MODE === 'true' ? '/rigrun' : '';

export const metadata: Metadata = {
  title: 'RigRun AI Assistant',
  description: 'Secure, local-first AI assistant with intelligent routing',
  icons: { icon: `${BASE_PATH}/favicon.svg` },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable}`} suppressHydrationWarning>
      {/*
        FINISH.md P3-1896 -- THE FIRST PAINTED FRAME IS THE RIGHT ONE.

        `use-theme.ts` stamps `data-theme` inside a useEffect, i.e. after
        hydration, and `globals.css` puts the LIGHT palette on bare `:root`.
        So every launch by a user on the DEFAULT theme painted a light frame
        first -- and `suppressHydrationWarning` on <html> above is what
        silenced React's complaint about precisely that.

        BEFORE <body>, not inside it, and that placement is the whole point: a
        synchronous script here runs while the parser is still in "after head",
        so the document is attributed before <body> -- which carries the
        background colour -- has been laid out at all. Moving it to the top of
        <body> would leave one paintable frame with the wrong ground.

        The script is a fixed string in `theme-boot.ts` rather than a literal
        here, so the test can put payloads through it and pin its CSP hash.
      */}
      <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
      <body className="antialiased font-sans" style={{ backgroundColor: 'var(--c-bg-primary)', color: 'var(--c-text-primary)' }}>
        {/* Skip-to-content link for keyboard navigation */}
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[10000] focus:rounded-lg focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:outline-none focus:ring-2"
          style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
        >
          Skip to content
        </a>
        <SentryInit />
        <ThemeProvider>
          <ElectronProvider>
            <I18nProvider>
              <DemoInitMount />
              <ApiInit />
              <AnalyticsInit />
              <PageTransition>{children}</PageTransition>
              <DemoBadgeMount />
              <DemoWelcomeModalMount />
            </I18nProvider>
          </ElectronProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
