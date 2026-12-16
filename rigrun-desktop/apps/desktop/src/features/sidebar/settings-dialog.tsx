// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { Fragment, useCallback, useEffect, useRef, useState, lazy, Suspense } from 'react';
import {
  CHAT_WIDTHS,
  DEFAULT_CHAT_WIDTH,
  setChatWidth,
  storedChatWidth,
  type ChatWidth,
} from '@/lib/chat-width';
import { setChatFont, storedChatFont, type ChatFont } from '@/lib/chat-font';
import { createPortal } from 'react-dom';
import { AnimatePresence } from 'motion/react';
import { AnimatedOverlay, AnimatedDialogContent } from '@/components/animated-dialog';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import {
  EFFORT_MODES,
  EFFORT_LABELS,
  EFFORT_DESCRIPTIONS,
  readEffort,
  writeEffort,
  type EffortMode,
  AGENT_ITERATION_PRESETS,
  DEFAULT_AGENT_ITERATIONS,
  readAgentIterations,
  writeAgentIterations,
} from '@/lib/effort-prefs';
import { SettingsAccountTab } from './settings-account-tab';
import { SettingsPrivacyTab } from './settings-privacy-tab';
import { SettingsUsageTab } from './settings-usage-tab';
import { SettingsCapabilitiesTab } from './settings-capabilities-tab';
import type { SettingsTab } from '@/stores/sidebarStore';
import { SettingsSkillsTab } from './settings-skills-tab';
import { SettingsBackendTab } from './settings-backend-tab';
import { LanguageSelector } from './language-selector';
import { DiscoveryLedgerLoading } from '@/features/discovery/discovery-loading';
import { ErrorBoundary } from '@/components/error-boundary';
import { useTranslation } from '@/lib/use-translation';
import { isAppleKeyboard } from '@/lib/modifier-key';
import { RIGRUN_PUBLIC_REPO } from '@/lib/public-repo';
import { getFeatureForSurface, useShowExperimentalFeatures } from '@/lib/feature-registry';
import { FeatureTierTag } from '@/components/feature-tier-tag';

const SettingsModelsTab = lazy(() =>
  import('./settings-models-tab').then((m) => ({ default: m.SettingsModelsTab })),
);
const RoutingSettings = lazy(() =>
  import('@/features/settings/routing-settings').then((m) => ({ default: m.RoutingSettings })),
);
const SettingsConnectorsTab = lazy(() =>
  import('./settings-connectors-tab').then((m) => ({ default: m.SettingsConnectorsTab })),
);
// Wave 35.5D. The discovery ledger -- what RigRun actually found, with the
// time each round-trip took. Lazy for the same reason as the others: a
// statically imported panel counts as reachable whether or not a person can
// open the tab.
const DiscoveryLedger = lazy(() =>
  import('@/features/discovery/discovery-ledger').then((m) => ({ default: m.DiscoveryLedger })),
);
const OrchestratorPanel = lazy(() =>
  import('@/features/orchestrator/OrchestratorPanel').then((m) => ({ default: m.OrchestratorPanel })),
);
// FINISH.md P1-6. Lazy on purpose, and not only for weight: a static import
// would put the chunk in the parent bundle, which makes the reachability crawl
// count it as "loaded" whether or not a person can ever open the tab. Behind a
// lazy boundary the crawl has to actually reach the tab for it to register,
// which is the property being claimed.
const EliteDashboard = lazy(() =>
  import('@/features/elite/EliteDashboard').then((m) => ({ default: m.EliteDashboard })),
);

// ---------------------------------------------------------------------------
// Responsive styles for settings dialog
//
// Three breakpoints:
//   <640px  — full-screen dialog, horizontal scrollable tabs
//   640–899 — centered modal (640px), horizontal tabs
//   ≥900px  — wide modal with vertical sidebar tabs (Claude.ai pattern)
// ---------------------------------------------------------------------------

const settingsResponsiveStyles = `
/* ── Base: small screens (<640px) ── */
.settings-dialog-container {
  width: 100%;
  height: 100%;
  max-height: 100vh;
  border-radius: 0 !important;
  flex-direction: column;
}
.settings-sidebar-nav { display: none !important; }
.settings-horizontal-tabs { display: flex !important; }
.settings-header-title { display: block !important; }
.settings-header-tab-title { display: none !important; }
.settings-content-max-width { max-width: 100%; }

/* ── Medium: 640px–899px ── */
@media (min-width: 640px) {
  .settings-dialog-container {
    width: 640px;
    max-height: min(85vh, calc(100dvh - 2rem));
    border-radius: 0.75rem !important;
  }
}

/* ── Wide: ≥900px — sidebar layout like Claude.ai ── */
@media (min-width: 900px) {
  .settings-dialog-container {
    width: 860px;
    max-height: min(85vh, calc(100dvh - 2rem));
    flex-direction: row !important;
    border-radius: 0.75rem !important;
  }
  .settings-sidebar-nav {
    display: flex !important;
    flex-direction: column;
    width: 200px;
    flex-shrink: 0;
  }
  .settings-horizontal-tabs { display: none !important; }
  .settings-header-title { display: none !important; }
  .settings-header-tab-title { display: block !important; }
  .settings-content-max-width { max-width: 600px; }
}

/* ── Extra wide: ≥1200px ── */
@media (min-width: 1200px) {
  .settings-dialog-container {
    width: 960px;
  }
  .settings-sidebar-nav { width: 220px; }
  .settings-content-max-width { max-width: 680px; }
}

/* ── Ultra wide: ≥1600px ── */
@media (min-width: 1600px) {
  .settings-dialog-container {
    width: 1060px;
  }
  .settings-sidebar-nav { width: 240px; }
  .settings-content-max-width { max-width: 740px; }
}
`;

// ---------------------------------------------------------------------------
// SettingsDialog
//
// Application settings panel with sections for appearance, model defaults,
// and about information. Opens as a modal overlay.
// ---------------------------------------------------------------------------

// One list, owned by the store. See the note on SettingsTab there: this used
// to be a second spelling and the two had already drifted apart.
type SettingsTabKey = SettingsTab;

interface SettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: SettingsTabKey;
}

const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? '0.3.0';

// ---------------------------------------------------------------------------
// FINISH.md P0-285 (2) — BOUNDARY GRANULARITY
//
// THE ARGUMENT. There was exactly ONE ErrorBoundary above everything a
// signed-in user sees (`src/app/page.tsx`, around `<AuthenticatedShell/>`),
// and its fallback REPLACES the tree. So a `TypeError` thrown while rendering
// the Account panel cost the sidebar, the conversation, the composer and the
// user's unsent draft. That was never a decision anybody made; it is what one
// boundary does by construction. [[P3-400]]'s search crash had the same blast
// radius for the same reason, and both were one bad field away from a panel
// nobody was looking at.
//
// A boundary belongs where the app can still be USED without the thing inside
// it. A settings section is the clearest such seam in this product: thirteen
// independent panels, each one reading a different endpoint, behind a tab rail
// that is still perfectly navigable when one of them cannot render. Per-panel
// is finer than per-route and coarser than per-widget, and both of those are
// wrong here — per-route still loses the whole dialog, and per-widget would
// scatter fallbacks through panels whose halves are not independently useful.
//
// THE APP-LEVEL BOUNDARY STAYS. This does not replace it; it stands in front
// of it. A crash outside any inner boundary still reaches it, which is what a
// backstop is for.
//
// WHAT IT DOES WITH THE ERROR — the part that makes a narrow boundary safe.
// A boundary that catches too narrowly HIDES CRASHES: the failure shrinks to
// a corner of the screen nobody screenshots, and the product ships with a
// panel that has been dead for a month. So:
//
//  1. NOTHING IS SWALLOWED. `ErrorBoundary.componentDidCatch` already
//     `console.error`s and calls `captureException`. That is unchanged.
//     P0-1690: this line used to add "(electron-log captures the renderer
//     console)" and to call the console.error the durable record. It is not.
//     `log.initialize()` is called nowhere in `electron/`, so a renderer
//     `console.error` reaches DevTools only. `captureException` is the
//     durable half; the console line is a developer convenience.
//  2. THE FALLBACK STILL SAYS "Something went wrong", VERBATIM, and it is
//     deliberate that it matches the app-level fallback. `e2e/feature-settings
//     .spec.ts` asserts `getByText('Something went wrong')` has count 0 while
//     it walks all thirteen tabs — that assertion is the instrument that found
//     this row, and containing the crash must not blind it. It still fails,
//     and now it fails naming the section instead of "tab not found".
//  3. IT NAMES THE SECTION AND SHOWS THE MESSAGE, so the report a user sends
//     says which panel died.
//  4. `resetKey={activeTab}` — without it the first crash latches and every
//     other section renders the fallback too, which would turn a contained
//     failure back into a total one by a different route.
// ---------------------------------------------------------------------------
function SettingsPanelBoundary({
  section,
  children,
}: {
  section: string;
  children: React.ReactNode;
}) {
  const { t } = useTranslation('settings');
  return (
    <ErrorBoundary
      resetKey={section}
      fallback={(error, reset) => (
        <div
          role="alert"
          data-testid="settings-panel-error"
          data-section={section}
          className="flex flex-col items-center justify-center gap-3 py-12 text-center"
        >
          <p className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
            {t('panelError.title')}
          </p>
          <p className="text-xs" style={{ color: 'var(--c-text-secondary)', maxWidth: 420 }}>
            {t('panelError.body', { section })}
          </p>
          <p className="text-xs font-mono" style={{ color: 'var(--c-text-secondary)', maxWidth: 420 }}>
            {error.message}
          </p>
          <button
            type="button"
            onClick={reset}
            className="px-4 py-1.5 rounded-lg text-xs font-medium"
            style={{ border: '1px solid var(--c-border)', color: 'var(--c-accent)' }}
          >
            {t('panelError.retry')}
          </button>
        </div>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

export const SettingsDialog = React.memo(function SettingsDialog({
  isOpen,
  onClose,
  initialTab = 'general',
}: SettingsDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  // FINISH.md P3-161. The trap's return value is this dialog's layer in the
  // modal stack, and it was being discarded.
  const modalLayer = useFocusTrap(dialogRef, isOpen);

  const [selectedTab, setSelectedTab] = useState<SettingsTabKey>(initialTab);
  const [showExperimental] = useShowExperimentalFeatures();

  // Sync selectedTab when initialTab changes (e.g. opened to 'models' from model selector)
  useEffect(() => {
    if (isOpen) {
      setSelectedTab(initialTab);
    }
  }, [isOpen, initialTab]);

  // -------------------------------------------------------------------------
  // FINISH.md P3-161 -- Escape is registered, not raced.
  // -------------------------------------------------------------------------
  //
  // This was a bare `window` keydown listener with `stopPropagation` and NO
  // top-layer gate: it closed Settings on any Escape, from anywhere, whether
  // or not Settings was the dialog on top. It behaved correctly only because
  // `settings-connectors-tab.tsx` happens to register its overlay's Escape in
  // the CAPTURE phase, which runs first and stops the event.
  //
  // Nothing FAILS when that ordering changes. A future capture-phase listener
  // anywhere in the app, or a React version that reorders effects, silently
  // breaks Escape in Settings -- or worse, silently closes Settings out from
  // under a dialog stacked on top of it -- with no test in the tree that can
  // see either. That is the hazard the row was filed for, and an ordering
  // accident is not a mechanism.
  //
  // `useModalEscape` answers only while THIS layer is the topmost one, and it
  // is handed the layer the focus trap already owns rather than allocating a
  // second one: a modal registered twice sits at two depths in the stack, and
  // the hook's own header records what that cost template-picker.
  useModalEscape(isOpen, onClose, modalLayer);

  const handleBackdropClick = useCallback(
    (e: React.MouseEvent) => {
      if (e.target === e.currentTarget) onClose();
    },
    [onClose],
  );

  // -------------------------------------------------------------------------
  // FINISH.md P3-120 — the tablist is ONE tab stop, and the arrows move in it.
  // -------------------------------------------------------------------------
  //
  // It was TWELVE. Every tab carried the browser's default `tabIndex` of 0 and
  // no key handler existed, so reaching the content of Settings meant twelve
  // Tab presses, and the arrow keys — the only thing WAI-ARIA says moves
  // inside a tablist — did nothing at all. The composer's model listbox was
  // given exactly this treatment under P0-2603; the Settings tablist was not.
  //
  // AUTOMATIC ACTIVATION, deliberately. The APG offers two models: move focus
  // with the arrows and select separately (manual), or select as focus moves
  // (automatic). Automatic is the recommended one where showing a panel is
  // cheap, and it is also what makes the change AUDIBLE — a screen reader
  // announces "Models, tab, 9 of 13, selected" on each arrow, which is the
  // announcement of the panel swap. Nothing moves focus INTO the panel: with
  // automatic activation that would make the next arrow press leave the
  // tablist, i.e. it would break the navigation it was meant to complete.
  //
  // The list is read from the DOM rather than from refs, for the same reason
  // `model-selector.tsx` does it: there are two tablists here (a vertical
  // sidebar at >=900px, a horizontal bar below it) rendering the same twelve
  // keys, and `e.currentTarget` is whichever one the user is actually in.
  const handleTabListKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>, orientation: 'vertical' | 'horizontal') => {
      const nextKey = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
      const prevKey = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
      if (e.key !== nextKey && e.key !== prevKey && e.key !== 'Home' && e.key !== 'End') return;

      const items = Array.from(
        e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      );
      if (items.length === 0) return;

      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      let target: number;
      if (e.key === 'Home') target = 0;
      else if (e.key === 'End') target = items.length - 1;
      else if (current < 0) target = 0;
      else if (e.key === nextKey) target = (current + 1) % items.length;
      else target = (current - 1 + items.length) % items.length;

      e.preventDefault();
      const el = items[target];
      el.focus();
      const key = el.dataset.tabKey as SettingsTabKey | undefined;
      if (key) setSelectedTab(key);
    },
    [],
  );

  // THIRTEEN PEERS IN A COLUMN IS A LIST, NOT A STRUCTURE.
  //
  // Measured against claude.ai side by side: its settings sidebar carries
  // three LABELLED groups, so scanning it means choosing between three kinds
  // of thing and then one item. This offered thirteen equals with nothing to
  // say that four are about the engine and three are about you. Nothing was
  // missing; finding the right one just meant reading all thirteen.
  //
  // The grouping is the one this file already argued for in prose. Both
  // adjacencies it had written down and defended survive intact -- Discovery
  // beside Backend, Elite beside Models and Routing -- which is the evidence
  // that these are its own intent finally drawn, rather than a taxonomy
  // imposed on it from outside.
  const GROUPS = [
    { key: 'app' as const, label: 'App' },
    { key: 'engine' as const, label: 'Models & engine' },
    { key: 'you' as const, label: 'You' },
  ];

  // STILL ONE FLAT ORDERED LIST. `tabs.find(...)` names the header and the
  // panel, the roving tab stop is computed from it, and P3-120's arrow
  // handler reads `[role="tab"]` out of the DOM in document order -- so the
  // reading order below IS the keyboard order, and the group headings must be
  // anything but tabs. `group: null` renders after every group, unheaded.
  const tabs = [
    { key: 'general' as const, label: 'General', group: 'app' as const },
    { key: 'capabilities' as const, label: 'Capabilities', group: 'app' as const },
    { key: 'connectors' as const, label: 'Connectors', group: 'app' as const },
    // PARITY 7.5 / 7.6. Skills used to be a full-screen overlay of its own,
    // whose Connectors half was a sentence telling you to come here. It is a
    // tab now, directly under the Connectors tab it used to point at.
    { key: 'skills' as const, label: 'Skills', group: 'app' as const },

    { key: 'backend' as const, label: 'Backend', group: 'engine' as const },
    // Next to Backend because it answers the question Backend asks: you have
    // pointed RigRun somewhere -- what is actually there, and did it answer?
    { key: 'discovery' as const, label: 'Discovery', group: 'engine' as const },
    { key: 'models' as const, label: 'Models', group: 'engine' as const },
    { key: 'routing' as const, label: 'Routing', group: 'engine' as const },
    // Next to Models and Routing because that is what it is: which models are
    // resident, and which one traffic goes to. It is not its own top-level
    // destination -- the model pool is something you configure once, not a
    // place you work.
    { key: 'elite' as const, label: 'Elite', group: 'engine' as const },
    { key: 'agentic' as const, label: 'Agentic', group: 'engine' as const },

    { key: 'account' as const, label: 'Account', group: 'you' as const },
    { key: 'privacy' as const, label: 'Privacy', group: 'you' as const },
    { key: 'usage' as const, label: 'Usage', group: 'you' as const },

    // Ungrouped, and last. About is not a setting -- it is the version
    // string and the licences. Giving it a heading of its own would be a
    // group of one, which reads as an oversight rather than a decision.
    { key: 'about' as const, label: 'About', group: null },
  ];

  const visibleTabs = tabs.filter((tb) => {
    const feature = getFeatureForSurface(`settings-tab:${tb.key}`);
    return !feature || showExperimental || feature.tier !== 'experimental';
  });
  const activeTab: SettingsTabKey = visibleTabs.some((tb) => tb.key === selectedTab)
    ? selectedTab
    : 'general';
  const activeTabFeature = getFeatureForSurface(`settings-tab:${activeTab}`);

  // ONE spelling of a sidebar tab, lifted out of the JSX so the grouped
  // rendering below does not become a second copy of it. This file already
  // mounts the same thirteen keys in two tablists; a third spelling for the
  // grouped list is how two renderings of one control drift apart, which is
  // the defect semantic-search-results.tsx documents at length.
  const renderSidebarTab = (tab: (typeof tabs)[number]) => {
    const tabFeature = getFeatureForSurface(`settings-tab:${tab.key}`);
    const hasTag = !!tabFeature && tabFeature.tier !== 'core';
    return (
      <div
        key={tab.key}
        className="flex w-full items-center gap-1 rounded-lg transition-colors"
        style={{
          color: activeTab === tab.key ? 'var(--c-text-primary)' : 'var(--c-text-secondary)',
          backgroundColor: activeTab === tab.key ? 'var(--c-bg-hover)' : 'transparent',
          paddingRight: hasTag ? '0.5rem' : undefined,
        }}
        onMouseEnter={(e) => {
          if (activeTab !== tab.key) {
            e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)';
            e.currentTarget.style.color = 'var(--c-text-primary)';
          }
        }}
        onMouseLeave={(e) => {
          if (activeTab !== tab.key) {
            e.currentTarget.style.backgroundColor = 'transparent';
            e.currentTarget.style.color = 'var(--c-text-secondary)';
          }
        }}
      >
        <button
          type="button"
          role="tab"
          data-tab-key={tab.key}
          // P3-120. The roving tab stop: the selected tab is the only
          // one in the tab order, so Tab enters and leaves the list
          // once and the arrows move within it.
          tabIndex={activeTab === tab.key ? 0 : -1}
          aria-selected={activeTab === tab.key}
          aria-controls={`settings-tabpanel-${tab.key}`}
          className="flex-1 min-w-0 cursor-pointer truncate rounded-lg px-3 py-2 text-left text-sm font-medium transition-colors"
          style={{ color: 'inherit', backgroundColor: 'transparent' }}
          onClick={() => setSelectedTab(tab.key)}
        >
          {tab.label}
        </button>
        {hasTag && (
          <FeatureTierTag
            featureId={tabFeature.id}
            tabIndex={-1}
            testId={`settings-nav-tag-${tab.key}`}
          />
        )}
      </div>
    );
  };
  // P0-285 (2). Every section renders inside its own boundary. See
  // SettingsPanelBoundary above for why this seam and not a coarser one.
  const tabContent = (
    <SettingsPanelBoundary section={tabs.find((tb) => tb.key === activeTab)?.label ?? 'Settings'}>
      {activeTab === 'general' && <GeneralSettings />}
      {activeTab === 'backend' && <SettingsBackendTab />}
      {activeTab === 'discovery' && (
        <Suspense fallback={<DiscoveryLedgerLoading />}>
          <DiscoveryLedger />
        </Suspense>
      )}
      {activeTab === 'account' && <SettingsAccountTab />}
      {activeTab === 'privacy' && <SettingsPrivacyTab />}
      {activeTab === 'usage' && <SettingsUsageTab />}
      {activeTab === 'capabilities' && <SettingsCapabilitiesTab />}
      {activeTab === 'skills' && <SettingsSkillsTab />}
      {activeTab === 'connectors' && (
        <Suspense fallback={<div className="py-8 text-center text-xs" style={{ color: 'var(--c-text-secondary)' }} role="status" aria-live="polite">Loading connectors...</div>}>
          <SettingsConnectorsTab />
        </Suspense>
      )}
      {activeTab === 'models' && (
        <Suspense fallback={<div className="py-8 text-center text-xs" style={{ color: 'var(--c-text-secondary)' }} role="status" aria-live="polite">Loading models...</div>}>
          <SettingsModelsTab />
        </Suspense>
      )}
      {activeTab === 'routing' && (
        <Suspense fallback={<div className="py-8 text-center text-xs" style={{ color: 'var(--c-text-secondary)' }} role="status" aria-live="polite">Loading routing...</div>}>
          <RoutingSettings />
        </Suspense>
      )}
      {activeTab === 'elite' && (
        <Suspense fallback={<div className="py-8 text-center text-xs" style={{ color: 'var(--c-text-secondary)' }} role="status" aria-live="polite">Loading Elite...</div>}>
          {/* The dashboard is written as a full-height page; inside the
              settings content column it needs a height to fill or its
              flex-1 body collapses to nothing. */}
          <div style={{ height: 560 }}>
            <EliteDashboard />
          </div>
        </Suspense>
      )}
      {activeTab === 'agentic' && (
        <Suspense fallback={<div className="py-8 text-center text-xs" style={{ color: 'var(--c-text-secondary)' }} role="status" aria-live="polite">Loading agentic stack...</div>}>
          <OrchestratorPanel />
        </Suspense>
      )}
      {activeTab === 'about' && <AboutSettings version={APP_VERSION} onOpenTab={setSelectedTab} />}
    </SettingsPanelBoundary>
  );

  return createPortal(
    <AnimatePresence>
      {isOpen && (
        <AnimatedOverlay
          className="fixed inset-0 z-[9999] flex items-center justify-center"
          style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
          onClick={handleBackdropClick}
          ariaHidden={false}
        >
          {/* Inject responsive styles once */}
          <style>{settingsResponsiveStyles}</style>

          <AnimatedDialogContent
            dialogRef={dialogRef}
            className="settings-dialog-container flex rounded-xl shadow-2xl overflow-hidden"
            style={{
              backgroundColor: 'var(--c-bg-primary)',
              border: '1px solid var(--c-border)',
            }}
            role="dialog"
            ariaModal={true}
            ariaLabel="Settings"
          >
        {/* ── Wide layout (≥900px): vertical sidebar + content ── */}
        <div className="settings-sidebar-nav hidden" style={{ borderRight: '1px solid var(--c-border)' }}>
          <div className="px-6 py-5">
            <h2 className="text-base font-semibold" style={{ color: 'var(--c-text-primary)' }}>Settings</h2>
          </div>
          <nav
            className="flex flex-col gap-0.5 px-3 pb-4"
            role="tablist"
            aria-label="Settings sections"
            aria-orientation="vertical"
            onKeyDown={(e) => handleTabListKeyDown(e, 'vertical')}
          >
            {/* Grouped, in the flat order declared above, so what is read down
                the column is exactly what the arrow keys walk.

                The heading is a plain <div> and aria-hidden, deliberately.
                P3-120's handler collects `[role="tab"]` from this element in
                document order, so anything that is not a tab is invisible to
                it -- and a heading that claimed a role would put a stop in the
                middle of the list it exists to label. A screen reader already
                hears "Models, tab, 4 of 13"; interleaving three more
                announcements into that is noise, not structure. The grouping
                is a VISUAL aid to scanning, and it says so. */}
            {GROUPS.map((group) => {
              const inGroup = visibleTabs.filter((t) => t.group === group.key);
              if (inGroup.length === 0) return null;
              return (
                <Fragment key={group.key}>
                  <div
                    aria-hidden="true"
                    className="px-3 pb-1 pt-4 text-[11px] font-semibold uppercase tracking-wider first:pt-0"
                    style={{ color: 'var(--c-text-secondary)', opacity: 0.7 }}
                  >
                    {group.label}
                  </div>
                  {inGroup.map(renderSidebarTab)}
                </Fragment>
              );
            })}
            {/* Ungrouped, last, and with no heading: a group of one reads as
                an oversight rather than a decision.

                It needs the RULE, though. Without it the packaged build read

                  [You]  Account / Privacy / Usage / About

                -- About indistinguishable from the three above it, so the
                heading silently claimed a fourth member. The DOM was correct
                and the picture was not, which is why this was invisible to
                the unit test and obvious the moment the app was opened.
                A separator says "different kind of thing" without having to
                invent a name for the kind; the row menu uses the same device
                to set its destructive item apart. */}
            {visibleTabs.some((t) => t.group === null) && (
              // `aria-hidden`, NOT `role="separator"`. The only children ARIA
              // admits inside a tablist are tabs; a separator there is an
              // invented child, and P3-120's handler and every screen reader
              // would have to step over it. The same treatment as the group
              // headings: visible structure, invisible to the a11y tree.
              <div
                aria-hidden="true"
                className="mx-3 mb-1 mt-4"
                style={{ borderTop: '1px solid var(--c-border)' }}
              />
            )}
            {visibleTabs.filter((t) => t.group === null).map(renderSidebarTab)}
          </nav>
        </div>

        <div className="flex flex-1 flex-col min-w-0">
          {/* ── Header (always visible) ── */}
          <div
            className="flex items-center justify-between px-6 py-4 shrink-0"
            style={{ borderBottom: '1px solid var(--c-border)' }}
          >
            {/* On wide screens the title is in the sidebar, so show the current tab name */}
            <h2 className="settings-header-title text-base font-semibold" style={{ color: 'var(--c-text-primary)' }}>
              Settings
            </h2>
            <div className="flex items-center gap-2">
              <h2 className="settings-header-tab-title text-base font-semibold hidden" style={{ color: 'var(--c-text-primary)' }}>
                {visibleTabs.find((t) => t.key === activeTab)?.label ?? 'Settings'}
              </h2>
              {activeTabFeature && activeTabFeature.tier !== 'core' && (
                <FeatureTierTag featureId={activeTabFeature.id} />
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="flex items-center justify-center rounded-md p-1.5 transition-colors rr-hover-bg rr-hover-fg"
              style={{ color: 'var(--c-text-secondary)' }}
              aria-label="Close settings"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* ── Horizontal tab bar (narrow screens only) ── */}
          <div
            className="settings-horizontal-tabs flex gap-0 overflow-x-auto px-6 shrink-0"
            style={{ borderBottom: '1px solid var(--c-border)' }}
            role="tablist"
            aria-label="Settings sections"
            aria-orientation="horizontal"
            onKeyDown={(e) => handleTabListKeyDown(e, 'horizontal')}
          >
            {visibleTabs.map((tab) => {
              const tabFeature = getFeatureForSurface(`settings-tab:${tab.key}`);
              const hasTag = !!tabFeature && tabFeature.tier !== 'core';
              return (
              <div
                key={tab.key}
                className="flex items-center gap-1.5 whitespace-nowrap px-4 py-2.5 shrink-0"
                style={{
                  borderBottom: activeTab === tab.key ? '2px solid var(--c-accent)' : '2px solid transparent',
                }}
              >
                <button
                  type="button"
                  role="tab"
                  data-tab-key={tab.key}
                  // P3-120, narrow layout. Same roving stop as the sidebar list.
                  tabIndex={activeTab === tab.key ? 0 : -1}
                  aria-selected={activeTab === tab.key}
                  aria-controls={`settings-tabpanel-${tab.key}`}
                  className="cursor-pointer text-xs font-medium transition-colors"
                  style={{
                    color: activeTab === tab.key ? 'var(--c-accent)' : 'var(--c-text-secondary)',
                  }}
                  onClick={() => setSelectedTab(tab.key)}
                  onMouseEnter={(e) => {
                    if (activeTab !== tab.key) e.currentTarget.style.color = 'var(--c-text-primary)';
                  }}
                  onMouseLeave={(e) => {
                    if (activeTab !== tab.key) e.currentTarget.style.color = 'var(--c-text-secondary)';
                  }}
                >
                  {tab.label}
                </button>
                {hasTag && (
                  <FeatureTierTag
                    featureId={tabFeature.id}
                    tabIndex={-1}
                    testId={`settings-htab-tag-${tab.key}`}
                  />
                )}
              </div>
              );
            })}
          </div>

          {/* ── Content area ── */}
          <div className="flex-1 overflow-y-auto px-6 py-5" style={{ minHeight: 300 }} role="tabpanel" id={`settings-tabpanel-${activeTab}`} aria-label={visibleTabs.find((t) => t.key === activeTab)?.label ?? 'Settings'}>
            <div className="mx-auto settings-content-max-width">
              {tabContent}
            </div>
          </div>
        </div>
          </AnimatedDialogContent>
        </AnimatedOverlay>
      )}
    </AnimatePresence>,
    document.body,
  );
});

// ---------------------------------------------------------------------------
// General Settings Tab
// ---------------------------------------------------------------------------

type ThemeValue = 'dark' | 'light' | 'system';

function applyTheme(val: ThemeValue) {
  localStorage.setItem('rigrun-theme', val);
  const resolved = val === 'system'
    ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : val;
  const root = document.documentElement;
  root.setAttribute('data-theme', resolved);
  root.classList.remove('light', 'dark');
  root.classList.add(resolved);
  if ('rigrun' in window && window.rigrun?.theme?.set) {
    window.rigrun.theme.set(val).catch(() => {});
  }
}

function ChatWidthSelector() {
  const [width, setWidth] = useState<ChatWidth>(DEFAULT_CHAT_WIDTH);

  useEffect(() => {
    setWidth(storedChatWidth());
  }, []);

  const handleSelect = useCallback((val: ChatWidth) => {
    setWidth(val);
    setChatWidth(val);
  }, []);

  return (
    <div className="flex gap-3">
      {CHAT_WIDTHS.map((opt) => {
        const selected = width === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            className="flex flex-col items-center gap-1.5"
            onClick={() => handleSelect(opt.value)}
            aria-label={`${opt.label} chat width`}
            aria-pressed={selected}
          >
            {/* A preview of the thing being chosen: text lines at the chosen
                measure inside a window, so the choice reads at a glance
                instead of asking the user to imagine a pixel count. */}
            <div
              className="flex flex-col justify-center gap-1 rounded-lg p-2 transition-all"
              style={{
                width: 80,
                height: 56,
                backgroundColor: 'var(--c-bg-primary)',
                border: selected ? '2px solid var(--c-accent)' : '2px solid var(--c-bg-hover)',
              }}
            >
              {[0.9, 0.75, 0.85].map((rowScale, i) => (
                <div
                  key={i}
                  className="rounded"
                  style={{
                    height: 4,
                    width: `${
                      (opt.value === 'comfortable' ? 45 : opt.value === 'wide' ? 70 : 96) * rowScale
                    }%`,
                    margin: '0 auto',
                    backgroundColor: 'var(--c-text-primary)',
                    opacity: 0.45,
                  }}
                />
              ))}
            </div>
            <span
              className="text-[11px] font-medium"
              style={{ color: selected ? 'var(--c-accent)' : 'var(--c-text-secondary)' }}
            >
              {opt.label}
            </span>
            <span className="text-[10px]" style={{ color: 'var(--c-text-secondary)', opacity: 0.8 }}>
              {opt.hint}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function ThemeCardSelector() {
  const [theme, setTheme] = useState<ThemeValue>('dark');

  useEffect(() => {
    const stored = localStorage.getItem('rigrun-theme') as ThemeValue | null;
    if (stored) setTheme(stored);
  }, []);

  const handleSelect = useCallback((val: ThemeValue) => {
    setTheme(val);
    applyTheme(val);
  }, []);

  const cards: { value: ThemeValue; label: string; bg: string; surface: string; text: string; accent: string }[] = [
    { value: 'light', label: 'Light', bg: '#EDF1F3', surface: '#F3F6F7', text: '#1A2226', accent: 'var(--c-accent)' },
    { value: 'system', label: 'Auto', bg: '#888', surface: '#AAA', text: '#333', accent: 'var(--c-accent)' },
    { value: 'dark', label: 'Dark', bg: '#141A1D', surface: '#1A2326', text: '#E1ECE8', accent: 'var(--c-accent)' },
  ];

  return (
    <div className="flex gap-3">
      {cards.map((card) => (
        <button
          key={card.value}
          type="button"
          className="flex flex-col items-center gap-1.5"
          onClick={() => handleSelect(card.value)}
          aria-label={`${card.label} theme`}
          aria-pressed={theme === card.value}
        >
          {/* Mini preview card */}
          <div
            className="flex flex-col gap-1 rounded-lg p-2 transition-all"
            style={{
              width: 80,
              height: 56,
              backgroundColor: card.value === 'system' ? 'linear-gradient(135deg, #EDF1F3 50%, var(--c-bg-primary) 50%)' : card.bg,
              background: card.value === 'system'
                ? 'linear-gradient(135deg, #EDF1F3 50%, var(--c-bg-primary) 50%)'
                : card.bg,
              border: theme === card.value ? '2px solid var(--c-accent)' : '2px solid var(--c-bg-hover)',
            }}
          >
            <div className="flex gap-1">
              <div className="rounded" style={{ width: 28, height: 4, backgroundColor: card.text, opacity: 0.6 }} />
              <div className="rounded" style={{ width: 16, height: 4, backgroundColor: card.text, opacity: 0.3 }} />
            </div>
            <div className="rounded" style={{ width: '100%', height: 14, backgroundColor: card.surface, opacity: 0.8 }} />
            <div className="flex items-center gap-1 mt-auto">
              <div className="rounded" style={{ width: '60%', height: 10, backgroundColor: card.surface, opacity: 0.6 }} />
              <div className="rounded" style={{ width: 10, height: 10, backgroundColor: card.accent, borderRadius: 2 }} />
            </div>
          </div>
          <span className="text-[10px] font-medium" style={{ color: theme === card.value ? 'var(--c-accent)' : 'var(--c-text-secondary)' }}>
            {card.label}
          </span>
        </button>
      ))}
    </div>
  );
}

type FontValue = Exclude<ChatFont, 'serif'>;

// P3-115. This selector wrote `rigrun:font` and set `data-font` in the same
// click, and nothing anywhere restored either at launch. After a restart the
// page rendered in the default face while this card still drew the accent ring
// around "Dyslexic friendly": the control reported a preference the app was not
// honouring. The read/write/apply trio now lives in lib/chat-font.ts and
// src/app/page.tsx applies the stored value on load, beside the chat width that
// was already restored there.
function FontSelector() {
  const [font, setFont] = useState<FontValue>('default');

  useEffect(() => {
    const stored = storedChatFont();
    if (stored !== 'serif') setFont(stored);
  }, []);

  const handleSelect = useCallback((val: FontValue) => {
    setFont(val);
    setChatFont(val);
  }, []);

  const fonts: { value: FontValue; label: string; family: string }[] = [
    { value: 'default', label: 'Default', family: 'inherit' },
    { value: 'sans', label: 'Sans', family: 'Inter, system-ui, sans-serif' },
    { value: 'system', label: 'System', family: 'system-ui, -apple-system, sans-serif' },
    { value: 'dyslexic', label: 'Dyslexic friendly', family: 'OpenDyslexic, Comic Sans MS, sans-serif' },
  ];

  return (
    <div className="flex gap-3">
      {fonts.map((f) => (
        <button
          key={f.value}
          type="button"
          className="flex flex-col items-center gap-1.5"
          onClick={() => handleSelect(f.value)}
          aria-label={`${f.label} font`}
          aria-pressed={font === f.value}
        >
          <div
            className="flex items-center justify-center rounded-lg transition-all"
            style={{
              width: 64,
              height: 48,
              backgroundColor: 'var(--c-bg-surface)',
              border: font === f.value ? '2px solid var(--c-accent)' : '2px solid var(--c-bg-hover)',
              fontFamily: f.family,
              fontSize: 18,
              fontWeight: 500,
              color: 'var(--c-text-primary)',
            }}
          >
            Aa
          </div>
          <span className="text-[10px] font-medium" style={{ color: font === f.value ? 'var(--c-accent)' : 'var(--c-text-secondary)' }}>
            {f.label}
          </span>
        </button>
      ))}
    </div>
  );
}

function PersonalPreferences() {
  const [prefs, setPrefs] = useState('');

  useEffect(() => {
    const stored = localStorage.getItem('rigrun:personalPreferences');
    if (stored) setPrefs(stored);
  }, []);

  const handleChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setPrefs(val);
    if (val.trim()) {
      localStorage.setItem('rigrun:personalPreferences', val);
    } else {
      localStorage.removeItem('rigrun:personalPreferences');
    }
  }, []);

  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      <div className="flex flex-col gap-0.5">
        <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
          Personal preferences
        </span>
        <span id="prefs-description" className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
          Instructions applied to all conversations
        </span>
      </div>
      <textarea
        value={prefs}
        onChange={handleChange}
        placeholder="e.g. ask clarifying questions before giving detailed answers"
        className="w-full resize-none rounded-lg px-3 py-2 text-xs outline-none"
        style={{
          backgroundColor: 'var(--c-bg-hover)',
          color: 'var(--c-text-primary)',
          border: '1px solid var(--c-border)',
          minHeight: 64,
        }}
        rows={3}
        aria-label="Personal preferences for AI responses"
        aria-describedby="prefs-description"
      />
    </div>
  );
}

const AVATAR_COLORS = [
  'var(--c-accent)', '#B05EC2', '#E0A852', '#5EC269', '#5EAEC2',
  '#E05252', '#C4673E', '#6A9BCC', '#788C5D', '#D97757',
];

const WORK_ROLES = [
  'Software engineer',
  'Data scientist',
  'Product manager',
  'Designer',
  'Researcher',
  'Student',
  'Writer / Content creator',
  'Operations / Admin',
  'Executive / Leadership',
  'Sales / Marketing',
  'Legal / Compliance',
  'Defense / Intelligence',
  'Other',
];

function ProfileSection() {
  const [displayName, setDisplayName] = useState('');
  const [callName, setCallName] = useState('');
  const [avatarColor, setAvatarColor] = useState('var(--c-accent)');
  const [workRole, setWorkRole] = useState('');

  useEffect(() => {
    const storedDisplay = localStorage.getItem('rigrun:user:displayName');
    if (storedDisplay) setDisplayName(storedDisplay);
    const storedCall = localStorage.getItem('rigrun:user:callName');
    if (storedCall) {
      setCallName(storedCall);
    } else if (storedDisplay) {
      // Auto-populate callName from the first word of displayName
      const firstName = storedDisplay.trim().split(/\s+/)[0];
      if (firstName) {
        setCallName(firstName);
        localStorage.setItem('rigrun:user:callName', firstName);
      }
    }
    const storedColor = localStorage.getItem('rigrun:user:avatarColor');
    if (storedColor) setAvatarColor(storedColor);
    const storedRole = localStorage.getItem('rigrun:user:workRole');
    if (storedRole) setWorkRole(storedRole);
  }, []);

  const handleDisplayNameChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setDisplayName(val);
    if (val.trim()) {
      localStorage.setItem('rigrun:user:displayName', val.trim());
      // Auto-populate callName from first name if callName is still empty
      const currentCallName = localStorage.getItem('rigrun:user:callName');
      if (!currentCallName) {
        const firstName = val.trim().split(/\s+/)[0];
        if (firstName) {
          setCallName(firstName);
          localStorage.setItem('rigrun:user:callName', firstName);
        }
      }
    } else {
      localStorage.removeItem('rigrun:user:displayName');
    }
    // Notify same-window listeners (e.g. the home-page greeting). The native
    // `storage` event does not fire for the writing window, so we dispatch a
    // CustomEvent that the consumer subscribes to alongside `storage`.
    window.dispatchEvent(new CustomEvent('rigrun:user:displayName-changed'));
  }, []);

  const handleCallNameChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setCallName(val);
    if (val.trim()) {
      localStorage.setItem('rigrun:user:callName', val.trim());
    } else {
      localStorage.removeItem('rigrun:user:callName');
    }
  }, []);

  // P3-115: this wrote the colour and dispatched nothing, so the sidebar
  // footer's avatar kept the previous colour until the whole app was reloaded —
  // while the name, written two handlers up, did broadcast. One identity, two
  // update paths, one of them missing.
  const handleRandomizeAvatar = useCallback(() => {
    const next = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
    setAvatarColor(next);
    localStorage.setItem('rigrun:user:avatarColor', next);
    window.dispatchEvent(new CustomEvent('rigrun:user:avatarColor-changed'));
  }, []);

  const handleWorkRoleChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    const val = e.target.value;
    setWorkRole(val);
    if (val) {
      localStorage.setItem('rigrun:user:workRole', val);
    } else {
      localStorage.removeItem('rigrun:user:workRole');
    }
  }, []);

  // FIX PW-2: Extract first letter/digit for avatar, skipping non-alphanumeric
  // characters so names like "<script>" don't produce `<` as the initial.
  const initials = (() => {
    if (!displayName) return 'U';
    const match = displayName.match(/[a-zA-Z0-9]/);
    return match ? match[0].toUpperCase() : displayName.charAt(0).toUpperCase();
  })();

  return (
    <div className="flex flex-col gap-4 rounded-lg overflow-hidden p-4" style={{ backgroundColor: 'var(--c-bg-surface)' }}>
      <div className="flex items-center gap-3">
        {/* Avatar with randomize */}
        <button
          type="button"
          onClick={handleRandomizeAvatar}
          className="relative flex h-10 w-10 items-center justify-center rounded-full text-sm font-semibold select-none shrink-0 group transition-opacity"
          style={{ backgroundColor: avatarColor, color: 'var(--c-bg-primary)' }}
          aria-label="Randomize avatar color"
          title="Randomize avatar"
        >
          <span className="group-hover:opacity-0 transition-opacity">{initials}</span>
          <svg
            className="absolute inset-0 m-auto h-4 w-4 opacity-0 group-hover:opacity-100 transition-opacity"
            fill="none"
            stroke="var(--c-bg-primary)"
            viewBox="0 0 24 24"
            strokeWidth={2}
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
          </svg>
        </button>
        {/* Full name */}
        <div className="flex flex-col gap-1 flex-1">
          {/* htmlFor/id rather than an aria-label: the label is already on
              screen, and associating it makes it the accessible name AND makes
              clicking it focus the field. A duplicate aria-label would satisfy
              the checker while leaving the visible label inert. */}
          <label
            htmlFor="settings-full-name"
            className="text-[10px] font-medium"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            Full name
          </label>
          <input
            id="settings-full-name"
            type="text"
            value={displayName}
            onChange={handleDisplayNameChange}
            placeholder="Your name"
            className="w-full rounded-md px-2.5 py-1.5 text-xs outline-none transition-colors focus:ring-1"
            style={{
              backgroundColor: 'var(--c-bg-hover)',
              color: 'var(--c-text-primary)',
              border: '1px solid var(--c-border)',
            }}
            maxLength={100}
          />
        </div>
      </div>
      <div className="flex flex-col gap-1" style={{ borderTop: '1px solid var(--c-border)', paddingTop: 12 }}>
        <label
          htmlFor="settings-call-name"
          className="text-[10px] font-medium"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          What should RigRun call you?
        </label>
        <input
          id="settings-call-name"
          type="text"
          value={callName}
          onChange={handleCallNameChange}
          placeholder={displayName ? displayName.split(/\s+/)[0] || 'A nickname or first name' : 'A nickname or first name'}
          className="w-full rounded-md px-2.5 py-1.5 text-xs outline-none transition-colors focus:ring-1"
          style={{
            backgroundColor: 'var(--c-bg-hover)',
            color: 'var(--c-text-primary)',
            border: '1px solid var(--c-border)',
          }}
          maxLength={50}
        />
        <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
          Used in conversations to personalize responses
        </span>
      </div>
      <div className="flex flex-col gap-1" style={{ borderTop: '1px solid var(--c-border)', paddingTop: 12 }}>
        <label className="text-[10px] font-medium" style={{ color: 'var(--c-text-secondary)' }}>What best describes your work?</label>
        <select
          value={workRole}
          onChange={handleWorkRoleChange}
          className="w-full rounded-md px-2.5 py-1.5 text-xs outline-none transition-colors appearance-none cursor-pointer"
          style={{
            backgroundColor: 'var(--c-bg-hover)',
            color: workRole ? 'var(--c-text-primary)' : 'var(--c-text-tertiary)',
            border: '1px solid var(--c-border)',
            backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23788A84' stroke-width='2'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E")`,
            backgroundRepeat: 'no-repeat',
            backgroundPosition: 'right 8px center',
            paddingRight: 28,
          }}
          aria-label="Work role"
        >
          <option value="" style={{ color: 'var(--c-text-tertiary)' }}>Select your role...</option>
          {WORK_ROLES.map((role) => (
            <option key={role} value={role} style={{ color: 'var(--c-text-primary)', backgroundColor: 'var(--c-bg-hover)' }}>
              {role}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

/**
 * Response Effort selector.
 *
 * Lives HERE, in features/sidebar/settings-dialog.tsx, because this is the
 * dialog that is actually mounted — sidebar.tsx:24 imports it. There is a
 * second, orphaned settings dialog under features/settings/ that nothing
 * imports (left over from "consolidate the two Settings dialogs onto the full
 * one"), and this control was originally added there. The backend wiring was
 * complete and correct, readEffort() was consumed on every send — but the only
 * way to CHANGE the value sat in unreachable UI, pinning effort to the
 * 'adaptive' default forever.
 *
 * That is the placebo pattern with the polarity flipped: not a control that
 * does nothing, but a working feature with no reachable control. Same net
 * result for the user.
 */
function ResponseEffortSelector() {
  const [effort, setEffort] = useState<EffortMode>('adaptive');

  useEffect(() => {
    setEffort(readEffort());
  }, []);

  const handleSelect = useCallback((mode: EffortMode) => {
    setEffort(mode);
    writeEffort(mode);
  }, []);

  return (
    <div className="flex flex-col gap-2">
      {EFFORT_MODES.map((mode) => {
        const selected = effort === mode;
        return (
          <button
            key={mode}
            type="button"
            onClick={() => handleSelect(mode)}
            aria-pressed={selected}
            className="flex w-full items-start gap-3 rounded-md px-3 py-2.5 text-left transition-colors"
            style={{
              backgroundColor: 'var(--c-bg-primary)',
              border: `1px solid ${selected ? 'var(--c-accent)' : 'var(--c-border)'}`,
            }}
          >
            <span
              aria-hidden="true"
              className="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full"
              style={{
                border: `1.5px solid ${selected ? 'var(--c-accent)' : 'var(--c-text-secondary)'}`,
              }}
            >
              {selected && (
                <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: 'var(--c-accent)' }} />
              )}
            </span>
            <span className="min-w-0">
              <span className="block text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                {EFFORT_LABELS[mode]}
              </span>
              <span className="mt-0.5 block text-[10px] leading-snug" style={{ color: 'var(--c-text-secondary)' }}>
                {EFFORT_DESCRIPTIONS[mode]}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Agent iteration budget selector.
 *
 * How many tool-use rounds an agentic turn may take. This was a compile-time
 * constant of 25 on the server — fine for answering a question with a few tool
 * calls, far too small for building anything, since writing a twenty-file
 * project costs at least twenty iterations before a single mistake is
 * corrected. The loop hit its ceiling mid-build and reported completion.
 *
 * It became a request parameter, but the desktop never sent one, so the
 * default applied to everybody regardless. This is the control that makes the
 * parameter reachable — the other half of the same placebo pattern the effort
 * selector above documents.
 */
function AgentIterationsSelector() {
  const [iterations, setIterations] = useState<number>(DEFAULT_AGENT_ITERATIONS);

  useEffect(() => {
    setIterations(readAgentIterations());
  }, []);

  const handleSelect = useCallback((value: number) => {
    setIterations(value);
    writeAgentIterations(value);
  }, []);

  return (
    <div className="flex flex-col gap-2">
      {AGENT_ITERATION_PRESETS.map((preset) => {
        const selected = iterations === preset.value;
        return (
          <button
            key={preset.value}
            type="button"
            onClick={() => handleSelect(preset.value)}
            aria-pressed={selected}
            className="flex w-full items-start gap-3 rounded-md px-3 py-2.5 text-left transition-colors"
            style={{
              backgroundColor: 'var(--c-bg-primary)',
              border: `1px solid ${selected ? 'var(--c-accent)' : 'var(--c-border)'}`,
            }}
          >
            <span
              aria-hidden="true"
              className="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full"
              style={{
                border: `1.5px solid ${selected ? 'var(--c-accent)' : 'var(--c-text-secondary)'}`,
              }}
            >
              {selected && (
                <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: 'var(--c-accent)' }} />
              )}
            </span>
            <span className="min-w-0">
              <span className="block text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
                {preset.label} · {preset.value} steps
              </span>
              <span className="mt-0.5 block text-[10px] leading-snug" style={{ color: 'var(--c-text-secondary)' }}>
                {preset.description}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function GeneralSettings() {
  return (
    <div className="flex flex-col gap-6">
      {/* Response Effort */}
      <div className="flex flex-col gap-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--c-text-secondary)' }}>
          Response Effort
        </h3>
        <div className="flex flex-col gap-3 rounded-lg overflow-hidden p-4" style={{ backgroundColor: 'var(--c-bg-surface)' }}>
          <span className="text-[11px] leading-snug" style={{ color: 'var(--c-text-secondary)' }}>
            How hard reasoning models are asked to work. Applies when a conversation has not
            picked its own depth — the model selector still overrides this per conversation.
            Local models run on your own hardware, so higher effort costs time, not money.
          </span>
          <ResponseEffortSelector />
        </div>
      </div>

      {/* Agent Steps */}
      <div className="flex flex-col gap-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--c-text-secondary)' }}>
          Agent Steps
        </h3>
        <div className="flex flex-col gap-3 rounded-lg overflow-hidden p-4" style={{ backgroundColor: 'var(--c-bg-surface)' }}>
          <span className="text-[11px] leading-snug" style={{ color: 'var(--c-text-secondary)' }}>
            How many tool-use rounds an agentic turn may take before it stops. Each file written,
            command run, or error corrected is one step, so building something needs far more of
            them than answering a question. A run that hits the limit stops where it is.
          </span>
          <AgentIterationsSelector />
        </div>
      </div>

      {/* Profile */}
      <div className="flex flex-col gap-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--c-text-secondary)' }}>
          Profile
        </h3>
        <ProfileSection />
      </div>

      {/* Color Mode */}
      <div className="flex flex-col gap-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--c-text-secondary)' }}>
          Appearance
        </h3>
        <div className="flex flex-col gap-4 rounded-lg overflow-hidden p-4" style={{ backgroundColor: 'var(--c-bg-surface)' }}>
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>Color mode</span>
            <ThemeCardSelector />
          </div>
          <div className="flex flex-col gap-2" style={{ borderTop: '1px solid var(--c-border)', paddingTop: 12 }}>
            <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>Chat width</span>
            <ChatWidthSelector />
          </div>
          <div className="flex flex-col gap-2" style={{ borderTop: '1px solid var(--c-border)', paddingTop: 12 }}>
            <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>Chat font</span>
            <FontSelector />
          </div>
          <LanguageSelector />
        </div>
      </div>

      {/* Notifications */}
      <SettingsSection title="Notifications">
        <NotificationToggle
          storageKey="rigrun:notifications:responseComplete"
          label="Response completions"
          description="Get notified when the AI has finished a response"
          defaultValue
        />
        <NotificationToggle
          storageKey="rigrun:notifications:sound"
          label="Notification sounds"
          description="Play a sound when a response is ready"
          defaultValue={false}
        />
      </SettingsSection>

      {/* DUMB-USER H1: Developer-mode toggles. TTFT + tok/s pills clutter
          the chat for non-engineers — opt-in here. */}
      <SettingsSection title="Developer">
        <NotificationToggle
          storageKey="rigrun:dev:showPerfStats"
          changedEvent="rigrun:dev:showPerfStats-changed"
          label="Show per-message latency stats"
          description="Display TTFT and tokens/sec below assistant messages"
          defaultValue={false}
        />
      </SettingsSection>

      {/* Personal Preferences */}
      <SettingsSection title="Preferences">
        <PersonalPreferences />
      </SettingsSection>

      {/* DUMB-USER D7: Removed Telemetry + Data-storage info from General.
          These were duplicates of the Privacy tab. See settings-privacy-tab.tsx
          for the canonical toggles. */}

      <SettingsSection title="Keyboard Shortcuts">
        <ShortcutCategory label="Navigation" />
        <ShortcutRow label="New conversation" shortcut="N" />
        <ShortcutRow label="Search conversations" shortcut="K" />
        <ShortcutRow label="Toggle sidebar" shortcut="B" />
        <ShortcutRow label="Navigate conversations" shortcut="↑ / ↓" noMod />
        <ShortcutRow label="Open conversation" shortcut="Enter" noMod />
        <ShortcutCategory label="Chat" />
        <ShortcutRow label="Send message" shortcut="Enter" noMod />
        <ShortcutRow label="New line" shortcut="Shift+Enter" noMod />
        <ShortcutRow label="Stop / Cancel" shortcut="Escape" noMod />
        <ShortcutRow label="Settings" shortcut="Shift+," />
        <ShortcutCategory label="Formatting (in message input)" />
        <ShortcutRow label="Bold" shortcut="B" />
        <ShortcutRow label="Italic" shortcut="I" />
        <ShortcutRow label="Underline" shortcut="U" />
        <ShortcutRow label="Inline code" shortcut="E" />
      </SettingsSection>
    </div>
  );
}

// ---------------------------------------------------------------------------
// About Tab
// ---------------------------------------------------------------------------

function AboutSettings({
  version,
  onOpenTab,
}: {
  version: string;
  onOpenTab?: (tab: SettingsTab) => void;
}) {
  const { t } = useTranslation('settings');
  const [openError, setOpenError] = useState<string | null>(null);

  const handleOpenLegalDoc = useCallback(
    async (name: 'licence' | 'notice' | 'thirdParty') => {
      setOpenError(null);
      const api = typeof window === 'undefined' ? undefined : window.rigrun?.file;
      if (!api?.openLegalDoc) {
        setOpenError(t('about.openUnavailable'));
        return;
      }
      try {
        const result = await api.openLegalDoc(name);
        if (!result.ok) {
          setOpenError(t('about.openFailed', { error: result.error ?? 'unknown error' }));
        }
      } catch (err) {
        setOpenError(
          t('about.openFailed', {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    },
    [t],
  );

  const handleOpenDataDir = useCallback(async () => {
    setOpenError(null);
    const api = typeof window === 'undefined' ? undefined : window.rigrun?.file;
    if (!api?.openDataDir) {
      setOpenError(t('about.help.dataDirUnavailable'));
      return;
    }
    try {
      const result = await api.openDataDir();
      if (!result.ok) {
        setOpenError(t('privacy.dataDir.openFailed', { error: result.error ?? 'unknown error' }));
      }
    } catch (err) {
      setOpenError(
        t('privacy.dataDir.openFailed', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }, [t]);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col items-center gap-3 py-4">
        <div
          className="flex h-14 w-14 items-center justify-center rounded-2xl"
          style={{ backgroundColor: 'var(--c-accent)' }}
        >
          <svg className="h-7 w-7 text-white" fill="currentColor" viewBox="0 0 24 24">
            <path d="M12 2l2.4 7.2H22l-6 4.4 2.4 7.2L12 16.4l-6 4.4 2.4-7.2-6-4.4h7.6z" />
          </svg>
        </div>
        <div className="text-center">
          <h3 className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>
            RigRun
          </h3>
          <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            Version {version}
          </p>
        </div>
      </div>

      <SettingsSection title={t('about.help.title')}>
        <button
          type="button"
          onClick={() => onOpenTab?.('general')}
          aria-label={t('about.help.shortcutsLabel')}
          className="flex w-full items-center justify-between px-4 py-3 text-left transition-colors rr-hover-bg"
          style={{ borderColor: 'var(--c-border)' }}
        >
          <div className="flex flex-col gap-0.5">
            <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
              {t('about.help.shortcutsLabel')}
            </span>
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {t('about.help.shortcutsDescription')}
            </span>
          </div>
        </button>
        <button
          type="button"
          onClick={() => onOpenTab?.('capabilities')}
          aria-label={t('about.help.capabilitiesLabel')}
          className="flex w-full items-center justify-between px-4 py-3 text-left transition-colors rr-hover-bg"
          style={{ borderColor: 'var(--c-border)' }}
        >
          <div className="flex flex-col gap-0.5">
            <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
              {t('about.help.capabilitiesLabel')}
            </span>
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {t('about.help.capabilitiesDescription')}
            </span>
          </div>
        </button>
        <button
          type="button"
          onClick={() => void handleOpenDataDir()}
          aria-label={t('about.help.dataDirLabel')}
          className="flex w-full items-center justify-between px-4 py-3 text-left transition-colors rr-hover-bg"
          style={{ borderColor: 'var(--c-border)' }}
        >
          <div className="flex flex-col gap-0.5">
            <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
              {t('about.help.dataDirLabel')}
            </span>
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {t('about.help.dataDirDescription')}
            </span>
          </div>
        </button>
      </SettingsSection>

      <SettingsSection title="System">
        <SettingsRow label="License" description="AGPL-3.0-or-later">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleOpenLegalDoc('licence')}
              className="rounded-md px-2.5 py-1 text-xs font-medium transition-colors rr-hover-bg"
              style={{
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
            >
              {t('about.readLicence')}
            </button>
            <button
              type="button"
              onClick={() => void handleOpenLegalDoc('thirdParty')}
              className="rounded-md px-2.5 py-1 text-xs font-medium transition-colors rr-hover-bg"
              style={{
                border: '1px solid var(--c-border)',
                color: 'var(--c-text-primary)',
              }}
            >
              {t('about.openNotices')}
            </button>
          </div>
        </SettingsRow>
        <SettingsRow label={t('about.sourceLabel')} description={t('about.sourceDescription')}>
          <span className="font-mono text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {RIGRUN_PUBLIC_REPO}
          </span>
        </SettingsRow>
        {/* L9: no NIST/IL5/DoD/certified posture claims in the app UI. */}
        <SettingsRow label="Security" description="Built with federal controls in mind; not assessed or certified">
          <span
            className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10px] font-medium"
            style={{ backgroundColor: 'color-mix(in srgb, var(--c-success) 15%, transparent)', color: 'var(--c-success)' }}
          >
            Unassessed
          </span>
        </SettingsRow>
        <SettingsRow label="Telemetry" description="Zero telemetry, zero tracking">
          <span
            className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10px] font-medium"
            style={{ backgroundColor: 'color-mix(in srgb, var(--c-success) 15%, transparent)', color: 'var(--c-success)' }}
          >
            None
          </span>
        </SettingsRow>
      </SettingsSection>

      {openError && (
        <p
          role="alert"
          className="rounded-lg px-3 py-2 text-xs"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--c-error, #ef4444) 12%, transparent)',
            color: 'var(--c-error, #ef4444)',
          }}
        >
          {openError}
        </p>
      )}

      <p className="text-center text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
        Copyright &copy; 2024-2026 Jesse Morgan
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// NotificationToggle
// ---------------------------------------------------------------------------

function NotificationToggle({
  storageKey,
  label,
  description,
  defaultValue,
  changedEvent,
}: {
  storageKey: string;
  label: string;
  description: string;
  defaultValue: boolean;
  /** Optional CustomEvent name to dispatch on toggle (cross-component sync). */
  changedEvent?: string;
}) {
  const [enabled, setEnabled] = useState(defaultValue);

  useEffect(() => {
    const stored = localStorage.getItem(storageKey);
    if (stored !== null) setEnabled(stored === 'true');
  }, [storageKey]);

  const toggle = useCallback(() => {
    setEnabled((prev) => {
      const next = !prev;
      localStorage.setItem(storageKey, String(next));
      if (changedEvent) {
        window.dispatchEvent(new CustomEvent(changedEvent));
      }
      return next;
    });
  }, [storageKey, changedEvent]);

  return (
    <div
      className="flex items-center justify-between px-4 py-3"
      style={{ borderColor: 'var(--c-border)' }}
    >
      <div className="flex flex-col gap-0.5">
        <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
          {label}
        </span>
        <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
          {description}
        </span>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={`Toggle ${label.toLowerCase()}`}
        className="relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors"
        style={{ backgroundColor: enabled ? 'var(--c-accent)' : 'var(--c-toggle-track)' }}
        onClick={toggle}
      >
        <div
          className="absolute h-4 w-4 rounded-full transition-transform"
          style={{
            // FINISH.md P3-120. This was `--c-text-primary` in BOTH states.
            // Off, that is a dark knob on a light track (10.10:1 light,
            // 9.43:1 dark). On, it is the same dark knob on the accent fill:
            // 2.51:1 light, 2.21:1 dark. So switching a toggle ON made its
            // knob HARDER to see than switching it off, under the 3:1 WCAG
            // 1.4.11 asks of a UI component, and an ON switch scanned as OFF.
            // The row named light mode only; both themes were measured and
            // both failed. `--c-accent-foreground` is the token for whatever
            // sits on an accent fill: 5.92:1 and 6.56:1.
            backgroundColor: enabled ? 'var(--c-accent-foreground)' : 'var(--c-text-primary)',
            // FINISH.md P3-117. A PHYSICAL anchor, deliberately, and it is the
            // whole fix for the RTL half of that row. The knob is `absolute`
            // with no inset, so its static position is the CONTENT START -- the
            // track's RIGHT edge under dir="rtl" -- and `translateX(+22px)` then
            // pushes it clear of the pill. Every switch in Settings rendered its
            // knob outside its track in Arabic.
            //
            // `insetInlineStart` would reproduce the bug exactly: it IS the
            // content start. `left: 0` pins both directions to the same origin,
            // which the positive transform is written against.
            //
            // WHAT THIS DOES NOT DO: make the ON position idiomatic for RTL. The
            // knob travels left-to-right in both directions, i.e. it is inside
            // the track and readable but still moves the LTR way. Flipping the
            // travel needs a direction-aware transform, and the transform string
            // is the marker p3-3221-*.test.tsx enumerates knobs by, so that is a
            // change for whoever owns both rows at once.
            left: 0,
            transform: enabled ? 'translateX(22px)' : 'translateX(3px)',
          }}
        />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared components
// ---------------------------------------------------------------------------

function SettingsSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <h3 className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--c-text-secondary)' }}>
        {title}
      </h3>
      <div
        className="flex flex-col divide-y rounded-lg overflow-hidden"
        style={{ borderColor: 'var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        {children}
      </div>
    </div>
  );
}

function SettingsRow({
  label,
  description,
  children,
}: {
  label: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className="flex items-center justify-between px-4 py-3"
      style={{ borderColor: 'var(--c-border)' }}
    >
      <div className="flex flex-col gap-0.5">
        <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
          {label}
        </span>
        <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
          {description}
        </span>
      </div>
      {children}
    </div>
  );
}

function ShortcutCategory({ label }: { label: string }) {
  return (
    <div className="px-4 pt-3 pb-1">
      <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--c-accent)' }}>
        {label}
      </span>
    </div>
  );
}

function ShortcutRow({ label, shortcut, noMod }: { label: string; shortcut: string; noMod?: boolean }) {
  // P3-1897: was a third inline copy of the deprecated-API detection.
  const mod = isAppleKeyboard() ? 'Cmd' : 'Ctrl';
  return (
    <div
      className="flex items-center justify-between px-4 py-2.5"
      style={{ borderColor: 'var(--c-border)' }}
    >
      <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>
        {label}
      </span>
      <kbd
        className="rounded px-2 py-0.5 font-mono text-[10px]"
        style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-text-secondary)' }}
      >
        {noMod ? shortcut : `${mod}+${shortcut}`}
      </kbd>
    </div>
  );
}
