// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Central store barrel -- re-exports all Zustand stores and the
 * `resetAllStores()` function.
 *
 * STORES-F-V2-01 (CVSS 9.2): The reset registry lives in
 * `@/lib/store-registry` to avoid circular imports (auth hooks need
 * `resetAllStores`, and this file re-exports stores).
 *
 * Each store self-registers via `registerStoreReset()` at module scope,
 * so importing from this barrel automatically registers all stores.
 *
 * Usage:
 *   import { useConversationStore, resetAllStores } from '@/stores';
 */

// Re-export the registry API
export { registerStoreReset, registerStoreRef, resetAllStores } from '@/lib/store-registry';

// Re-export all stores (importing them triggers self-registration)
export { useConversationStore } from './conversationStore';
export { useBranchStore } from './branchStore';
export { useSidebarStore } from './sidebarStore';
export { useMemorySearchStore } from './memorySearchStore';

// Feature-level stores: imported to trigger self-registration with the
// reset registry. These may also be imported directly by feature components.
export { useAttachmentStore } from '@/features/chat/stores/attachmentStore';
export { useBulkSelectionStore } from '@/features/sidebar/bulkSelectionStore';
export { useFolderStore } from '@/features/sidebar/folderStore';
export { useTemplateStore } from '@/features/sidebar/templateStore';
export { useFeedbackStore } from './feedbackStore';
export { useContentPanelStore } from './contentPanelStore';
export { useResearchStore } from './researchStore';
export { useModelStore } from './modelStore';
export { useSkillsStore } from './skillsStore';
export { useConnectorsStore } from './connectorsStore';
export { useToolsStore } from './toolsStore';
export { useMemoryProfileStore } from './memoryProfileStore';
export { useArtifactStore } from './artifactStore';
export { useProjectStore } from './projectStore';
export { useCustomStylesStore } from '@/features/chat/stores/customStylesStore';
export { useCodeModeStore } from './codeModeStore';
export { useEliteStore } from './eliteStore';
// P3-1882: toastStore was the one store this barrel did not export, so
// nothing on the app's registration path imported it and its toasts --
// which quote server error text -- survived resetAllStores().
export { useToastStore } from './toastStore';
