import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ACCOUNTS, authedFetch, cuFetch, getRoute, registerRoute } from "../shared/accounts";
import { generateFolderUrl, generateListUrl, generateSpaceUrl } from "../shared/utils";

export function registerListToolsRead(server: McpServer) {
  server.tool(
    "getListInfo",
    [
      "Gets comprehensive information about a list including description and available statuses.",
      "ALWAYS use the list URL (https://app.clickup.com/v/l/LIST_ID) when referencing lists.",
      "Use this before creating tasks to understand the list context and available statuses for new tasks.",
      "IMPORTANT: The list description often contains valuable project context, requirements, or guidelines - read and consider this information when creating or updating tasks in this list.",
      "Share the clickable list URL when suggesting list-related actions."
    ].join("\n"),
    {
      list_id: z.string().min(1).describe("The list ID to get information for")
    },
    {
      readOnlyHint: true
    },
    async ({ list_id }) => {
      try {
        // Get list details including statuses (try to get markdown content)
        const listResponse = await cuFetch(
          `https://api.clickup.com/api/v2/list/${list_id}?include_markdown_description=true`,
          undefined,
          `list:${list_id}`
        );

        if (!listResponse.ok) {
          throw new Error(`Error fetching list details: ${listResponse.status} ${listResponse.statusText}`);
        }

        const listData = await listResponse.json();
        // The list route is now known, so the space it belongs to is known for free.
        const account = getRoute(`list:${list_id}`)!;
        if (listData.space?.id) {
          registerRoute(`space:${listData.space.id}`, account);
        }

        // Fetch space tags in parallel (don't let this fail the main request)
        let spaceTags: any[] = [];
        if (listData.space?.id) {
          try {
            const spaceTagsResponse = await authedFetch(
              account,
              `https://api.clickup.com/api/v2/space/${listData.space.id}/tag`
            );
            if (spaceTagsResponse.ok) {
              const spaceTagsData = await spaceTagsResponse.json();
              spaceTags = spaceTagsData.tags || [];
            }
          } catch (error) {
            console.error(`Error fetching space tags for space ${listData.space.id}:`, error);
          }
        }

        const responseLines = [
          `List Information:`,
          `list_id: ${list_id}`,
          ...(ACCOUNTS.length > 1 ? [`workspace: ${account.name} (team_id: ${account.teamId})`] : []),
          `list_url: ${generateListUrl(list_id, account.teamId)}`,
          `name: ${listData.name}`,
          `folder: ${listData.folder?.name || 'No folder'}`,
          `space: ${listData.space?.name || 'Unknown'} (${listData.space?.id || 'N/A'})`,
          `space_url: ${generateSpaceUrl(listData.space?.id || '', account.teamId)}`,
          `archived: ${listData.archived || false}`,
          `task_count: ${listData.task_count || 0}`,
        ];

        // Add description if available (check both content and markdown fields)
        const description = listData.markdown_description || listData.markdown_content || listData.content;
        if (description) {
          responseLines.push(`description: ${description}`);
        }

        // Add available statuses
        if (listData.statuses && Array.isArray(listData.statuses)) {
          const statuses = listData.statuses.map((status: any) => ({
            name: status.status,
            color: status.color || 'none',
            type: status.type || 'custom'
          }));

          responseLines.push(`Available statuses (${statuses.length} total):`);

          statuses.forEach((status: any) => {
            responseLines.push(`  - ${status.name} (${status.type})`);
          });

          responseLines.push(`Valid status names for createTask/updateTask: ${statuses.map((s: any) => s.name).join(', ')}`);
        } else {
          responseLines.push('No statuses found for this list.');
        }

        // Add space tags information
        if (spaceTags.length > 0) {
          const tagNames = spaceTags.map((tag: any) => tag.name).filter(Boolean).sort();
          if (tagNames.length > 0) {
            responseLines.push(`Available tags in space (shared across all lists): ${tagNames.join(', ')}`);
          }
        } else if (listData.space?.id) {
          responseLines.push('No tags found in this space.');
        }

        return {
          content: [
            {
              type: "text" as const,
              text: responseLines.join('\n')
            }
          ],
        };

      } catch (error) {
        console.error('Error getting list info:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error getting list info: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );
}

export function registerListToolsWrite(server: McpServer) {
  server.tool(
    "updateListInfo",
    [
      "Appends documentation or context to a list's description.",
      "ALWAYS reference the list URL (https://app.clickup.com/v/l/LIST_ID) when updating or discussing lists.",
      "SAFETY FEATURE: Description updates are APPEND-ONLY to prevent data loss - existing content is preserved.",
      "Use this to add project context, requirements, or guidelines that LLMs should consider when working with tasks in this list.",
      "Include links to related tasks, spaces, or external resources in the appended content.",
      "Content is appended in markdown format with timestamp for tracking changes."
    ].join("\n"),
    {
      list_id: z.string().min(1).describe("The list ID to update"),
      append_description: z.string().min(1).describe("Markdown content to APPEND to existing list description (preserves existing content for safety)")
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async ({ list_id, append_description }) => {
      try {
        // Get current list info including description (try to get markdown content)
        const listResponse = await cuFetch(
          `https://api.clickup.com/api/v2/list/${list_id}?include_markdown_description=true`,
          undefined,
          `list:${list_id}`
        );

        if (!listResponse.ok) {
          throw new Error(`Error fetching list: ${listResponse.status} ${listResponse.statusText}`);
        }

        const listData = await listResponse.json();
        // The route is now known (either just resolved, or already cached), so the
        // write below reuses it directly instead of probing again.
        const account = getRoute(`list:${list_id}`)!;

        // Handle append-only description update with markdown support
        const currentDescription = listData.markdown_description || listData.markdown_content || listData.content || "";
        const timestamp = new Date().toISOString().split('T')[0]; // YYYY-MM-DD format
        const separator = currentDescription.trim() ? "\n\n---\n" : "";
        const finalDescription = currentDescription + separator + `**Edit (${timestamp}):** ${append_description}`;

        // Update the list description using markdown_content
        const updateResponse = await cuFetch(
          `https://api.clickup.com/api/v2/list/${list_id}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ markdown_content: finalDescription })
          },
          `list:${list_id}`
        );

        if (!updateResponse.ok) {
          const errorData = await updateResponse.json().catch(() => ({}));
          throw new Error(`Error updating list: ${updateResponse.status} ${updateResponse.statusText} - ${JSON.stringify(errorData)}`);
        }

        return {
          content: [
            {
              type: "text",
              text: [
                `Successfully appended content to list "${listData.name}". The new content has been added with timestamp (${timestamp}) while preserving existing description.`,
                ...(ACCOUNTS.length > 1 ? [`workspace: ${account.name} (team_id: ${account.teamId})`] : []),
              ].join('\n'),
            },
          ],
        };

      } catch (error) {
        console.error('Error updating list info:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error updating list info: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "createFolder",
    [
      "Creates a new folder in a space.",
      "Use this to prepare workspace structure (e.g. a folder per sprint or per project phase) before adding lists to it.",
      "Share the clickable folder URL after creation.",
    ].join("\n"),
    {
      space_id: z.string().min(1).describe("The space ID to create the folder in"),
      name: z.string().min(1).describe("Name of the new folder"),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async ({ space_id, name }) => {
      try {
        const routeKey = `space:${space_id}`;
        const response = await cuFetch(
          `https://api.clickup.com/api/v2/space/${space_id}/folder`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name }),
          },
          routeKey
        );

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(`Error creating folder: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
        }

        const folderData = await response.json();
        const account = getRoute(routeKey)!;
        registerRoute(`folder:${folderData.id}`, account);

        return {
          content: [
            {
              type: "text",
              text: [
                `Successfully created folder "${folderData.name}" (folder_id: ${folderData.id}) in space (space_id: ${space_id}).`,
                `folder_url: ${generateFolderUrl(folderData.id, account.teamId)}`,
                ...(ACCOUNTS.length > 1 ? [`workspace: ${account.name} (team_id: ${account.teamId})`] : []),
              ].join('\n'),
            },
          ],
        };

      } catch (error) {
        console.error('Error creating folder:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error creating folder: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "createList",
    [
      "Creates a new list, either inside a folder or folderless directly in a space.",
      "Provide EXACTLY ONE of folder_id or space_id - the list is created inside the folder, or directly in the space if space_id is given instead.",
      "Use this to prepare a new sprint, milestone, or work queue before adding tasks to it.",
      "Share the clickable list URL after creation.",
    ].join("\n"),
    {
      name: z.string().min(1).describe("Name of the new list"),
      folder_id: z.string().optional().describe("Folder ID to create the list in. Provide EXACTLY ONE of folder_id or space_id."),
      space_id: z.string().optional().describe("Space ID to create a folderless list in. Provide EXACTLY ONE of folder_id or space_id."),
      content: z.string().optional().describe("Markdown description for the new list"),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async ({ name, folder_id, space_id, content }) => {
      try {
        if (folder_id && space_id) {
          return {
            content: [
              {
                type: "text",
                text: `Error creating list: provide only ONE of folder_id or space_id, not both.`,
              },
            ],
          };
        }
        if (!folder_id && !space_id) {
          return {
            content: [
              {
                type: "text",
                text: `Error creating list: provide EXACTLY ONE of folder_id or space_id (neither was given).`,
              },
            ],
          };
        }

        const routeKey = folder_id ? `folder:${folder_id}` : `space:${space_id}`;
        const url = folder_id
          ? `https://api.clickup.com/api/v2/folder/${folder_id}/list`
          : `https://api.clickup.com/api/v2/space/${space_id}/list`;

        const body: Record<string, any> = { name };
        if (content) {
          body.content = content;
        }

        const response = await cuFetch(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
          routeKey
        );

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(`Error creating list: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
        }

        const listData = await response.json();
        const account = getRoute(routeKey)!;
        registerRoute(`list:${listData.id}`, account);

        return {
          content: [
            {
              type: "text",
              text: [
                `Successfully created list "${listData.name}" (list_id: ${listData.id})${folder_id ? ` in folder (folder_id: ${folder_id})` : ` in space (space_id: ${space_id})`}.`,
                `list_url: ${generateListUrl(listData.id, account.teamId)}`,
                ...(ACCOUNTS.length > 1 ? [`workspace: ${account.name} (team_id: ${account.teamId})`] : []),
              ].join('\n'),
            },
          ],
        };

      } catch (error) {
        console.error('Error creating list:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error creating list: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "deleteList",
    [
      "PERMANENTLY deletes a list AND EVERY TASK INSIDE IT. This cannot be undone.",
      "This is a destructive, irreversible action - confirm the list name/id and warn the user that all of its tasks will be lost before calling this tool.",
      "Requires confirm: true as an explicit safety guard; the call is rejected without it.",
      "SAFETY GUARD: the list must be genuinely EMPTY before this will delete it - zero tasks of any kind, including CLOSED and ARCHIVED tasks (not just the open task_count shown elsewhere). If any tasks remain, this tool refuses and reports how many were found instead of deleting - move or delete the tasks first (or delete the list from the ClickUp UI if that data loss is intended). There is no force option.",
    ].join("\n"),
    {
      list_id: z.string().min(1).describe("The list ID to permanently delete"),
      confirm: z.literal(true).describe("Must be exactly true to confirm permanent deletion of the list and all tasks inside it"),
    },
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    async ({ list_id }) => {
      try {
        const routeKey = `list:${list_id}`;
        const listResponse = await cuFetch(
          `https://api.clickup.com/api/v2/list/${list_id}`,
          undefined,
          routeKey
        );

        if (!listResponse.ok) {
          throw new Error(`Error fetching list before delete: ${listResponse.status} ${listResponse.statusText}`);
        }

        const listData = await listResponse.json();
        const taskCount = listData.task_count;

        // Cheap pre-filter only: task_count mirrors the ClickUp UI badge, which excludes
        // closed tasks. A "finished sprint" list can show task_count: 0 while still full
        // of closed tasks that this delete would destroy, so a 0 here does NOT prove the
        // list is empty - it only lets an obviously non-empty list fail fast without the
        // extra request below.
        if (taskCount > 0) {
          return {
            content: [
              {
                type: "text",
                text: `Refusing to delete list "${listData.name}" (list_id: ${list_id}): it still has ${taskCount} open task(s) (this count excludes closed tasks, which may add more). Empty the list first (move or delete its tasks), or delete it from the ClickUp UI if permanently losing its tasks is intended. No force option is available here.`,
              },
            ],
          };
        }

        // Authoritative check: list every task including closed ones and subtasks. This
        // is what actually decides whether the list is safe to delete.
        const openClosedResponse = await cuFetch(
          `https://api.clickup.com/api/v2/list/${list_id}/task?include_closed=true&subtasks=true&page=0`,
          undefined,
          routeKey
        );
        if (!openClosedResponse.ok) {
          throw new Error(`Error checking list tasks before delete: ${openClosedResponse.status} ${openClosedResponse.statusText}`);
        }
        const openClosedData = await openClosedResponse.json();
        const openClosedTasks: any[] = openClosedData.tasks || [];

        // Archived tasks are excluded by include_closed and never appear in the listing
        // above, so they need their own probe - a task can be archived without its
        // containing list being archived, and would otherwise slip past this guard.
        const archivedResponse = await cuFetch(
          `https://api.clickup.com/api/v2/list/${list_id}/task?archived=true&subtasks=true&page=0`,
          undefined,
          routeKey
        );
        if (!archivedResponse.ok) {
          throw new Error(`Error checking archived list tasks before delete: ${archivedResponse.status} ${archivedResponse.statusText}`);
        }
        const archivedData = await archivedResponse.json();
        const archivedTasks: any[] = archivedData.tasks || [];

        const totalTasks = openClosedTasks.length + archivedTasks.length;

        // Guard rail: this deletes every task in the list too, which is strictly worse
        // than a single task delete, so refuse unless the list is already provably empty
        // (zero tasks of any kind: open, closed, or archived).
        if (totalTasks > 0) {
          return {
            content: [
              {
                type: "text",
                text: `Refusing to delete list "${listData.name}" (list_id: ${list_id}): it still contains ${openClosedTasks.length} task(s) (open and/or closed, including subtasks) and ${archivedTasks.length} archived task(s). Closed and archived tasks count too - deleting the list would permanently delete all of them. Empty the list first (move or delete its tasks), or delete it from the ClickUp UI if permanently losing its tasks is intended. No force option is available here.`,
              },
            ],
          };
        }

        const response = await cuFetch(
          `https://api.clickup.com/api/v2/list/${list_id}`,
          { method: 'DELETE' },
          routeKey
        );

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(`Error deleting list: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
        }

        return {
          content: [
            {
              type: "text",
              text: `Successfully deleted list "${listData.name}" (list_id: ${list_id}). It was empty (task_count: 0). This cannot be undone.`,
            },
          ],
        };

      } catch (error) {
        console.error('Error deleting list:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error deleting list: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }
  );
}
