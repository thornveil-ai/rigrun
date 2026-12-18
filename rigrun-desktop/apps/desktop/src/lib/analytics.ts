// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Local-Only Analytics
//
// Opt-in, privacy-first analytics stored entirely in localStorage.
// NO external telemetry services. NO network calls. NO PII collection.
// Tracks only: app open count, session duration, and feature usage counts.
//
// Data is stored under the `rigrun_analytics` key in localStorage.
// ---------------------------------------------------------------------------

const STORAGE_KEY = 'rigrun_analytics';
const OPT_IN_KEY = 'rigrun_analytics_opt_in';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AnalyticsEvent {
  /** Event name (e.g. "chat:send", "settings:open") */
  event: string;
  /** Occurrence count */
  count: number;
  /** ISO timestamp of the last occurrence */
  lastSeen: string;
}

export interface AnalyticsSummary {
  /** Total number of times the app has been opened */
  appOpenCount: number;
  /** Total session duration in seconds across all sessions */
  totalSessionDurationSec: number;
  /** Average session duration in seconds */
  avgSessionDurationSec: number;
  /** Number of completed sessions tracked */
  sessionCount: number;
  /** Feature usage: event name -> count */
  events: Record<string, AnalyticsEvent>;
  /** ISO timestamp of first tracked event */
  firstSeen: string | null;
  /** ISO timestamp of last tracked event */
  lastSeen: string | null;
}

interface AnalyticsData {
  appOpenCount: number;
  totalSessionDurationSec: number;
  sessionCount: number;
  events: Record<string, AnalyticsEvent>;
  firstSeen: string | null;
  lastSeen: string | null;
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let _optedIn = false;
let _sessionStartTime: number | null = null;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function loadData(): AnalyticsData {
  if (typeof localStorage === 'undefined') {
    return emptyData();
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyData();
    return JSON.parse(raw) as AnalyticsData;
  } catch {
    return emptyData();
  }
}

function saveData(data: AnalyticsData): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // localStorage full or unavailable — silently ignore
  }
}

function emptyData(): AnalyticsData {
  return {
    appOpenCount: 0,
    totalSessionDurationSec: 0,
    sessionCount: 0,
    events: {},
    firstSeen: null,
    lastSeen: null,
  };
}

function now(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Initialize analytics on app start.
 * Reads the opt-in flag from localStorage and, if opted in, increments the
 * app open counter.
 */
export function initAnalytics(): void {
  _optedIn = readOptIn();
  if (!_optedIn) return;

  const data = loadData();
  data.appOpenCount += 1;
  const ts = now();
  if (!data.firstSeen) {
    data.firstSeen = ts;
  }
  data.lastSeen = ts;
  saveData(data);
}

/**
 * Track a named event with optional metadata.
 * Metadata values are NOT stored — only the event name and count are persisted.
 * The metadata parameter exists for future extensibility but is intentionally
 * unused to prevent accidental PII collection.
 */
export function trackEvent(event: string, _metadata?: Record<string, unknown>): void {
  if (!_optedIn) return;

  const data = loadData();
  const ts = now();

  if (data.events[event]) {
    data.events[event].count += 1;
    data.events[event].lastSeen = ts;
  } else {
    data.events[event] = { event, count: 1, lastSeen: ts };
  }

  if (!data.firstSeen) {
    data.firstSeen = ts;
  }
  data.lastSeen = ts;
  saveData(data);
}

/**
 * Mark the beginning of a user session.
 * Call this when the app becomes visible / focused.
 */
export function trackSessionStart(): void {
  if (!_optedIn) return;
  _sessionStartTime = Date.now();
}

/**
 * Mark the end of a user session and record its duration.
 * Call this on app blur / close / beforeunload.
 */
export function trackSessionEnd(): void {
  if (!_optedIn || _sessionStartTime === null) return;

  const durationSec = Math.round((Date.now() - _sessionStartTime) / 1000);
  _sessionStartTime = null;

  if (durationSec <= 0) return;

  const data = loadData();
  data.totalSessionDurationSec += durationSec;
  data.sessionCount += 1;
  data.lastSeen = now();
  saveData(data);
}

/**
 * Return a read-only summary of all collected analytics data.
 */
export function getAnalyticsSummary(): AnalyticsSummary {
  const data = loadData();
  return {
    appOpenCount: data.appOpenCount,
    totalSessionDurationSec: data.totalSessionDurationSec,
    avgSessionDurationSec:
      data.sessionCount > 0
        ? Math.round(data.totalSessionDurationSec / data.sessionCount)
        : 0,
    sessionCount: data.sessionCount,
    events: { ...data.events },
    firstSeen: data.firstSeen,
    lastSeen: data.lastSeen,
  };
}

/**
 * Clear all analytics data from localStorage.
 */
export function clearAnalytics(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * Set the opt-in preference. When disabled, no events are tracked.
 */
export function setAnalyticsOptIn(optIn: boolean): void {
  _optedIn = optIn;
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(OPT_IN_KEY, optIn ? 'true' : 'false');
  } catch {
    // ignore
  }
}

/**
 * Check whether the user has opted in to analytics.
 */
export function isAnalyticsOptedIn(): boolean {
  return _optedIn;
}

// ---------------------------------------------------------------------------
// Internal: read opt-in flag from storage
// ---------------------------------------------------------------------------

function readOptIn(): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    return localStorage.getItem(OPT_IN_KEY) === 'true';
  } catch {
    return false;
  }
}
