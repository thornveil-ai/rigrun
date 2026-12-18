// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-83 — no file over 10 MB could ever be attached.
//
// THE DEFECT
// ----------
// uploadFile() switches to the chunked route above CHUNK_THRESHOLD (10 MB) and
// posted `size_bytes`. The handler reads `total_size`
// (CreateUploadSessionRequest in go-server/internal/server/fileapi/service.go).
// A JSON field nobody sends decodes to zero, so `req.TotalSize <= 0` fired on
// EVERY chunked upload ever attempted and the answer was always
// `400 total_size must be positive`. Reproduced on the production build with an
// 11.5 MB PNG — an ordinary phone photo.
//
// WHY NOTHING CAUGHT IT
// ---------------------
// Both sides were tested and both were internally consistent. The server tests
// built the request as a Go struct and marshalled it, so they could only ever
// produce the field name the handler already read; the client had no test that
// looked at the bytes it emits. The one artefact that mattered — the body on
// the wire — was the one artefact nothing inspected. That is the P0-88 shape:
// a test whose input can never be what the product produces.
//
// So this file does not assert on a fixture. It drives the REAL exported
// uploadFile() with a real oversized File, captures what the real
// session-creation call put in `body`, and parses it. The mock stands in for
// the network, not for the code under test.
//
// The other end of the same contract:
//   - go-server/.../chunked_upload_contract_test.go posts RAW JSON through the
//     real route (create → PUT chunks → complete) with an 11.5 MB PNG and
//     compares the reassembled bytes, and separately reads
//     file-upload-service.ts to check the name it sends.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const apiFetchMock = vi.fn();

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getFileApiBase: () => 'http://localhost:8787/api/v1',
    setXHRAuthHeaders: () => {},
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

const { uploadFile } = await import('../file-upload-service');

/** Just over the 10 MB threshold, so uploadFile takes the chunked branch. */
const OVERSIZED = 11 * 1024 * 1024 + 512 * 1024;

/**
 * A real 11.5 MB File.
 *
 * Backed by actual bytes rather than a File with a faked `size` getter,
 * because the point of the slicing assertions below is that `file.slice()`
 * hands the network the right byte range -- and a one-byte blob wearing an
 * 11.5 MB label reports the sizes the test wants to see while proving nothing.
 * That is the same substitution-for-the-thing-under-test the whole row is
 * about. jsdom allocates this fine.
 */
function oversizedFile(): File {
  return new File([new Uint8Array(OVERSIZED)], 'photo.png', { type: 'image/png' });
}

/** What the SERVER answers to POST /files/upload-session. */
function sessionResponse(chunkSize: number) {
  return {
    session_id: 'sess_abc123',
    chunk_size: chunkSize,
    total_chunks: Math.ceil(OVERSIZED / chunkSize),
    expires_at: '2026-01-01T00:00:00Z',
  };
}

/** Wire the mock for a full successful chunked upload. */
function stubHappyPath(chunkSize: number) {
  apiFetchMock.mockImplementation(async (path: string) => {
    if (path === '/files/upload-session') return sessionResponse(chunkSize);
    if (path.endsWith('/complete')) return { id: 'file_1', filename: 'photo.png' };
    return undefined; // chunk PUT
  });
}

/** The parsed JSON body of the session-creation call. */
function sessionRequestBody(): Record<string, unknown> {
  const call = apiFetchMock.mock.calls.find((c) => c[0] === '/files/upload-session');
  if (!call) throw new Error('uploadFile never created an upload session');
  return JSON.parse((call[1] as { body: string }).body);
}

beforeEach(() => {
  apiFetchMock.mockReset();
});

describe('P3-83: the chunked session request carries the field the server reads', () => {
  it('posts total_size, and does not post size_bytes', async () => {
    stubHappyPath(5 * 1024 * 1024);

    await uploadFile(oversizedFile(), () => {});

    const body = sessionRequestBody();
    // The single assertion that was false for the life of the feature.
    expect(body.total_size).toBe(OVERSIZED);
    expect(body).not.toHaveProperty('size_bytes');
  });

  it('names the file and its type, so the server can refuse before the bytes arrive', async () => {
    stubHappyPath(5 * 1024 * 1024);

    await uploadFile(oversizedFile(), () => {});

    const body = sessionRequestBody();
    expect(body.filename).toBe('photo.png');
    expect(body.mime_type).toBe('image/png');
  });

  it('a file UNDER the threshold does not create a session at all', async () => {
    // Guards the branch itself: if CHUNK_THRESHOLD were ever inverted, the
    // assertions above would still pass while ordinary uploads broke.
    apiFetchMock.mockResolvedValue({});
    const small = new File([new Uint8Array(16)], 'small.png', { type: 'image/png' });

    // The small path uses XMLHttpRequest, which jsdom will not complete here;
    // all this case needs is that no session was requested.
    void uploadFile(small, () => {}).catch(() => {});
    await Promise.resolve();

    expect(apiFetchMock.mock.calls.some((c) => c[0] === '/files/upload-session')).toBe(false);
  });
});

describe('P3-83: the client slices by the size the SERVER chose', () => {
  it('sends the number of chunks the server asked for, at the server chunk size', async () => {
    // 4 MB, deliberately NOT the 5 MB constant the client used to hardcode.
    // Under the old code this produced 3 chunks of 5 MB against a server
    // expecting 3 chunks of 4 MB: every index would name a different byte
    // range and the reassembled file would be corrupt with no error anywhere.
    const chunkSize = 4 * 1024 * 1024;
    stubHappyPath(chunkSize);

    await uploadFile(oversizedFile(), () => {});

    const puts = apiFetchMock.mock.calls.filter((c) => String(c[0]).includes('/chunks/'));
    expect(puts.length).toBe(Math.ceil(OVERSIZED / chunkSize));
    expect(puts.map((c) => String(c[0]))).toEqual(
      puts.map((_c, i) => `/files/upload-session/sess_abc123/chunks/${i}`),
    );

    // Every chunk but the last is exactly chunk_size; the tail is the remainder.
    const sizes = puts.map((c) => (c[1] as { body: Blob }).body.size);
    expect(sizes.slice(0, -1).every((n) => n === chunkSize)).toBe(true);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(OVERSIZED);
  });

  it('refuses rather than substituting its own chunk size', async () => {
    // A server that answers without a usable chunk_size is a server we cannot
    // slice for. Falling back to a local constant is what the previous code
    // effectively did, and it is how the two ends came to disagree silently.
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === '/files/upload-session') {
        return { session_id: 'sess_abc123', chunk_size: 0, total_chunks: 0, expires_at: '' };
      }
      return undefined;
    });

    await expect(uploadFile(oversizedFile(), () => {})).rejects.toThrow(/chunk/i);
    expect(apiFetchMock.mock.calls.some((c) => String(c[0]).includes('/chunks/'))).toBe(false);
  });
});

describe('P3-83: progress is reported against the real chunk count', () => {
  it('reaches 100 exactly once, at the last chunk', async () => {
    const chunkSize = 4 * 1024 * 1024;
    stubHappyPath(chunkSize);
    const seen: number[] = [];

    await uploadFile(oversizedFile(), (pct) => seen.push(pct));

    expect(seen.length).toBe(Math.ceil(OVERSIZED / chunkSize));
    expect(seen[seen.length - 1]).toBe(100);
    expect(seen.filter((p) => p === 100).length).toBe(1);
  });
});
