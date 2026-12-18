// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import {
  validateAttachments,
  validateAttachmentsWithSignatures,
  MAX_ATTACHMENTS,
} from '../services/file-validation';
import {
  uploadFile,
  cancelUpload as cancelXhr,
  type FileUploadResponse,
} from '../services/file-upload-service';
import { registerStoreReset } from '@/lib/store-registry';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AttachmentStatus = 'pending' | 'uploading' | 'ready' | 'failed';

export interface AttachmentItem {
  id: string;
  /** STORES-F-V2-06: File reference is nulled after upload completes */
  file: File | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  status: AttachmentStatus;
  progress: number;
  /** STORES-F-V2-06: Preview URL is revoked after upload completes */
  previewUrl: string | null;
  serverFileId: string | null;
  thumbnailUrl: string | null;
  /**
   * FINISH.md P3-72 (4). Whether the async magic-byte check has returned a
   * verdict on this file.
   *
   * The check runs detached (`void (async () => …)()`) while the item is
   * already in the list and already rendered, and `canSend` looked only at
   * `isUploading` -- so pressing Enter immediately after picking a file
   * started the upload before the gate had an answer. The gate was real; it
   * just was not always ahead of the send.
   *
   * Optional so the many places that construct an AttachmentItem do not all
   * have to be touched; absent reads as "not yet checked", which is the safe
   * direction.
   */
  signatureChecked?: boolean;
  /**
   * FINISH.md P3-208. Why this item is `failed`.
   *
   * `uploadAll` caught the error, used its message ONLY to recognise a
   * cancellation, and then discarded it -- so the one fact that could have
   * explained a dead Send button existed for two statements and was gone.
   */
  failureReason?: string;
  /** Internal reference for cancellation. */
  _xhr?: XMLHttpRequest;
}

// ---------------------------------------------------------------------------
// Store interface
// ---------------------------------------------------------------------------

export interface AttachmentStore {
  // State
  attachments: AttachmentItem[];
  isUploading: boolean;
  error: string | null;

  // Actions
  addFiles: (files: File[]) => void;
  removeAttachment: (id: string) => void;
  clearAll: () => void;
  uploadAll: () => Promise<void>;
  cancelUpload: (id: string) => void;
  retryUpload: (id: string) => Promise<void>;
  /**
   * FINISH.md P0-292. The banner's text, set by its owner.
   *
   * Four call sites outside this file wrote `error` with
   * `useAttachmentStore.setState(...)`, and one of them carried a comment
   * admitting a first-class action belonged here. A store whose state is
   * written from four strangers has no invariants it can keep.
   */
  setError: (message: string | null) => void;
  /** Clear the banner. The way out P0-286 needs when nothing is attached. */
  dismissError: () => void;
  // STORES-F-V2-01: Reset action
  reset: () => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// CHAT-H04: Replace Date.now() with crypto.randomUUID() for attachment IDs
let idCounter = 0;
function nextId(): string {
  idCounter += 1;
  return `attach-${crypto.randomUUID()}-${idCounter}`;
}

function isImageMime(mime: string): boolean {
  return mime.startsWith('image/');
}

/** STORES-F-V2-06: Safely revoke a blob URL */
function revokeUrl(url: string | null): void {
  if (url) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Already revoked or invalid
    }
  }
}

/** STORES-F-V2-06: Revoke all outstanding blob URLs in the attachments list */
function revokeAllUrls(attachments: AttachmentItem[]): void {
  for (const item of attachments) {
    revokeUrl(item.previewUrl);
  }
}

// ---------------------------------------------------------------------------
// Zustand store
// ---------------------------------------------------------------------------

export const useAttachmentStore = create<AttachmentStore>((set, get) => ({
  // Initial state
  attachments: [],
  isUploading: false,
  error: null,

  // -------------------------------------------------------------------------
  // addFiles -- validate + signature check + create previews
  // CHAT-C01 FIX: Run async magic byte verification before accepting files.
  // -------------------------------------------------------------------------
  addFiles: (files: File[]) => {
    const { attachments } = get();

    // Synchronous pre-validation (type, extension, size)
    const { valid: syncValid, rejected } = validateAttachments(files, attachments.length);

    if (rejected.length > 0) {
      const reasons = rejected
        .map((r) => `${r.file.name}: ${r.reason}`)
        .join('\n');
      set({ error: reasons });
    } else {
      set({ error: null });
    }

    if (syncValid.length === 0) return;

    // Add files as pending immediately, then verify signatures async
    const newItems: AttachmentItem[] = syncValid.map((file) => ({
      id: nextId(),
      file,
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      status: 'pending' as const,
      progress: 0,
      // P3-72: not yet — the detached signature check sets this when it lands.
      signatureChecked: false,
      previewUrl: isImageMime(file.type)
        ? URL.createObjectURL(file)
        : null,
      serverFileId: null,
      thumbnailUrl: null,
    }));

    set((state) => ({
      attachments: [...state.attachments, ...newItems].slice(0, MAX_ATTACHMENTS),
    }));

    // FINISH.md P3-72 (4). The rejection used to be matched by FILENAME:
    // `new Set(sigRejected.map(r => r.file.name))`, then
    // `attachments.filter(a => !blockedNames.has(a.name))`. Attach two files
    // called screenshot.png from different folders, have one fail the
    // signature check, and BOTH disappeared -- including the good one, whose
    // preview URL was revoked out from under it. Filenames are not identities;
    // the ids minted a few lines above are, so the File object each item was
    // built from is what maps back to its id.
    // `file` is typed File | null because it is nulled after upload; these
    // items were just constructed from real Files, so the narrowing is a fact
    // about this line rather than an assumption about the type.
    const idByFile = new Map<File, string>();
    for (const item of newItems) {
      if (item.file) idByFile.set(item.file, item.id);
    }

    // CHAT-C01: Async signature verification -- remove files that fail
    void (async () => {
      const { rejected: sigRejected } =
        await validateAttachmentsWithSignatures(syncValid, 0);

      if (sigRejected.length > 0) {
        const blockedIds = new Set(
          sigRejected
            .map((r) => idByFile.get(r.file))
            .filter((id): id is string => id !== undefined),
        );
        const reasons = sigRejected
          .map((r) => `${r.file.name}: ${r.reason}`)
          .join('\n');

        set((state) => {
          // STORES-F-V2-06: Revoke preview URLs for removed items
          for (const a of state.attachments) {
            if (blockedIds.has(a.id) && a.previewUrl) {
              revokeUrl(a.previewUrl);
            }
          }
          // Remove items that failed signature verification
          const cleaned = state.attachments.filter((a) => !blockedIds.has(a.id));
          return {
            attachments: cleaned,
            error: state.error ? `${state.error}\n${reasons}` : reasons,
          };
        });
      }

      // FINISH.md P3-72 (4), the race. Send used to be able to fire while this
      // promise was still in flight, because `canSend` never looked at
      // attachment status -- so a file could be uploaded before the magic-byte
      // check had a verdict on it. Marking the survivors 'checked' gives the
      // composer something to wait on; see the `signatureChecked` gate in
      // rich-input-container.tsx.
      set((state) => ({
        attachments: state.attachments.map((a) =>
          a.file !== null && idByFile.has(a.file) && a.status === 'pending'
            ? { ...a, signatureChecked: true }
            : a,
        ),
      }));
    })();
  },

  // -------------------------------------------------------------------------
  // removeAttachment -- revoke object URL + remove
  // -------------------------------------------------------------------------
  removeAttachment: (id: string) => {
    const { attachments } = get();
    const item = attachments.find((a) => a.id === id);
    if (!item) return;

    // Cancel if uploading
    if (item.status === 'uploading' && item._xhr) {
      cancelXhr(item._xhr);
    }

    // STORES-F-V2-06: Revoke object URL
    revokeUrl(item.previewUrl);

    set((state) => ({
      attachments: state.attachments.filter((a) => a.id !== id),
      error: null,
    }));
  },

  // -------------------------------------------------------------------------
  // clearAll -- revoke all object URLs + reset
  // STORES-F-V2-06: Ensures all blob URLs are revoked and File refs released
  // -------------------------------------------------------------------------
  clearAll: () => {
    const { attachments } = get();
    // Revoke ALL blob URLs before clearing
    revokeAllUrls(attachments);
    for (const item of attachments) {
      if (item.status === 'uploading' && item._xhr) {
        cancelXhr(item._xhr);
      }
    }
    set({ attachments: [], isUploading: false, error: null });
  },

  // -------------------------------------------------------------------------
  // uploadAll -- upload each pending attachment via API
  // -------------------------------------------------------------------------
  uploadAll: async () => {
    const { attachments } = get();
    const pending = attachments.filter(
      (a) => a.status === 'pending' || a.status === 'failed',
    );

    if (pending.length === 0) return;

    set({ isUploading: true, error: null });

    const uploadPromises = pending.map(async (item) => {
      // Cannot upload if File reference was already released
      if (!item.file) {
        set((state) => ({
          attachments: state.attachments.map((a) =>
            a.id === item.id
              ? { ...a, status: 'failed' as const, progress: 0 }
              : a,
          ),
        }));
        return;
      }

      // Mark as uploading
      set((state) => ({
        attachments: state.attachments.map((a) =>
          a.id === item.id ? { ...a, status: 'uploading' as const, progress: 0 } : a,
        ),
      }));

      try {
        const response: FileUploadResponse = await uploadFile(
          item.file,
          (pct) => {
            set((state) => ({
              attachments: state.attachments.map((a) =>
                a.id === item.id ? { ...a, progress: pct } : a,
              ),
            }));
          },
          (xhr) => {
            set((state) => ({
              attachments: state.attachments.map((a) =>
                a.id === item.id ? { ...a, _xhr: xhr } : a,
              ),
            }));
          },
        );

        // STORES-F-V2-06: After successful upload, null out File reference
        // and revoke preview URL. Only keep metadata.
        set((state) => ({
          attachments: state.attachments.map((a) => {
            if (a.id !== item.id) return a;
            // Revoke the preview URL
            revokeUrl(a.previewUrl);
            return {
              ...a,
              file: null, // Release File reference for GC
              previewUrl: null, // Already revoked
              status: 'ready' as const,
              progress: 100,
              serverFileId: response.id,
              thumbnailUrl: response.thumbnail_url,
              _xhr: undefined,
            };
          }),
        }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);

        // Don't mark as failed if cancelled
        if (message === 'Upload cancelled.') return;

        // FINISH.md P3-70. This block released the File on failure --
        // `file: null` under the comment "Release even on failure" -- and
        // `retryUpload` opens with `if (!item.file) return 'file reference was
        // released. Please re-attach'`. Every path that reached `failed` after
        // a real attempt released it, so retry rendered on exactly the
        // condition that guaranteed it would refuse, forever; `uploadAll`
        // re-picked failed items and re-failed them for the same reason.
        //
        // `failed` is the ONE status where the File still has a job. It is
        // held until the item leaves this state by succeeding (released
        // there), being removed, or the list being cleared -- all three of
        // which already release it. The preview URL is kept with it for the
        // same reason: the row stays on screen carrying a Retry button, and a
        // revoked object URL would blank its thumbnail beside a control the
        // user is being asked to press.
        set((state) => ({
          attachments: state.attachments.map((a) => {
            if (a.id !== item.id) return a;
            return {
              ...a,
              status: 'failed' as const,
              progress: 0,
              // FINISH.md P3-208. Kept, not discarded: without it the only
              // record that this upload failed is a status enum, and the
              // composer's `if (!allUploaded) return` had nothing to say.
              failureReason: message,
              _xhr: undefined,
            };
          }),
        }));
      }
    });

    await Promise.allSettled(uploadPromises);

    set({ isUploading: false });
  },

  // -------------------------------------------------------------------------
  // setError / dismissError -- FINISH.md P0-292
  // -------------------------------------------------------------------------
  setError: (message: string | null) => {
    set({ error: message });
  },

  dismissError: () => {
    set({ error: null });
  },

  // -------------------------------------------------------------------------
  // cancelUpload -- abort in-progress upload
  // -------------------------------------------------------------------------
  cancelUpload: (id: string) => {
    const { attachments } = get();
    const item = attachments.find((a) => a.id === id);
    if (!item || !item._xhr) return;

    cancelXhr(item._xhr);

    set((state) => ({
      attachments: state.attachments.map((a) =>
        a.id === id
          ? { ...a, status: 'pending' as const, progress: 0, _xhr: undefined }
          : a,
      ),
    }));
  },

  // -------------------------------------------------------------------------
  // retryUpload -- retry a failed upload
  // -------------------------------------------------------------------------
  retryUpload: async (id: string) => {
    const { attachments } = get();
    const item = attachments.find((a) => a.id === id);
    if (!item || item.status !== 'failed') return;

    // STORES-F-V2-06: Cannot retry if File reference was released
    if (!item.file) {
      set((state) => ({
        error: `Cannot retry upload for "${item.name}": file reference was released. Please re-attach the file.`,
      }));
      return;
    }

    set((state) => ({
      attachments: state.attachments.map((a) =>
        a.id === id ? { ...a, status: 'uploading' as const, progress: 0 } : a,
      ),
      isUploading: true,
      error: null,
    }));

    try {
      const response: FileUploadResponse = await uploadFile(
        item.file,
        (pct) => {
          set((state) => ({
            attachments: state.attachments.map((a) =>
              a.id === id ? { ...a, progress: pct } : a,
            ),
          }));
        },
        (xhr) => {
          set((state) => ({
            attachments: state.attachments.map((a) =>
              a.id === id ? { ...a, _xhr: xhr } : a,
            ),
          }));
        },
      );

      // STORES-F-V2-06: Null out File and revoke preview after successful retry
      set((state) => ({
        attachments: state.attachments.map((a) => {
          if (a.id !== id) return a;
          revokeUrl(a.previewUrl);
          return {
            ...a,
            file: null,
            previewUrl: null,
            status: 'ready' as const,
            progress: 100,
            serverFileId: response.id,
            thumbnailUrl: response.thumbnail_url,
            _xhr: undefined,
          };
        }),
        isUploading: false,
      }));
    } catch (err) {
      // FINISH.md P3-70, same rule as the uploadAll failure path above: a
      // retry that fails must leave the item retryable, or the second attempt
      // is the last one the user is allowed.
      set((state) => ({
        attachments: state.attachments.map((a) => {
          if (a.id !== id) return a;
          return {
            ...a,
            status: 'failed' as const,
            progress: 0,
            _xhr: undefined,
          };
        }),
        isUploading: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  },

  // STORES-F-V2-01: Reset action for centralized logout cleanup
  // STORES-F-V2-06: Revokes ALL outstanding blob URLs before clearing
  reset: () => {
    const { attachments } = get();
    revokeAllUrls(attachments);
    for (const item of attachments) {
      if (item.status === 'uploading' && item._xhr) {
        cancelXhr(item._xhr);
      }
    }
    set({ attachments: [], isUploading: false, error: null });
  },
}));

// STORES-F-V2-01: Self-register for centralized reset
registerStoreReset('attachment', () => useAttachmentStore.getState().reset());
