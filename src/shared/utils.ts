import { registry } from "./config";
import Fuse from 'fuse.js';

/**
 * Checks if a string looks like a valid ClickUp task ID
 * Valid task IDs are 6-9 characters long and contain only alphanumeric characters
 */
export function isTaskId(str: string): boolean {
  // Task IDs are 6-9 characters long and contain only alphanumeric characters
  return /^[a-z0-9]{6,9}$/i.test(str);
}

export async function getCurrentUser() {
  return registry.getDefault().getCurrentUser();
}

export function getSpaceDetails(spaceId: string): Promise<any> {
  return registry.getDefault().getSpaceDetails(spaceId);
}

export async function getTaskSearchIndex(
  space_ids?: string[],
  list_ids?: string[],
  assignees?: string[]
): Promise<Fuse<any> | null> {
  return registry.getDefault().getTaskSearchIndex(space_ids, list_ids, assignees);
}

export async function getSpaceSearchIndex(): Promise<Fuse<any> | null> {
  return registry.getDefault().getSpaceSearchIndex();
}

export async function getSpaceContent(
  spaceId: string
): Promise<{ lists: any[]; folders: any[]; documents: any[] }> {
  return registry.getDefault().getSpaceContent(spaceId);
}

export async function getAllTeamMembers(): Promise<string[]> {
  return registry.getDefault().getAllTeamMembers();
}

// Re-export image processing functions for backward compatibility
export { downloadImages } from "./image-processing";

// ===== LINK UTILITIES =====

/**
 * Generate a ClickUp task URL from a task ID
 */
export function generateTaskUrl(taskId: string): string {
  return `https://app.clickup.com/t/${taskId}`;
}

/**
 * Generate a ClickUp list URL from a list ID
 */
export function generateListUrl(listId: string): string {
  return registry.getDefault().listUrl(listId);
}

/**
 * Generate a ClickUp space URL from a space ID
 */
export function generateSpaceUrl(spaceId: string): string {
  return registry.getDefault().spaceUrl(spaceId);
}

/**
 * Generate a ClickUp folder URL from a folder ID
 */
export function generateFolderUrl(folderId: string): string {
  return registry.getDefault().folderUrl(folderId);
}

/**
 * Generate a ClickUp document URL from a document ID and optional page ID
 */
export function generateDocumentUrl(docId: string, pageId?: string): string {
  return registry.getDefault().documentUrl(docId, pageId);
}

/**
 * Format space content as tree structure
 * Shared function used by both searchSpaces tool and space resources
 */
export function formatSpaceTree(space: any, lists: any[], folders: any[], documents: any[]): string {
  const spaceLines: string[] = [];
  const totalLists = lists.length + folders.reduce((sum, f) => sum + (f.lists?.length || 0), 0);

  // Space header
  spaceLines.push(
    `🏢 SPACE: ${space.name} (space_id: ${space.id}${space.private ? ', private' : ''}${space.archived ? ', archived' : ''}) ${generateSpaceUrl(space.id)}`,
    `   ${totalLists} lists, ${folders.length} folders, ${documents.length} documents`
  );

  // Create a tree structure
  const hasDirectLists = lists.length > 0;
  const hasFolders = folders.length > 0;
  const hasDocuments = documents.length > 0;

  // Direct lists (not in folders)
  if (hasDirectLists) {
    lists.forEach((list: any, listIndex) => {
      const isLastDirectList = listIndex === lists.length - 1;
      const isLastOverall = !hasFolders && !hasDocuments && isLastDirectList;
      const treeChar = isLastOverall ? '└──' : '├──';
      const extraInfo = [
        ...(list.task_count ? [`${list.task_count} tasks`] : []),
        ...(list.private ? ['private'] : []),
        ...(list.archived ? ['archived'] : [])
      ].join(', ');
      const listLine = `${treeChar} 📝 ${list.name} (list_id: ${list.id}${extraInfo ? `, ${extraInfo}` : ''}) ${generateListUrl(list.id)}`;
      spaceLines.push(listLine);
    });
  }

  // Folders and their lists
  if (hasFolders) {
    folders.forEach((folder: any, folderIndex) => {
      const isLastFolder = folderIndex === folders.length - 1;
      const isLastOverall = !hasDocuments && isLastFolder;
      const folderTreeChar = isLastOverall ? '└──' : '├──';
      const folderContinuation = isLastOverall ? '   ' : '│  ';

      const folderExtraInfo = [
        ...(folder.lists?.length ? [`${folder.lists.length} lists`] : []),
        ...(folder.private ? ['private'] : []),
        ...(folder.archived ? ['archived'] : [])
      ].join(', ');

      const folderLine = `${folderTreeChar} 📂 ${folder.name} (folder_id: ${folder.id}${folderExtraInfo ? `, ${folderExtraInfo}` : ''}) ${generateFolderUrl(folder.id)}`;
      spaceLines.push(folderLine);

      // Lists within this folder
      if (folder.lists && folder.lists.length > 0) {
        folder.lists.forEach((list: any, listIndex: number) => {
          const isLastListInFolder = listIndex === folder.lists.length - 1;
          const listTreeChar = isLastListInFolder ? '└──' : '├──';
          const listExtraInfo = [
            ...(list.task_count ? [`${list.task_count} tasks`] : []),
            ...(list.private ? ['private'] : []),
            ...(list.archived ? ['archived'] : [])
          ].join(', ');
          const listLine = `${folderContinuation}${listTreeChar} 📝 ${list.name} (list_id: ${list.id}${listExtraInfo ? `, ${listExtraInfo}` : ''}) ${generateListUrl(list.id)}`;
          spaceLines.push(listLine);
        });
      }
    });
  }

  // Documents attached to this space
  if (hasDocuments) {
    documents.forEach((document: any, docIndex) => {
      const isLastDocument = docIndex === documents.length - 1;
      const docTreeChar = isLastDocument ? '└──' : '├──';
      const docLine = `${docTreeChar} 📄 ${document.name} (doc_id: ${document.id}) ${generateDocumentUrl(document.id)}`;
      spaceLines.push(docLine);
    });
  }

  return spaceLines.join('\n');
}

/**
 * Performs multi-term search with aggressive boosting for items matching multiple terms
 * @param searchIndex Fuse search index to search within
 * @param terms Array of search terms
 * @returns Array of items sorted by relevance (multi-term matches ranked higher)
 */
export async function performMultiTermSearch<T>(
  searchIndex: Fuse<T>,
  terms: string[]
): Promise<T[]> {
  // Filter valid search terms
  const validTerms = terms.filter(term => term && term.trim().length > 0);
  if (validTerms.length === 0) {
    return [];
  }

  // Track multiple matches per item for aggressive boosting
  const itemMatches = new Map<string, {
    item: T,
    scores: number[],
    matchedTerms: string[]
  }>();

  // Collect all matches for each term
  validTerms.forEach(term => {
    const results = searchIndex.search(term);
    results.forEach(result => {
      if (result.item && typeof (result.item as any).id === 'string') {
        const itemId = (result.item as any).id;
        const currentScore = result.score ?? 1;
        const existing = itemMatches.get(itemId);

        if (!existing) {
          itemMatches.set(itemId, {
            item: result.item,
            scores: [currentScore],
            matchedTerms: [term]
          });
        } else {
          existing.scores.push(currentScore);
          existing.matchedTerms.push(term);
        }
      }
    });
  });

  // Calculate aggressively boosted scores for multi-term matches
  const uniqueResults = new Map<string, { item: T, score: number }>();
  itemMatches.forEach((match, itemId) => {
    const bestScore = Math.min(...match.scores);
    const matchCount = match.scores.length;
    const totalTerms = validTerms.length;

    // Aggressive multi-term boost: exponential improvement for multiple matches
    // 1 match: base score
    // 2+ matches: exponentially better score based on match ratio
    const matchRatio = matchCount / totalTerms;
    const boostFactor = Math.pow(0.1, matchRatio * 4); // Very aggressive boost
    const finalScore = bestScore * boostFactor;

    uniqueResults.set(itemId, {
      item: match.item,
      score: finalScore
    });
  });


  // Return sorted results (best scores first)
  return Array.from(uniqueResults.values())
    .sort((a, b) => a.score - b.score)
    .map(entry => entry.item);
}
