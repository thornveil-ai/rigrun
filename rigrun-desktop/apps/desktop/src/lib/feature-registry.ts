// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useCallback, useEffect, useState } from 'react';
import registryData from './feature-registry.json';
import { registerStoreReset } from './store-registry';

export type FeatureTier = 'core' | 'preview' | 'experimental';

export interface FeatureOpenWork {
  number: number;
  anchor: string;
  state: string;
  doneMeans: string;
  size: string;
}

export interface FeatureEntry {
  id: string;
  name: string;
  tier: FeatureTier;
  limit: string;
  startingFile: string;
  surfaces: string[];
  openWork: FeatureOpenWork | null;
  openWorkLink: string | null;
}

export const SHOW_EXPERIMENTAL_STORAGE_KEY = 'rigrun:cap:showExperimental';
export const SHOW_EXPERIMENTAL_EVENT = 'rigrun:show-experimental-changed';

export const FEATURE_REGISTRY: readonly FeatureEntry[] = (
  registryData.features as Array<Omit<FeatureEntry, 'openWorkLink'>>
).map((f) => ({
  ...f,
  openWorkLink: f.openWork ? `docs/OPEN-WORK.md#${f.openWork.anchor}` : null,
}));

const FEATURE_BY_ID = new Map<string, FeatureEntry>(
  FEATURE_REGISTRY.map((f) => [f.id, f]),
);

const FEATURE_BY_SURFACE = new Map<string, FeatureEntry>();
for (const entry of FEATURE_REGISTRY) {
  for (const surface of entry.surfaces) {
    FEATURE_BY_SURFACE.set(surface, entry);
  }
}

export function getFeature(id: string): FeatureEntry | undefined {
  return FEATURE_BY_ID.get(id);
}

export function getFeatureForSurface(surfaceId: string): FeatureEntry | undefined {
  return FEATURE_BY_SURFACE.get(surfaceId);
}

export function isExperimentalHidden(id: string, showExperimental: boolean): boolean {
  if (showExperimental) return false;
  return FEATURE_BY_ID.get(id)?.tier === 'experimental';
}

export function readShowExperimentalFeatures(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = localStorage.getItem(SHOW_EXPERIMENTAL_STORAGE_KEY);
    if (raw === null) return true;
    return JSON.parse(raw) !== false;
  } catch {
    return true;
  }
}

export function writeShowExperimentalFeatures(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(SHOW_EXPERIMENTAL_STORAGE_KEY, JSON.stringify(enabled));
  } catch {
    // Storage unavailable
  }
  window.dispatchEvent(new CustomEvent(SHOW_EXPERIMENTAL_EVENT));
}

export function useShowExperimentalFeatures(): [boolean, (next: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean>(() => readShowExperimentalFeatures());

  useEffect(() => {
    const sync = () => setEnabled(readShowExperimentalFeatures());
    sync();
    window.addEventListener(SHOW_EXPERIMENTAL_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(SHOW_EXPERIMENTAL_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  const update = useCallback((next: boolean) => {
    setEnabled(next);
    writeShowExperimentalFeatures(next);
  }, []);

  return [enabled, update];
}

registerStoreReset('featureRegistry', () => {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(SHOW_EXPERIMENTAL_STORAGE_KEY);
    window.dispatchEvent(new CustomEvent(SHOW_EXPERIMENTAL_EVENT));
  } catch {
    // ignore
  }
});
