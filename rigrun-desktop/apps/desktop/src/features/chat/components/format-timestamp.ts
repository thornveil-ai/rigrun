// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// format-timestamp
//
// Relative-time formatter for message metadata. Returns human-readable strings
// like "just now", "2m ago", "1h ago", "Yesterday", or a calendar date.
// ---------------------------------------------------------------------------

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------------------
// FINISH.md P3-32 -- the NaN guard.
//
// Neither formatter checked that it had a date. `new Date(undefined)`,
// `new Date('')` and `new Date('not a date')` all produce an Invalid Date, and
// every arithmetic and accessor below then yields NaN:
//
//   diff              NaN, and NaN < x is false for every x, so all four
//                     relative branches fall through
//   months[NaN]       undefined
//   date.getDate()    NaN
//
// so the message footer rendered the literal string "undefined NaN" and the
// date separator rendered "undefined, undefined NaN". A message whose
// `created_at` did not survive a round trip -- which is exactly the message a
// user is trying to make sense of -- was labelled with a word.
//
// The guard names the condition instead. A caller that wants to render nothing
// at all can test for the empty string, which is what `date-separator` does;
// the action bar shows the phrase, because the turn is on screen and its
// timestamp is not, and saying so is the honest report.
// ---------------------------------------------------------------------------

/** The label both formatters return when the timestamp cannot be parsed. */
export const UNKNOWN_TIME = 'unknown time';

/** Parse to a Date, or null when the input is not a usable timestamp. */
function toDate(timestamp: string | number | null | undefined): Date | null {
  if (timestamp === null || timestamp === undefined || timestamp === '') return null;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Format an ISO-8601 timestamp (or epoch ms) into a relative time string.
 *
 * - < 30s  => "just now"
 * - < 60m  => "Xm ago"
 * - < 24h  => "Xh ago"
 * - yesterday => "Yesterday"
 * - this year => "Mon DD"
 * - older => "Mon DD, YYYY"
 */
export function formatRelativeTime(
  timestamp: string | number | null | undefined,
): string {
  const date = toDate(timestamp);
  if (!date) return UNKNOWN_TIME;
  const now = Date.now();
  const diff = now - date.getTime();

  if (diff < 30 * SECOND) return 'just now';
  if (diff < MINUTE) return `${Math.floor(diff / SECOND)}s ago`;
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m ago`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h ago`;

  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);

  if (isSameDay(date, yesterday)) return 'Yesterday';

  const months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];

  const month = months[date.getMonth()];
  const day = date.getDate();

  if (date.getFullYear() === today.getFullYear()) {
    return `${month} ${day}`;
  }

  return `${month} ${day}, ${date.getFullYear()}`;
}

/**
 * Format a timestamp for the date separator pill.
 *
 * - today => "Today"
 * - yesterday => "Yesterday"
 * - this year => "Weekday, Mon DD"
 * - older => "Weekday, Mon DD, YYYY"
 */
export function formatDateSeparator(
  timestamp: string | number | null | undefined,
): string {
  const date = toDate(timestamp);
  // Empty, not UNKNOWN_TIME: a separator pill is a heading over a group of
  // turns, and a heading reading "unknown time" is noise where no heading is
  // the truthful rendering. date-separator.tsx renders nothing for ''.
  if (!date) return '';
  const today = new Date();

  if (isSameDay(date, today)) return 'Today';

  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (isSameDay(date, yesterday)) return 'Yesterday';

  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];

  const dayName = days[date.getDay()];
  const month = months[date.getMonth()];
  const day = date.getDate();

  if (date.getFullYear() === today.getFullYear()) {
    return `${dayName}, ${month} ${day}`;
  }

  return `${dayName}, ${month} ${day}, ${date.getFullYear()}`;
}

function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}
