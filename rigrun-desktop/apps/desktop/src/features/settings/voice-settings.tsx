// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { useTranslation } from '@/lib/use-translation';
import type { components } from '@rigrun/shared';
import { refreshVoiceAvailability } from '@/features/chat/hooks/use-voice-availability';
import { FeatureTierTag } from '@/components/feature-tier-tag';

// ---------------------------------------------------------------------------
// VoiceSettings
//
// FINISH.md P3-73 / P3-479 — the surface that makes the voice switch exist for
// a person rather than only for a file.
//
// THE ARGUMENT, because this panel is the answer to a design question and not
// just a form.
//
// P3-73 closed as "voice has never worked on any shipped build, cannot be
// enabled by any means". The cheapest reopening is a `[whisper]` section in
// config.example.toml and nothing else. That would be wrong in the row's own
// terms: a control nobody can discover is a control that exists on paper, and
// ADR 0002 already reached a disposition once on the strength of a switch that
// was not there. It would also break the owner's standing rule directly --
// P0-194, "RigRun does its own setup and never sends a user to another
// application" -- because a text editor is another application, and the
// clearest refusal in the whole product is filed as a defect (P0-354) for
// ending in exactly that sentence.
//
// So the switch has a surface, and the TOML section is where this panel
// WRITES rather than where a user is sent. That is the distinction between
// configuration and homework, and the product already makes it elsewhere:
// Settings -> Backend, pointing RigRun at a model server you already run, is
// legitimate; "install Ollama from ollama.com" is not.
//
// WHAT THIS PANEL DOES NOT DO, said here rather than left to be found. It does
// not download a speech-to-text engine. A machine with no whisper.cpp anywhere
// still cannot turn voice on, and the honest response is the one below -- what
// is missing, in a sentence, with no link and no command -- not a GitHub
// release page. The complete P0-194 answer is a `setup:install-whisper`
// alongside `setup:install-ollama`, carrying P0-301's confirmation, size,
// progress and cancel. That is filed, not pretended.
// ---------------------------------------------------------------------------

type VoiceConfig = components['schemas']['VoiceConfigResponse'];

/**
 * Runtime shape guard for GET/PUT /v1/voice/config (P0-294).
 *
 * A partial or empty `{}` payload (e.g. from an older backend, degraded proxy,
 * or minimal mock) must not crash the entire Capabilities settings section when
 * reading `config.detected.binary_path` or `config.detected.models`.
 */
function parseVoiceConfig(raw: unknown): VoiceConfig {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const det =
    typeof obj.detected === 'object' && obj.detected !== null
      ? (obj.detected as Record<string, unknown>)
      : {};
  const models = Array.isArray(det.models)
    ? det.models.filter((m): m is string => typeof m === 'string')
    : [];
  return {
    enabled: Boolean(obj.enabled),
    ready: Boolean(obj.ready),
    can_enable: Boolean(obj.can_enable),
    engine: obj.engine === 'openai' ? 'openai' : 'local',
    model: typeof obj.model === 'string' ? obj.model : '',
    binary_path: typeof obj.binary_path === 'string' ? obj.binary_path : '',
    model_dir: typeof obj.model_dir === 'string' ? obj.model_dir : '',
    reason: typeof obj.reason === 'string' ? obj.reason : undefined,
    can_enable_reason:
      typeof obj.can_enable_reason === 'string' ? obj.can_enable_reason : undefined,
    detected: {
      binary_path: typeof det.binary_path === 'string' ? det.binary_path : '',
      models,
    },
  };
}

export const VoiceSettings = React.memo(function VoiceSettings() {
  const { t } = useTranslation('settings');
  const [config, setConfig] = useState<VoiceConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setConfig(parseVoiceConfig(await apiFetch('/voice/config')));
    } catch (err) {
      // NOT swallowed into "voice is off". P3-16's whole lesson: an unknown
      // answered as a "no" is how a broken feature looks identical to a
      // feature nobody turned on.
      setLoadError(err instanceof Error ? err.message : String(err));
      setConfig(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const setEnabled = useCallback(
    async (enabled: boolean) => {
      setBusy(true);
      setSaveError(null);
      try {
        const next = parseVoiceConfig(
          await apiFetch('/voice/config', {
            method: 'PUT',
            body: JSON.stringify({ enabled }),
          }),
        );
        setConfig(next);
        // The composer is mounted behind this dialog. Without this the
        // microphone would not appear until the app restarted, which reads as
        // the feature still being broken -- the third time in this feature's
        // history that a working backend would have produced a silently
        // absent control.
        await refreshVoiceAvailability();
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : String(err));
        // Re-read rather than assume the toggle stayed where it was: a 409
        // means the server refused, and the panel must show the server's
        // state, not the state the click implied.
        await load();
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  if (loadError) {
    return (
      <Section title={t('voice.title')}>
        <p className="px-4 py-3 text-xs" style={{ color: 'var(--c-danger)' }}>
          {t('voice.loadFailed', { error: loadError })}
        </p>
      </Section>
    );
  }

  if (!config) {
    return (
      <Section title={t('voice.title')}>
        <p className="px-4 py-3 text-xs" style={{ color: 'var(--c-text-tertiary)' }}>
          {t('voice.loading')}
        </p>
      </Section>
    );
  }

  const canToggle = config.enabled || config.can_enable;

  // FINISH.md P3-1040 — AN OFF SWITCH ABOVE THE WORDS "VOICE INPUT IS ON".
  //
  // The split below (`reason` when on, `can_enable_reason` when off) was
  // already here and is right about WHICH resolution to read. It cannot fix
  // what the audit measured, because both fields carry the SAME sentence:
  // `handleGetVoiceConfig` computes CanEnableReason by resolving a
  // hypothetical `WhisperConfig{Enabled: true}` — deliberately, so there is
  // one answer to "is voice possible" rather than two — and every reason
  // `ResolveWhisper` writes opens by asserting the toggle's state
  // ("Voice input is on, but…", whisper_engine.go:260/272/284/290).
  //
  // So with the switch OFF, 25 px under a grey switch, the panel read
  // "Voice input is on, but there is no speech-to-text engine…": two
  // contradictory statements of one fact in one box.
  //
  // THE FIX IS AT THE WRITER, NOT HERE, and that is deliberate.
  // `TestTheRefusalNeverHandsOutHomework` runs every reason ResolveWhisper
  // can produce past a ban list at the point they are WRITTEN; a renderer
  // that edited or suppressed them would move that text outside the reach of
  // its own gate, and would also leave `can_enable_reason` with no reader —
  // this repository's most-filed defect. So `whisper_engine.go` now opens
  // those sentences with what voice NEEDS rather than with an assertion about
  // what the switch is currently set to, which is true in both framings: as
  // the reason voice is not running, and as the reason it cannot yet be
  // turned on.
  //
  // This line is unchanged and stays unchanged: reading the resolution that
  // matches the switch is right, and was right before.
  const blockingReason = config.enabled ? config.reason : config.can_enable_reason;

  return (
    <Section title={t('voice.title')}>
      <div className="flex items-center justify-between gap-4 px-4 py-3">
        <div className="flex flex-col gap-0.5">
          <span className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
            {t('voice.toggleLabel')}
          </span>
          <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            {t('voice.toggleDescription')}
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={config.enabled}
          aria-label={t('voice.toggleLabel')}
          data-testid="voice-enable-toggle"
          disabled={busy || !canToggle}
          onClick={() => void setEnabled(!config.enabled)}
          className="relative h-6 w-11 shrink-0 rounded-full transition-colors"
          style={{
            backgroundColor: config.enabled ? 'var(--c-accent)' : 'var(--c-bg-hover)',
            opacity: busy || !canToggle ? 0.4 : 1,
            cursor: busy || !canToggle ? 'not-allowed' : 'pointer',
          }}
        >
          <span
            className="absolute top-0.5 h-5 w-5 rounded-full transition-all"
            style={{
              left: config.enabled ? 22 : 2,
              backgroundColor: 'var(--c-text-primary)',
            }}
          />
        </button>
      </div>

      {/* WHAT IS MISSING, IN A SENTENCE.
          The one place this panel could turn into homework, and the one place
          it must not. The server writes these strings (whisper_engine.go
          ResolveWhisper); they name the missing piece and stop -- no URL, no
          command, no file to edit.

          That property is asserted where the strings are WRITTEN rather than
          where they are rendered: TestTheRefusalNeverHandsOutHomework runs
          every reason ResolveWhisper can produce past a ban list. A renderer-
          side predicate was drafted here and deleted, because it would have
          been an exported function with no caller -- this repo's single most
          common defect, and not one to commit while closing another. */}
      {!config.ready && blockingReason && (
        <p
          className="px-4 pb-3 text-[11px]"
          data-testid="voice-blocking-reason"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {blockingReason}
        </p>
      )}

      {saveError && (
        <p className="px-4 pb-3 text-[11px]" data-testid="voice-save-error" style={{ color: 'var(--c-danger)' }}>
          {saveError}
        </p>
      )}

      {/* WHAT RIGRUN FOUND WITHOUT BEING ASKED.
          A user who already has whisper.cpp should never be made to find it and
          type its path into a field; that is the "pointing RigRun at something
          you already run" case, done without making them point. */}
      <div className="flex flex-col gap-1 px-4 pb-3">
        <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--c-text-tertiary)' }}>
          {t('voice.detectedHeading')}
        </span>
        <span className="text-[11px]" data-testid="voice-detected-engine" style={{ color: 'var(--c-text-secondary)' }}>
          {config.detected.binary_path
            ? t('voice.detectedEngine', { path: config.detected.binary_path })
            : t('voice.detectedNoEngine')}
        </span>
        <span className="text-[11px]" data-testid="voice-detected-models" style={{ color: 'var(--c-text-secondary)' }}>
          {config.detected.models.length > 0
            ? t('voice.detectedModels', { models: config.detected.models.join(', ') })
            : t('voice.detectedNoModels')}
        </span>
        {config.ready && (
          <span className="text-[11px]" data-testid="voice-ready" style={{ color: 'var(--c-accent)' }}>
            {t('voice.ready', { model: config.model, engine: config.engine })}
          </span>
        )}
      </div>
    </Section>
  );
});

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h3
          className="text-xs font-semibold uppercase tracking-wider"
          style={{ color: 'var(--c-text-secondary)' }}
        >
          {title}
        </h3>
        <FeatureTierTag featureId="voice-input" />
      </div>
      <div
        className="flex flex-col rounded-lg overflow-hidden"
        style={{ backgroundColor: 'var(--c-bg-surface)' }}
      >
        {children}
      </div>
    </div>
  );
}
