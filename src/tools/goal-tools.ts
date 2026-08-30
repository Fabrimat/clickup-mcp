import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ACCOUNTS, ClickUpAccount, authedFetch, cuFetch, getAccountForTeam, getRoute, registerRoute } from "../shared/accounts";
import { getCurrentUser } from "../shared/utils";

function errorContent(text: string) {
  return {
    content: [
      {
        type: "text" as const,
        text,
      },
    ],
  };
}

function formatOwners(owners: any[] | undefined): string {
  if (!Array.isArray(owners) || owners.length === 0) {
    return 'none';
  }
  return owners.map((o: any) => `${o.username ?? 'unknown'} (${o.id})`).join(', ');
}

function formatGoalSummaryLine(goal: any): string {
  const due = goal.due_date ? new Date(Number(goal.due_date)).toISOString() : 'none';
  const progress = goal.percent_completed !== undefined ? `${goal.percent_completed}%` : 'unknown';
  return `${goal.name} (goal_id: ${goal.id}) — due: ${due}, progress: ${progress}, owners: ${formatOwners(goal.owners)}`;
}

/**
 * Formats a `{ goals, folders }` listing response, and registers every goal's route
 * (goal ids are opaque - unlike task/list/space ids there is no cheaper way to know
 * which account owns one later without this).
 */
function formatGoalListing(data: any, account: ClickUpAccount): string[] {
  const goals: any[] = Array.isArray(data.goals) ? data.goals : [];
  const folders: any[] = Array.isArray(data.folders) ? data.folders : [];

  if (goals.length === 0 && folders.length === 0) {
    return ['No goals found.'];
  }

  const lines: string[] = [];

  goals.forEach((goal: any) => {
    registerRoute(`goal:${goal.id}`, account);
    lines.push(formatGoalSummaryLine(goal));
  });

  folders.forEach((folder: any) => {
    lines.push(`Folder: ${folder.name} (folder_id: ${folder.id})`);
    const folderGoals: any[] = Array.isArray(folder.goals) ? folder.goals : [];
    folderGoals.forEach((goal: any) => {
      registerRoute(`goal:${goal.id}`, account);
      lines.push(`  ${formatGoalSummaryLine(goal)}`);
    });
  });

  return lines;
}

/** Formats a single goal's full detail, including its key results and their progress. */
function formatGoalDetail(goal: any): string[] {
  const due = goal.due_date ? new Date(Number(goal.due_date)).toISOString() : 'none';
  const lines = [
    `goal_id: ${goal.id}`,
    `name: ${goal.name}`,
    `due_date: ${due}`,
    `progress: ${goal.percent_completed !== undefined ? `${goal.percent_completed}%` : 'unknown'}`,
    `owners: ${formatOwners(goal.owners)}`,
    `description: ${goal.description || 'none'}`,
  ];

  const keyResults: any[] = Array.isArray(goal.key_results) ? goal.key_results : [];
  if (keyResults.length === 0) {
    lines.push('No key results.');
  } else {
    lines.push(`Key results (${keyResults.length}):`);
    keyResults.forEach((kr: any) => {
      const unit = kr.unit ? ` ${kr.unit}` : '';
      lines.push(`  - ${kr.name} (key_result_id: ${kr.id}) — type: ${kr.type}, progress: ${kr.steps_current}/${kr.steps_end}${unit}, owners: ${formatOwners(kr.owners)}`);
    });
  }

  return lines;
}

export function registerGoalToolsRead(server: McpServer) {
  server.tool(
    "getGoals",
    [
      "Gets OKR-style goals and their key results from ClickUp.",
      "With goal_id, returns that goal in full detail including its key results and their current progress.",
      "Without goal_id, lists the workspace's goals (grouped by folder where applicable). With several accounts configured and no team_id, lists across all of them.",
      "Always use getGoals with a goal_id to see key result progress before reporting on a goal - the listing view only summarises overall percent_completed."
    ].join("\n"),
    {
      goal_id: z.string().optional().describe("Get this specific goal in full detail, including key results."),
      team_id: z.string().optional().describe("Restrict the listing to a single workspace. Only relevant when multiple ClickUp accounts/workspaces are configured and goal_id is not provided."),
      include_completed: z.boolean().optional().describe("Include completed goals in the listing. Defaults to false. Ignored when goal_id is provided."),
    },
    {
      readOnlyHint: true
    },
    async ({ goal_id, team_id, include_completed }) => {
      try {
        if (goal_id) {
          const response = await cuFetch(
            `https://api.clickup.com/api/v2/goal/${goal_id}`,
            undefined,
            `goal:${goal_id}`
          );

          if (!response.ok) {
            return errorContent(`Error fetching goal: ${response.status} ${response.statusText}`);
          }

          const data = await response.json();
          const goal = data.goal ?? data;
          if (!goal) {
            return errorContent(`Goal ${goal_id} not found.`);
          }

          const account = getRoute(`goal:${goal_id}`);
          if (account) {
            registerRoute(`goal:${goal_id}`, account);
          }

          return { content: [{ type: "text" as const, text: formatGoalDetail(goal).join('\n') }] };
        }

        const includeCompletedParam = include_completed ?? false;

        if (team_id) {
          const account = getAccountForTeam(team_id);
          registerRoute(`team:${team_id}`, account);

          const response = await authedFetch(
            account,
            `https://api.clickup.com/api/v2/team/${team_id}/goal?include_completed=${includeCompletedParam}`
          );

          if (!response.ok) {
            return errorContent(`Error fetching goals: ${response.status} ${response.statusText}`);
          }

          const data = await response.json();
          return { content: [{ type: "text" as const, text: formatGoalListing(data, account).join('\n') }] };
        }

        // No team_id and no goal_id: list every configured workspace's goals in parallel.
        const perAccount = await Promise.all(ACCOUNTS.map(async (account) => {
          try {
            const response = await authedFetch(
              account,
              `https://api.clickup.com/api/v2/team/${account.teamId}/goal?include_completed=${includeCompletedParam}`
            );
            if (!response.ok) {
              console.error(`Error fetching goals for ${account.name} (team_id: ${account.teamId}): ${response.status} ${response.statusText}`);
              return { account, lines: [`Error fetching goals: ${response.status} ${response.statusText}`] };
            }
            const data = await response.json();
            return { account, lines: formatGoalListing(data, account) };
          } catch (error) {
            console.error(`Error fetching goals for ${account.name} (team_id: ${account.teamId}):`, error);
            return { account, lines: [`Error fetching goals: ${error instanceof Error ? error.message : 'Unknown error'}`] };
          }
        }));

        const text = ACCOUNTS.length > 1
          ? perAccount
            .map(({ account, lines }) => [`## ${account.name} (team_id: ${account.teamId})`, ...lines].join('\n'))
            .join('\n\n')
          : perAccount[0].lines.join('\n');

        return { content: [{ type: "text" as const, text }] };
      } catch (error) {
        console.error('Error getting goals:', error);
        return errorContent(`Error getting goals: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
  );
}

const keyResultTypeSchema = z.enum(["number", "currency", "boolean", "percentage", "automatic"]);

export function registerGoalToolsWrite(server: McpServer) {
  server.tool(
    "createGoal",
    [
      "Creates a new OKR-style goal in a workspace, optionally with its key results.",
      "Owners default to the current user when not provided.",
      "Key results (if any) are each created with their own request after the goal exists; a failure on one key result is reported as a key_result_warnings line instead of aborting the whole call - the goal itself is still created.",
      "Always share the returned goal_url."
    ].join("\n"),
    {
      team_id: z.string().optional().describe("Workspace team_id to create the goal in. Defaults to the only configured account when just one is set up; required when several are configured."),
      name: z.string().min(1).describe("Goal name."),
      description: z.string().optional().describe("Optional goal description."),
      due_date: z.string().optional().describe("Optional due date as an ISO date string (e.g. '2026-12-31T00:00:00+01:00')."),
      owners: z.array(z.number()).optional().describe("Optional owner user IDs. Defaults to the current user."),
      color: z.string().optional().describe("Optional hex color for the goal, e.g. '#32a852'."),
      key_results: z.array(z.object({
        name: z.string().min(1).describe("Key result name."),
        type: keyResultTypeSchema.describe("Key result type."),
        steps_start: z.number().optional().describe("Starting value. Defaults to 0."),
        steps_end: z.number().optional().describe("Target value. Defaults to 100."),
        unit: z.string().optional().describe("Unit label, e.g. 'tasks' or 'USD'."),
        owners: z.array(z.number()).optional().describe("Optional key result owner user IDs. Defaults to the goal's owners."),
        task_ids: z.array(z.string()).optional().describe("Optional task IDs this key result tracks (type: automatic)."),
        list_ids: z.array(z.string()).optional().describe("Optional list IDs this key result tracks (type: automatic)."),
      })).optional().describe("Optional key results to create on the goal."),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async ({ team_id, name, description, due_date, owners, color, key_results }) => {
      try {
        let account: ClickUpAccount;
        if (team_id) {
          account = getAccountForTeam(team_id);
        } else if (ACCOUNTS.length === 1) {
          account = ACCOUNTS[0];
        } else {
          return errorContent(`team_id is required when multiple accounts are configured. Configured team_ids: ${ACCOUNTS.map(a => a.teamId).join(', ')}`);
        }

        let resolvedOwners = owners;
        if (!resolvedOwners || resolvedOwners.length === 0) {
          const userData = await getCurrentUser(account);
          resolvedOwners = [userData.user.id];
        }

        const body: Record<string, unknown> = {
          name,
          description: description || '',
          multiple_owners: resolvedOwners.length > 1,
          owners: resolvedOwners,
        };
        if (due_date) {
          body.due_date = new Date(due_date).getTime();
        }
        if (color) {
          body.color = color;
        }

        const response = await authedFetch(
          account,
          `https://api.clickup.com/api/v2/team/${account.teamId}/goal`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }
        );

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          return errorContent(`Error creating goal: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
        }

        const data = await response.json();
        const goal = data.goal ?? data;
        registerRoute(`goal:${goal.id}`, account);

        const createdKeyResults: string[] = [];
        const keyResultWarnings: string[] = [];

        if (key_results && key_results.length > 0) {
          for (const kr of key_results) {
            try {
              const krResponse = await authedFetch(
                account,
                `https://api.clickup.com/api/v2/goal/${goal.id}/key_result`,
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    name: kr.name,
                    owners: kr.owners ?? resolvedOwners,
                    type: kr.type,
                    steps_start: kr.steps_start ?? 0,
                    steps_end: kr.steps_end ?? 100,
                    unit: kr.unit ?? '',
                    task_ids: kr.task_ids ?? [],
                    list_ids: kr.list_ids ?? [],
                  }),
                }
              );

              if (!krResponse.ok) {
                const krErrorData = await krResponse.json().catch(() => ({}));
                console.error(`Failed to create key result "${kr.name}": ${krResponse.status}`);
                keyResultWarnings.push(`"${kr.name}": ${krResponse.status} ${krResponse.statusText} - ${JSON.stringify(krErrorData)}`);
              } else {
                const krData = await krResponse.json().catch(() => ({}));
                const krId = krData.key_result?.id ?? krData.id ?? 'unknown';
                createdKeyResults.push(`"${kr.name}" (key_result_id: ${krId})`);
              }
            } catch (error) {
              console.error(`Error creating key result "${kr.name}":`, error);
              keyResultWarnings.push(`"${kr.name}": ${error instanceof Error ? error.message : 'Unknown error'}`);
            }
          }
        }

        const lines = [
          `Goal created successfully.`,
          `goal_id: ${goal.id}`,
          `name: ${goal.name ?? name}`,
          `goal_url: https://app.clickup.com/${account.teamId}/goals/${goal.id}`,
          ...(createdKeyResults.length > 0 ? [`key_results_created: ${createdKeyResults.join(', ')}`] : []),
          ...(keyResultWarnings.length > 0 ? [`key_result_warnings: ${keyResultWarnings.join('; ')}`] : []),
        ];

        return { content: [{ type: "text" as const, text: lines.join('\n') }] };
      } catch (error) {
        console.error('Error creating goal:', error);
        return errorContent(`Error creating goal: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
  );

  server.tool(
    "updateGoal",
    [
      "Edits a goal (rename it, change its description/due date/color, add or remove owners) and/or moves a key result's progress.",
      "Provide goal_id with any of name/description/due_date/add_owners/rem_owners/color to edit the goal itself.",
      "Provide key_result_id with steps_current and/or note to update a key result's progress.",
      "Both can be supplied together in one call to edit the goal and move a key result at the same time. At least one of goal_id/key_result_id is required."
    ].join("\n"),
    {
      goal_id: z.string().optional().describe("Goal ID to edit. Combine with name/description/due_date/add_owners/rem_owners/color."),
      key_result_id: z.string().optional().describe("Key result ID to update. Combine with steps_current/note."),
      name: z.string().optional().describe("New goal name (requires goal_id)."),
      description: z.string().optional().describe("New goal description (requires goal_id)."),
      due_date: z.string().optional().describe("New due date as an ISO date string (requires goal_id)."),
      add_owners: z.array(z.number()).optional().describe("Owner user IDs to add to the goal (requires goal_id)."),
      rem_owners: z.array(z.number()).optional().describe("Owner user IDs to remove from the goal (requires goal_id)."),
      color: z.string().optional().describe("New goal color (requires goal_id)."),
      steps_current: z.number().optional().describe("New current progress value for the key result (requires key_result_id)."),
      note: z.string().optional().describe("Progress note for the key result update (requires key_result_id)."),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async ({ goal_id, key_result_id, name, description, due_date, add_owners, rem_owners, color, steps_current, note }) => {
      try {
        if (!goal_id && !key_result_id) {
          return errorContent('updateGoal requires goal_id (to edit the goal) and/or key_result_id (to update a key result) - neither was given.');
        }

        const resultLines: string[] = [];

        if (goal_id) {
          const goalBody: Record<string, unknown> = {};
          if (name !== undefined) goalBody.name = name;
          if (description !== undefined) goalBody.description = description;
          if (due_date !== undefined) goalBody.due_date = new Date(due_date).getTime();
          if (add_owners !== undefined) goalBody.add_owners = add_owners;
          if (rem_owners !== undefined) goalBody.rem_owners = rem_owners;
          if (color !== undefined) goalBody.color = color;

          if (Object.keys(goalBody).length === 0) {
            resultLines.push(`goal_id: ${goal_id} — no goal fields provided, nothing changed.`);
          } else {
            const response = await cuFetch(
              `https://api.clickup.com/api/v2/goal/${goal_id}`,
              {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(goalBody),
              },
              `goal:${goal_id}`
            );

            if (!response.ok) {
              const errorData = await response.json().catch(() => ({}));
              resultLines.push(`Error updating goal ${goal_id}: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
            } else {
              resultLines.push(`goal_id: ${goal_id} — updated: ${Object.keys(goalBody).join(', ')}.`);
            }
          }
        }

        if (key_result_id) {
          const krBody: Record<string, unknown> = {};
          if (steps_current !== undefined) krBody.steps_current = steps_current;
          if (note !== undefined) krBody.note = note;

          if (Object.keys(krBody).length === 0) {
            resultLines.push(`key_result_id: ${key_result_id} — no steps_current/note provided, nothing changed.`);
          } else {
            const response = await cuFetch(
              `https://api.clickup.com/api/v2/key_result/${key_result_id}`,
              {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(krBody),
              },
              `key_result:${key_result_id}`
            );

            if (!response.ok) {
              const errorData = await response.json().catch(() => ({}));
              resultLines.push(`Error updating key result ${key_result_id}: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
            } else {
              resultLines.push(`key_result_id: ${key_result_id} — updated: ${Object.keys(krBody).join(', ')}.`);
            }
          }
        }

        return { content: [{ type: "text" as const, text: resultLines.join('\n') }] };
      } catch (error) {
        console.error('Error updating goal progress:', error);
        return errorContent(`Error updating goal progress: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
  );
}
