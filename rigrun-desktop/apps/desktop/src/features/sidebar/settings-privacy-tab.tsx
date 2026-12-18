// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { registerStoreReset } from '@/lib/store-registry';
import { useTranslation } from '@/lib/use-translation';
import { HAS_DOD_POSTURE } from '@/lib/dod-posture';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import { FeatureTierTag } from '@/components/feature-tier-tag';
import {
  AUTO_LOCK_OPTIONS,
  AUTO_LOCK_STORAGE_KEY,
  readAutoLockSetting,
  resolveAutoLockAvailability,
  writeAutoLockSetting,
  type AutoLockAvailability,
  type AutoLockSetting,
  type AutoLockTimeout,
} from '@/hooks/useInactivity';
import { exportAllConversations } from './export-utils';
import { saveBlob } from '@/lib/save-blob';
import { saveOutcomeNotice, saveFailureReason } from '@/lib/save-outcome';

// ---------------------------------------------------------------------------
// SettingsPrivacyTab
//
// Privacy and data controls: export, history retention, telemetry,
// classification defaults, and auto-lock timeout.
// ---------------------------------------------------------------------------

type ClassificationLevel = 'UNCLASSIFIED' | 'CUI' | 'FOUO';

/**
 * FINISH.md P0-97. 'rigrun:privacy:saveHistory' was written here and read
 * NOWHERE -- the key appeared at exactly three lines in the repository, all of
 * them in this file: the constant, the useState, and the checked prop. It was
 * captioned "Persist chat messages to local storage between sessions" and
 * carried no PREVIEW label, so a person in a sensitive environment could switch
 * off conversation history, watch the switch move, and have nothing change.
 *
 * There is no local-storage message persistence to switch off. Conversations
 * live in the RigRun server's own store on this machine; nothing in the
 * renderer writes message content to localStorage at all. So the switch could
 * not be wired to the thing its caption named even in principle, and a PREVIEW
 * badge would have promised a feature that has no design behind it.
 *
 * It is replaced by a statement of where conversations actually are, which is
 * the treatment the Telemetry section below already gets, for the reason
 * written above it: rather than shipping an off-switch for a system that does
 * not exist, say the true thing. The key is kept in the purge list only so an
 * upgrading profile that still holds the dead value gets it removed.
 */
const STORAGE_KEY_HISTORY_LEGACY = 'rigrun:privacy:saveHistory';
const STORAGE_KEY_TELEMETRY = 'rigrun:privacy:telemetry';
const STORAGE_KEY_CLASSIFICATION = 'rigrun:privacy:defaultClassification';

const PRIVACY_STORAGE_KEYS = [
  STORAGE_KEY_HISTORY_LEGACY,
  STORAGE_KEY_TELEMETRY,
  STORAGE_KEY_CLASSIFICATION,
  AUTO_LOCK_STORAGE_KEY,
];

/** Labels for the choices; the values and their meanings live with the timer. */
const AUTO_LOCK_LABELS: Record<AutoLockTimeout, string> = {
  '1': '1 minute',
  '5': '5 minutes',
  '15': '15 minutes',
  '30': '30 minutes',
  never: 'Never',
};

function readStorage<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const val = localStorage.getItem(key);
    if (val === null) return fallback;
    return JSON.parse(val) as T;
  } catch {
    return fallback;
  }
}

function writeStorage<T>(key: string, value: T): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or unavailable -- silently degrade
  }
}

export const SettingsPrivacyTab = React.memo(function SettingsPrivacyTab() {
  const { t } = useTranslation('settings');
  const [classification, setClassification] = useState<ClassificationLevel>('UNCLASSIFIED');

  /*
   * The auto-lock SETTING, not just its value.
   *
   * P0-97: this used to be a bare AutoLockTimeout hydrated through
   * readStorage(), which swallows a parse failure and returns the default. In
   * the privacy panel that is the wrong shape: a control that cannot read its
   * own state would then draw "5 minutes" with total confidence, and the user
   * has no way to tell a stored 5 from an unreadable value. readAutoLockSetting
   * reports which of the three it is, and the row below renders the difference.
   */
  const [autoLock, setAutoLock] = useState<AutoLockSetting>({ status: 'unset', value: '5' });
  const [showExperimental] = useShowExperimentalFeatures();
  /**
   * Whether a choice made here can arm anything — FINISH.md P0-177.
   *
   * 38C correctly stopped arming auto-lock for a machine-credential session
   * (the password is a 47-character random string the user has never seen, so
   * no typeable password could unlock it). This control was left behind: it
   * still rendered, still accepted a value, and still wrote it to a key the
   * timer for this session does not consult. An inert control reads as a
   * capability, and on a privacy panel that is the worst place for one.
   *
   * Starts at 'available' and narrows, so the honest-but-slower answer is
   * never the one that appears first: announcing "unavailable" for the
   * fraction of a second before the bridge replies would be a false claim
   * about a control that works, on every install where it does.
   */
  const [autoLockAvailability, setAutoLockAvailability] =
    useState<AutoLockAvailability>('available');

  // Hydrate from localStorage on mount
  useEffect(() => {
    setClassification(readStorage(STORAGE_KEY_CLASSIFICATION, 'UNCLASSIFIED'));
    setAutoLock(readAutoLockSetting());
    // P0-177. Never rejects; every failure resolves to 'available', which is
    // the answer that matches what src/app/page.tsx would actually arm.
    let live = true;
    const bridge = (window as unknown as {
      rigrun?: { credentials?: { retrieve?: (key: string) => Promise<string | null> } };
    }).rigrun?.credentials;
    void resolveAutoLockAvailability(bridge).then((availability) => {
      if (live) setAutoLockAvailability(availability);
    });
    // P0-97: drop the dead "save conversation history" preference. Nothing has
    // ever read it; leaving a stale false in the profile would let someone
    // inspecting their own storage conclude that history was switched off.
    try { localStorage.removeItem(STORAGE_KEY_HISTORY_LEGACY); } catch { /* ignore */ }
    return () => { live = false; };
  }, []);

  const handleClassificationChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    const val = e.target.value as ClassificationLevel;
    setClassification(val);
    writeStorage(STORAGE_KEY_CLASSIFICATION, val);
  }, []);

  const handleAutoLockChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    const val = e.target.value as AutoLockTimeout;
    writeAutoLockSetting(val);
    // Re-read rather than assume the write landed. If storage refused it, the
    // row reports what is actually there, which is the point of the row.
    setAutoLock(readAutoLockSetting());
  }, []);

  /**
   * WHERE THIS PROFILE'S DATA IS -- FINISH.md P3-119.
   *
   * Three states, and they are not collapsed into two. `null` is "the app has
   * not answered yet", `'unavailable'` is "there is no desktop shell to ask" —
   * a browser build has no filesystem to name — and an object is the answer.
   * Rendering the loading state as the unavailable one would tell a user in the
   * packaged app that RigRun cannot say where their data is, which is the exact
   * shape of the finding this section closes.
   *
   * NO FALLBACK PATH. If the main process cannot answer, the panel says so; it
   * does not compute `~/.rigrun` in the renderer and present a guess as the
   * answer. A guessed path is worse than no path here: a run redirected by
   * RIGRUN_DATA_DIR would be told to look in a folder its server never opened.
   */
  const [dataDir, setDataDir] = useState<
    { path: string; redirected: boolean; envVar: string } | 'unavailable' | null
  >(null);
  const [openError, setOpenError] = useState<string | null>(null);

  useEffect(() => {
    const api = typeof window === 'undefined' ? undefined : window.rigrun?.file;
    if (!api?.getDataDir) {
      setDataDir('unavailable');
      return;
    }
    let live = true;
    api
      .getDataDir()
      .then((info) => {
        if (live) setDataDir(info);
      })
      .catch(() => {
        // The IPC exists and refused. That is not "no desktop shell", so it is
        // not reported as one — but the panel still has no path to show, and
        // saying nothing is the one thing it must not do.
        if (live) setDataDir('unavailable');
      });
    return () => {
      live = false;
    };
  }, []);

  const handleOpenDataDir = useCallback(async () => {
    setOpenError(null);
    const api = typeof window === 'undefined' ? undefined : window.rigrun?.file;
    if (!api?.openDataDir) return;
    try {
      const result = await api.openDataDir();
      // shell.openPath reports refusal in its RETURN value, not by throwing —
      // a missing folder comes back as a string here and as success to anyone
      // who only wrapped this in a try/catch.
      if (!result.ok) setOpenError(result.error ?? 'unknown error');
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [exportError, setExportError] = useState<string | null>(null);
  /** P0-167: written-with-a-path, or cancelled. Never nothing. */
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  /**
   * FINISH.md P3-114: "Export all data" exported one conversation.
   *
   * The old payload mapped `conversations` -- the STORE's list, which holds one
   * page of 50 -- to id, title and timestamps only, and attached message
   * content for the ACTIVE conversation alone, under a caption reading
   * "Download all conversations and settings as a JSON archive". Someone
   * backing up before a wipe kept the open chat and lost everything else, with
   * nothing in the file to say so.
   *
   * It now pages the full list and pulls each conversation through the server's
   * own exporter, so every entry carries its classification and complete
   * message tree. It is fail-closed: if any conversation cannot be read,
   * nothing is written and the reason is shown, because a partial archive that
   * claims to be complete is worse than none.
   */
  const handleExportData = useCallback(async () => {
    setExporting(true);
    setExportError(null);
    setExportNotice(null);
    setExportProgress({ done: 0, total: 0 });
    try {
      const payload = await exportAllConversations((done, total) =>
        setExportProgress({ done, total }),
      );

      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json',
      });
      // P0-167. The whole point of this control is a BACKUP — the person
      // clicking it is usually about to wipe something. It ended in
      // `createObjectURL` + `<a download>` + `click()`, which writes no file on
      // the packaged renderer's `app://` origin and throws nothing, so the
      // panel showed no error and the archive did not exist. Of the six sites
      // this row converts, silence cost the most here. It now goes through the
      // one writer and names the file it wrote — or says it was cancelled.
      const name = `rigrun-export-${new Date().toISOString().slice(0, 10)}.json`;
      setExportNotice(saveOutcomeNotice(await saveBlob(blob, name)));
    } catch (err) {
      setExportError(saveFailureReason(err));
    } finally {
      setExporting(false);
      setExportProgress(null);
    }
  }, []);

  return (
    <div className="flex flex-col gap-6">
      {/* Privacy overview header */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <svg className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor" style={{ color: 'var(--c-accent)' }} aria-hidden="true">
            <path fillRule="evenodd" d="M10 1a4.5 4.5 0 00-4.5 4.5V9H5a2 2 0 00-2 2v6a2 2 0 002 2h10a2 2 0 002-2v-6a2 2 0 00-2-2h-.5V5.5A4.5 4.5 0 0010 1zm3 8V5.5a3 3 0 10-6 0V9h6z" clipRule="evenodd" />
          </svg>
          <h2 className="text-sm font-semibold" style={{ color: 'var(--c-text-primary)' }}>Privacy</h2>
        </div>
        <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          RigRun believes in transparent data practices for security-sensitive environments.
        </p>
      </div>

      {/* FAQ Accordions */}
      <div className="flex flex-col gap-1">
        {/* Why the sentences below are worded the way they are. The marker the
            claims gate looks for sits directly above the string, not here --
            this block outgrew EXEMPT_LOOKBACK (60 lines) when P0-100 was
            written up, and the gate caught that rather than the reasoning
            silently drifting out of range.

            "FIPS 140-2 validated modules" was false, and specifically so:
            validation is a NIST certification issued to a named cryptographic
            module, not a property a build acquires by choosing AES-256-GCM.
            internal/security/crypto/fips.go is explicit that validated crypto
            requires a BoringCrypto build and that Windows has no such path,
            and the live backend reports fips_mode:false, fips_available:false.
            Same correction, same wording, as the mobile and desktop login
            screens and the OpenAPI description. The claim we can make is the
            algorithm, not the certificate — matching the Security row in
            settings-dialog.tsx, which says "not third-party certified" for the
            same reason.

            FINISH.md P0-100. Two more sentences on this line were false, and
            one that used to be false is now true. All three were checked
            against a running server rather than against the source, because
            this panel exists to be checked.

            1. "In transit, TLS 1.2+ is enforced with DoD-approved cipher
               suites." DELETED, not softened. The packaged app starts the Go
               backend on http://localhost:<port> and nothing in electron/ sets
               RIGRUN_TLS, RIGRUN_TLS_CERT or RIGRUN_TLS_KEY -- grep the whole
               desktop tree for RIGRUN_TLS and there are no hits at all. A
               server started the way this app starts one logs
                 SERVER_TRANSPORT | TLS off: serving plaintext HTTP
               and GET /v1/admin/security/compliance answers SC-8
               enforced:false, "this request arrived over plaintext HTTP; the
               listener is not serving TLS". Loopback-only is defensible
               engineering. "Is enforced", present tense, was not a softer
               version of it -- it was a different claim, and untrue.

            2. "Data at rest is encrypted with FIPS-approved algorithms
               (AES-256-GCM)" is DELETED too, and the first attempt at replacing
               it was wrong in an instructive way. That draft said credentials,
               API keys and lockout state ARE encrypted, on the evidence that
               each has a `.key` file sitting beside it in the profile. Reading
               the code rather than the directory listing: `user_store.key`,
               `apikey_store.key` and `lockout_state.json.key` are HMAC-SHA256
               INTEGRITY keys -- internal/auth/user_store.go calls the accessor
               `hmacKeyPath`, apikeys.go names it `hmacKeyPathFor` and documents
               it as "the integrity key", and neither file imports crypto/aes at
               all. Tamper-evident is not confidential, and a key file beside a
               store proves only that something is signed.

               AES-256-GCM implementations do exist (internal/security/encrypt.go,
               mfa_store.go, chat/export_encrypted.go) but the global manager
               holds no cipher on a default install, no master.key is created,
               and the endpoint answers SC-28 enforced:false, "no key has been
               loaded, so data at rest is stored in the clear". So the honest
               sentence is that nothing here is encrypted at rest by default,
               and the remedy a user can actually act on is full-disk encryption.

            3. "Session tokens are short-lived and auto-expire" was false while
               the desktop launched the backend with -no-auth: with no login
               event there was no session to bound, and the server said so --
               "AC-12 | session idle timeout NOT enforced: no authenticated
               login event to bound". That flag is gone from every launcher
               (P3-160 / P3-175, enforced by check-no-auth-launchers.mjs), the
               desktop signs in with the local owner credential, and the same
               server now logs
                 AC-12 | session idle timeout ENFORCED | window=30m0s
               with AC-12 enforced:true. The sentence is kept and made
               specific, because a true claim with no number is still not
               checkable.

            The auto-lock clause is likewise true only because a session now
            exists (P0-97 made the setting take effect at all); it is stated
            with that dependency visible. */}
        {/* ACCREDITATION-EXEMPT: the string below names FIPS 140-2 in order to
            DENY holding it ("the module itself is not FIPS 140-2 validated on
            this platform"), which is a sentence that has to contain the words
            to be accurate about them. The claim RigRun can make is the
            ALGORITHM, not the certificate. Reasoning in full directly above;
            registered in scripts/claims-gate.mjs. */}
        <FaqAccordion
          title="How we protect your data"
          content="Your conversations are stored locally, as files on this machine, and are not sent anywhere unless you route them to a cloud endpoint through the classification router. Three things are worth being exact about, because a privacy page you cannot check is decoration. Your files are NOT encrypted at rest by default — the app ships AES-256-GCM, which is a FIPS-approved algorithm in a module that is not itself FIPS 140-2 validated on this platform, but no key is loaded unless you configure one, so treat everything in your RigRun folder as readable by anything that can read your user profile and use full-disk encryption if that matters to you. Your credential and API-key files are signed rather than encrypted: tampering with them is detected, reading them is not prevented. And the app talks to its own backend over plain HTTP on this machine's loopback interface — there is no TLS in the default desktop setup, and none is needed for traffic that never reaches a network, but do not read that as transport encryption. Signing in issues a token that expires, and idle sessions are terminated after the configured window (30 minutes by default); auto-lock locks that signed-in session after the inactivity period you choose below. Ask your own copy rather than trusting this panel: GET /v1/admin/security/compliance reports all eleven of these checks with the evidence behind each one."
        />
        {/* P0-49. This read: "In IL5 deployments, telemetry is disabled by
            default ... Anonymous usage metrics (feature counts, error rates)
            are only collected when explicitly opted in ... follow strict CUI
            handling procedures per NIST 800-171."

            Three problems, the first being the class this item is about.
            "In IL5 deployments" asserts that RigRun HAS IL5 deployments; IL5 is
            a DISA authorization RigRun has not been assessed for, which the
            comment in settings-dialog.tsx already says in as many words.
            "per NIST 800-171" is the same shape one clause later. And "disabled
            by DEFAULT" plus "only collected when opted in" describes a
            telemetry system with a switch, which invites the reader to go
            looking for a switch that does not exist.

            What the code actually does, traced rather than assumed:

              - Nothing in this app posts to the backend's
                POST /v1/telemetry/error (internal/server/metrics_handlers.go:93).
                That handler exists, keeps at most 1000 reports in the server's
                own memory, and forwards them nowhere. It has no client.
              - lib/analytics.ts is a complete opt-in usage counter that writes
                only to localStorage and makes no network call.
              - Crash reporting is compiled in and inert.

            THE TRACE ABOVE HAS SINCE GONE STALE TWICE, and FINISH.md P0-100 is
            what caught it. Both corrections are recorded rather than quietly
            overwritten, because the value of this panel is that its sentences
            were checked, and a reader has no way to tell a checked sentence
            from a stale one.

              1. "It has ZERO callers, so nothing is counted at all" is WRONG at
                 HEAD. src/app/layout.tsx:52 renders <AnalyticsInit/>, which
                 calls initAnalytics() and trackSessionStart() on every load.
                 The BEHAVIOUR is still that nothing is recorded, for a
                 different and weaker reason: initAnalytics() reads the
                 rigrun_analytics_opt_in localStorage flag, which defaults false
                 and which no UI can set -- setAnalyticsOptIn() has no non-test
                 caller -- so it returns before touching the counter. "Nothing
                 calls it" was a stronger guarantee than the code gives, and the
                 sentence below now states the real one. Deliberate zero-caller:
                 setAnalyticsOptIn() is retained as the single place a future
                 consent surface would write, and is unreferenced on purpose.

              2. The crash-reporting REASON was wrong even while its conclusion
                 held. electron/main/index.ts no longer initialises Sentry at
                 all (P0-98) -- the init and its import are gone, so the main
                 process is inert because nothing constructs it, not because a
                 DSN is absent. The renderer half is the one that is genuinely
                 DSN-gated: initSentry() returns unless NEXT_PUBLIC_SENTRY_DSN
                 is set, and Next inlines that at BUILD time, so a shipped
                 bundle cannot pick one up from the environment it runs in.
                 Nothing in .github/ or the desktop build config sets it.

            The one conditional still worth stating is that the crash-reporting
            LIBRARY is in the renderer bundle, and a user is entitled to know
            that a build which compiled in an endpoint would use it. */}
        <FaqAccordion
          title="How we use your data"
          content="RigRun sends no telemetry. No usage data, crash report or conversation content is transmitted off this machine, and no conversation data is used to train any model. Two details, because they are the kind a reader should be able to check. The app contains an opt-in usage counter and it does run on every launch, but it writes only to this device's local storage, makes no network call, and returns immediately because the opt-in flag defaults to off and no screen in this app can turn it on — so nothing is recorded either way. And the crash-reporting library is compiled into the window but never started: the desktop process does not initialise it at all, and the reporting address for the window half is fixed when the app is built, with no RigRun build supplying one. The only data that leaves this device is a request you route to a cloud model yourself — local model queries never leave your network boundary."
        />
      </div>

      {/* Data Export */}
      <PrivacySection title="Data Export">
        <PrivacyRow
          label="Export all data"
          description="Download every conversation, with its messages, plus local settings, as a JSON archive"
        >
          <button
            type="button"
            className="rounded px-3 py-1.5 text-[10px] font-medium transition-colors"
            style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-accent)' }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'var(--c-accent)';
              e.currentTarget.style.color = 'var(--c-bg-primary)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
              e.currentTarget.style.color = 'var(--c-accent)';
            }}
            onClick={handleExportData}
            disabled={exporting}
            aria-label="Export all data"
            data-testid="export-all-data-button"
          >
            {exporting
              ? exportProgress && exportProgress.total > 0
                ? `${exportProgress.done}/${exportProgress.total}...`
                : 'Exporting...'
              : 'Export'}
          </button>
        </PrivacyRow>
        {exportError && (
          <p
            className="mt-2 text-xs"
            style={{ color: 'var(--c-danger, #EF5350)' }}
            role="alert"
            data-testid="export-all-data-error"
          >
            {exportError}
          </p>
        )}
        {exportNotice && (
          <p
            className="mt-2 text-xs"
            style={{ color: 'var(--c-text-secondary)' }}
            role="status"
            data-testid="export-all-data-notice"
          >
            {exportNotice}
          </p>
        )}
      </PrivacySection>

      {/* WHERE YOUR DATA IS -- FINISH.md P3-119.
          Five questions a privacy-motivated user asks, answered from the UI
          alone. Three came back No, and "where is it kept?" was the one that
          made the others unanswerable: a grep for `.rigrun`, "data dir" and
          "reveal in" across the whole settings tree returned ZERO user-facing
          hits. The path was known to the app the whole time -- backend-process
          hands it to the server it spawns -- and was never shown to the person
          whose machine it is on.

          The folder itself is the answer to "what is stored" and "can I see
          it", and it cannot go stale the way a prose list can. The list below
          it names the categories a reader would otherwise have to guess at;
          every one was verified against a real profile and against the code
          that writes it, and it says "including" rather than pretending to be
          exhaustive.

          NOT SHOWN, and deliberately: a size or a file count. Reading the tree
          to total it would be a synchronous walk of a directory that holds an
          audit log in the tens of megabytes, and a number that is wrong while
          it loads is worse on this panel than no number. */}
      <PrivacySection title={t('privacy.dataDir.section')}>
        <PrivacyRow
          label={t('privacy.dataDir.label')}
          description={t('privacy.dataDir.description')}
        >
          {dataDir === 'unavailable' ? (
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {t('privacy.dataDir.unavailable')}
            </span>
          ) : dataDir === null ? (
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {t('privacy.dataDir.loading')}
            </span>
          ) : (
            <button
              type="button"
              className="rounded px-3 py-1.5 text-[10px] font-medium transition-colors"
              style={{ backgroundColor: 'var(--c-bg-hover)', color: 'var(--c-accent)' }}
              onClick={handleOpenDataDir}
              aria-label={t('privacy.dataDir.open')}
              data-testid="open-data-dir-button"
            >
              {t('privacy.dataDir.open')}
            </button>
          )}
        </PrivacyRow>
        {/* The path is its own row rather than a caption: it is the answer, and
            it is selectable so a user can copy it into a terminal. */}
        {dataDir !== null && dataDir !== 'unavailable' && (
          <div className="px-4 pb-3">
            <code
              className="block select-text break-all text-[10px]"
              style={{ color: 'var(--c-text-secondary)' }}
              data-testid="data-dir-path"
            >
              {dataDir.path}
            </code>
            {/* A COPY OF THIS FOLDER IS NOT A BACKUP, and the card above
                invites exactly that copy.

                Verified rather than inferred: master.key opens with the DPAPI
                blob header (GUID d08c9ddf-0115-d111-8c7a-00c04fc297eb), so the
                key is sealed to one Windows account on one machine. The copied
                folder holds conversations nothing can decrypt, and
                EnsureInitialized rightly refuses to mint a replacement -- a new
                key would make every existing conversation permanently
                unreadable. P0-3002 knows this; cmd/keyexport exists for it and
                is explicitly not shipped.

                The product already HAS the portable answer -- Export, proven by
                a real round trip the server's own importer reads back -- and
                this panel was the one place that should have said so.

                Not a warning colour: the folder is not dangerous, it simply is
                not a backup, and naming the control that IS one is the useful
                half. Not posture-gated either: this is a property of Windows
                DPAPI, not of a deployment. */}
            <p
              className="mt-1.5 text-[10px]"
              style={{ color: 'var(--c-text-secondary)' }}
              data-testid="data-dir-not-a-backup"
            >
              {t('privacy.dataDir.notABackup')}
            </p>
            {/* A redirected run is a DIFFERENT profile. Showing the scratch
                path as though it were the user's data would be a worse answer
                than the "No" this section replaces. */}
            {dataDir.redirected && (
              <p
                className="mt-1 text-[10px]"
                style={{ color: 'var(--c-warning, #E0A84D)' }}
                data-testid="data-dir-redirected"
              >
                {t('privacy.dataDir.redirected', { envVar: dataDir.envVar })}
              </p>
            )}
          </div>
        )}
        {openError && (
          <p
            className="px-4 pb-3 text-[10px]"
            style={{ color: 'var(--c-danger, #EF5350)' }}
            role="alert"
            data-testid="data-dir-open-error"
          >
            {t('privacy.dataDir.openFailed', { error: openError })}
          </p>
        )}
        {/* The half that is NOT in that folder. Without this row the panel
            would answer "where is my data" with one location and be wrong
            about the settings on this very screen. */}
        <PrivacyRow
          label={t('privacy.appStorage.label')}
          // The public variant drops the "default classification" clause.
          //
          // Found by driving the PACKAGED public build and asking the
          // rendered Privacy tab whether the word appears anywhere in it.
          // Every classification CONTROL was already gated; this is prose
          // describing what is stored, naming a setting a public build
          // never offers -- so a reader is told the app remembers a choice
          // nobody asked them to make. It is also technically true, which
          // is why nothing flagged it: no component renders it and a sweep
          // for classification surfaces came back clean.
          //
          // The mechanical inventory finds the controls. Only running the
          // product finds the sentences.
          //
          // TWO t() CALLS, not one with a computed key. i18n-gate's
          // extractor resolves literal arguments only, so `t(cond ? a : b)`
          // made both keys look unreferenced and counted them as dead
          // locale entries. The gate is right: a key it cannot see is a key
          // it cannot tell you is missing from Arabic either.
          description={
            HAS_DOD_POSTURE && showExperimental
              ? t('privacy.appStorage.description')
              : t('privacy.appStorage.descriptionPublic')
          }
        >
          <span className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            {t('privacy.appStorage.value')}
          </span>
        </PrivacyRow>
        {/* "Can I delete it?" -- answered HERE, where it is asked, rather than
            only in Account. The control itself stays in Danger Zone: two
            destructive buttons for one action is worse than a pointer to the
            one that exists, and duplicating it would duplicate its two-step
            confirmation too. What this row adds is the fact that neither the
            button nor the app removes the folder. */}
        <PrivacyRow
          label={t('privacy.delete.label')}
          description={t('privacy.delete.description')}
        >
          <span className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            {t('privacy.delete.value')}
          </span>
        </PrivacyRow>
      </PrivacySection>

      {/* Conversation History -- P0-97. See STORAGE_KEY_HISTORY_LEGACY above
          for why the switch that used to be here is gone rather than badged. */}
      <PrivacySection title="Conversation History">
        <PrivacyRow
          label={t('privacy.history.label')}
          description={t('privacy.history.description')}
        >
          <span
            className="text-xs font-medium"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            {t('privacy.history.value')}
          </span>
        </PrivacyRow>
      </PrivacySection>

      {/* Telemetry: RigRun collects NONE, so there is no toggle to wire — a
          static statement instead of a placebo switch.

          P0-49: "(IL5 posture)" was here, which attributed the behaviour to an
          authorization RigRun does not hold, as though zero telemetry were a
          consequence of an accreditation rather than of there being no code
          that sends any. The reason is better than the badge was. */}
      <PrivacySection title="Telemetry">
        <PrivacyRow
          label="Anonymous usage data"
          description="None collected — nothing is transmitted off this device"
        >
          <span
            className="text-xs font-medium"
            style={{ color: 'var(--c-success)' }}
          >
            None collected
          </span>
        </PrivacyRow>
      </PrivacySection>

      {/* Classification Default.

          Gated with the rest of the classification chrome (2026-09-24). This
          one was MISSED in that pass and found by inventorying every Settings
          tab mechanically rather than looking at the ones already suspected --
          which is the argument for taking the inventory.

          A public build stays on UNCLASSIFIED, which is what the state above
          already initialises to, so nothing downstream changes. */}
      {HAS_DOD_POSTURE && showExperimental && (
      <PrivacySection title="Classification">
        <div className="flex justify-end px-4 pt-2">
          <FeatureTierTag featureId="compliance-toolkit" />
        </div>
        <PrivacyRow
          label="Default classification level"
          description="Applied to new conversations automatically"
        >
          <select
            value={classification}
            onChange={handleClassificationChange}
            className="rounded px-2 py-1 text-[10px] font-medium outline-none"
            style={{
              backgroundColor: 'var(--c-bg-hover)',
              color: 'var(--c-text-primary)',
              border: '1px solid var(--c-border)',
            }}
            aria-label="Default classification level"
          >
            <option value="UNCLASSIFIED">UNCLASSIFIED</option>
            <option value="CUI">CUI</option>
            <option value="FOUO">FOUO</option>
          </select>
        </PrivacyRow>
      </PrivacySection>
      )}

      {/* Auto-Lock -- P0-97. Every choice made here used to DISABLE auto-lock:
          this select wrote through JSON.stringify and src/app/page.tsx read the
          raw string, so the stored '"5"' parsed to NaN and fell through to a
          24.8-day delay. Reader and writer are now one module,
          hooks/useInactivity.ts, which is also the timer they configure. */}
      <PrivacySection title="Security">
        <PrivacyRow
          label={t('privacy.autoLock.label')}
          description={t('privacy.autoLock.description')}
        >
          <select
            value={autoLock.value}
            onChange={handleAutoLockChange}
            /* P0-177. Disabled, not hidden. The control is the anchor the
               explanation below is attached to, and removing it would leave a
               user who remembers configuring auto-lock with no statement of
               what happened to it. */
            disabled={autoLockAvailability === 'machine-credential'}
            className="rounded px-2 py-1 text-[10px] font-medium outline-none disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              backgroundColor: 'var(--c-bg-hover)',
              color: 'var(--c-text-primary)',
              border: '1px solid var(--c-border)',
            }}
            aria-label="Auto-lock timeout"
            aria-describedby={
              autoLockAvailability === 'machine-credential'
                ? 'auto-lock-unavailable'
                : autoLock.status === 'unreadable'
                  ? 'auto-lock-unreadable'
                  : autoLock.status === 'unset'
                    ? 'auto-lock-not-armed'
                    : undefined
            }
            data-testid="auto-lock-select"
          >
            {AUTO_LOCK_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {AUTO_LOCK_LABELS[opt.value]}
              </option>
            ))}
          </select>
        </PrivacyRow>
        {/* No comforting default. If the stored value could not be read, the
            panel says so and names what is enforced instead, rather than
            drawing the default as though it were the user's choice. */}
        {/* P0-162. The select shows '5' when nothing is stored, which is the
            value that WOULD apply if you chose it -- not a setting in force.
            Drawing a pre-selected option and arming a timer off the back of it
            is how a user ends up locked out of a local-first app by a decision
            they were never asked to make. The control keeps its shape; the row
            below says which of the two you are looking at. */}
        {/*
          P0-177 — why, not just that.

          "Unavailable" on its own is the same dead end as the control it
          replaces: the reader cannot tell a bug from a deliberate refusal, and
          cannot tell whether anything they do would change it. So this names
          the cause (this session signs in with a credential the app generated),
          the consequence (the lock screen would ask for a password nobody has
          seen), and the one configuration where the control does work.

          It also takes priority over the unset/unreadable rows below: what the
          stored value is does not matter when nothing reads it.
        */}
        {autoLockAvailability === 'machine-credential' && (
          <p
            id="auto-lock-unavailable"
            className="px-4 pb-3 text-[10px]"
            style={{ color: 'var(--c-text-secondary)' }}
            data-testid="auto-lock-unavailable"
          >
            {t('privacy.autoLock.unavailableMachineCredential')}
          </p>
        )}
        {autoLockAvailability === 'available' && autoLock.status === 'unset' && (
          <p
            id="auto-lock-not-armed"
            className="px-4 pb-3 text-[10px]"
            style={{ color: 'var(--c-text-secondary)' }}
            data-testid="auto-lock-not-armed"
          >
            {t('privacy.autoLock.notArmed')}
          </p>
        )}
        {autoLockAvailability === 'available' && autoLock.status === 'unreadable' && (
          <p
            id="auto-lock-unreadable"
            className="px-4 pb-3 text-[10px]"
            style={{ color: 'var(--c-danger, #EF5350)' }}
            role="alert"
            data-testid="auto-lock-unreadable"
          >
            {t('privacy.autoLock.unreadable', { raw: autoLock.raw })}
          </p>
        )}
      </PrivacySection>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Shared sub-components
// ---------------------------------------------------------------------------

function PrivacySection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <h3
        className="text-xs font-semibold uppercase tracking-wider"
        style={{ color: 'var(--c-text-secondary)' }}
      >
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

function PrivacyRow({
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

function FaqAccordion({ title, content }: { title: string; content: string }) {
  const [open, setOpen] = useState(false);

  return (
    <div
      className="rounded-lg overflow-hidden"
      style={{ backgroundColor: 'var(--c-bg-surface)' }}
    >
      <button
        type="button"
        className="flex w-full items-center justify-between px-4 py-3 text-left transition-colors rr-hover-bg"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
          {title}
        </span>
        <svg
          className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
          viewBox="0 0 20 20"
          fill="currentColor"
          style={{ color: 'var(--c-text-secondary)' }}
          aria-hidden="true"
        >
          <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
        </svg>
      </button>
      {open && (
        <div className="px-4 pb-3">
          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--c-text-secondary)' }}>
            {content}
          </p>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// FIX(T-40): Register privacy localStorage keys for cleanup on logout.
// ---------------------------------------------------------------------------
registerStoreReset('settingsPrivacy', () => {
  if (typeof window === 'undefined') return;
  PRIVACY_STORAGE_KEYS.forEach((key) => {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
  });
});
