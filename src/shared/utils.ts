import {ACCOUNTS, authedFetch, ClickUpAccount, cuFetch, getRoute, registerRoute} from "./accounts";
import Fuse from 'fuse.js';

const GLOBAL_REFRESH_INTERVAL = 60000; // 60 seconds - that is the rate limit time frame

/**
 * Checks if a string looks like a valid ClickUp task ID
 * Valid task IDs are 6-9 characters long and contain only alphanumeric characters
 */
export function isTaskId(str: string): boolean {
  // Task IDs are 6-9 characters long and contain only alphanumeric characters
  return /^[a-z0-9]{6,9}$/i.test(str);
}

// Cache for current user info per account to avoid repeated API calls and race conditions
const cachedUserPromises = new Map<string, Promise<any>>();

/**
 * Get current authenticated user information from ClickUp API for one account
 * Caches the promise to prevent race conditions on concurrent calls
 */
export async function getCurrentUser(account: ClickUpAccount) {
  // Return cached promise if available
  const cachedUser = cachedUserPromises.get(account.teamId);
  if (cachedUser) {
    return cachedUser;
  }

  // Create the fetch promise
  const fetchPromise = (async () => {
    const userResponse = await authedFetch(account, "https://api.clickup.com/api/v2/user");

    if (!userResponse.ok) {
      // Name the account: with several tokens configured, a bare status tells nobody
      // which one is broken.
      throw new Error(`Error fetching user info for workspace ${account.name} (team_id: ${account.teamId}): ${userResponse.status} ${userResponse.statusText}`);
    }

    return await userResponse.json();
  })();

  // Cache the promise
  cachedUserPromises.set(account.teamId, fetchPromise);

  // Auto-cleanup after 60 seconds
  setTimeout(() => {
    cachedUserPromises.delete(account.teamId);
    console.error(`Auto-cleaned user data cache for ${account.teamId}`);
  }, GLOBAL_REFRESH_INTERVAL);

  return fetchPromise;
}

// Re-export image processing functions for backward compatibility
export { downloadImages } from "./image-processing";

const spaceCache = new Map<string, Promise<any>>(); // Global cache for space details promises

/**
 * Function to get space details, using a cache to avoid redundant fetches
 */
export function getSpaceDetails(spaceId: string): Promise<any> {
  if (!spaceId) {
    return Promise.reject(new Error('Invalid space ID'));
  }

  const cachedSpace = spaceCache.get(spaceId);
  if (cachedSpace) {
    return cachedSpace;
  }

  const fetchPromise = cuFetch(
    `https://api.clickup.com/api/v2/space/${spaceId}`,
    undefined,
    `space:${spaceId}`)
    .then(res => {
      if (!res.ok) {
        throw new Error(`Error fetching space ${spaceId}: ${res.status}`);
      }
      return res.json();
    })
    .catch(error => {
      console.error(`Network error fetching space ${spaceId}:`, error);
      throw new Error(`Error fetching space ${spaceId}: ${error}`);
    });

  spaceCache.set(spaceId, fetchPromise);
  // Same TTL as every other cache here. Before, entries lived forever: stale space data,
  // and one failed fetch (429, network blip) was cached for the life of the process,
  // so resolveParentAccount could never learn that space's route again.
  const eviction = setTimeout(() => {
    if (spaceCache.get(spaceId) === fetchPromise) {
      spaceCache.delete(spaceId);
    }
  }, GLOBAL_REFRESH_INTERVAL);
  eviction.unref?.();
  fetchPromise.catch(() => {
    if (spaceCache.get(spaceId) === fetchPromise) {
      spaceCache.delete(spaceId);
    }
  });
  return fetchPromise;
}

// Task search index management - cache promises to prevent race conditions
const taskIndices: Map<string, Promise<Fuse<any>>> = new Map();

/**
 * Get or create a task search index with specified filters
 * Caches promises to prevent race conditions on concurrent calls
 */
export async function getTaskSearchIndex(
  space_ids?: string[],
  list_ids?: string[],
  assignees?: string[],
  assignedToMe?: boolean
): Promise<Fuse<any> | null> {
  // Create cache key from sorted filter arrays
  const key = JSON.stringify({
    space_ids: space_ids?.sort(),
    list_ids: list_ids?.sort(),
    assignees: assignees?.sort(),
    assignedToMe: assignedToMe ?? false
  });

  // Check for existing valid index promise
  const cachedPromise = taskIndices.get(key);
  if (cachedPromise) {
    return cachedPromise;
  }

  // Create the fetch promise
  const fetchPromise = (async (): Promise<Fuse<any>> => {
    console.error(`Refreshing task index for filters: ${key}`);
    const tasks = await fetchTasks(space_ids, list_ids, assignees, assignedToMe);
    const index = createFuseIndex(tasks);
    console.error(`Task index created with ${tasks.length} tasks`);
    return index;
  })();

  // Store promise with auto-cleanup
  taskIndices.set(key, fetchPromise);
  setTimeout(() => {
    taskIndices.delete(key);
    console.error(`Auto-cleaned index for filters: ${key}`);
  }, GLOBAL_REFRESH_INTERVAL);

  return fetchPromise;
}

/**
 * Which accounts can possibly answer a space-filtered task query.
 *
 * Once the space routes are known we can skip accounts that own none of the requested
 * spaces, which matters because every account costs another page fan-out against the
 * shared 100 requests/minute budget.
 */
function accountsForSpaces(space_ids?: string[]): ClickUpAccount[] {
  if (ACCOUNTS.length === 1 || !space_ids?.length) {
    return ACCOUNTS;
  }
  const owners = new Set(
    space_ids.map(id => getRoute(`space:${id}`)?.teamId).filter(Boolean) as string[]
  );
  if (owners.size === 0) {
    return ACCOUNTS;
  }
  return ACCOUNTS.filter(account => owners.has(account.teamId));
}

/**
 * Fetch tasks using team endpoint with dynamic filters, across all accounts
 */
async function fetchTasks(
  space_ids?: string[],
  list_ids?: string[],
  assignees?: string[],
  assignedToMe?: boolean
): Promise<any[]> {
  // ponytail: pages fan out per account (30 unfiltered), so N accounts cost N x pages
  // of the 100/min budget - add a shared request budget if that ever bites.
  const perAccount = await Promise.all(accountsForSpaces(space_ids).map(async (account) => {
    // User ids are per-workspace, so "me" has to be resolved against each account.
    const accountAssignees = assignedToMe
      ? [String((await getCurrentUser(account)).user.id)]
      : assignees;

    const queryParams = ['order_by=updated', 'subtasks=true'];

    // Add filter parameters
    if (space_ids?.length) {
      space_ids.forEach(id => queryParams.push(`space_ids[]=${id}`));
    }
    if (list_ids?.length) {
      list_ids.forEach(id => queryParams.push(`list_ids[]=${id}`));
    }
    if (accountAssignees?.length) {
      accountAssignees.forEach(id => queryParams.push(`assignees[]=${id}`));
    }

    const queryString = queryParams.join('&');

    // Fetch pages in small parallel batches instead of one 30-wide burst, and stop
    // requesting further batches once a batch contains a non-ok or empty page: ClickUp
    // pages are returned in a stable order (order_by=updated), so that signals there is
    // nothing more to gain downstream. This keeps most of the original parallelism
    // (a batch is still one round trip) while capping how many pages a single 429/5xx
    // can cost, and - unlike a fully sequential walk - a mid-batch failure only risks
    // the other pages in that same batch, not the rest of the account's pages.
    const maxPages = space_ids?.length || list_ids?.length || accountAssignees?.length ? 10 : 30; // Fewer pages for filtered searches
    const BATCH_SIZE = 5;
    const tasks: any[] = [];
    for (let batchStart = 0; batchStart < maxPages; batchStart += BATCH_SIZE) {
      const batchEnd = Math.min(batchStart + BATCH_SIZE, maxPages);
      const batchResults = await Promise.all(
        Array.from({length: batchEnd - batchStart}, (_, offset) => {
          const i = batchStart + offset;
          return (async (): Promise<{ok: boolean; tasks: any[]}> => {
            const url = `https://api.clickup.com/api/v2/team/${account.teamId}/task?${queryString}&page=${i}`;
            try {
              const res = await authedFetch(account, url);
              if (!res.ok) {
                // Previously silently became {tasks: []} here, so a 429/5xx quietly
                // dropped tasks from the search index with no trace. Surface it instead.
                console.error(
                  `Error fetching task page ${i} for workspace ${account.name} (team_id: ${account.teamId}): ${res.status} ${res.statusText}`
                );
                return {ok: false, tasks: []};
              }
              const json = await res.json();
              return {ok: true, tasks: json.tasks || []};
            } catch (e) {
              console.error(`Error fetching page ${i} for workspace ${account.name} (team_id: ${account.teamId}):`, e);
              return {ok: false, tasks: []};
            }
          })();
        })
      );

      let stop = false;
      for (const result of batchResults) {
        tasks.push(...result.tasks);
        if (!result.ok || result.tasks.length === 0) {
          stop = true;
        }
      }
      if (stop) {
        break;
      }
    }

    tasks.forEach(task => {
      task._workspace = {teamId: account.teamId, name: account.name};
      registerRoute(`task:${task.id}`, account);
      if (task.space?.id) {
        registerRoute(`space:${task.space.id}`, account);
      }
      if (task.list?.id) {
        registerRoute(`list:${task.list.id}`, account);
      }
    });

    return tasks;
  }));

  return perAccount.flat();
}

/**
 * Create a Fuse index from tasks array
 */
function createFuseIndex(tasks: any[]): Fuse<any> {
  return new Fuse(tasks, {
    keys: [
      {name: 'name', weight: 0.7},
      {name: 'id', weight: 0.6},
      {name: 'text_content', weight: 0.5},
      {name: 'tags.name', weight: 0.4},
      {name: 'assignees.username', weight: 0.4},
      {name: 'list.name', weight: 0.3},
      {name: 'folder.name', weight: 0.2},
      {name: 'space.name', weight: 0.1}
    ],
    findAllMatches: true,
    includeScore: true,
    minMatchCharLength: 2,
    threshold: 0.4,
  });
}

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
export function generateListUrl(listId: string, teamId: string): string {
  return `https://app.clickup.com/${teamId}/v/li/${listId}`;
}

/**
 * Generate a ClickUp space URL from a space ID
 */
export function generateSpaceUrl(spaceId: string, teamId: string): string {
  return `https://app.clickup.com/${teamId}/v/s/${spaceId}`;
}

/**
 * Generate a ClickUp folder URL from a folder ID
 */
export function generateFolderUrl(folderId: string, teamId: string): string {
  return `https://app.clickup.com/${teamId}/v/f/${folderId}`;
}

/**
 * Generate a ClickUp document URL from a document ID and optional page ID
 */
export function generateDocumentUrl(docId: string, teamId: string, pageId?: string): string {
  if (pageId) {
    return `https://app.clickup.com/${teamId}/v/dc/${docId}/${pageId}`;
  }
  return `https://app.clickup.com/${teamId}/v/dc/${docId}`;
}

/**
 * Format space content as tree structure
 * Shared function used by both searchSpaces tool and space resources
 */
export function formatSpaceTree(space: any, lists: any[], folders: any[], documents: any[], teamId: string): string {
  const spaceLines: string[] = [];
  const totalLists = lists.length + folders.reduce((sum, f) => sum + (f.lists?.length || 0), 0);

  // Space header
  spaceLines.push(
    `🏢 SPACE: ${space.name} (space_id: ${space.id}${space.private ? ', private' : ''}${space.archived ? ', archived' : ''}) ${generateSpaceUrl(space.id, teamId)}`,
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
      const listLine = `${treeChar} 📝 ${list.name} (list_id: ${list.id}${extraInfo ? `, ${extraInfo}` : ''}) ${generateListUrl(list.id, teamId)}`;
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
      
      const folderLine = `${folderTreeChar} 📂 ${folder.name} (folder_id: ${folder.id}${folderExtraInfo ? `, ${folderExtraInfo}` : ''}) ${generateFolderUrl(folder.id, teamId)}`;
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
          const listLine = `${folderContinuation}${listTreeChar} 📝 ${list.name} (list_id: ${list.id}${listExtraInfo ? `, ${listExtraInfo}` : ''}) ${generateListUrl(list.id, teamId)}`;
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
      const docLine = `${docTreeChar} 📄 ${document.name} (doc_id: ${document.id}) ${generateDocumentUrl(document.id, teamId)}`;
      spaceLines.push(docLine);
    });
  }

  return spaceLines.join('\n');
}

// Space search index cache - cache promise to prevent race conditions
let spaceSearchIndexPromise: Promise<Fuse<any> | null> | null = null;

/**
 * Get or refresh the space search index
 * Caches promise to prevent race conditions on concurrent calls
 */
export async function getSpaceSearchIndex(): Promise<Fuse<any> | null> {
  // Return cached promise if available
  if (spaceSearchIndexPromise) {
    return spaceSearchIndexPromise;
  }

  // Create the fetch promise
  const fetchPromise = (async (): Promise<Fuse<any> | null> => {
    // One request per account, in parallel. Every space also teaches the router which
    // account owns it, which is what lets later per-space calls skip the probing.
    const perAccount = await Promise.all(ACCOUNTS.map(async (account) => {
      try {
        const url = `https://api.clickup.com/api/v2/team/${account.teamId}/space`;
        const response = await authedFetch(account, url);

        if (!response.ok) {
          throw new Error(`Error fetching spaces: ${response.status} ${response.statusText}`);
        }

        const data = await response.json();
        const spacesData: any[] = data.spaces || [];

        spacesData.forEach(space => {
          space._workspace = { teamId: account.teamId, name: account.name };
          registerRoute(`space:${space.id}`, account);
        });

        return spacesData;
      } catch (error) {
        console.error(`Error fetching spaces for workspace ${account.name} (team_id: ${account.teamId}):`, error);
        return null;
      }
    }));

    // Only give up entirely if no account answered - a single broken token should not
    // hide the workspaces that did respond.
    if (perAccount.every(spaces => spaces === null)) {
      console.error('Error creating space search index: no workspace returned spaces');
      return null;
    }

    // Create Fuse search index
    return new Fuse(perAccount.flatMap(spaces => spaces ?? []), {
      keys: [
        { name: 'name', weight: 0.7 },
        { name: 'id', weight: 0.6 }
      ],
      includeScore: true,
      threshold: 0.4,
      minMatchCharLength: 1,
    });
  })();

  // Cache the promise
  spaceSearchIndexPromise = fetchPromise;

  // Auto-cleanup after 60 seconds
  setTimeout(() => {
    spaceSearchIndexPromise = null;
    console.error('Auto-cleaned space search index');
  }, GLOBAL_REFRESH_INTERVAL);

  return fetchPromise;
}


const listCache = new Map<string, Promise<any>>(); // Cache for space lists/folders

/**
 * Find the account that owns a space.
 *
 * With a single account this is free. With several, the space index registers every
 * space in one request per account, which is cheaper than probing per endpoint - and
 * getting this wrong is not a loud error: the v3 docs endpoint answers with zero docs
 * for a space that belongs to another workspace.
 */
async function resolveSpaceAccount(spaceId: string): Promise<ClickUpAccount> {
  const cached = getRoute(`space:${spaceId}`);
  if (cached) {
    return cached;
  }

  await getSpaceSearchIndex();
  const fromIndex = getRoute(`space:${spaceId}`);
  if (fromIndex) {
    return fromIndex;
  }

  // Not in any space list (e.g. archived or not visible there) - probing the space
  // endpoint registers the route as a side effect.
  await getSpaceDetails(spaceId);
  const fromDetails = getRoute(`space:${spaceId}`);
  if (fromDetails) {
    return fromDetails;
  }

  throw new Error(`Could not determine the workspace of space ${spaceId}`);
}

/**
 * Get lists, folders, and documents for a specific space with caching
 */
export async function getSpaceContent(spaceId: string): Promise<{ lists: any[], folders: any[], documents: any[] }> {
  const cacheKey = `space-content-${spaceId}`;
  
  // Check cache first
  const cachedContent = listCache.get(cacheKey);
  if (cachedContent) {
    return cachedContent;
  }

  // Fetch content with parallel requests
  const fetchPromise = (async () => {
    try {
      const account = await resolveSpaceAccount(spaceId);

      const [folders, lists, documents] = await Promise.all([
        authedFetch(account, `https://api.clickup.com/api/v2/space/${spaceId}/folder`)
          .then(response => response.json())
          .then(json => json.folders || [])
          .catch(e => {
            console.error(e);
            return []
          }),
        authedFetch(account, `https://api.clickup.com/api/v2/space/${spaceId}/list`)
          .then(response => response.json())
          .then(json => json.lists || [])
          .catch(e => {
            console.error(e);
            return []
          }),
        authedFetch(account, `https://api.clickup.com/api/v3/workspaces/${account.teamId}/docs?parent_id=${spaceId}`)
          .then(response => response.json())
          .then(json => json.docs || [])
          .catch(e => {
            console.error(e);
            return []
          })
      ]);

      // For each folder, also fetch its lists
      const folderListPromises = folders.map(async (folder: any) => {
        try {
          const folderListResponse = await authedFetch(
            account,
            `https://api.clickup.com/api/v2/folder/${folder.id}/list`
          );
          if (folderListResponse.ok) {
            const folderListData = await folderListResponse.json();
            folder.lists = folderListData.lists || [];
          }
          return folder;
        } catch (error) {
          console.error(`Error fetching lists for folder ${folder.id}:`, error);
          folder.lists = [];
          return folder;
        }
      });

      const foldersWithLists = await Promise.all(folderListPromises);

      return { lists, folders: foldersWithLists, documents };
    } catch (error) {
      console.error(`Error fetching space content for ${spaceId}:`, error);
      return { lists: [], folders: [], documents: [] };
    }
  })();

  // Cache the promise
  listCache.set(cacheKey, fetchPromise);
  
  // Auto-cleanup after 60 seconds
  setTimeout(() => {
    listCache.delete(cacheKey);
    console.error(`Auto-cleaned space content cache for ${spaceId}`);
  }, GLOBAL_REFRESH_INTERVAL);

  return fetchPromise;
}

// Cache for team members per account to avoid repeated API calls and race conditions
const cachedTeamMembersPromises = new Map<string, Promise<string[]>>();

/**
 * Gets all team members of one account from ClickUp API with caching
 */
export async function getAllTeamMembers(account: ClickUpAccount): Promise<string[]> {
  // Return cached promise if available
  const cachedTeamMembers = cachedTeamMembersPromises.get(account.teamId);
  if (cachedTeamMembers) {
    return cachedTeamMembers;
  }

  // Create the fetch promise
  const fetchPromise = (async (): Promise<string[]> => {
    try {
      const response = await authedFetch(account, `https://api.clickup.com/api/v2/team`);

      if (!response.ok) {
        console.error(`Error fetching teams: ${response.status} ${response.statusText}`);
        return [];
      }

      const data = await response.json();
      if (!data.teams || !Array.isArray(data.teams)) {
        return [];
      }

      // Find the team that matches our configured team ID and extract all user IDs
      const currentTeam = data.teams.find((team: any) => team.id === account.teamId);
      if (!currentTeam || !currentTeam.members || !Array.isArray(currentTeam.members)) {
        console.error(`Team ${account.teamId} not found or has no members`);
        return [];
      }

      return currentTeam.members.map((member: any) => member.user?.id).filter(Boolean);
    } catch (error) {
      console.error('Error fetching team members:', error);
      return [];
    }
  })();

  // Cache the promise
  cachedTeamMembersPromises.set(account.teamId, fetchPromise);

  // Auto-cleanup after 60 seconds
  setTimeout(() => {
    cachedTeamMembersPromises.delete(account.teamId);
    console.error(`Auto-cleaned team members cache for ${account.teamId}`);
  }, GLOBAL_REFRESH_INTERVAL);

  return fetchPromise;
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
