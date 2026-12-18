// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// file-upload-service
//
// Handles file uploads to the server via multipart/form-data. Uses
// XMLHttpRequest for upload progress events (fetch API does not support
// upload progress). Files > 10 MB use chunked upload sessions.
// ---------------------------------------------------------------------------

import { getFileApiBase, apiFetch, getBearerToken, setXHRAuthHeaders } from '@/lib/api';

const CHUNK_THRESHOLD = 10 * 1024 * 1024; // 10 MB

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FileUploadResponse {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  url: string;
  thumbnail_url: string | null;
  width: number | null;
  height: number | null;
  created_at: string;
  status: 'ready' | 'processing' | 'failed';
}

/**
 * What POST /v1/files/upload-session actually returns.
 *
 * FINISH.md P3-83. This used to declare a required `upload_url: string` that
 * the server has never emitted and nothing here has ever read -- the chunk URL
 * is built from `session_id` below. A required field that is always
 * `undefined` is the same disagreement that made `size_bytes` survive: the
 * type says one thing, the wire says another, and nothing compares them.
 * CreateUploadSessionResponse in go-server/internal/server/fileapi/service.go
 * is the source; TestUploadSessionResponseHasNoUploadURL fails if `upload_url`
 * is ever added there without being added back here.
 */
interface UploadSessionResponse {
  session_id: string;
  /** Bytes per chunk, decided by the SERVER. Slice with this, not a constant. */
  chunk_size: number;
  total_chunks: number;
  expires_at: string;
}

// ---------------------------------------------------------------------------
// Single-file upload (< 10 MB)
// ---------------------------------------------------------------------------

/**
 * Upload a single file using XMLHttpRequest for progress tracking.
 * Returns a Promise that resolves with the server response and provides
 * the underlying XHR via the optional `xhrRef` callback for cancellation.
 */
export async function uploadFile(
  file: File,
  onProgress: (pct: number) => void,
  xhrRef?: (xhr: XMLHttpRequest) => void,
): Promise<FileUploadResponse> {
  if (file.size > CHUNK_THRESHOLD) {
    return uploadFileChunked(file, onProgress, xhrRef);
  }

  // Resolved HERE, with the same function apiFetch uses, because
  // setXHRAuthHeaders' own default reads only `globalTokenAccessor` and
  // misses the browser fallback -- so in a browser deployment every
  // apiFetch call carried a token and this one did not. Measured: chat
  // 200, upload 401, same page, same second.
  //
  // It must be awaited before the XHR exists: headers can only be set
  // between open() and send(), and a Promise executor cannot await.
  const token = await getBearerToken();

  return new Promise<FileUploadResponse>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhrRef?.(xhr);

    xhr.open('POST', `${getFileApiBase()}/files`);
    setXHRAuthHeaders(xhr, token);

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable) {
        onProgress(Math.round((e.loaded / e.total) * 100));
      }
    });

    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const response = JSON.parse(xhr.responseText) as FileUploadResponse;
          resolve(response);
        } catch {
          reject(new Error('Invalid response from server.'));
        }
      } else {
        // Status 0 means the request never completed -- XMLHttpRequest reports
        // it with an empty statusText for a refused, dropped or blocked
        // connection. Printing it produced "(Upload failed: 0 )" on screen:
        // a number nobody can act on and a stray space where the status text
        // should have been. Same defect as SSEHttpError, same fix.
        reject(
          new Error(
            xhr.status === 0
              ? 'The upload did not reach the server.'
              : `Upload failed: ${xhr.status} ${xhr.statusText}`.trimEnd(),
          ),
        );
      }
    });

    xhr.addEventListener('error', () => {
      reject(new Error('Network error during upload.'));
    });

    xhr.addEventListener('abort', () => {
      reject(new Error('Upload cancelled.'));
    });

    const formData = new FormData();
    formData.append('file', file, file.name);

    xhr.send(formData);
  });
}

// ---------------------------------------------------------------------------
// Chunked upload (>= 10 MB)
// ---------------------------------------------------------------------------

/**
 * FINISH.md P3-83 -- why no file over 10 MB could ever be attached.
 *
 * This posted `size_bytes`. The handler reads `total_size`
 * (CreateUploadSessionRequest in go-server/internal/server/fileapi/service.go),
 * and a JSON field nobody sends decodes to zero, so `req.TotalSize <= 0` fired
 * on EVERY chunked upload ever attempted: `400 total_size must be positive`.
 * Reproduced on the production build with an 11.5 MB PNG -- an ordinary phone
 * photo. Downstream the user saw a red thumbnail and the word `Retry`, and the
 * message then would not send at all.
 *
 * Both sides were individually tested and internally consistent; the defect
 * lived only in the space between them, because every server-side test built
 * the request as a Go struct (so it could only ever produce the name the
 * handler already read) and no client-side test looked at the bytes on the
 * wire. That gap is now covered from both ends:
 *   - go-server/internal/server/fileapi/chunked_upload_contract_test.go posts
 *     RAW JSON through the real route and separately reads THIS file to check
 *     the name it sends;
 *   - __tests__/file-upload-chunked-contract.test.ts drives the real
 *     uploadFile() with an oversized File and inspects the emitted body.
 *
 * The repair is on this side deliberately. Teaching the server to accept both
 * names would make it work again and would also end the contract: the wrong
 * shape would keep working, so nothing would ever report that it was wrong.
 */
async function uploadFileChunked(
  file: File,
  onProgress: (pct: number) => void,
  xhrRef?: (xhr: XMLHttpRequest) => void,
): Promise<FileUploadResponse> {
  // 1. Create upload session
  const session = await apiFetch<UploadSessionResponse>('/files/upload-session', {
    method: 'POST',
    baseUrl: getFileApiBase(),
    body: JSON.stringify({
      filename: file.name,
      mime_type: file.type,
      total_size: file.size,
    }),
  });

  // 2. Slice by the SERVER's chunk size, not a constant of our own.
  //
  // This used to divide by a local `CHUNK_SIZE = 5MB` while the server sliced
  // by its own `DefaultChunkSize`. The two happen to be equal today, so it
  // worked -- which is exactly the problem: the moment the server changes its
  // chunk size, the client writes chunk N at an index the server reads as a
  // different byte range and the reassembled file is corrupt, silently. The
  // response carries chunk_size and total_chunks precisely so this is not a
  // guess.
  const chunkSize = session.chunk_size;
  if (!Number.isFinite(chunkSize) || chunkSize <= 0) {
    // A refusal, not a fallback. Substituting a local default here would
    // reintroduce the disagreement this block exists to remove.
    throw new Error('The server did not say how large an upload chunk should be.');
  }
  const totalChunks = Math.ceil(file.size / chunkSize);
  let uploadedChunks = 0;
  let cancelled = false;

  // Provide a synthetic XHR-like object for cancellation
  const cancelXhr = new XMLHttpRequest();
  cancelXhr.abort = () => { cancelled = true; };
  xhrRef?.(cancelXhr);

  // 3. Upload chunks sequentially
  for (let i = 0; i < totalChunks; i++) {
    if (cancelled) {
      throw new Error('Upload cancelled.');
    }

    const start = i * chunkSize;
    const end = Math.min(start + chunkSize, file.size);
    const chunk = file.slice(start, end);

    // The backend expects the raw chunk bytes as the PUT body with the index
    // in the path (PUT .../chunks/{index}); previously the client POSTed a
    // multipart form to .../chunk, which 404'd on every chunk (PR#46 sweep #10).
    await apiFetch<void>(
      `/files/upload-session/${session.session_id}/chunks/${i}`,
      { method: 'PUT', body: chunk, skipContentType: true, baseUrl: getFileApiBase() },
    );

    uploadedChunks += 1;
    onProgress(Math.round((uploadedChunks / totalChunks) * 100));
  }

  // 4. Complete the session (backend route is /complete, not /finalize).
  return apiFetch<FileUploadResponse>(
    `/files/upload-session/${session.session_id}/complete`,
    { method: 'POST', baseUrl: getFileApiBase() },
  );
}

// ---------------------------------------------------------------------------
// Cancel helper
// ---------------------------------------------------------------------------

/**
 * Cancel an in-progress upload.
 */
export function cancelUpload(xhr: XMLHttpRequest): void {
  xhr.abort();
}
