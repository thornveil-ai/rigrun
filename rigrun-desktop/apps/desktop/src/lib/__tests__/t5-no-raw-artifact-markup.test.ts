// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { stripArtifactMarkers } from '../artifact-markers';

describe('T5: well-formed rejected/unaccepted <artifact> wrapper tags never render as raw markup', () => {
  const NONCE = 'abcdef1234567890abcdef1234567890';

  it('strips raw <artifact v="1" id="art_notes_txt" ...> open and close tags while preserving the answer body', () => {
    const raw = [
      `<artifact v="1" id="art_notes_txt" nonce="${NONCE}" type="document" title="Notes Summary">`,
      'The codeword is **Falcon** and the venue is **Pier 7**.',
      '</artifact id="art_notes_txt">',
    ].join('\n');

    const res = stripArtifactMarkers(raw, { streaming: false, acceptedIds: [] });

    expect(res.text).toContain('Falcon');
    expect(res.text).toContain('Pier 7');
    expect(res.text).not.toContain('<artifact');
    expect(res.text).not.toContain('&lt;artifact');
    expect(res.text).not.toContain('art_notes_txt');
    expect(res.text).not.toContain('[REDACTED]');
    expect(res.text).not.toContain(NONCE);
  });

  it('strips an unclosed well-formed <artifact v="1" id="art_notes_txt" ...> open tag on a settled message without losing body text', () => {
    const raw = [
      `<artifact v="1" id="art_notes_txt" nonce="${NONCE}" type="document" title="Notes">`,
      'Codeword: Falcon',
      'Venue: Pier 7',
    ].join('\n');

    const res = stripArtifactMarkers(raw, { streaming: false, acceptedIds: [] });

    expect(res.text).toContain('Codeword: Falcon');
    expect(res.text).toContain('Venue: Pier 7');
    expect(res.text).not.toContain('<artifact');
    expect(res.text).not.toContain('&lt;artifact');
    expect(res.text).not.toContain('[REDACTED]');
  });
});
