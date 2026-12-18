// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useId, useMemo, useState } from 'react';
import type { ToolCall } from '@/stores/toolsStore';
import { useTranslation } from '@/lib/use-translation';

const PREVIEW_MAX_LINES = 4;
const PREVIEW_MAX_LINE_CHARS = 1000;

const STDOUT_TOOL_NAME_RE =
  /^(?:code_?interpreter|bash|execute_?code|run_?code|python|shell|terminal|sandbox(?:_exec|_run)?)$/i;

/**
 * Tools whose output is program/command stdout (CodeInterpreter, Bash,
 * execute_code, etc.) show a default collapsed stdout preview (BB5) so real
 * computed results stay visible next to the model's prose. Non-execution
 * inspection tools (read_file, web_search, etc.) stay compact when collapsed.
 */
export function isStdoutPreviewTool(toolName: string, rawOutput?: string | null): boolean {
  if (STDOUT_TOOL_NAME_RE.test(toolName.trim())) return true;
  if (typeof rawOutput === 'string' && rawOutput.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawOutput) as Record<string, unknown>;
      return Boolean(parsed && typeof parsed === 'object' && ('stdout' in parsed || 'stderr' in parsed));
    } catch {
      return false;
    }
  }
  return false;
}

export interface ToolOutputPreview {
  text: string;
  hiddenLines: number;
  truncatedLine: boolean;
  /** "exit <code>" and the first stderr lines; shown apart from stdout, as plain text. */
  failureText?: string;
}

const PREVIEW_STDERR_LINES = 2;

function buildFailureText(exitCode: unknown, stderr: string): string | undefined {
  const parts: string[] = [];
  if (typeof exitCode === 'number' && exitCode !== 0) parts.push(`exit ${exitCode}`);
  if (stderr) {
    for (const line of stderr.split(/\r?\n/).slice(0, PREVIEW_STDERR_LINES)) {
      parts.push(line.length > PREVIEW_MAX_LINE_CHARS ? line.slice(0, PREVIEW_MAX_LINE_CHARS) + '\u2026' : line);
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

/**
 * Extract the first lines of real stdout/text output from a completed tool
 * call (BB5) so the computed value is visible on screen next to the model's
 * prose without requiring the user to expand the tool row.
 *
 * CodeInterpreter returns a JSON envelope `{ exit_code, stdout, stderr, files,
 * note }`; unwrap `stdout` (or `stderr` when stdout is empty) so the user sees
 * the actual printed result rather than raw JSON metadata.
 */
export function extractToolOutputPreview(rawOutput: string | null | undefined): ToolOutputPreview | null {
  if (typeof rawOutput !== 'string') return null;
  let body = rawOutput.trim();
  if (!body || body === '(no output)') return null;
  let failureText: string | undefined;

  if (body.startsWith('{')) {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && ('stdout' in parsed || 'stderr' in parsed)) {
        const stdout = typeof parsed.stdout === 'string' ? parsed.stdout.replace(/\s+$/, '') : '';
        const stderr = typeof parsed.stderr === 'string' ? parsed.stderr.replace(/\s+$/, '') : '';
        body = stdout;
        failureText = buildFailureText(parsed.exit_code, stderr);
        if (!body && !failureText) return null;
      }
    } catch {
      // Not JSON — render raw output lines as-is.
    }
  }

  const lines = body.replace(/\s+$/, '').split(/\r?\n/);
  if (lines.length === 0 || (lines.length === 1 && lines[0].trim() === '')) {
    return failureText ? { text: '', hiddenLines: 0, truncatedLine: false, failureText } : null;
  }

  let truncatedLine = false;
  const visible = lines.slice(0, PREVIEW_MAX_LINES).map((line) => {
    if (line.length > PREVIEW_MAX_LINE_CHARS) {
      truncatedLine = true;
      return line.slice(0, PREVIEW_MAX_LINE_CHARS) + '\u2026';
    }
    return line;
  });

  return {
    text: visible.join('\n'),
    hiddenLines: Math.max(0, lines.length - PREVIEW_MAX_LINES),
    truncatedLine,
    ...(failureText ? { failureText } : {}),
  };
}

// ---------------------------------------------------------------------------
// ToolCallBlock — Collapsible inline block for agentic tool calls
//
// Follows the ThinkingBlock pattern:
//   - Header bar with tool icon, tool name, status indicator, duration
//   - Collapsed: one-line summary like "Read file: /path/to/file.go"
//   - Expanded: show full input parameters and output
//   - Status: spinner while running, checkmark on success, X on error
// ---------------------------------------------------------------------------

interface ToolCallBlockProps {
  toolCall: ToolCall;
}

export const ToolCallBlock = React.memo(function ToolCallBlock({
  toolCall,
}: ToolCallBlockProps) {
  const { t } = useTranslation('chat');
  const contentId = useId();
  const [isExpanded, setIsExpanded] = useState(false);

  const toggleExpand = useCallback(() => {
    setIsExpanded((prev) => !prev);
  }, []);

  const isRunning = toolCall.status === 'running' || toolCall.status === 'pending';
  const isComplete = toolCall.status === 'complete';
  const isError = toolCall.status === 'error';

  // Build a one-line summary from tool name + first input parameter
  const summary = useMemo(() => {
    const name = formatToolName(toolCall.toolName);
    const firstValue = Object.values(toolCall.input)[0];
    if (typeof firstValue === 'string' && firstValue.length > 0) {
      const truncated = firstValue.length > 60 ? firstValue.slice(0, 60) + '\u2026' : firstValue;
      return `${name}: ${truncated}`;
    }
    return name;
  }, [toolCall.toolName, toolCall.input]);

  const didNotRun =
    toolCall.outcome === 'approval_timeout' ||
    toolCall.outcome === 'rejected' ||
    toolCall.outcome === 'abandoned' ||
    toolCall.outcome === 'blocked';

  // Format duration (suppress meaningless "0ms" when the tool never ran)
  const durationLabel = useMemo(() => {
    if (didNotRun || toolCall.durationMs == null) return null;
    return toolCall.durationMs < 1000
      ? `${toolCall.durationMs}ms`
      : `${(toolCall.durationMs / 1000).toFixed(1)}s`;
  }, [didNotRun, toolCall.durationMs]);

  // BB5: Show the first lines of real stdout directly under the collapsed
  // tool row for execution tools so computed values (e.g. long Fibonacci
  // digits) stay visible on screen right next to the model's prose.
  const outputPreview = useMemo(() => {
    if (isExpanded || isRunning || didNotRun) return null;
    if (!isStdoutPreviewTool(toolCall.toolName, toolCall.output)) return null;
    return extractToolOutputPreview(toolCall.output);
  }, [isExpanded, isRunning, didNotRun, toolCall.toolName, toolCall.output]);

  return (
    <div
      className="my-1.5 overflow-hidden rounded-lg"
      style={{
        backgroundColor: 'var(--c-bg-surface)',
        border: '1px solid var(--c-border)',
      }}
    >
      {/* Header row */}
      <button
        type="button"
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-xs transition-colors"
        style={{ color: 'var(--c-text-secondary)' }}
        onClick={toggleExpand}
        aria-expanded={isExpanded}
        aria-controls={contentId}
        aria-label={isExpanded ? 'Collapse tool call' : 'Expand tool call'}
      >
        {/* Tool icon */}
        <WrenchIcon />

        {/* Summary text */}
        <span
          className="flex-1 truncate text-left font-medium"
          style={{
            color: 'var(--c-text-primary)',
            ...(isRunning ? { animation: 'pulse 2s ease-in-out infinite' } : {}),
          }}
        >
          {summary}
        </span>

        {/* Status indicator */}
        {isRunning && <Spinner />}
        {isComplete && <CheckIcon />}
        {isError && <ErrorIcon />}

        {/* Did-not-run reason or duration */}
        {didNotRun && toolCall.output ? (
          <span
            className="max-w-[55%] truncate text-[11px]"
            style={{ color: 'var(--c-danger)' }}
            title={toolCall.output}
          >
            {toolCall.output}
          </span>
        ) : (
          durationLabel && (
            <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
              {durationLabel}
            </span>
          )
        )}

        {/* Chevron */}
        <svg
          className={`h-3 w-3 shrink-0 transition-transform duration-200 ${
            isExpanded ? 'rotate-180' : ''
          }`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>

      {/* Default collapsed stdout preview (BB5) */}
      {outputPreview && (
        <div
          data-testid="tool-call-output-preview"
          className="border-t px-3 py-1.5"
          style={{
            borderColor: 'var(--c-border)',
            backgroundColor: toolCall.isError
              ? 'color-mix(in srgb, var(--c-danger) 8%, var(--c-bg-primary))'
              : 'var(--c-bg-primary)',
          }}
        >
          {outputPreview.text && (
            <pre
              className="m-0 overflow-x-auto text-xs leading-relaxed tabular-nums select-text"
              style={{
                color: toolCall.isError
                  ? 'var(--c-danger-hover)'
                  : 'var(--c-text-primary)',
                fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
              }}
            >
              {outputPreview.text}
            </pre>
          )}
          {outputPreview.failureText && (
            <pre
              data-testid="tool-call-failure-preview"
              className="m-0 overflow-x-auto text-xs leading-relaxed select-text"
              style={{
                color: 'var(--c-danger-hover)',
                fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
              }}
            >
              {outputPreview.failureText}
            </pre>
          )}
          {outputPreview.hiddenLines > 0 && (
            <button
              type="button"
              onClick={toggleExpand}
              className="mt-1 cursor-pointer text-[10px] font-medium transition-opacity hover:opacity-80"
              style={{ color: 'var(--c-accent)' }}
            >
              {t('toolOutput.showFull', { count: outputPreview.hiddenLines })}
            </button>
          )}
        </div>
      )}

      {/* Expanded content */}
      {isExpanded && (
        <div
          id={contentId}
          className="border-t px-3 py-2"
          style={{ borderColor: 'var(--c-border)' }}
        >
          {/* Input parameters */}
          {Object.keys(toolCall.input).length > 0 && (
            <div className="mb-2">
              <div
                className="mb-1 text-[10px] font-semibold uppercase tracking-wide"
                style={{ color: 'var(--c-text-tertiary)' }}
              >
                Input
              </div>
              <pre
                className="overflow-x-auto rounded p-2 text-xs leading-relaxed"
                style={{
                  backgroundColor: 'var(--c-bg-primary)',
                  color: 'var(--c-text-secondary)',
                  fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
                }}
              >
                {JSON.stringify(toolCall.input, null, 2)}
              </pre>
            </div>
          )}

          {/* Output */}
          {toolCall.output != null && (
            <div>
              <div
                className="mb-1 text-[10px] font-semibold uppercase tracking-wide"
                style={{
                  color: toolCall.isError
                    ? 'var(--c-danger)'
                    : 'var(--c-text-tertiary)',
                }}
              >
                {toolCall.isError ? 'Error' : 'Output'}
              </div>
              <pre
                className="max-h-60 overflow-auto rounded p-2 text-xs leading-relaxed"
                style={{
                  backgroundColor: toolCall.isError
                    ? 'color-mix(in srgb, var(--c-danger) 8%, var(--c-bg-primary))'
                    : 'var(--c-bg-primary)',
                  color: toolCall.isError
                    ? 'var(--c-danger-hover)'
                    : 'var(--c-text-secondary)',
                  fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
                }}
              >
                {toolCall.output}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Convert snake_case tool name to a readable format. */
function formatToolName(name: string): string {
  return name
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function WrenchIcon() {
  return (
    <svg
      className="h-3.5 w-3.5 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ color: 'var(--c-accent)' }}
      aria-hidden="true"
    >
      <path d="M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z" />
    </svg>
  );
}

function Spinner() {
  return (
    <svg
      className="animate-spin shrink-0"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      style={{ color: 'var(--c-accent)' }}
      aria-hidden="true"
    >
      <circle
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="3"
        strokeDasharray="31 31"
        strokeLinecap="round"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      className="h-3.5 w-3.5 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ color: 'var(--c-success, #22c55e)' }}
      aria-hidden="true"
    >
      <path d="M20 6L9 17l-5-5" />
    </svg>
  );
}

function ErrorIcon() {
  return (
    <svg
      className="h-3.5 w-3.5 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ color: 'var(--c-danger)' }}
      aria-hidden="true"
    >
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}
