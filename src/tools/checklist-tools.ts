import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { cuFetch, registerRoute } from "../shared/accounts";
import { resolveTaskAccount } from "./task-tools";

/**
 * One createChecklist call fires one POST per item on top of the checklist POST
 * itself - capped well under the 100 req/min budget so a single call can never eat
 * it, even combined with whatever else is running in the same minute.
 */
const MAX_CHECKLIST_ITEMS = 50;

export function registerChecklistTools(server: McpServer) {
  server.tool(
    "createChecklist",
    [
      "Creates a checklist on a task, optionally pre-populated with items.",
      "Use this to break a task down into a trackable list of sub-steps - ClickUp shows live resolved/unresolved progress on the task for each checklist.",
      `Items are capped at ${MAX_CHECKLIST_ITEMS} per call to stay within ClickUp's rate limit - call again (or use updateChecklistItem) to add more later.`,
      "Each item is created with its own API call after the checklist itself. If some item(s) fail, the checklist and every item that DID succeed are kept - failures are reported in `warnings` instead of aborting the whole call.",
      "Use updateChecklistItem afterwards to rename, check off, reassign, or delete individual items or the checklist itself.",
    ].join("\n"),
    {
      task_id: z.string().min(6).max(9).describe(
        `The 6-9 character ID of the task to add the checklist to without a prefix like "#", "CU-" or "https://app.clickup.com/t/"`
      ),
      name: z.string().min(1).describe("Name of the checklist"),
      items: z
        .array(z.string().min(1))
        .max(MAX_CHECKLIST_ITEMS)
        .optional()
        .describe(`Optional list of item names to create in the checklist right away (max ${MAX_CHECKLIST_ITEMS})`),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async ({ task_id, name, items }) => {
      try {
        // Resolving via the task also registers task:/space:/list: routes, so this
        // never has to probe accounts even when the checklist route is brand new.
        const account = await resolveTaskAccount(task_id);
        const taskRouteKey = `task:${task_id}`;

        const response = await cuFetch(
          `https://api.clickup.com/api/v2/task/${task_id}/checklist`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
          },
          taskRouteKey
        );

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(
            `Error creating checklist: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`
          );
        }

        const data = await response.json();
        const checklist = data.checklist;
        if (!checklist?.id) {
          throw new Error(`ClickUp did not return a checklist id: ${JSON.stringify(data)}`);
        }

        // Later edits (updateChecklistItem) only ever get checklist_id, never
        // task_id - register the route now so they never have to probe.
        const checklistRouteKey = `checklist:${checklist.id}`;
        registerRoute(checklistRouteKey, account);

        const createdItemIds: string[] = [];
        const warnings: string[] = [];
        const knownItemIds = new Set<string>((checklist.items || []).map((it: any) => String(it.id)));

        for (const itemName of items ?? []) {
          try {
            const itemResponse = await cuFetch(
              `https://api.clickup.com/api/v2/checklist/${checklist.id}/checklist_item`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: itemName }),
              },
              checklistRouteKey
            );

            if (!itemResponse.ok) {
              const errorData = await itemResponse.json().catch(() => ({}));
              console.error(`Failed to create checklist item "${itemName}": ${itemResponse.status}`);
              warnings.push(`"${itemName}": ${itemResponse.status} ${itemResponse.statusText} - ${JSON.stringify(errorData)}`);
              continue;
            }

            // The endpoint returns the whole checklist (with all items), not just
            // the new one - the item just added is whichever id we did not already
            // know about.
            const itemData = await itemResponse.json();
            const returnedItems: any[] = itemData.checklist?.items || [];
            const newItem = returnedItems.find((it: any) => !knownItemIds.has(String(it.id)));
            if (newItem) {
              knownItemIds.add(String(newItem.id));
              createdItemIds.push(String(newItem.id));
            } else {
              warnings.push(`"${itemName}": created but its item_id could not be determined from the response`);
            }
          } catch (error) {
            console.error(`Error creating checklist item "${itemName}":`, error);
            warnings.push(`"${itemName}": ${error instanceof Error ? error.message : "Unknown error"}`);
          }
        }

        const lines = [
          `Checklist created successfully!`,
          `checklist_id: ${checklist.id}`,
          `task_id: ${task_id}`,
          `name: ${checklist.name || name}`,
          ...(createdItemIds.length > 0 ? [`created_item_ids: ${createdItemIds.join(", ")}`] : []),
        ];
        if (warnings.length > 0) {
          lines.push(`warnings: ${warnings.join("; ")}`);
        }

        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
        };
      } catch (error) {
        console.error("Error creating checklist:", error);
        return {
          content: [
            {
              type: "text",
              text: `Error creating checklist: ${error instanceof Error ? error.message : "Unknown error"}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "updateChecklistItem",
    [
      "Edits or deletes a checklist or one of its items.",
      "Provide `item_id` to act on a single item (rename, check/uncheck via `resolved`, reassign via `assignee`, or delete it).",
      "Omit `item_id` to act on the checklist itself instead (rename it, or delete the whole checklist and all of its items).",
      "DELETION IS PERMANENT: set `delete: true` to delete - there is no undo, and deleting a checklist removes every item in it. `delete` must be explicitly set; it is never implied by other parameters.",
      "Get `checklist_id` and `item_id` from createChecklist's response or from the `checklist_id:`/`item_id:` lines in getTaskById's output.",
    ].join("\n"),
    {
      checklist_id: z.string().min(1).describe("The checklist ID, as returned by createChecklist or shown in getTaskById"),
      item_id: z
        .string()
        .optional()
        .describe("The checklist item ID to edit/delete. Omit to act on the checklist itself instead of one of its items."),
      name: z.string().min(1).optional().describe("New name for the item (with item_id) or the checklist (without item_id)"),
      resolved: z.boolean().optional().describe("Check (true) or uncheck (false) the item. Only valid together with item_id."),
      assignee: z.string().optional().describe("User ID to assign the item to. Only valid together with item_id."),
      delete: z.boolean().optional().describe(
        "Set to exactly true to PERMANENTLY delete the item (with item_id) or the whole checklist including all its items (without item_id). There is no undo."
      ),
    },
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    async ({ checklist_id, item_id, name, resolved, assignee, delete: shouldDelete }) => {
      try {
        const routeKey = `checklist:${checklist_id}`;

        if (item_id === undefined) {
          // Checklist-level edit/delete.
          if (resolved !== undefined || assignee !== undefined) {
            return {
              content: [
                {
                  type: "text",
                  text: "Error updating checklist: `resolved` and `assignee` only apply to a checklist item - pass `item_id` to target one, or drop these fields to rename/delete the checklist itself.",
                },
              ],
            };
          }

          if (shouldDelete === true) {
            const response = await cuFetch(
              `https://api.clickup.com/api/v2/checklist/${checklist_id}`,
              { method: "DELETE" },
              routeKey
            );
            if (!response.ok) {
              const errorData = await response.json().catch(() => ({}));
              throw new Error(
                `Error deleting checklist: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`
              );
            }
            return {
              content: [
                {
                  type: "text",
                  text: `Checklist (checklist_id: ${checklist_id}) and all of its items were permanently deleted.`,
                },
              ],
            };
          }

          if (name === undefined) {
            return {
              content: [
                {
                  type: "text",
                  text: "No updates provided. Pass `name` to rename the checklist, or `delete: true` to delete it.",
                },
              ],
            };
          }

          const response = await cuFetch(
            `https://api.clickup.com/api/v2/checklist/${checklist_id}`,
            {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ name }),
            },
            routeKey
          );
          if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(
              `Error updating checklist: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`
            );
          }

          return {
            content: [
              {
                type: "text",
                text: [`Checklist updated successfully!`, `checklist_id: ${checklist_id}`, `name: ${name}`].join("\n"),
              },
            ],
          };
        }

        // Item-level edit/delete.
        if (shouldDelete === true) {
          const response = await cuFetch(
            `https://api.clickup.com/api/v2/checklist/${checklist_id}/checklist_item/${item_id}`,
            { method: "DELETE" },
            routeKey
          );
          if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(
              `Error deleting checklist item: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`
            );
          }
          return {
            content: [
              {
                type: "text",
                text: `Checklist item (item_id: ${item_id}) on checklist (checklist_id: ${checklist_id}) was permanently deleted.`,
              },
            ],
          };
        }

        if (name === undefined && resolved === undefined && assignee === undefined) {
          return {
            content: [
              {
                type: "text",
                text: "No updates provided. Pass `name`, `resolved`, and/or `assignee` to edit the item, or `delete: true` to delete it.",
              },
            ],
          };
        }

        const itemBody: Record<string, any> = {};
        if (name !== undefined) itemBody.name = name;
        if (resolved !== undefined) itemBody.resolved = resolved;
        if (assignee !== undefined) itemBody.assignee = assignee;

        const response = await cuFetch(
          `https://api.clickup.com/api/v2/checklist/${checklist_id}/checklist_item/${item_id}`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(itemBody),
          },
          routeKey
        );
        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(
            `Error updating checklist item: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`
          );
        }

        const lines = [
          `Checklist item updated successfully!`,
          `checklist_id: ${checklist_id}`,
          `item_id: ${item_id}`,
        ];
        if (name !== undefined) lines.push(`name: ${name}`);
        if (resolved !== undefined) lines.push(`resolved: ${resolved}`);
        if (assignee !== undefined) lines.push(`assignee: ${assignee}`);

        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
        };
      } catch (error) {
        console.error("Error updating checklist item:", error);
        return {
          content: [
            {
              type: "text",
              text: `Error updating checklist item: ${error instanceof Error ? error.message : "Unknown error"}`,
            },
          ],
        };
      }
    }
  );
}
