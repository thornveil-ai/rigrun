// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useState } from 'react';
import { useTranslation } from '@/lib/use-translation';
import { useSidebarStore } from '@/stores/sidebarStore';
import {
  parseChatFailureOffers,
  parseChatOfferContext,
  type ChatFailureOffer,
} from '@/features/chat/model-readiness';
// FINISH.md P0-1644. LAZY, and the reason is a module graph rather than a
// bundle size. This component is now the ONE implementation of install / start
// / connect for three surfaces — the chat failure, Settings -> Models and the
// sidebar's System Status card — which is the point of reusing it rather than
// growing a second row of buttons per screen. But `VisionModelPicker` imports
// `useConversationStore`, which self-registers `contentPanelStore`, so a static
// import dragged the whole chat store graph into the sidebar: measured, it
// broke `models-tab-explains-an-empty-panel.test.tsx` on a `registerStoreRef`
// its module mock had no reason to stub.
//
// One offer out of nine renders this, and only on the chat surface. Deferring
// it means a screen that never offers `pick-vision-model` never loads it.
const VisionModelPicker = React.lazy(() =>
  import('./vision-model-picker').then((m) => ({ default: m.VisionModelPicker })),
);

// ---------------------------------------------------------------------------
// ChatErrorOffers — FINISH.md P0-194 and P0-192.
//
// THE PRINCIPLE THIS COMPONENT EXISTS TO KEEP
// -------------------------------------------
// The owner, 2026-09-11: "I don't like forcing the user to do more things in
// other applications — it should all be handled by RigRun after they install,
// and set up the needed app like Ollama."
//
// Before this, a chat failure on a machine with no model ended in four
// sentences of homework — install Ollama from a website, run `ollama serve`,
// run `ollama pull gemma3:4b` in a terminal — under a Retry button that could
// not ever succeed. Every one of those sentences named something RigRun can
// already do itself. This is the row of buttons that does them.
//
// WHY THE OFFERS ARE TOKENS AND NOT LABELS
// ----------------------------------------
// `offers` is persisted on the message envelope and is therefore read back by
// builds and languages other than the one that wrote it. It carries
// `'install-ollama'`, never "Install Ollama" — the label is resolved here,
// through `t()`, so the Arabic build renders Arabic. That is the direct lesson
// of P0-194's fifth instance: a homework sentence in `discovery.json` had been
// TRANSLATED into Arabic rather than removed, which is how a whole class of
// defect gets carried into a second language.
//
// `parseChatFailureOffers` drops anything it does not recognise, so an envelope
// written by a newer build degrades to fewer buttons rather than to a crash or
// to a button labelled with its own key.
//
// WHAT EACH OFFER DOES, AND THE ONE THAT IS DELIBERATELY A SCREEN
// --------------------------------------------------------------
//   install-ollama   RigRun downloads and runs the signed installer itself
//                    (setup:install-ollama, with a bundled copy for airgap).
//   start-ollama     RigRun starts Ollama itself (setup:start-ollama — the
//                    same call the packaged app already makes on launch).
//   download-model   Opens RigRun's own model browser. This is NOT a direct
//                    `pullModel` call, and that is P0-188's rule, not an
//                    oversight: an agent working in this repository once
//                    started a real 3.3 GB pull into the owner's ~/.ollama on
//                    a single click. A multi-gigabyte download needs the
//                    screen that names the size, the destination and the
//                    cancel — so the offer leads there.
//   connect-server   Settings -> Backend. The one legitimate exception:
//                    pointing RigRun at a server the user already runs is a
//                    real choice only they can make. Configuration, not
//                    homework, and an in-app destination either way.
//   add-cloud-key    Settings -> Models, where the OpenRouter key field is.
//                    P0-197: the second of the two fixes the server names in
//                    `no_provider_available`, which until now had no token and
//                    therefore no button. Same destination as download-model
//                    because the key field and the model browser share a tab;
//                    the LABEL is what tells the user which they came for.
//   open-routing-    Settings -> Routing: tiers, latency budget, daily and
//   settings         session cloud budgets, provider health. P0-197: every
//                    remaining routing refusal names one of those controls in
//                    its own detail, and none of them was reachable from the
//                    failure that named it.
//   open-account-    Settings -> Account: identity, active sessions, sign out.
//   settings         P3-320: every `authentication:*` refusal and the
//                    account-shaped `authorization:*` ones. A session that
//                    expired while the window was open used to render as a
//                    status-code guess under a Retry that could only re-send
//                    the same dead token.
//   open-privacy-    Settings -> Privacy: default classification.
//   settings         P3-320 / B43: `authorization:classification_block` is the
//                    user's own marking posture refusing, and the control that
//                    relaxes it lives there (`routing:paranoid_mode` opens
//                    Settings -> Routing, where the Air-gapped switch lives).
//   pick-vision-     P0-542. THE ONE OFFER THAT IS NOT A DESTINATION. It opens
//   model            an inline picker of models the SERVER says can read
//                    images, changes the conversation to the chosen one, and
//                    re-sends. Sending the user to Settings -> Models instead
//                    would be the errand the sentence this URN replaced was
//                    rejected for. See vision-model-picker.tsx.
//
// WHEN A REPAIR SUCCEEDS, RIGRUN FINISHES THE JOB
// -----------------------------------------------
// Installing or starting Ollama removes the exact condition that made the send
// fail, so the send is re-issued rather than the user being told to press
// something. That is also why this component may call `onRetry` even though
// P0-192 withholds the Retry BUTTON on the same envelope: the button is
// withheld because retrying *now* cannot work, and by the time this fires the
// machine has changed.
//
// NO CALL HERE TOUCHES `fetch`. Every action crosses the preload bridge, so
// the socket is opened by the main process. In a browser there is no bridge,
// `canAct` is false, and the two actions that need one are not rendered at all
// — a control that cannot work is worse than no control, which is the whole of
// P0-192.
// ---------------------------------------------------------------------------

/** What the surface is doing right now. `null` = idle. */
type Busy = 'install-ollama' | 'start-ollama' | null;

interface ChatErrorOffersProps {
  /** The raw `offers` array off the error envelope. Unknown values are dropped. */
  offers: unknown;
  /**
   * P0-542. The raw `offer_context` off the same envelope — the operands the
   * server sent with its refusal. Undefined when it sent none, which is every
   * failure this product classifies for itself.
   */
  offerContext?: unknown;
  /** Re-send the failed message once RigRun has repaired the machine. */
  onRepaired?: () => void;
}

/** The preload bridge, or undefined in a browser / a test that did not stub it. */
function bridge(): Window['rigrun'] | undefined {
  return typeof window !== 'undefined' && 'rigrun' in window ? window.rigrun : undefined;
}

/** Offers that need the desktop shell. In a browser they are not offered. */
const NEEDS_BRIDGE: ReadonlySet<ChatFailureOffer> = new Set<ChatFailureOffer>([
  'install-ollama',
  'start-ollama',
]);

/**
 * The label for one offer.
 *
 * Written as a switch of LITERAL `t('...')` calls rather than a key lookup
 * table, and that is not a style choice: `scripts/i18n-gate.mjs` finds keys by
 * reading the first argument of every `t()` call as a string literal, so
 * `t(LABEL_KEY[offer])` renders correctly and is invisible to the gate — six of
 * these keys were counted as unused the first time this was written that way,
 * which is the same "defined but nothing references it" rot the gate exists to
 * stop. A key a gate cannot see is a key nobody notices going stale.
 */
function labelFor(
  offer: ChatFailureOffer,
  busy: boolean,
  t: (key: string) => string,
): string {
  switch (offer) {
    case 'install-ollama':
      return busy ? t('error.offer.installingOllama') : t('error.offer.installOllama');
    case 'start-ollama':
      return busy ? t('error.offer.startingOllama') : t('error.offer.startOllama');
    case 'download-model':
      return t('error.offer.downloadModel');
    case 'connect-server':
      return t('error.offer.connectServer');
    case 'add-cloud-key':
      return t('error.offer.addCloudKey');
    case 'open-routing-settings':
      return t('error.offer.openRoutingSettings');
    case 'open-account-settings':
      return t('error.offer.openAccountSettings');
    case 'open-privacy-settings':
      return t('error.offer.openPrivacySettings');
    case 'pick-vision-model':
      return busy ? t('error.offer.pickingVisionModel') : t('error.offer.pickVisionModel');
  }
}

export const ChatErrorOffers = React.memo(function ChatErrorOffers({
  offers,
  offerContext,
  onRepaired,
}: ChatErrorOffersProps) {
  const { t } = useTranslation('chat');
  const [busy, setBusy] = useState<Busy>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // P0-542. The picker is a panel, not a navigation, so the button toggles it
  // open rather than doing something and returning. Kept in this component
  // because the button that opens it lives here.
  const [pickerOpen, setPickerOpen] = useState(false);

  const canAct = bridge() !== undefined;

  const run = useCallback(
    async (offer: ChatFailureOffer) => {
      const api = bridge();
      setFailure(null);
      setDone(null);

      if (offer === 'pick-vision-model') {
        // P0-542. Nothing is changed by pressing this: it reveals the list.
        // Choosing a model from it is the action, and that is where the
        // conversation is actually re-pointed.
        setPickerOpen((prev) => !prev);
        return;
      }
      if (offer === 'download-model') {
        // P0-188: the model browser is where a download is confirmed, sized and
        // cancellable. Nothing is pulled from here.
        useSidebarStore.getState().openSettings('models');
        return;
      }
      if (offer === 'connect-server') {
        useSidebarStore.getState().openSettings('backend');
        return;
      }
      if (offer === 'add-cloud-key') {
        // P0-197. The OpenRouter key field lives on the Models tab
        // (settings-models-tab.tsx). Nothing is saved from here: a credential
        // is entered on the screen that owns it, for the same reason a
        // multi-gigabyte pull is confirmed on the screen that owns that.
        useSidebarStore.getState().openSettings('models');
        return;
      }
      if (offer === 'open-routing-settings') {
        useSidebarStore.getState().openSettings('routing');
        return;
      }
      if (offer === 'open-account-settings') {
        // P3-320. Settings -> Account holds the signed-in identity, the active
        // sessions and Sign out. Nothing is re-authenticated from here for the
        // same reason no credential is entered from here: a session is
        // established on the screen that owns it.
        useSidebarStore.getState().openSettings('account');
        return;
      }
      if (offer === 'open-privacy-settings') {
        // P3-320 / B43. Settings -> Privacy holds the default classification
        // control that a classification-block refusal is about.
        useSidebarStore.getState().openSettings('privacy');
        return;
      }

      if (!api) return;

      setBusy(offer);
      try {
        if (offer === 'install-ollama') {
          const res = await api.setup?.installOllama?.();
          if (res?.success) {
            setDone(t('error.offer.ollamaInstalled'));
            onRepaired?.();
          } else {
            // The installer's own words when it has them. A generic sentence
            // here would be the P0-185 defect in miniature.
            setFailure(t('error.offer.installFailed', { detail: res?.error ?? '' }).trim());
          }
        } else {
          const res = await api.setup?.startOllama?.();
          if (res?.ready) {
            setDone(t('error.offer.ollamaStarted'));
            onRepaired?.();
          } else {
            setFailure(t('error.offer.startFailed'));
          }
        }
      } catch (e) {
        setFailure(
          t('error.offer.installFailed', {
            detail: e instanceof Error ? e.message : String(e),
          }).trim(),
        );
      } finally {
        setBusy(null);
      }
    },
    [onRepaired, t],
  );

  const visible = parseChatFailureOffers(offers).filter(
    (o) => canAct || !NEEDS_BRIDGE.has(o),
  );
  if (visible.length === 0) return null;

  const context = parseChatOfferContext(offerContext);

  return (
    <div className="mt-2" data-testid="chat-error-offers">
      <div className="flex flex-wrap gap-2">
        {visible.map((offer) => {
          const isBusy = busy === offer;
          const label = labelFor(offer, isBusy, t);
          return (
            <button
              key={offer}
              type="button"
              disabled={busy !== null}
              data-testid={`chat-error-offer-${offer}`}
              onClick={() => void run(offer)}
              className="rounded-md px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-0 disabled:opacity-60"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--c-accent) 25%, transparent)',
                color: 'var(--c-accent)',
              }}
            >
              {label}
            </button>
          );
        })}
      </div>
      {/* P0-542. The picker itself. It is rendered under the button row rather
          than replacing it, because the other offers on a refusal remain valid
          while a user is looking at the list. */}
      {pickerOpen && visible.includes('pick-vision-model') && (
        <React.Suspense fallback={null}>
        <VisionModelPicker
          context={context}
          onChosen={() => {
            setPickerOpen(false);
            // The conversation now names a model that CAN see, so the same
            // message can be sent again -- the same reasoning as the Ollama
            // repairs above: by the time this fires, the condition that made
            // the send fail is gone.
            onRepaired?.();
          }}
        />
        </React.Suspense>
      )}
      {done && (
        <p
          className="mt-1.5 text-xs"
          role="status"
          aria-live="polite"
          data-testid="chat-error-offer-done"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {done}
        </p>
      )}
      {failure && (
        <p
          className="mt-1.5 text-xs"
          role="alert"
          data-testid="chat-error-offer-failure"
          style={{ color: 'var(--c-danger-hover)' }}
        >
          {failure}
        </p>
      )}
    </div>
  );
});
