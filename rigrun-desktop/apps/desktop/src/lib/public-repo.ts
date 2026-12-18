// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public repository home (launch decision D14).
 * Kept in one constant so About's Source row (B36) and future issue-reporting
 * links (B37) never drift.
 */
export const RIGRUN_PUBLIC_REPO = 'thornveil-ai/rigrun';
export const RIGRUN_PUBLIC_REPO_URL = `https://github.com/${RIGRUN_PUBLIC_REPO}`;

/** Build the repository URL for an entry in docs/OPEN-WORK.md from RIGRUN_PUBLIC_REPO_URL. */
export function openWorkUrl(openWorkLink?: string | null): string {
  return openWorkLink
    ? `${RIGRUN_PUBLIC_REPO_URL}/blob/main/${openWorkLink}`
    : `${RIGRUN_PUBLIC_REPO_URL}/blob/main/docs/OPEN-WORK.md`;
}
