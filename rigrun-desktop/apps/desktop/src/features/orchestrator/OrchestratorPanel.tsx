// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { fetchStackStatus, setStack, type StackStatus, discoverModels, type SuggestedRole, fetchReadiness, type Readiness, startQARun, getQARun, type QARun } from './api';
import { getApiBaseLive } from '@/lib/api';
import { useModelStore } from '@/stores/modelStore';
import { useBuildRunStore } from '@/stores/buildRunStore';
import { AgenticGateCard } from './AgenticGateCard';
import { useTranslation } from '@/lib/use-translation';
import { useShowExperimentalFeatures } from '@/lib/feature-registry';
import { FeatureTierTag } from '@/components/feature-tier-tag';

/**
 * Settings → Agentic: configuration and health for the build stack.
 *
 * Deliberately NOT a place to run builds. Running lives in the chat composer's
 * Build mode, where the work happens. A second runner here would mean two code
 * paths, two sets of bugs, and a user who has to learn which one is the real
 * one — so this panel answers "is it set up and is it up?" and nothing else.
 */

const ROLE_BLURB: Record<string, string> = {
  coder: 'writes the implementation against the criteria',
  verifier: 'grades each criterion, blind to the coder’s reasoning',
  breaker: 'hunts for inputs that violate the spec',
};

export const OrchestratorPanel = React.memo(function OrchestratorPanel() {
  const [showExperimental] = useShowExperimentalFeatures();
  const [status, setStatus] = useState<StackStatus | null>(null);
  const [loading, setLoading] = useState(true);
  // Moved out of the build card: which model answers review questions is a
  // standing preference, not a decision to re-make on every result.
  const reviewUsesArchitect = useBuildRunStore((s) => s.reviewUsesArchitect);
  const setReviewUsesArchitect = useBuildRunStore((s) => s.setReviewUsesArchitect);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setStatus(await fetchStackStatus());
    } catch (e) {
      setStatus(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <div className="space-y-4">
      <div>
        <div className="mb-1 flex items-center gap-2">
          <h3 className="text-sm font-medium" style={{ color: 'var(--c-text-primary)' }}>
            Agentic build stack
          </h3>
          <FeatureTierTag featureId="build-agentic" />
        </div>
        <p className="text-xs" style={{ color: 'var(--c-text-secondary)' }}>
          A cloud architect turns a goal into tasks with acceptance criteria. Three local models
          then implement and review it — each a different model family, so they do not share
          blind spots. Start a build from the chat composer: <strong>＋ → Build (agentic)</strong>.
        </p>
      </div>

      {/* First, because it is the question everything below is in service of.
          The three-model requirement was never stated anywhere in the product,
          so a user with one model met Build (agentic) as a control that turned
          on and did nothing. The + menu now refuses to offer it; this is where
          that refusal is explained and the remedies are named. */}
      <AgenticGateCard />

      <div
        className="rounded-lg p-3"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <div className="flex items-center justify-between mb-2">
          <h4 className="text-xs font-medium" style={{ color: 'var(--c-text-primary)' }}>
            Local roles
          </h4>
          <button
            onClick={refresh}
            disabled={loading}
            className="text-[11px] underline disabled:opacity-50"
            style={{ color: 'var(--c-text-secondary)' }}
          >
            {loading ? 'Checking…' : 'Recheck'}
          </button>
        </div>

        {error && (
          <p className="text-[11px] mb-2" style={{ color: '#C85050' }}>
            {error}
          </p>
        )}

        {/* Defensive alongside the normalisation in fetchStackStatus: this is
            the read that crashed, and it is one optional chain away from being
            immune to however roles arrives. */}
        {status && (status.roles?.length ?? 0) === 0 && (
          <div className="space-y-2">
            <p className="text-[11px]" style={{ color: '#D9A441' }}>
              No roles configured yet.
            </p>
            {/* An instruction the user can act on, in the place they are already
                looking — rather than the name of an environment variable they
                would have to set before launching the app they are inside. */}
            <p className="text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
              Use the model you already have. Every role runs the same one — weaker than
              three specialists, and enough to build with. Point them at separate models
              later if you have the hardware.
            </p>
            <UseMyModelButton onDone={refresh} />
          </div>
        )}

        <DetectModelsButton onDone={refresh} />
        <ReadinessPanel />
        {showExperimental && <QAPanel />}

        <div className="space-y-1.5">
          {status?.roles?.map((r) => (
            <div key={r.role} className="flex items-baseline gap-2 text-[11px]">
              <span
                className="inline-block w-1.5 h-1.5 rounded-full shrink-0"
                style={{ backgroundColor: r.reachable ? 'var(--c-accent, #4DACB0)' : '#C85050' }}
                aria-hidden
              />
              <span className="w-16 shrink-0" style={{ color: 'var(--c-text-secondary)' }}>
                {r.role}
              </span>
              <span className="font-mono" style={{ color: 'var(--c-text-primary)' }}>
                {r.model}
              </span>
              <span style={{ color: 'var(--c-text-secondary)' }}>— {ROLE_BLURB[r.role] ?? ''}</span>
              {r.error && <span style={{ color: '#C85050' }}>{r.error}</span>}
            </div>
          ))}
        </div>

        {status && (
          <p className="text-[11px] mt-2" style={{ color: status.ready ? 'var(--c-accent, #4DACB0)' : '#D9A441' }}>
            {status.ready
              ? 'Stack ready.'
              : status.complete
                ? 'All three roles configured, but at least one is not answering.'
                : 'Incomplete stack — builds are disabled until all three roles are set.'}
          </p>
        )}
      </div>

      <div
        className="rounded-lg p-3"
        style={{ border: '1px solid var(--c-border)', backgroundColor: 'var(--c-bg-surface)' }}
      >
        <h4 className="text-xs font-medium mb-1" style={{ color: 'var(--c-text-primary)' }}>
          Architect
        </h4>
        <label className="flex items-center gap-2 text-[11px] mb-2" style={{ color: 'var(--c-text-secondary)' }}>
          <input
            type="checkbox"
            checked={reviewUsesArchitect}
            onChange={(e) => setReviewUsesArchitect(e.target.checked)}
          />
          Use the architect for review questions instead of the local coder
        </label>

        <ArchitectForm configured={!!status?.architect_configured} onSaved={refresh} />
      </div>
    </div>
  );
});

/**
 * The architect, configured in the product rather than in a shell.
 *
 * ---------------------------------------------------------------------------
 * FINISH.md P0-407 and P0-194. THE SETTER ALREADY EXISTED; THE FIELD DID NOT.
 * ---------------------------------------------------------------------------
 *
 * This card used to read, verbatim: *"Not configured. Set
 * `RIGRUN_ARCHITECT_MODEL` (e.g. a cheap OpenRouter model) and an API key via
 * `RIGRUN_ARCHITECT_KEY` or `RIGRUN_OPENROUTER_KEY`."* Three environment
 * variables, in a desktop application, on the one dependency that gates four
 * headline capabilities -- and `setStack` has accepted
 * `architect: {base_url, model, api_key}` over HTTP the whole time, persists
 * it, and applies it without a restart. That is this repo's signature defect:
 * a fully-built capability whose halves were never joined, discovered by
 * reading the sentence that apologised for its absence.
 *
 * The owner's rule (P0-194) is that RigRun does its own setup and never sends
 * a user to another application. A `<code>` block naming three environment
 * variables is the strongest form of that violation, because it also requires
 * a restart to take effect and the app never says so.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO.
 *
 *   - It does not pick a model. There is no default and there must not be:
 *     which model architects is a cost decision measured in real money, and
 *     choosing on the user's behalf spends it without asking. The field is
 *     empty and the placeholder is an example, not a value.
 *   - It does not turn on cloud BUILD ROLES. Those send the user's code to a
 *     third party and are a separate, explicit opt-in (P0-105). The architect
 *     sees the goal and the plan, never the implementation, and this form says
 *     so rather than leaving it to be assumed.
 *   - It does not claim the key was stored durably. The server logs when
 *     encryption is unavailable and the key will not survive a restart; that
 *     is a real state and the copy says what was saved, not what was hoped.
 */
function ArchitectForm({ configured, onSaved }: { configured: boolean; onSaved: () => void }) {
  const { t } = useTranslation('settings');
  const [open, setOpen] = useState(false);
  const [baseUrl, setBaseUrl] = useState('https://openrouter.ai/api');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const save = useCallback(async () => {
    const trimmedModel = model.trim();
    if (!trimmedModel) {
      // Refused here rather than sent: an empty model is the exact state that
      // makes the runner answer 412, so writing it would be configuring the
      // failure.
      setErr(t('architect.modelRequired'));
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await setStack({
        architect: {
          base_url: baseUrl.trim() || undefined,
          model: trimmedModel,
          api_key: apiKey.trim() || undefined,
        },
      });
      setApiKey('');
      setOpen(false);
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [baseUrl, model, apiKey, onSaved, t]);

  return (
    <div className="space-y-2">
      <p className="text-[11px]" style={{ color: configured ? 'var(--c-text-secondary)' : '#D9A441' }}>
        {configured ? t('architect.configured') : t('architect.notConfigured')}
      </p>

      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="rounded px-2 py-1 text-[11px] font-medium"
          style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
        >
          {configured ? t('architect.change') : t('architect.configure')}
        </button>
      )}

      {open && (
        <div className="space-y-2">
          <label className="block text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
            {t('architect.baseUrlLabel')}
            <input
              type="text"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="mt-0.5 w-full rounded px-2 py-1 text-[11px] font-mono"
              style={{
                border: '1px solid var(--c-border)',
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
              }}
            />
          </label>
          <label className="block text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
            {t('architect.modelLabel')}
            <input
              type="text"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="deepseek/deepseek-chat"
              className="mt-0.5 w-full rounded px-2 py-1 text-[11px] font-mono"
              style={{
                border: '1px solid var(--c-border)',
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
              }}
            />
          </label>
          <label className="block text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
            {t('architect.apiKeyLabel')}
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              autoComplete="off"
              className="mt-0.5 w-full rounded px-2 py-1 text-[11px] font-mono"
              style={{
                border: '1px solid var(--c-border)',
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-primary)',
              }}
            />
          </label>
          <p className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            {t('architect.costNote')}
          </p>
          <p className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            {t('architect.privacyNote')}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void save()}
              className="rounded px-2 py-1 text-[11px] font-medium disabled:opacity-50"
              style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
            >
              {busy ? t('architect.saving') : t('architect.save')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                setErr(null);
                setApiKey('');
              }}
              className="rounded px-2 py-1 text-[11px] disabled:opacity-50"
              style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-secondary)' }}
            >
              {t('architect.cancel')}
            </button>
          </div>
          {err && (
            <p className="text-[11px]" style={{ color: '#C85050' }}>
              {err}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * One click from "cannot use this feature" to a working stack.
 *
 * Reads whichever model the app is already serving and assigns it to all four
 * roles. That is deliberately the DEFAULT rather than the recommendation: the
 * separation that makes the stack work is one of prompts and contexts — the
 * test author never sees the implementation, the breaker's claims get executed
 * — and none of it requires distinct weights. Three model families are better
 * and were never the price of entry.
 */
function UseMyModelButton({ onDone }: { onDone: () => void }) {
  // Whatever the app is already serving. If the user can chat, they can build.
  const localModels = useModelStore((m) => m.localModels);
  const pickModel = () => localModels?.[0]?.name ?? '';
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  return (
    <div className="space-y-1">
      <button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const model = pickModel();
            if (!model) {
              setErr('No local model is loaded. Pull one first, then come back.');
              return;
            }
            const base = getApiBaseLive().replace(/\/api\/v1$/, '');
            await setStack({
              roles: {
                coder: { base_url: base, model },
                verifier: { base_url: base, model },
                breaker: { base_url: base, model },
                tester: { base_url: base, model },
              },
            });
            onDone();
          } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
          } finally {
            setBusy(false);
          }
        }}
        className="rounded px-2 py-1 text-[11px] font-medium disabled:opacity-50"
        style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
      >
        {busy ? 'Setting up…' : 'Use the model I already have'}
      </button>
      {err && (
        <p className="text-[11px]" style={{ color: '#C85050' }}>
          {err}
        </p>
      )}
    </div>
  );
}


/**
 * Find the models already running and set every role in one click.
 *
 * Configuring this by hand is eleven fields — four roles times a URL and a model
 * name, plus three for the architect — and a mistyped port does not announce
 * itself: the run reports "unreachable", which reads exactly like a server that
 * was never started. A new user has no way to tell those apart.
 *
 * Shown even when roles already exist, because the common case for a returning
 * user is that the rig moved or a model server was restarted on a different
 * port, and re-detecting is faster than finding which of eleven fields is now
 * wrong.
 */
function DetectModelsButton({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<string | null>(null);
  const [suggested, setSuggested] = React.useState<SuggestedRole[] | null>(null);

  const detect = async () => {
    setBusy(true);
    setResult(null);
    try {
      const { found, assign } = await discoverModels();
      if (found.length === 0) {
        // Naming where it looked matters: "none found" invites the user to
        // conclude the feature is broken, when the likely truth is that their
        // models run on another machine.
        setResult(
          'No model servers answered on this machine. If your models run on another box, ' +
            'enter one of its addresses below and detection will search that host too.',
        );
        return;
      }
      setSuggested(assign);
      const total = found.reduce((n, f) => n + (f.models?.length ?? 0), 0);
      setResult(`Found ${total} model(s) across ${found.length} server(s).`);
    } catch (e) {
      setResult(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!suggested) return;
    setBusy(true);
    try {
      const roles: Record<string, { base_url: string; model: string }> = {};
      for (const a of suggested) roles[a.role] = { base_url: a.base_url, model: a.model };
      await setStack({ roles });
      setSuggested(null);
      setResult('Roles set.');
      onDone();
    } catch (e) {
      setResult(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 space-y-1.5">
      <button
        onClick={detect}
        disabled={busy}
        className="rounded px-2 py-1 text-[11px]"
        style={{ border: '1px solid var(--c-accent, #4DACB0)', color: 'var(--c-accent, #4DACB0)' }}
      >
        {busy ? 'Looking…' : 'Detect my models'}
      </button>

      {result && (
        <p className="text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
          {result}
        </p>
      )}

      {suggested && (
        <div className="space-y-1 rounded p-2" style={{ backgroundColor: 'var(--c-bg-hover)' }}>
          {suggested.map((a) => (
            <div key={a.role} className="text-[11px]">
              <span className="inline-block w-16" style={{ color: 'var(--c-text-secondary)' }}>
                {a.role}
              </span>
              <span className="font-mono" style={{ color: 'var(--c-text-primary)' }}>
                {a.model}
              </span>
              {/* The reason travels with the choice: a user who disagrees needs
                  to know what the assignment was FOR before overriding it. */}
              <div className="ml-16 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                {a.why}
              </div>
            </div>
          ))}
          <button
            onClick={apply}
            disabled={busy}
            className="mt-1 rounded px-2 py-1 text-[11px] font-medium"
            style={{ border: '1px solid var(--c-accent, #4DACB0)', color: 'var(--c-accent, #4DACB0)' }}
          >
            Use these
          </button>
        </div>
      )}
    </div>
  );
}


/**
 * What this machine can actually CHECK — as opposed to what it can run.
 *
 * The stack status above answers whether the models reply. This answers whether
 * their output can be verified, and the two come apart badly: a user can have
 * four healthy endpoints and still receive green badges over code that was
 * never compiled or tested. That is not hypothetical. On this machine, Python
 * builds ran with no compile gate, no test gate and no acceptance gate, and
 * reported "14/14 criteria" — numbers produced entirely by model opinion.
 *
 * Every gap states what goes UNCHECKED rather than what is missing, because
 * "python: not found" names a program and tells nobody what it costs them.
 */
function ReadinessPanel() {
  const [data, setData] = React.useState<Readiness | null>(null);
  const [failed, setFailed] = React.useState<string | null>(null);
  const [open, setOpen] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    fetchReadiness()
      .then((r) => {
        if (!cancelled) setData(r);
      })
      .catch((e) => {
        // Say so. Vanishing was the first behaviour here and it was wrong in a
        // way this panel exists to prevent: the component whose whole job is
        // reporting which checks cannot run, quietly not running its own check.
        // Caught immediately — the server predated the endpoint, the call
        // 404'd, and the section simply was not on screen with nothing to
        // suggest it should have been.
        if (!cancelled) setFailed(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (failed) {
    return (
      <div className="mt-3 text-[11px]" style={{ color: '#D9A441' }}>
        Could not check what this machine can verify — {failed}. Builds may skip
        checks without saying so.
      </div>
    );
  }
  if (!data) {
    return (
      <div className="mt-3 text-[11px]" style={{ color: 'var(--c-text-secondary)' }}>
        Checking what this machine can verify…
      </div>
    );
  }
  // THE WIRE IS NOT THE TYPE.
  //
  // `Readiness` declares both of these as arrays and the server sent null:
  // a nil Go slice marshals as `null`, so `data.languages.length` threw and
  // this whole section of Settings rendered its error boundary. Fixed on the
  // server too, which is where the cause is -- but a panel whose job is
  // reporting which gates cannot run is the last one that should fail
  // because a field arrived in a shape its type said was impossible.
  const capabilities = data.capabilities ?? [];
  const languages = data.languages ?? [];
  const gaps = capabilities.filter((c) => !c.available);

  return (
    <div className="mt-3">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-baseline gap-2 text-left text-[11px]"
      >
        <span aria-hidden>{open ? '▾' : '▸'}</span>
        <span style={{ color: 'var(--c-text-secondary)' }}>What can be checked</span>
        <span
          style={{ color: gaps.length === 0 ? 'var(--c-accent, #4DACB0)' : '#D9A441' }}
        >
          {languages.length > 0 ? languages.join(', ') : 'nothing yet'}
          {gaps.length > 0 ? ` · ${gaps.length} gap${gaps.length === 1 ? '' : 's'}` : ''}
        </span>
      </button>

      {open && (
        <div className="mt-1.5 space-y-1.5">
          {data.silently_degraded > 0 && (
            <p className="text-[10px]" style={{ color: '#D9A441' }}>
              {data.silently_degraded} check{data.silently_degraded === 1 ? '' : 's'} would be
              skipped without warning during a build. A task can still be reported as verified.
            </p>
          )}
          {capabilities.map((c) => (
            <div key={c.name} className="text-[11px]">
              <span
                className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: c.available ? 'var(--c-accent, #4DACB0)' : '#D9A441' }}
                aria-hidden
              />
              <span style={{ color: 'var(--c-text-primary)' }}>{c.name}</span>
              {c.detail && (
                <span className="ml-1" style={{ color: 'var(--c-text-secondary)' }}>
                  — {c.detail}
                </span>
              )}
              {!c.available && (
                <div className="ml-3 mt-0.5 text-[10px]" style={{ color: 'var(--c-text-secondary)' }}>
                  <div>{c.cost}</div>
                  {c.fix && <div style={{ marginTop: 2 }}>Fix: {c.fix}</div>}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}


/**
 * Check the interface and read what the local models say about it.
 *
 * This pass already existed and could only be run as an npm script in a
 * checkout with Playwright installed — which is to say it existed for whoever
 * wrote it. It photographs every screen in both themes, clicks every control in
 * every state, measures contrast and labels and tap targets, and has a
 * multimodal model on the rig look at the results.
 *
 * The folder is asked for rather than guessed. QA runs against a BUILT app, and
 * silently choosing a directory to build would be a surprising thing for a
 * button to do.
 */
function QAPanel() {
  const [repo, setRepo] = React.useState('');
  const [run, setRun] = React.useState<QARun | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  // Poll while it runs. A pass takes minutes and the phases are the point:
  // watching "capture" finish and "review" start is how a person knows it is
  // working rather than hung.
  React.useEffect(() => {
    if (!run || run.state !== 'running') return;
    const t = setInterval(async () => {
      try {
        setRun(await getQARun(run.id));
      } catch {
        // A dropped poll is not worth surfacing; the next one usually lands.
      }
    }, 4000);
    return () => clearInterval(t);
  }, [run]);

  const start = async () => {
    setError(null);
    try {
      setRun(await startQARun(repo.trim()));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const running = run?.state === 'running';

  return (
    <div className="mt-4 border-t pt-3" style={{ borderColor: 'var(--c-border)' }}>
      <div className="mb-1 flex items-center gap-2">
        <p className="text-[11px]" style={{ color: 'var(--c-text-primary)' }}>
          Check an interface
        </p>
        <FeatureTierTag featureId="agentic-ui-qa" />
      </div>
      <p className="text-[11px] mb-2" style={{ color: 'var(--c-text-secondary)' }}>
        Photographs every screen in both themes, clicks every control, and has your local
        models write up what is wrong with it.
      </p>

      <div className="flex gap-1.5">
        <input
          value={repo}
          onChange={(e) => setRepo(e.target.value)}
          placeholder="Project folder"
          aria-label="Project folder to check"
          className="flex-1 rounded px-2 py-1 text-[11px] font-mono"
          style={{
            backgroundColor: 'var(--c-bg-primary)',
            color: 'var(--c-text-primary)',
            border: '1px solid var(--c-border)',
          }}
        />
        <button
          onClick={start}
          disabled={running || repo.trim() === ''}
          className="rounded px-2 py-1 text-[11px]"
          style={{
            border: '1px solid var(--c-accent, #4DACB0)',
            color: running || repo.trim() === '' ? 'var(--c-text-secondary)' : 'var(--c-accent, #4DACB0)',
          }}
        >
          {running ? 'Checking…' : 'Check it'}
        </button>
      </div>

      {error && (
        <p className="mt-1.5 text-[11px]" style={{ color: '#C85050' }}>
          {error}
        </p>
      )}

      {run && (
        <div className="mt-2 space-y-1">
          {run.phases.map((p) => (
            <div key={p.name} className="text-[11px]">
              <span
                className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full"
                style={{
                  backgroundColor: !p.done
                    ? 'var(--c-text-tertiary)'
                    : p.ok
                      ? 'var(--c-accent, #4DACB0)'
                      : '#C85050',
                }}
                aria-hidden
              />
              <span style={{ color: 'var(--c-text-primary)' }}>{p.name}</span>
              <span className="ml-1" style={{ color: 'var(--c-text-secondary)' }}>
                — {p.explains}
              </span>
              {/* The tail of a failed step, because "capture failed" without the
                  reason sends a person to the terminal this button replaced. */}
              {p.done && !p.ok && p.output && (
                <pre
                  className="mt-1 max-h-40 overflow-auto rounded p-1.5 font-mono text-[10px]"
                  style={{ backgroundColor: 'var(--c-bg-base)', color: 'var(--c-text-secondary)' }}
                >
                  {p.output}
                </pre>
              )}
            </div>
          ))}

          {run.skipped && (
            <p className="text-[11px]" style={{ color: '#D9A441' }}>
              {run.skipped}
            </p>
          )}

          {run.report && (
            <details className="mt-1.5">
              <summary className="cursor-pointer text-[11px]" style={{ color: 'var(--c-accent, #4DACB0)' }}>
                Read the report
              </summary>
              <pre
                className="mt-1 max-h-96 overflow-auto rounded p-2 text-[10px] whitespace-pre-wrap"
                style={{ backgroundColor: 'var(--c-bg-base)', color: 'var(--c-text-primary)' }}
              >
                {run.report}
              </pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
