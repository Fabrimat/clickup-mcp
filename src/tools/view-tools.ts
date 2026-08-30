import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ClickUpAccount, cuFetch, getRoute, registerRoute } from "../shared/accounts";
import { generateTaskMetadata } from "./task-tools";

const MAX_VIEW_TASKS = 50;

/**
 * One-line summary of what a view actually shows (its filters/grouping/sorting), so
 * an agent picking between views can tell them apart without fetching each one.
 */
function summarizeView(view: any): string {
  const parts: string[] = [];

  const grouping = view.grouping;
  if (grouping?.field) {
    parts.push(`grouped by ${grouping.field}`);
  }

  const sortFields = view.sorting?.fields;
  if (Array.isArray(sortFields) && sortFields.length > 0) {
    parts.push(`sorted by ${sortFields.map((f: any) => f.field).filter(Boolean).join(', ')}`);
  }

  const filterFields = view.filters?.fields;
  if (Array.isArray(filterFields) && filterFields.length > 0) {
    parts.push(`filtered by ${filterFields.map((f: any) => f.field).filter(Boolean).join(', ')}`);
  }
  if (view.filters?.search) {
    parts.push(`search: "${view.filters.search}"`);
  }
  if (view.filters?.show_closed === false) {
    parts.push('closed tasks hidden');
  }

  return parts.length > 0 ? parts.join('; ') : 'no filters/grouping (default view)';
}

/**
 * Formats one /view listing response (`{ views, required_views }`) into text lines,
 * registering every view's route so a follow-up getViewTasks call needs no probing.
 */
function formatViewListing(data: any, account: ClickUpAccount): string[] {
  const customViews: any[] = Array.isArray(data.views) ? data.views : [];
  const requiredViews: any[] = data.required_views && typeof data.required_views === 'object'
    ? Object.values(data.required_views).filter(Boolean)
    : [];

  const allViews = [...requiredViews, ...customViews];
  allViews.forEach((view: any) => {
    if (view?.id) {
      registerRoute(`view:${view.id}`, account);
    }
  });

  if (allViews.length === 0) {
    return ['No views found.'];
  }

  return allViews.map((view: any) =>
    `${view.name} (view_id: ${view.id}) — ${view.type}: ${summarizeView(view)}`
  );
}

export function registerViewTools(server: McpServer) {
  server.tool(
    "getViews",
    [
      "Lists the saved views (List/Board/Calendar/Gantt/...) defined on a list, folder, space, or the whole workspace.",
      "A view is how a human actually looks at their work (filters, grouping, sorting) - use this to see the work the way its owner sees it.",
      "Provide EXACTLY ONE of list_id, folder_id, space_id, team_id.",
      "Use getViewTasks with a view_id from the result to fetch the tasks that view actually shows."
    ].join("\n"),
    {
      list_id: z.string().optional().describe("List views defined on this list. Provide exactly one of list_id/folder_id/space_id/team_id."),
      folder_id: z.string().optional().describe("List views defined on this folder. Provide exactly one of list_id/folder_id/space_id/team_id."),
      space_id: z.string().optional().describe("List views defined on this space. Provide exactly one of list_id/folder_id/space_id/team_id."),
      team_id: z.string().optional().describe("List workspace-level views for this team_id. Provide exactly one of list_id/folder_id/space_id/team_id."),
    },
    {
      readOnlyHint: true
    },
    async ({ list_id, folder_id, space_id, team_id }) => {
      try {
        const provided = [
          ["list_id", list_id],
          ["folder_id", folder_id],
          ["space_id", space_id],
          ["team_id", team_id],
        ].filter(([, value]) => value) as [string, string][];

        if (provided.length !== 1) {
          return {
            content: [
              {
                type: "text" as const,
                text: provided.length === 0
                  ? "getViews requires exactly one of list_id, folder_id, space_id, team_id - none were provided."
                  : `getViews requires exactly one of list_id, folder_id, space_id, team_id - got ${provided.length}: ${provided.map(([key]) => key).join(', ')}.`,
              },
            ],
          };
        }

        const [routeKey, parentUrl] = list_id
          ? [`list:${list_id}`, `https://api.clickup.com/api/v2/list/${list_id}/view`]
          : folder_id
            ? [`folder:${folder_id}`, `https://api.clickup.com/api/v2/folder/${folder_id}/view`]
            : space_id
              ? [`space:${space_id}`, `https://api.clickup.com/api/v2/space/${space_id}/view`]
              : [`team:${team_id}`, `https://api.clickup.com/api/v2/team/${team_id}/view`];

        const response = await cuFetch(parentUrl, undefined, routeKey);

        if (!response.ok) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error fetching views: ${response.status} ${response.statusText}`,
              },
            ],
          };
        }

        const data = await response.json();
        const account = getRoute(routeKey)!;
        const lines = formatViewListing(data, account);

        return {
          content: [
            {
              type: "text" as const,
              text: lines.join('\n'),
            },
          ],
        };
      } catch (error) {
        console.error('Error getting views:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error getting views: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "getViewTasks",
    [
      "Fetches the tasks a saved view (from getViews) actually shows, one page at a time (up to 50 tasks per page).",
      "Renders each task the same way searchTasks does.",
      "Check last_page in the response - if false, call again with the next page number to see the rest."
    ].join("\n"),
    {
      view_id: z.string().min(1).describe("The view ID, from getViews."),
      page: z.number().int().min(0).optional().describe("Zero-indexed page number to fetch. Defaults to 0."),
    },
    {
      readOnlyHint: true
    },
    async ({ view_id, page }) => {
      try {
        const pageNumber = page ?? 0;

        const response = await cuFetch(
          `https://api.clickup.com/api/v2/view/${view_id}/task?page=${pageNumber}`,
          undefined,
          `view:${view_id}`
        );

        if (!response.ok) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error fetching view tasks: ${response.status} ${response.statusText}`,
              },
            ],
          };
        }

        const data = await response.json();
        const tasks: any[] = (Array.isArray(data.tasks) ? data.tasks : []).slice(0, MAX_VIEW_TASKS);
        const lastPage: boolean = data.last_page !== false;

        const summaryLine = {
          type: "text" as const,
          text: [
            `view_id: ${view_id}`,
            `page: ${pageNumber}`,
            `tasks_returned: ${tasks.length}`,
            `last_page: ${lastPage}`,
            lastPage
              ? 'This is the last page.'
              : `More tasks available - call getViewTasks again with view_id: ${view_id}, page: ${pageNumber + 1}.`,
          ].join('\n'),
        };

        if (tasks.length === 0) {
          return { content: [summaryLine] };
        }

        const taskBlocks = await Promise.all(tasks.map((task: any) => generateTaskMetadata(task)));

        return {
          content: [summaryLine, ...taskBlocks],
        };
      } catch (error) {
        console.error('Error getting view tasks:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error getting view tasks: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );
}
