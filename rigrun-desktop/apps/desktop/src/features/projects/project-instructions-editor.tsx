// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useState } from 'react';
import { useProjectStore } from '@/stores/projectStore';
import { useTranslation } from 'react-i18next';
import type { Project } from '@/stores/projectStore';

// ---------------------------------------------------------------------------
// ProjectInstructionsEditor
//
// Dual-textarea editor for custom instructions and system prompt prefix.
// Shows character count and estimated token count. Includes preset templates
// that populate the instructions textarea. Supports a markdown preview
// toggle for the instructions field.
// ---------------------------------------------------------------------------

interface InstructionTemplate {
  id: string;
  label: string;
  instructions: string;
}

const TEMPLATES: InstructionTemplate[] = [
  {
    id: 'code-review',
    label: 'Code Review',
    instructions: `You are a senior code reviewer. When reviewing code:
- Focus on correctness, security, and maintainability
- Point out potential race conditions, memory leaks, and injection vulnerabilities
- Suggest improvements with specific code examples
- Follow the project's existing coding patterns and conventions
- Be thorough but constructive in your feedback`,
  },
  {
    id: 'technical-writing',
    label: 'Technical Writing',
    instructions: `You are a technical writer. When creating documentation:
- Use clear, concise language appropriate for the audience
- Include code examples where helpful
- Follow the project's documentation style guide
- Structure content with proper headings and sections
- Include diagrams or tables when they aid understanding`,
  },
  {
    id: 'research',
    label: 'Research',
    instructions: `You are a research assistant. When conducting research:
- Provide well-sourced information with citations where possible
- Present multiple perspectives on controversial topics
- Distinguish between established facts and emerging theories
- Summarize complex topics clearly
- Highlight key findings and their practical implications`,
  },
  {
    id: 'security-audit',
    label: 'Security Audit',
    instructions: `You are a security auditor. When reviewing:
- Check for access control, audit logging, and data-handling issues
- Identify potential sensitive-data spillage paths
- Verify cryptographic configuration and key-handling practices
- Assess authentication and authorization controls
- Document findings with severity ratings (Critical/High/Medium/Low)`,
  },
];

interface ProjectInstructionsEditorProps {
  project: Project;
}

export const ProjectInstructionsEditor = React.memo(function ProjectInstructionsEditor({
  project,
}: ProjectInstructionsEditorProps) {
  // FINISH.md wave-70 close. Only the four strings this wave ADDED go through
  // t(); the rest of this file is recorded debt and a funded conversion, not
  // this change.
  const { t } = useTranslation('chat');
  const updateProject = useProjectStore((s) => s.updateProject);

  const [instructions, setInstructions] = useState(project.custom_instructions);
  const [systemPrompt, setSystemPrompt] = useState(project.system_prompt_prefix);
  const [showPreview, setShowPreview] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  // FINISH.md P3-142 (1). A failed PUT used to produce NOTHING: no 'Saved', no
  // error, no toast. The button returned to its idle label, enabled, identical
  // to success, while the server still held the old value -- so the user could
  // not distinguish saved from lost on the one surface whose entire job is
  // holding written work. `console.error` was the only failure handling, and a
  // devtools line is not a user interface.
  const [saveError, setSaveError] = useState<string | null>(null);
  // FINISH.md P3-142 (2). A template chip replaced the textarea wholesale, and
  // Ctrl+Z cannot restore a programmatic setState on a controlled textarea --
  // so 45 minutes of hand-written instructions went with one click, with no
  // confirmation and no undo. The chip now ASKS when there is unsaved work to
  // lose, and says which template it is about to write.
  const [pendingTemplate, setPendingTemplate] = useState<InstructionTemplate | null>(null);

  const hasChanges =
    instructions !== project.custom_instructions ||
    systemPrompt !== project.system_prompt_prefix;

  const handleSave = useCallback(async () => {
    setIsSaving(true);
    setSaveError(null);
    try {
      await updateProject(project.id, {
        custom_instructions: instructions,
        system_prompt_prefix: systemPrompt,
      });
      setSavedMessage('Saved');
      setTimeout(() => setSavedMessage(null), 2000);
    } catch (err) {
      console.error('[ProjectInstructionsEditor] Failed to save instructions:', err);
      // The REASON, not a generic sentence: the layer that observed the
      // failure is the only one that knows whether the server refused it or
      // nothing answered. The text stays on screen -- it is not a toast --
      // because the work it describes is still only in this textarea.
      setSaveError(
        err instanceof Error && err.message
          ? `Not saved: ${err.message}. Your text is still here; try Save again.`
          : 'Not saved, and the reason is unknown. Your text is still here; try Save again.',
      );
      setSavedMessage(null);
    } finally {
      setIsSaving(false);
    }
  }, [project.id, instructions, systemPrompt, updateProject]);

  /** Write a template over the textarea. Only ever called once the user has
   *  either nothing to lose or has said to replace it. */
  const applyTemplate = useCallback((template: InstructionTemplate) => {
    setInstructions(template.instructions);
    setPendingTemplate(null);
  }, []);

  const handleApplyTemplate = useCallback(
    (template: InstructionTemplate) => {
      // Nothing to lose: an empty box, or text already identical to what the
      // template would write. Asking there would be a dialog for no reason,
      // which teaches people to click through the one that matters.
      const current = instructions.trim();
      if (current === '' || current === template.instructions.trim()) {
        applyTemplate(template);
        return;
      }
      setPendingTemplate(template);
    },
    [instructions, applyTemplate],
  );

  return (
    <div className="space-y-5">
      {/* System Prompt Prefix */}
      <div>
        <div className="flex items-center justify-between mb-1.5">
          <label className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            System Prompt Prefix
          </label>
          <span className="text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
            Prepended to the system prompt for all conversations
          </span>
        </div>
        <textarea
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          placeholder="Optional text prepended before the system prompt..."
          rows={3}
          className="w-full rounded-md px-3 py-2 text-xs font-mono outline-none resize-y transition-colors"
          style={{
            backgroundColor: 'var(--c-bg-primary)',
            border: '1px solid var(--c-border)',
            color: 'var(--c-text-primary)',
          }}
          onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--c-accent)'; }}
          onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--c-border)'; }}
        />
        <p className="mt-1 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
          {systemPrompt.length} chars (~{Math.ceil(systemPrompt.length / 4)} tokens)
        </p>
      </div>

      {/* Custom Instructions */}
      <div>
        <div className="flex items-center justify-between mb-1.5">
          <label className="text-xs font-medium" style={{ color: 'var(--c-text-secondary)' }}>
            Custom Instructions
          </label>
          <button
            type="button"
            className="text-[10px] font-medium transition-colors"
            style={{ color: 'var(--c-accent)' }}
            onClick={() => setShowPreview(!showPreview)}
          >
            {showPreview ? 'Edit' : 'Preview'}
          </button>
        </div>

        {/* Templates */}
        <div className="flex flex-wrap gap-1.5 mb-2">
          {TEMPLATES.map((template) => (
            <button
              key={template.id}
              type="button"
              className="rounded-md px-2 py-1 text-[10px] font-medium transition-colors"
              style={{
                backgroundColor: 'var(--c-bg-primary)',
                color: 'var(--c-text-secondary)',
                border: '1px solid var(--c-border)',
              }}
              onClick={() => handleApplyTemplate(template)}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
                e.currentTarget.style.color = 'var(--c-text-primary)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = 'var(--c-bg-primary)';
                e.currentTarget.style.color = 'var(--c-text-secondary)';
              }}
            >
              {template.label}
            </button>
          ))}
        </div>

        {pendingTemplate && (
          <div
            role="alertdialog"
            aria-label={t('project.replaceConfirmTitle')}
            data-testid="template-replace-confirm"
            className="mb-2 rounded-md px-3 py-2 text-[11px]"
            style={{
              border: '1px solid var(--c-warning)',
              backgroundColor: 'color-mix(in srgb, var(--c-warning) 10%, transparent)',
              color: 'var(--c-text-primary)',
            }}
          >
            <p className="mb-2">
              {`Replace your instructions with the ${pendingTemplate.label} template? `}
              {t('project.replaceConfirmBody')}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                data-testid="template-replace-confirm-yes"
                className="rounded px-2 py-1 font-medium"
                style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-base)' }}
                onClick={() => applyTemplate(pendingTemplate)}
              >
                {t('project.replaceConfirm')}
              </button>
              <button
                type="button"
                data-testid="template-replace-confirm-no"
                className="rounded px-2 py-1"
                style={{ border: '1px solid var(--c-border)', color: 'var(--c-text-secondary)' }}
                onClick={() => setPendingTemplate(null)}
              >
                {t('project.replaceCancel')}
              </button>
            </div>
          </div>
        )}

        {showPreview ? (
          <div
            className="w-full rounded-md px-3 py-2 text-xs whitespace-pre-wrap"
            style={{
              backgroundColor: 'var(--c-bg-primary)',
              border: '1px solid var(--c-border)',
              color: 'var(--c-text-primary)',
              minHeight: 160,
            }}
          >
            {instructions || (
              <span style={{ color: 'var(--c-text-tertiary)' }}>No instructions set</span>
            )}
          </div>
        ) : (
          <textarea
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="Instructions injected into every conversation in this project..."
            rows={8}
            className="w-full rounded-md px-3 py-2 text-xs font-mono outline-none resize-y transition-colors"
            style={{
              backgroundColor: 'var(--c-bg-primary)',
              border: '1px solid var(--c-border)',
              color: 'var(--c-text-primary)',
            }}
            onFocus={(e) => { e.currentTarget.style.borderColor = 'var(--c-accent)'; }}
            onBlur={(e) => { e.currentTarget.style.borderColor = 'var(--c-border)'; }}
          />
        )}
        <p className="mt-1 text-[10px]" style={{ color: 'var(--c-text-tertiary)' }}>
          {instructions.length} chars (~{Math.ceil(instructions.length / 4)} tokens)
        </p>
      </div>

      {/* Save button */}
      {saveError && (
        <div
          role="alert"
          data-testid="instructions-save-error"
          className="rounded-md px-3 py-2 text-[11px]"
          style={{
            border: '1px solid var(--c-danger)',
            backgroundColor: 'color-mix(in srgb, var(--c-danger) 10%, transparent)',
            color: 'var(--c-text-primary)',
          }}
        >
          {saveError}
        </div>
      )}

      <div className="flex items-center justify-end gap-3">
        {savedMessage && (
          <span className="text-xs font-medium" style={{ color: 'var(--c-success, #22c55e)' }}>
            {savedMessage}
          </span>
        )}
        <button
          type="button"
          onClick={handleSave}
          disabled={!hasChanges || isSaving}
          className="rounded-md px-4 py-2 text-xs font-medium transition-colors"
          style={{
            backgroundColor: !hasChanges || isSaving ? 'var(--c-border)' : 'var(--c-accent)',
            color: !hasChanges || isSaving ? 'var(--c-text-tertiary)' : 'white',
            cursor: !hasChanges || isSaving ? 'not-allowed' : 'pointer',
          }}
        >
          {isSaving ? 'Saving...' : 'Save Instructions'}
        </button>
      </div>
    </div>
  );
});
