// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-355 / P0-431 — "can the selected model read images" has THREE
 * answers, and the composer had two.
 *
 * The predicate lived inline in `rich-input-container.tsx` as a boolean, and
 * both of its unknowns were answered with a literal:
 *
 *   'auto'                          -> `return true`   ("Auto may route to a
 *                                                       vision model")
 *   option missing / no field       -> `?? false`
 *
 * MAY is not DOES. A routing hint is resolved by the SERVER, to
 * `backend.GetDefaultModel()`, and nothing the renderer holds names that model:
 * `modelStore` fetches `/models/local`, never `/v1/models`, which is the one
 * route that reports the resolved default. The `?? false` half is the same
 * defect with the opposite sign — a conversation pinned to a model that is no
 * longer installed found no option, and the composer then told the user that
 * model CANNOT read images.
 *
 * P3-297: a value is measured or absent, never inferred. So this returns
 * `'unknown'` where it does not know, and the caller decides what an unknown
 * is worth — which is not the same decision as what a `false` is worth.
 *
 * It is a module of its own so it can be driven directly. Inline in the
 * component it was reachable only by rendering the whole composer, which is
 * why a predicate that asserted two things it could not know was never tested.
 */

/** The subset of a model option this predicate reads. */
export interface VisionCapabilityOption {
  id: string;
  /** Undefined means the catalogue never recorded one, which is not `false`. */
  visionCapable?: boolean;
}

export type VisionCapability = boolean | 'unknown';

/**
 * Strips the thinking-depth and extended suffixes the composer appends to a
 * model id, leaving the id the model catalogue is keyed by.
 */
export function baseModelId(modelId: string): string {
  return modelId.replace(/-think-(quick|standard|deep)$/, '').replace(/-extended$/, '');
}

/**
 * Reports whether the named model can read images.
 *
 * - `true`  — the catalogue says it can.
 * - `false` — the catalogue says it cannot. A claim, and the only state that
 *   earns a warning.
 * - `'unknown'` — a routing hint the server has not resolved yet, or a model
 *   this renderer has no entry for. NOT a synonym for either answer.
 */
export function visionCapabilityOf(
  modelId: string,
  options: readonly VisionCapabilityOption[]
): VisionCapability {
  const baseId = baseModelId(modelId);
  // A routing hint is not a model yet. The server resolves it and refuses with
  // urn:rigrun:error:vision:model_cannot_see when what it resolves to cannot
  // see (P0-321), naming both the hint and the model it became.
  if (baseId === 'auto' || baseId === 'local' || baseId === '') return 'unknown';
  const option = options.find((m) => m.id === baseId);
  if (!option || option.visionCapable === undefined) return 'unknown';
  return option.visionCapable;
}
