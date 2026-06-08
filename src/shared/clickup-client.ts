import Fuse from "fuse.js";
import { z } from "zod";

const GLOBAL_REFRESH_INTERVAL = 60000; // 60s — the ClickUp rate-limit window

export interface WorkspaceClientOptions {
  name: string;
  token: string;
  teamId: string;
  description?: string;
}

/**
 * One ClickUp API client per configured workspace. Encapsulates credentials,
 * team-scoped URL builders, and the per-workspace promise caches that used to
 * live at module scope in utils.ts. The token is never logged or serialized.
 */
export class ClickUpClient {
  readonly name: string;
  readonly teamId: string;
  readonly description?: string;
  private readonly apiKey: string;

  private userPromise: Promise<any> | null = null;
  private teamMembersPromise: Promise<string[]> | null = null;
  private spaceSearchIndexPromise: Promise<Fuse<any> | null> | null = null;
  private readonly spaceCache = new Map<string, Promise<any>>();
  private readonly spaceContentCache = new Map<
    string,
    Promise<{ lists: any[]; folders: any[]; documents: any[] }>
  >();
  private readonly taskIndices = new Map<string, Promise<Fuse<any>>>();

  constructor(opts: WorkspaceClientOptions) {
    this.name = opts.name;
    this.apiKey = opts.token;
    this.teamId = opts.teamId;
    this.description = opts.description;
  }

  /** Authorization header for fetch. Token is never exposed elsewhere. */
  get authHeader(): { Authorization: string } {
    return { Authorization: this.apiKey };
  }

  /** Redact the token from any accidental logging / JSON.stringify. */
  toJSON() {
    return { name: this.name, teamId: this.teamId, description: this.description };
  }

  listUrl(listId: string): string {
    return `https://app.clickup.com/${this.teamId}/v/li/${listId}`;
  }
  spaceUrl(spaceId: string): string {
    return `https://app.clickup.com/${this.teamId}/v/s/${spaceId}`;
  }
  folderUrl(folderId: string): string {
    return `https://app.clickup.com/${this.teamId}/v/f/${folderId}`;
  }
  documentUrl(docId: string, pageId?: string): string {
    return pageId
      ? `https://app.clickup.com/${this.teamId}/v/dc/${docId}/${pageId}`
      : `https://app.clickup.com/${this.teamId}/v/dc/${docId}`;
  }

  getCurrentUser(): Promise<any> {
    if (this.userPromise) return this.userPromise;
    const fetchPromise = (async () => {
      const res = await fetch("https://api.clickup.com/api/v2/user", {
        headers: this.authHeader,
      });
      if (!res.ok) {
        throw new Error(`Error fetching user info: ${res.status} ${res.statusText}`);
      }
      return await res.json();
    })();
    this.userPromise = fetchPromise;
    setTimeout(() => {
      this.userPromise = null;
      console.error(`Auto-cleaned user data cache [${this.name}]`);
    }, GLOBAL_REFRESH_INTERVAL);
    return fetchPromise;
  }

  getSpaceDetails(spaceId: string): Promise<any> {
    if (!spaceId) return Promise.reject(new Error("Invalid space ID"));
    const cached = this.spaceCache.get(spaceId);
    if (cached) return cached;
    const fetchPromise = fetch(`https://api.clickup.com/api/v2/space/${spaceId}`, {
      headers: this.authHeader,
    })
      .then((res) => {
        if (!res.ok) throw new Error(`Error fetching space ${spaceId}: ${res.status}`);
        return res.json();
      })
      .catch((error) => {
        console.error(`Network error fetching space ${spaceId}:`, error);
        throw new Error(`Error fetching space ${spaceId}: ${error}`);
      });
    this.spaceCache.set(spaceId, fetchPromise);
    return fetchPromise;
  }

  async getTaskSearchIndex(
    space_ids?: string[],
    list_ids?: string[],
    assignees?: string[]
  ): Promise<Fuse<any> | null> {
    const key = JSON.stringify({
      space_ids: space_ids?.sort(),
      list_ids: list_ids?.sort(),
      assignees: assignees?.sort(),
    });
    const cached = this.taskIndices.get(key);
    if (cached) return cached;
    const fetchPromise = (async (): Promise<Fuse<any>> => {
      console.error(`Refreshing task index [${this.name}] for filters: ${key}`);
      const tasks = await this.fetchTasks(space_ids, list_ids, assignees);
      const index = createFuseIndex(tasks);
      console.error(`Task index [${this.name}] created with ${tasks.length} tasks`);
      return index;
    })();
    this.taskIndices.set(key, fetchPromise);
    setTimeout(() => {
      this.taskIndices.delete(key);
      console.error(`Auto-cleaned index [${this.name}] for filters: ${key}`);
    }, GLOBAL_REFRESH_INTERVAL);
    return fetchPromise;
  }

  private async fetchTasks(
    space_ids?: string[],
    list_ids?: string[],
    assignees?: string[]
  ): Promise<any[]> {
    const queryParams = ["order_by=updated", "subtasks=true"];
    if (space_ids?.length) space_ids.forEach((id) => queryParams.push(`space_ids[]=${id}`));
    if (list_ids?.length) list_ids.forEach((id) => queryParams.push(`list_ids[]=${id}`));
    if (assignees?.length) assignees.forEach((id) => queryParams.push(`assignees[]=${id}`));
    const queryString = queryParams.join("&");
    const maxPages =
      space_ids?.length || list_ids?.length || assignees?.length ? 10 : 30;
    const taskListsPromises = [...Array(maxPages)].map(async (_, i) => {
      const url = `https://api.clickup.com/api/v2/team/${this.teamId}/task?${queryString}&page=${i}`;
      try {
        const res = await fetch(url, { headers: this.authHeader });
        return await res.json();
      } catch (e) {
        console.error(`Error fetching page ${i}:`, e);
        return { tasks: [] };
      }
    });
    const taskLists = await Promise.all(taskListsPromises);
    return taskLists.flatMap((taskList) => taskList.tasks || []);
  }

  getSpaceSearchIndex(): Promise<Fuse<any> | null> {
    if (this.spaceSearchIndexPromise) return this.spaceSearchIndexPromise;
    const fetchPromise = (async (): Promise<Fuse<any> | null> => {
      try {
        const url = `https://api.clickup.com/api/v2/team/${this.teamId}/space`;
        const response = await fetch(url, { headers: this.authHeader });
        if (!response.ok) {
          throw new Error(`Error fetching spaces: ${response.status} ${response.statusText}`);
        }
        const data = await response.json();
        const spacesData = data.spaces || [];
        return new Fuse(spacesData as any[], {
          keys: [
            { name: "name", weight: 0.7 },
            { name: "id", weight: 0.6 },
          ],
          includeScore: true,
          threshold: 0.4,
          minMatchCharLength: 1,
        });
      } catch (error) {
        console.error("Error creating space search index:", error);
        return null;
      }
    })();
    this.spaceSearchIndexPromise = fetchPromise;
    setTimeout(() => {
      this.spaceSearchIndexPromise = null;
      console.error(`Auto-cleaned space search index [${this.name}]`);
    }, GLOBAL_REFRESH_INTERVAL);
    return fetchPromise;
  }

  getSpaceContent(
    spaceId: string
  ): Promise<{ lists: any[]; folders: any[]; documents: any[] }> {
    const cacheKey = `space-content-${spaceId}`;
    const cached = this.spaceContentCache.get(cacheKey);
    if (cached) return cached;
    const fetchPromise = (async () => {
      try {
        const [folders, lists, documents] = await Promise.all([
          fetch(`https://api.clickup.com/api/v2/space/${spaceId}/folder`, {
            headers: this.authHeader,
          })
            .then((response) => response.json())
            .then((json) => json.folders || [])
            .catch((e) => {
              console.error(e);
              return [];
            }),
          fetch(`https://api.clickup.com/api/v2/space/${spaceId}/list`, {
            headers: this.authHeader,
          })
            .then((response) => response.json())
            .then((json) => json.lists || [])
            .catch((e) => {
              console.error(e);
              return [];
            }),
          fetch(
            `https://api.clickup.com/api/v3/workspaces/${this.teamId}/docs?parent_id=${spaceId}`,
            { headers: this.authHeader }
          )
            .then((response) => response.json())
            .then((json) => json.docs || [])
            .catch((e) => {
              console.error(e);
              return [];
            }),
        ]);

        const folderListPromises = folders.map(async (folder: any) => {
          try {
            const folderListResponse = await fetch(
              `https://api.clickup.com/api/v2/folder/${folder.id}/list`,
              { headers: this.authHeader }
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
    this.spaceContentCache.set(cacheKey, fetchPromise);
    setTimeout(() => {
      this.spaceContentCache.delete(cacheKey);
      console.error(`Auto-cleaned space content cache [${this.name}] for ${spaceId}`);
    }, GLOBAL_REFRESH_INTERVAL);
    return fetchPromise;
  }

  getAllTeamMembers(): Promise<string[]> {
    if (this.teamMembersPromise) return this.teamMembersPromise;
    const fetchPromise = (async (): Promise<string[]> => {
      try {
        const response = await fetch("https://api.clickup.com/api/v2/team", {
          headers: this.authHeader,
        });
        if (!response.ok) {
          console.error(`Error fetching teams: ${response.status} ${response.statusText}`);
          return [];
        }
        const data = await response.json();
        if (!data.teams || !Array.isArray(data.teams)) return [];
        const currentTeam = data.teams.find((team: any) => team.id === this.teamId);
        if (!currentTeam || !currentTeam.members || !Array.isArray(currentTeam.members)) {
          console.error(`Team ${this.teamId} not found or has no members`);
          return [];
        }
        return currentTeam.members.map((member: any) => member.user?.id).filter(Boolean);
      } catch (error) {
        console.error("Error fetching team members:", error);
        return [];
      }
    })();
    this.teamMembersPromise = fetchPromise;
    setTimeout(() => {
      this.teamMembersPromise = null;
      console.error(`Auto-cleaned team members cache [${this.name}]`);
    }, GLOBAL_REFRESH_INTERVAL);
    return fetchPromise;
  }
}

function createFuseIndex(tasks: any[]): Fuse<any> {
  return new Fuse(tasks, {
    keys: [
      { name: "name", weight: 0.7 },
      { name: "id", weight: 0.6 },
      { name: "text_content", weight: 0.5 },
      { name: "tags.name", weight: 0.4 },
      { name: "assignees.username", weight: 0.4 },
      { name: "list.name", weight: 0.3 },
      { name: "folder.name", weight: 0.2 },
      { name: "space.name", weight: 0.1 },
    ],
    findAllMatches: true,
    includeScore: true,
    minMatchCharLength: 2,
    threshold: 0.4,
  });
}

/** Holds one ClickUpClient per workspace and resolves them by name. */
export class WorkspaceRegistry {
  private readonly clients = new Map<string, ClickUpClient>();
  readonly defaultName: string;

  constructor(clients: ClickUpClient[], defaultName: string) {
    for (const c of clients) this.clients.set(c.name, c);
    if (!this.clients.has(defaultName)) {
      throw new Error(
        `Default workspace "${defaultName}" is not among configured workspaces: ${[
          ...this.clients.keys(),
        ].join(", ")}`
      );
    }
    this.defaultName = defaultName;
  }

  get size(): number {
    return this.clients.size;
  }

  names(): string[] {
    return [...this.clients.keys()];
  }

  getDefault(): ClickUpClient {
    return this.clients.get(this.defaultName)!;
  }

  getClient(name?: string): ClickUpClient {
    if (!name) return this.getDefault();
    const client = this.clients.get(name);
    if (!client) {
      throw new Error(
        `Unknown workspace "${name}". Configured workspaces: ${this.names().join(", ")}`
      );
    }
    return client;
  }

  list(): { name: string; teamId: string; description?: string }[] {
    return [...this.clients.values()].map((c) => ({
      name: c.name,
      teamId: c.teamId,
      description: c.description,
    }));
  }
}

/**
 * Returns the `workspace` schema fragment to spread into a tool's shape.
 * Empty when only one workspace is configured (param is omitted entirely).
 * Typed as ZodRawShape so the spread preserves typing of the tool's other fields.
 */
export function workspaceParam(registry: WorkspaceRegistry): z.ZodRawShape {
  if (registry.size <= 1) return {};
  const names = registry.names() as [string, ...string[]];
  const optionList = registry
    .list()
    .map((w) => (w.description ? `${w.name} (${w.description})` : w.name))
    .join(", ");
  return {
    workspace: z
      .enum(names)
      .optional()
      .describe(
        `Which ClickUp workspace to target. Options: ${optionList}. Defaults to "${registry.defaultName}".`
      ),
  };
}
