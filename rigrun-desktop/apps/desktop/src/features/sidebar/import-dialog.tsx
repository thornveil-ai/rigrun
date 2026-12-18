// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useModalEscape } from '@/hooks/use-modal-layer';
import { useConversationStore } from '@/stores/conversationStore';
import { useTranslation } from '@/lib/use-translation';
import { HAS_DOD_POSTURE } from '@/lib/dod-posture';
import { readShowExperimentalFeatures } from '@/lib/feature-registry';
import {
  importExportFile,
  isEncryptedExport,
  readExportFile,
} from './export-utils';

/**
 * V6 (T6 parity): Public builds hide default "unclassified" labels unless the
 * DoD compliance posture and Experimental switch are active. Real markings
 * (CUI and above) are always surfaced in both preview and confirmation copy.
 */
function shouldShowImportClassification(classification: string): boolean {
  const norm = classification.trim().toLowerCase();
  if (!norm) return false;
  if (norm !== 'unclassified') return true;
  return HAS_DOD_POSTURE && readShowExperimentalFeatures();
}

// ---------------------------------------------------------------------------
// ImportDialog — FINISH.md P3-121.
//
// Wave 30C wrote `importExportFile`, documented it as "the endpoint's first
// client caller", and shipped it with no button anywhere in the product that
// invoked it. So the round trip existed on both ends and in neither direction:
// the export dialog wrote a restorable archive and nothing in the interface
// could restore one. This is the missing half.
//
// Two things it deliberately does NOT do:
//
//   - It does not guess. An encrypted archive without a passphrase is refused
//     by name, not decrypted "if possible"; a file whose envelope version is
//     not the one this build writes is refused by `readExportFile` rather than
//     parsed optimistically.
//   - It does not report success it has not observed. The result line states
//     the title, the marking and the message count the SERVER returned, so an
//     import that landed differently than the file described is visible.
//
// The marking is read locally BEFORE the upload, purely so the user can see
// what they are about to bring into the workspace. The authoritative marking is
// the one the server answers with, and that is what the success line prints.
// ---------------------------------------------------------------------------

interface ImportDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

interface Preview {
  classification: string;
  title: string;
  encrypted: boolean;
}

export const ImportDialog = React.memo(function ImportDialog({
  isOpen,
  onClose,
}: ImportDialogProps) {
  const { t } = useTranslation('sidebar');
  const dialogRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modalLayer = useFocusTrap(dialogRef, isOpen);

  const fetchConversations = useConversationStore((s) => s.fetchConversations);
  const setActiveConversation = useConversationStore((s) => s.setActiveConversation);

  const [fileName, setFileName] = useState('');
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [encrypted, setEncrypted] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imported, setImported] = useState<{
    id: string;
    title: string;
    classification: string;
    messages: number;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setFileName('');
    setBytes(null);
    setEncrypted(false);
    setPassphrase('');
    setPreview(null);
    setIsImporting(false);
    setError(null);
    setImported(null);
  }, [isOpen]);

  useModalEscape(isOpen, onClose, modalLayer);

  const handleFile = useCallback(async (file: File) => {
    setError(null);
    setImported(null);
    setPreview(null);
    setFileName(file.name);
    const data = new Uint8Array(await file.arrayBuffer());
    setBytes(data);
    const enc = isEncryptedExport(data);
    setEncrypted(enc);
    if (enc) {
      // Nothing readable until a passphrase arrives. Saying so is the point:
      // the alternative is a dialog that looks ready and fails on the button.
      return;
    }
    try {
      const envelope = await readExportFile(data);
      const conv = envelope.conversation as Record<string, unknown>;
      setPreview({
        classification: String(conv.classification ?? ''),
        title: String(conv.title ?? ''),
        encrypted: false,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleImport = useCallback(async () => {
    if (!bytes || isImporting) return;
    setIsImporting(true);
    setError(null);
    try {
      const result = await importExportFile(bytes, encrypted ? passphrase : undefined);
      setImported({
        id: result.id,
        title: result.title,
        classification: result.classification,
        messages: result.messages_imported,
      });
      await fetchConversations();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsImporting(false);
    }
  }, [bytes, encrypted, passphrase, isImporting, fetchConversations]);

  const canImport = !!bytes && !isImporting && (!encrypted || passphrase.length > 0);

  if (!isOpen) return null;

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-center justify-center">
      <div
        className="absolute inset-0"
        style={{ backgroundColor: 'rgba(0, 0, 0, 0.6)' }}
        onClick={onClose}
      />

      <div
        ref={dialogRef}
        className="relative z-10 flex w-full max-w-lg flex-col rounded-xl shadow-large"
        style={{
          backgroundColor: 'var(--c-bg-surface)',
          border: '1px solid var(--c-border)',
          maxHeight: '80vh',
        }}
        role="dialog"
        aria-label={t('import.title')}
        aria-modal="true"
        data-testid="import-dialog"
      >
        <div className="flex items-center justify-between px-6 pt-6 pb-4">
          <h2 className="text-base font-semibold" style={{ color: 'var(--c-text-primary)' }}>
            {t('import.title')}
          </h2>
          <button
            type="button"
            className="rounded p-1 transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{ color: 'var(--c-text-secondary)' }}
            onClick={onClose}
            aria-label={t('import.close')}
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 pb-4">
          <p className="mb-3 text-xs" style={{ color: 'var(--c-text-secondary)' }}>
            {t('import.description')}
          </p>

          <input
            ref={fileInputRef}
            type="file"
            accept=".json,.enc,.rigrun-export,application/json,application/octet-stream"
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFile(f);
            }}
            data-testid="import-file-input"
          />
          <button
            type="button"
            className="w-full rounded-lg px-4 py-3 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2"
            style={{
              backgroundColor: 'var(--c-bg-primary)',
              border: '1px dashed var(--c-border)',
              color: 'var(--c-text-primary)',
            }}
            onClick={() => fileInputRef.current?.click()}
            data-testid="import-choose-file"
          >
            {fileName || t('import.chooseFile')}
          </button>

          {encrypted && (
            <div className="mt-3">
              <p className="mb-1 text-xs" style={{ color: 'var(--c-warning, #F59E0B)' }}>
                {t('import.encryptedNotice')}
              </p>
              <input
                type="password"
                className="w-full rounded-lg px-3 py-2 text-sm outline-none focus:ring-2"
                style={{
                  backgroundColor: 'var(--c-bg-primary)',
                  color: 'var(--c-text-primary)',
                  border: '1px solid var(--c-border)',
                }}
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                placeholder={t('import.passphrasePlaceholder')}
                autoComplete="off"
                data-testid="import-passphrase-input"
              />
            </div>
          )}

          {preview && (
            <div
              className="mt-3 rounded-lg px-3 py-2 text-xs"
              style={{ backgroundColor: 'var(--c-bg-primary)', border: '1px solid var(--c-border)' }}
              data-testid="import-preview"
            >
              <p style={{ color: 'var(--c-text-primary)' }}>{preview.title}</p>
              {shouldShowImportClassification(preview.classification) && (
                <p className="mt-0.5 font-mono" style={{ color: 'var(--c-text-secondary)' }}>
                  {preview.classification}
                </p>
              )}
            </div>
          )}
        </div>

        <div
          className="flex items-center justify-between gap-3 px-6 pb-6"
          style={{ borderTop: '1px solid var(--c-border)', paddingTop: '16px' }}
        >
          {/* One live region for both outcomes. P3-150: an import that
              succeeded and an import that failed are both events a screen
              reader has to be told about, and neither was announced anywhere
              in this product before. */}
          <div className="min-w-0 flex-1" role="status" aria-live="polite">
            {error && (
              <p className="text-xs" style={{ color: 'var(--c-danger, #EF5350)' }} data-testid="import-error">
                {error}
              </p>
            )}
            {imported && (
              <p className="text-xs" style={{ color: 'var(--c-success, #4ECDC4)' }} data-testid="import-success">
                {shouldShowImportClassification(imported.classification)
                  ? t('import.restored', {
                      title: imported.title,
                      classification: imported.classification,
                      messages: imported.messages,
                    })
                  : t('import.restoredPlain', {
                      title: imported.title,
                      messages: imported.messages,
                    })}
              </p>
            )}
          </div>

          <div className="flex shrink-0 gap-2">
            <button
              type="button"
              className="rounded-lg px-4 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2"
              style={{ color: 'var(--c-text-secondary)', border: '1px solid var(--c-border)' }}
              onClick={onClose}
            >
              {imported ? t('import.done') : t('import.cancel')}
            </button>
            {imported ? (
              <button
                type="button"
                className="rounded-lg px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2"
                style={{ backgroundColor: 'var(--c-accent)', color: 'var(--c-bg-primary)' }}
                onClick={() => {
                  void setActiveConversation(imported.id);
                  onClose();
                }}
                data-testid="import-open-button"
              >
                {t('import.openImported')}
              </button>
            ) : (
              <button
                type="button"
                className="rounded-lg px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed"
                style={{
                  backgroundColor: canImport ? 'var(--c-accent)' : 'var(--c-bg-hover)',
                  color: canImport ? 'var(--c-bg-primary)' : 'var(--c-text-tertiary)',
                  border: canImport ? '1px solid transparent' : '1px solid var(--c-border)',
                  opacity: canImport ? 1 : 0.55,
                }}
                disabled={!canImport}
                onClick={handleImport}
                data-testid="import-run-button"
              >
                {isImporting ? t('import.importing') : t('import.import')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
});
