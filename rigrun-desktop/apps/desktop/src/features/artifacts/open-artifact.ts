// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { useConversationStore } from '@/stores/conversationStore';
import { useArtifactStore } from '@/stores/artifactStore';
import { useContentPanelStore } from '@/stores/contentPanelStore';

export async function openArtifactInChat(
  conversationId: string,
  artifactId: string,
): Promise<void> {
  await useConversationStore.getState().setActiveConversation(conversationId);
  await useArtifactStore.getState().loadArtifacts(conversationId);

  if (useConversationStore.getState().activeConversationId !== conversationId) {
    return;
  }
  if (!useArtifactStore.getState().artifacts.has(artifactId)) {
    return;
  }

  useArtifactStore.getState().setActiveArtifact(artifactId);
  useContentPanelStore.getState().open('artifact', { artifactId });
}
