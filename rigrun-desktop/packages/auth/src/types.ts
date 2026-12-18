// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

export type AuthState =
  | 'unauthenticated'
  | 'authenticating'
  | 'mfa_required'
  | 'mfa_enrolling'
  | 'authenticated'
  | 'session_locked'
  | 'session_expired';

export type AuthEvent =
  | { type: 'LOGIN_START'; email: string }
  | { type: 'LOGIN_SUCCESS'; accessToken: string; refreshToken: string; userId: string; role: string; expiresAt: number; mfaRequired: boolean }
  | { type: 'LOGIN_FAILURE'; error: string }
  | { type: 'MFA_REQUIRED'; mfaToken: string }
  | { type: 'MFA_SUBMIT'; code: string }
  | { type: 'MFA_SUCCESS'; accessToken: string; refreshToken: string }
  | { type: 'MFA_FAILURE'; error: string }
  | { type: 'MFA_ENROLL_START' }
  | { type: 'MFA_ENROLL_COMPLETE' }
  | { type: 'SESSION_LOCK' }
  | { type: 'SESSION_UNLOCK' }
  | { type: 'SESSION_UNLOCK_SUCCESS' }
  | { type: 'SESSION_UNLOCK_FAILURE'; error: string }
  | { type: 'SESSION_EXPIRE' }
  | { type: 'BIOMETRIC_UNLOCK'; verified: boolean }
  | { type: 'LOGOUT' }
  | { type: 'TOKEN_REFRESH'; accessToken: string; refreshToken: string; expiresAt: number };

export interface AuthSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  userId: string;
  role: string;
  mfaVerified: boolean;
}

/**
 * The body of POST /api/v1/auth/mfa/enroll.
 *
 * FINISH.md P0-983. This said `backupCodes`. The server (authapi
 * MFAEnrollResponse) emits `backup_codes` — every other field on the auth
 * surface is snake_case, and these two were the exceptions nobody had run.
 *
 * The consequence was queued rather than live: MFAEnrollment.tsx does
 * `enrollmentData.backupCodes.join('\n')` and `.map(...)`, so the first
 * caller to wire the real endpoint into that component would have thrown
 * `Cannot read properties of undefined (reading 'join')` on the step that
 * says these codes will never be shown again. Fixed here rather than at the
 * call site that does not exist yet, because the declaration is the thing
 * that is wrong.
 */
export interface MFAEnrollmentData {
  secret: string;
  uri: string;
  backup_codes: string[];
}

/**
 * One row of GET /api/v1/auth/sessions.
 *
 * FINISH.md P0-980. All four of `deviceName`, `ipAddress`, `lastActive` and
 * `current` were names the endpoint has never emitted — it sends
 * `device_name`, `ip_address`, `last_active` and `is_current`. This type is
 * exported from @rigrun/auth and imported by nothing, which is the only
 * reason it never bit: settings-account-tab.tsx declares its own (and got
 * `last_used` wrong by hand, which is P0-980 proper).
 *
 * Left as the shared declaration rather than deleted, and corrected, because
 * the danger is precisely that it is the obvious thing for the next reader
 * of this surface to import.
 */
export interface ActiveSession {
  id: string;
  device_id: string;
  device_name: string;
  user_agent: string;
  ip_address: string;
  created_at: string;
  last_active: string;
  expires_at: string;
  is_current: boolean;
}
