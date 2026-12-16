// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from '@/lib/use-translation';
import { apiFetch, getFileApiBase } from '@/lib/api';
import { useModelStore, type DynamicModelOption } from '@/stores/modelStore';
import { useConversationStore } from '@/stores/conversationStore';
import type { ChatOfferContext } from '@/features/chat/model-readiness';

// ---------------------------------------------------------------------------
// VisionModelPicker — FINISH.md P0-542.
//
// THE CONTROL TWO WAVES OF SERVER WORK WERE DONE FOR
// --------------------------------------------------
// `urn:rigrun:error:vision:model_cannot_see` has shipped two RFC 7807
// extension members since P0-341 — `model`, the model that would actually have
// answered, and `requested_model`, the routing hint the caller named — and
// `httputil/problems.go` says in as many words why:
//
//   "a renderer that reads them can open a picker filtered to vision-capable
//    models instead of reading a sentence. The sentence stays as the fallback
//    for a client that does not know the URN -- which is every client until
//    one is written."
//
// This is that client. Before it, `model-readiness.ts` carried `offers: []` for
// this URN with a comment saying the control it wanted did not exist.
//
// THE ONE DESIGN POINT THAT HAD TO BE GOT RIGHT
// ---------------------------------------------
// `visionCapabilityOf` answers `'unknown'` for `'auto'` DELIBERATELY (P0-355 /
// P0-431): a routing hint is resolved by the SERVER, and nothing the renderer
// holds names the model Auto becomes, because `modelStore` fetches
// `/models/local` and never the route that reports the resolved default.
//
// This component does not re-invent that guess. It acts on what the refusal
// TOLD it, after the fact: the server named the model that could not see, so
// that model is excluded and named, and no inference about Auto is performed
// anywhere in this file.
//
// WHY THE SERVER IS ASKED ABOUT EVERY CANDIDATE
// ---------------------------------------------
// `modelStore.getModelOptions()` sets `visionCapable` from two lists local to
// that file (`VISION_LOCAL_PREFIXES`, `VISION_CLOUD_MODEL_PATTERNS`), and those
// lists DISAGREE with the gate that will accept or refuse the next send.
// `llm.visionModelPrefixes` — the Go authority, and the table
// `refuseImagesModelCannotSee` actually consults — carries `gemma3`,
// `gemma4:e4b`, `gemma4:26b`, `gemma4:31b`, `claude`, `gpt-4o` and `gpt-5`;
// the renderer's local list carries none of them. Filtering on the renderer's
// own table would therefore offer a user with `gemma3:12b` installed an EMPTY
// picker, on the machine where the picker is the whole point.
//
// P3-389's rule for exactly this shape is one authority and the others derive
// or are deleted. Fixing `modelStore`'s tables would make a SIXTH copy correct
// rather than removing it, so this asks the party whose answer decides the
// outcome: `GET /v1/models/{name}/capabilities`, which reads
// `llm.IsVisionCapableModel`. A picker filtered by the gate itself cannot
// offer a model the gate is about to refuse.
//
// THREE ANSWERS PER CANDIDATE, AND THE THIRD IS NOT HIDDEN
// --------------------------------------------------------
//   true     the server says it can see. Offered.
//   false    the server says it cannot. Not offered.
//   unknown  the ask did not complete — offline, a 404 for a name the route's
//            single path segment cannot express, a timeout. These are COUNTED
//            AND REPORTED, never silently folded into "cannot see". A list
//            that quietly shortens is a list that lies about what you have.
// ---------------------------------------------------------------------------

/** What the server said about one candidate. `null` = the ask did not complete. */
type VisionAnswer = boolean | null;

interface VisionModelPickerProps {
  /** The operands the server sent with the refusal. Undefined when it sent none. */
  context?: ChatOfferContext;
  /** Called after the conversation's model has actually been changed. */
  onChosen?: () => void;
}

/**
 * Ask the server whether one model can read images.
 *
 * Returns null for anything that is not a definite answer. The route is
 * `GET /v1/models/{name}/capabilities` and `{name}` is a SINGLE path segment,
 * so a cloud identifier containing slashes cannot be expressed in it — that
 * comes back as a 404 and is reported as "could not check", which is what it
 * is, rather than as "cannot see", which would be a claim.
 */
async function askVision(backendId: string): Promise<VisionAnswer> {
  try {
    const res = await apiFetch<{ vision?: unknown }>(
      `/models/${encodeURIComponent(backendId)}/capabilities`,
      { baseUrl: getFileApiBase(), timeoutMs: 8_000 },
    );
    return typeof res?.vision === 'boolean' ? res.vision : null;
  } catch {
    return null;
  }
}

export const VisionModelPicker = React.memo(function VisionModelPicker({
  context,
  onChosen,
}: VisionModelPickerProps) {
  const { t } = useTranslation('chat');
  const [answers, setAnswers] = useState<Record<string, VisionAnswer>>({});
  const [asking, setAsking] = useState(true);
  const [switching, setSwitching] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  // The candidates: every model this build can select, minus the routing hint
  // (it is not a model) and minus the one the server just said cannot see.
  //
  // `refused` is compared against `backendId`, because `model` on the refusal
  // is the name the SERVER resolved and sends to the engine, while `id` is this
  // renderer's own composite key ("local/gemma3:4b").
  const candidates: DynamicModelOption[] = useMemo(() => {
    const refused = context?.model;
    return useModelStore
      .getState()
      .getModelOptions()
      .filter((o) => o.id !== 'auto' && (!refused || o.backendId !== refused));
  }, [context?.model]);

  useEffect(() => {
    let live = true;
    const store = useModelStore.getState();
    // The list may not have been fetched in this session yet — the composer
    // fetches it when the selector mounts, and this surface can be the first
    // thing a user opens after a failed send.
    if (store.localModels.length === 0 && !store.loadingLocal) void store.fetchLocalModels();

    void (async () => {
      const results = await Promise.all(
        candidates.map(async (o) => [o.id, await askVision(o.backendId)] as const),
      );
      if (!live) return;
      setAnswers(Object.fromEntries(results));
      setAsking(false);
    })();
    return () => {
      live = false;
    };
  }, [candidates]);

  const choose = useCallback(
    async (option: DynamicModelOption) => {
      setFailure(null);
      const convId = useConversationStore.getState().activeConversationId;
      if (!convId) {
        // Nothing to change. Saying so beats a button that appears to work.
        setFailure(t('error.offer.visionPicker.noConversation'));
        return;
      }
      setSwitching(option.id);
      try {
        // The SAME call the composer's model selector makes
        // (rich-input-container.tsx handleModelChange), so the conversation
        // ends up in one state rather than two that disagree.
        await useConversationStore.getState().updateConversation(convId, { model: option.id });
        onChosen?.();
      } catch (e) {
        setFailure(
          t('error.offer.visionPicker.switchFailed', {
            detail: e instanceof Error ? e.message : String(e),
          }).trim(),
        );
      } finally {
        setSwitching(null);
      }
    },
    [onChosen, t],
  );

  const canSee = candidates.filter((o) => answers[o.id] === true);
  const unchecked = candidates.filter((o) => answers[o.id] === null).length;

  return (
    <div className="mt-2" data-testid="vision-model-picker">
      {/*
        What the server told us, said back. `requested_model` is present only
        when the caller named a routing hint, and that is the case where the
        user reads "llama3.2:3b cannot see images" having typed nothing of the
        sort -- so when it IS present, both names are shown.
      */}
      {context?.model && (
        <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          {context.requested_model
            ? t('error.offer.visionPicker.resolvedFrom', {
                requested: context.requested_model,
                model: context.model,
              })
            : t('error.offer.visionPicker.refusedModel', { model: context.model })}
        </p>
      )}

      {asking && (
        <p className="mt-1 text-xs" role="status" style={{ color: 'var(--c-text-tertiary)' }}>
          {t('error.offer.visionPicker.checking')}
        </p>
      )}

      {!asking && canSee.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-2" data-testid="vision-model-options">
          {canSee.map((o) => (
            <button
              key={o.id}
              type="button"
              disabled={switching !== null}
              data-testid={`vision-model-option-${o.id}`}
              onClick={() => void choose(o)}
              className="rounded-md px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:opacity-60"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--c-accent) 18%, transparent)',
                color: 'var(--c-accent)',
              }}
            >
              {switching === o.id
                ? t('error.offer.visionPicker.switching', { model: o.label })
                : o.label}
            </button>
          ))}
        </div>
      )}

      {/*
        The empty state is a real answer and is stated as one. It names no
        website and no terminal: RigRun's own model browser is where a
        vision-capable model is obtained, and that screen names the size and
        the destination before anything is fetched (P0-188).
      */}
      {!asking && canSee.length === 0 && (
        <p className="mt-1 text-xs" data-testid="vision-model-none" style={{ color: 'var(--c-text-secondary)' }}>
          {t('error.offer.visionPicker.none')}
        </p>
      )}

      {/*
        P3-297. The models the server could not be asked about are COUNTED, not
        dropped. A shorter list with no explanation is indistinguishable from a
        machine that has fewer models, and the difference matters here: one of
        the unchecked ones may be the model the user wanted.
      */}
      {!asking && unchecked > 0 && (
        <p className="mt-1 text-xs" data-testid="vision-model-unchecked" style={{ color: 'var(--c-text-tertiary)' }}>
          {t('error.offer.visionPicker.unchecked', { count: unchecked })}
        </p>
      )}

      {failure && (
        <p className="mt-1 text-xs" role="alert" style={{ color: 'var(--c-danger-hover)' }}>
          {failure}
        </p>
      )}
    </div>
  );
});
