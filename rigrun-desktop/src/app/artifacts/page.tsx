// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

// /artifacts -- the standalone route.
//
// PARITY 6.8 moved the gallery itself into the shell's main pane, where it
// keeps the sidebar. This route stays because it is real: bookmarks, deep
// links and the packaged app:// handler all resolve /artifacts, and the
// static export emits it. It hosts the same component with NAVIGATING
// callbacks, which is the only difference between the two.

import { useRouter } from 'next/navigation';
import { ArtifactsGallery } from '@/features/artifacts/artifacts-gallery';
import { conversationPath, returnToConversationFromSearch } from '@/lib/url-utils';

export default function ArtifactsPage() {
  const router = useRouter();

  return (
    <ArtifactsGallery
      onLeave={() => {
        // FINISH.md P3-1028: `returnTo` is the id whoever opened the gallery
        // handed over. Absent -- a bookmark, a reload that dropped the query
        // -- home is the destination, exactly as before.
        const returnTo =
          typeof window === 'undefined'
            ? null
            : returnToConversationFromSearch(window.location.search);
        if (returnTo) window.location.assign(conversationPath(returnTo));
        else router.push('/');
      }}
      onOpenConversation={(convId) => {
        // /c/{id} is a virtual route with no Next page behind it (static-export
        // constraint), so a client-side push would 404. The dev rewrite and the
        // packaged app:// handler both serve the SPA shell for a hard load, and
        // the root page's URL sync then opens the conversation.
        window.location.assign(conversationPath(convId));
      }}
    />
  );
}
