import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {z} from "zod";
import {CONFIG} from "../shared/config";
import {ClickUpAccount, cuFetch, getAccountForTeam, getRoute} from "../shared/accounts";
import {isTaskId, getTaskSearchIndex, performMultiTermSearch} from "../shared/utils";
import {normalizeCustomFieldValue} from "../shared/custom-fields";
import {generateTaskMetadata} from "./task-tools";

const MAX_SEARCH_RESULTS = 50;

/**
 * Client-side custom-field filter over an already-fetched task, matched forgivingly
 * (case-insensitive substring) since the filter value comes from an LLM. Keys match a
 * field name (case-insensitive) or a field UUID. Uses normalizeCustomFieldValue so
 * matching happens against the same decoded value a human would see, not the raw
 * dropdown orderindex/label UUIDs stored on the task.
 */
function taskMatchesCustomFields(task: any, customFields: Record<string, string>): boolean {
  const fields: any[] = task.custom_fields || [];
  return Object.entries(customFields).every(([key, wantedRaw]) => {
    const wanted = wantedRaw.toLowerCase();
    const field = fields.find(
      (f) => f.id === key || (typeof f.name === "string" && f.name.toLowerCase() === key.toLowerCase())
    );
    if (!field) {
      return false;
    }
    return normalizeCustomFieldValue(field).toLowerCase().includes(wanted);
  });
}

export function registerSearchTools(server: McpServer, accountUsers: { account: ClickUpAccount; user: any }[]) {
  // Dynamically construct the searchTasks description
  const searchTasksDescriptionBase = [
    "Searches tasks (sometimes called Tickets or Cards) by name, content, assignees, and ID with fuzzy matching and support for multiple search terms (OR logic).",
    "Can filter by multiple list_ids, space_ids, todo status, or tasks assigned to the current user. If no search terms provided, returns most recently updated tasks.",
    "Can also be used to find tasks for the current user by providing the assigned_to_me flag."
  ];

  if (CONFIG.primaryLanguageHint && CONFIG.primaryLanguageHint.toLowerCase() !== 'en') {
    searchTasksDescriptionBase.push(`For optimal results, as your ClickUp tasks may be primarily in '${CONFIG.primaryLanguageHint}', consider providing search terms in English and '${CONFIG.primaryLanguageHint}'.`);
  }

  searchTasksDescriptionBase.push("custom_fields filters the search results themselves (name/ID fuzzy-matched terms, or most recent tasks if no terms), not the underlying ClickUp query - so it narrows down to MAX_SEARCH_RESULTS matches rather than searching a larger set restricted to that field value.");
  searchTasksDescriptionBase.push("Always reference tasks by their URLs when discussing search results or suggesting actions.");
  searchTasksDescriptionBase.push("You'll get a rough overview of the tasks that match the search terms, sorted by relevance.");
  searchTasksDescriptionBase.push("Always use getTaskById to get more specific information if a task is relevant, and always share the task URL.");

  // Personalised for the common single-account setup; generic once several
  // workspaces are configured, since "the current user" then means a different
  // person per workspace and results are merged across all of them.
  const assignedToMeDescription = accountUsers.length > 1
    ? "Filter for tasks assigned to the current user, resolved separately in each configured workspace"
    : `Filter for tasks assigned to the current user (${accountUsers[0].user.username} (${accountUsers[0].user.id}))`;

  server.tool(
    "searchTasks",
    searchTasksDescriptionBase.join("\n"),
    {
      terms: z
        .array(z.string())
        .optional()
        .describe(
          "Array of search terms (OR logic). Can include task IDs. Optional - if not provided, returns most recent tasks."
        ),
      list_ids: z
        .array(z.string())
        .optional()
        .describe("Filter tasks to specific list IDs"),
      space_ids: z
        .array(z.string())
        .optional()
        .describe("Filter tasks to specific space IDs"),
      only_todo: z
        .boolean()
        .optional()
        .describe("Filter for open/todo tasks only (exclude done and closed tasks)"),
      status: z
        .array(z.string())
        .optional()
        .describe("Filter for tasks with specific status names (overrides only_todo if provided)"),
      assigned_to_me: z
        .boolean()
        .optional()
        .describe(assignedToMeDescription),
      team_id: z
        .string()
        .optional()
        .describe("Optional team_id to filter merged results down to a single workspace - only useful when multiple ClickUp accounts/workspaces are configured"),
      custom_fields: z
        .record(z.string())
        .optional()
        .describe(
          "Filter for tasks whose custom field values match. Keys are custom field names (case-insensitive) or field IDs, values are matched case-insensitively as a substring of the field's decoded value. Applied to the search results after fetching (see tool description), not as a separate ClickUp query."
        ),
    },
    {
      readOnlyHint: true
    },
    async ({terms, list_ids, space_ids, only_todo, status, assigned_to_me, team_id, custom_fields}) => {
      // Fail fast on a typo'd team_id instead of silently filtering everything out below.
      if (team_id) {
        getAccountForTeam(team_id);
      }

      const searchIndex = await getTaskSearchIndex(space_ids, list_ids, undefined, assigned_to_me);
      if (!searchIndex) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No tasks available or index could not be built.",
            },
          ],
        };
      }

      // Cheap post-filter down to a single workspace - the index already merged every
      // configured account, so no extra API call is needed here.
      const filterByTeam = (tasks: any[]) =>
        team_id ? tasks.filter((task: any) => task._workspace?.teamId === team_id) : tasks;

      // Early return for no search terms
      if (!terms || terms.length === 0) {
        let allTasks = filterByTeam((searchIndex as any)._docs || []);

        // Apply status filtering
        if (status && status.length > 0) {
          const statusLower = status.map(s => s.toLowerCase());
          allTasks = allTasks.filter((task: any) => statusLower.includes(task.status.status.toLowerCase()));
        } else if (only_todo) {
          allTasks = allTasks.filter((task: any) => task.status.type !== "done" && task.status.type !== "closed");
        }

        // Apply custom field filtering (client-side, on the already-fetched tasks - see
        // taskMatchesCustomFields)
        if (custom_fields && Object.keys(custom_fields).length > 0) {
          allTasks = allTasks.filter((task: any) => taskMatchesCustomFields(task, custom_fields));
        }

        // Sort by updated date (most recent first) and limit
        const resultTasks = allTasks
          .sort((a: any, b: any) => {
            const dateA = parseInt(a.date_updated || "0");
            const dateB = parseInt(b.date_updated || "0");
            return dateB - dateA;
          })
          .slice(0, MAX_SEARCH_RESULTS);

        if (resultTasks.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No tasks found.",
              },
            ],
          };
        }

        return {
          content: await Promise.all(resultTasks.map((task: any) => generateTaskMetadata(task))),
        };
      }

      // Create a results map to track unique tasks with scores
      const uniqueResults = new Map<string, { item: any, score: number }>();

      // Perform multi-term search with aggressive boosting
      const searchResults = await performMultiTermSearch(searchIndex, terms);
      searchResults.forEach(task => {
        uniqueResults.set(task.id, { item: task, score: 0.1 }); // Give search results a good score
      });

      // Task ID Fallback Logic
      const potentialTaskIds = terms.filter(isTaskId);
      const foundTaskIdsByFuse = new Set(Array.from(uniqueResults.keys()).map(id => id.toLowerCase()));

      const taskIdsToFetchDirectly = potentialTaskIds.filter(id => {
        const lowerId = id.toLowerCase();
        return !foundTaskIdsByFuse.has(lowerId);
      });

      if (taskIdsToFetchDirectly.length > 0) {
        console.error(`Attempting direct fetch for task IDs: ${taskIdsToFetchDirectly.join(', ')}`);
        const directFetchPromises = taskIdsToFetchDirectly.map(async (id) => {
          try {
            const response = await cuFetch(
              `https://api.clickup.com/api/v2/task/${id}`,
              undefined,
              `task:${id}`
            );
            if (response.ok) {
              const task = await response.json();
              if (task && typeof task.id === 'string') {
                const account = getRoute(`task:${id}`);
                if (account) {
                  task._workspace = { teamId: account.teamId, name: account.name };
                }
                const existing = uniqueResults.get(task.id);
                if (!existing || 0 < existing.score) {
                  uniqueResults.set(task.id, {item: task, score: 0});
                }
              }
              return task;
            }
            return null;
          } catch (error) {
            console.error(`Error directly fetching task ${id}:`, error);
            return null;
          }
        });
        await Promise.all(directFetchPromises);
      }

      let resultTasks = filterByTeam(Array.from(uniqueResults.values())
        .sort((a, b) => a.score - b.score)
        .map(entry => entry.item));

      // Apply status filtering
      if (status && status.length > 0) {
        const statusLower = status.map(s => s.toLowerCase());
        resultTasks = resultTasks.filter((task: any) => statusLower.includes(task.status.status.toLowerCase()));
      } else if (only_todo) {
        resultTasks = resultTasks.filter((task: any) => task.status.type !== "done" && task.status.type !== "closed");
      }

      // Apply custom field filtering (client-side, on the already-fetched tasks - see
      // taskMatchesCustomFields)
      if (custom_fields && Object.keys(custom_fields).length > 0) {
        resultTasks = resultTasks.filter((task: any) => taskMatchesCustomFields(task, custom_fields));
      }

      // Apply result limit
      resultTasks = resultTasks.slice(0, MAX_SEARCH_RESULTS);

      if (resultTasks.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No tasks found matching the search criteria.",
            },
          ],
        };
      }

      return {
        content: await Promise.all(resultTasks.map((task: any) => generateTaskMetadata(task))),
      };
    }
  );
}
