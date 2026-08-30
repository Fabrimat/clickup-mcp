import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ACCOUNTS, authedFetch, ClickUpAccount, cuFetch, getAccountForTeam, getRoute, registerRoute } from "../shared/accounts";
import { getAllTeamMembers } from "../shared/utils";

/**
 * Converts ISO date string to Unix timestamp in milliseconds
 */
function isoToTimestamp(isoString: string): number {
  return new Date(isoString).getTime();
}

/**
 * Formats timestamp to ISO string with local timezone (not UTC)
 */
function timestampToIso(timestamp: number): string {
  const date = new Date(timestamp);

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');

  // Calculate timezone offset
  const offset = date.getTimezoneOffset();
  const offsetHours = Math.floor(Math.abs(offset) / 60);
  const offsetMinutes = Math.abs(offset) % 60;
  const sign = offset <= 0 ? '+' : '-';
  const timezoneOffset = sign + String(offsetHours).padStart(2, '0') + ':' + String(offsetMinutes).padStart(2, '0');

  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}${timezoneOffset}`;
}

/**
 * Formats duration in milliseconds to human readable format
 */
function formatDuration(durationMs: number): string {
  const hours = durationMs / (1000 * 60 * 60);
  const displayHours = Math.floor(hours);
  const displayMinutes = Math.round((hours - displayHours) * 60);
  return displayHours > 0 ? `${displayHours}h ${displayMinutes}m` : `${displayMinutes}m`;
}

/**
 * Formats timestamp to simple date and time for entry display
 */
function formatEntryTime(timestamp: number): string {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day} ${hours}:${minutes}`;
}

/**
 * Fetches the currently running time entry (if any) for one specific account.
 *
 * `/time_entries/current` carries no resource id of its own for cuFetch to route on, so
 * this pins a per-account routeKey to that exact account right before the call. With a
 * single account cuFetch ignores the routeKey and just hits that account directly; with
 * several it finds the pre-registered route and fetches only that account - no probing
 * of the other workspaces, and no bare fetch() either.
 */
async function fetchCurrentEntry(account: ClickUpAccount): Promise<any | null> {
  try {
    const routeKey = `timer-current:${account.teamId}`;
    registerRoute(routeKey, account);
    const response = await cuFetch(
      (acc) => `https://api.clickup.com/api/v2/team/${acc.teamId}/time_entries/current`,
      undefined,
      routeKey
    );

    if (!response.ok) {
      console.error(`Error fetching running timer for workspace ${account.name} (team_id: ${account.teamId}): ${response.status} ${response.statusText}`);
      return null;
    }

    const data = await response.json();
    return data?.data ?? null;
  } catch (error) {
    console.error(`Error fetching running timer for workspace ${account.name} (team_id: ${account.teamId}):`, error);
    return null;
  }
}

export function registerTimeToolsRead(server: McpServer) {
  server.tool(
    "getRunningTimer",
    [
      "Shows any live timer(s) currently running, across every configured workspace.",
      "Use this before startTimer to see what (if anything) is already running, or to check progress on a task being timed.",
    ].join("\n"),
    {},
    {
      readOnlyHint: true
    },
    async () => {
      try {
        const perAccount = await Promise.all(
          ACCOUNTS.map(async (account) => ({ account, entry: await fetchCurrentEntry(account) }))
        );
        const running = perAccount.filter((r) => r.entry);

        if (running.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No timer is currently running in any configured workspace." }],
          };
        }

        const lines = running.map(({ account, entry }) => {
          const taskId = entry.task?.id || 'unknown';
          const taskName = entry.task?.name || 'Unknown task';
          const startMs = parseInt(entry.start);
          const elapsedMs = Date.now() - startMs;
          const workspaceLabel = ACCOUNTS.length > 1 ? ` [${account.name}, team_id: ${account.teamId}]` : '';
          const descriptionLine = entry.description ? ` | ${entry.description}` : '';
          return `⏱️ ${taskName} (task_id: ${taskId})${workspaceLabel} - running for ${formatDuration(elapsedMs)} (started ${formatEntryTime(startMs)})${descriptionLine}`;
        });

        return {
          content: [{ type: "text" as const, text: `Running timer(s):\n${lines.join('\n')}` }],
        };
      } catch (error) {
        console.error('Error fetching running timer:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error fetching running timer: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "getTimeEntries",
    "Gets time entries for a specific task or all user's time entries. Returns last 30 days by default if no dates specified.",
    {
      task_id: z.string().min(6).max(9).optional().describe("Optional 6-9 character task ID to filter entries. If not provided, returns all user's time entries."),
      start_date: z.string().optional().describe("Optional start date filter as ISO date string (e.g., '2024-10-06T00:00:00+02:00'). Defaults to 30 days ago."),
      end_date: z.string().optional().describe("Optional end date filter as ISO date string (e.g., '2024-10-06T23:59:59+02:00'). Defaults to current date."),
      list_id: z.string().optional().describe("Optional single list ID to filter time entries by a specific list"),
      space_id: z.string().optional().describe("Optional single space ID to filter time entries by a specific space"),
      include_all_users: z.boolean().optional().describe("Optional flag to include time entries from all team members (default: false, only current user)")
    },
    {
      readOnlyHint: true
    },
    async ({ task_id, start_date, end_date, list_id, space_id, include_all_users }) => {
      try {
        const showWorkspace = ACCOUNTS.length > 1;

        // Query params shared by every account's request (assignee, which is
        // per-workspace, is added separately per account below).
        const baseParams = () => {
          const params = new URLSearchParams();
          if (task_id) {
            params.append('task_id', task_id);
          }
          if (start_date) {
            params.append('start_date', isoToTimestamp(start_date).toString());
          }
          if (end_date) {
            params.append('end_date', isoToTimestamp(end_date).toString());
          }
          if (list_id) {
            params.append('list_id', list_id);
          } else if (space_id) {
            params.append('space_id', space_id);
          }
          params.append('include_location_names', 'true');
          return params;
        };

        // Fetches time entries for one account, resolving that account's own "all team
        // members" filter and tagging every entry with its owning workspace.
        const fetchForAccount = async (account: ClickUpAccount): Promise<any[]> => {
          const params = baseParams();

          // Handle include_all_users by fetching all team members and adding them as assignees filter
          // Note: This only works for Workspace Owners/Admins
          if (include_all_users) {
            try {
              const teamMembers = await getAllTeamMembers(account);
              if (teamMembers.length > 0) {
                params.append('assignee', teamMembers.join(','));
              }
            } catch (error) {
              console.error('Warning: Could not fetch all team members. This feature requires Workspace Owner/Admin permissions.');
              // Continue without all users - will only show current user's entries
            }
          }

          const response = await authedFetch(account, `https://api.clickup.com/api/v2/team/${account.teamId}/time_entries?${params}`);

          if (!response.ok) {
            console.error(`Error fetching time entries for workspace ${account.name} (team_id: ${account.teamId}): ${response.status} ${response.statusText}`);
            return [];
          }

          const data = await response.json();
          const entries: any[] = Array.isArray(data.data) ? data.data : [];
          entries.forEach((entry) => { entry._workspace = { teamId: account.teamId, name: account.name }; });
          return entries;
        };

        let allEntries: any[];

        if (task_id) {
          // Task-anchored: use the task's owning account rather than every account.
          const cachedAccount = getRoute(`task:${task_id}`);
          if (cachedAccount) {
            allEntries = await fetchForAccount(cachedAccount);
          } else if (include_all_users) {
            // Route unknown and the assignee filter needs the account first - resolve
            // it with a throwaway request, then fetch for real with that account.
            // ponytail: 2 requests for this rare combo; not worth a bespoke resolver.
            const probeParams = baseParams();
            const probe = await cuFetch(
              (acc) => `https://api.clickup.com/api/v2/team/${acc.teamId}/time_entries?${probeParams}`,
              undefined,
              `task:${task_id}`
            );
            if (!probe.ok) {
              throw new Error(`Error fetching time entries: ${probe.status} ${probe.statusText}`);
            }
            allEntries = await fetchForAccount(getRoute(`task:${task_id}`)!);
          } else {
            const params = baseParams();
            const response = await cuFetch(
              (acc) => `https://api.clickup.com/api/v2/team/${acc.teamId}/time_entries?${params}`,
              undefined,
              `task:${task_id}`
            );
            if (!response.ok) {
              throw new Error(`Error fetching time entries: ${response.status} ${response.statusText}`);
            }
            const account = getRoute(`task:${task_id}`)!;
            const data = await response.json();
            allEntries = Array.isArray(data.data) ? data.data : [];
            allEntries.forEach((entry: any) => { entry._workspace = { teamId: account.teamId, name: account.name }; });
          }
        } else {
          // Team-scoped listing with no task anchor: aggregate every configured account.
          const perAccount = await Promise.all(ACCOUNTS.map((account) => fetchForAccount(account)));
          allEntries = perAccount.flat();
        }

        return processTimeEntriesData(allEntries, task_id, start_date, end_date, showWorkspace);

      } catch (error) {
        console.error('Error fetching time entries:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error fetching time entries: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );
}

/**
 * Process the time entries data and return formatted hierarchical output
 */
function processTimeEntriesData(entries: any[], task_id?: string, start_date?: string, end_date?: string, showWorkspace?: boolean) {
  if (!Array.isArray(entries)) {
    const noEntriesMsg = task_id ?
      `No time entries found for task ${task_id}.` :
      'No time entries found.';
    return {
      content: [{ type: "text" as const, text: noEntriesMsg }],
    };
  }

  const filteredEntries = entries;

  // Create hierarchical structure: List → Task → User → Individual entries
  const hierarchy = new Map<string, {
    name: string;
    id: string;
    totalTime: number;
    workspace?: { teamId: string; name: string };
    tasks: Map<string, {
      name: string;
      id: string;
      totalTime: number;
      users: Map<string, {
        name: string;
        id: string;
        totalTime: number;
        entries: any[];
      }>;
    }>;
  }>();
  let totalTimeMs = 0;

  filteredEntries.forEach((entry: any) => {
    const taskId = entry.task?.id || 'no-task';

    // Use location names from include_location_names parameter
    const listId = entry.task_location?.list_id || 'no-list';
    const listName = entry.task_location?.list_name || 'No List';
    const taskName = entry.task?.name || 'No Task';
    const userId = entry.user?.id || 'no-user';
    const userName = entry.user?.username || 'Unknown User';

    // Handle running timers (negative duration)
    let entryDurationMs = parseInt(entry.duration) || 0;
    const isRunningTimer = entryDurationMs < 0;
    if (isRunningTimer) {
      // For running timers, calculate current duration from start time
      entryDurationMs = Date.now() - parseInt(entry.start);
    }

    totalTimeMs += entryDurationMs;

    // Initialize list level
    if (!hierarchy.has(listId)) {
      hierarchy.set(listId, {
        name: listName,
        id: listId,
        totalTime: 0,
        workspace: entry._workspace,
        tasks: new Map()
      });
    }

    const listData = hierarchy.get(listId)!;
    listData.totalTime += entryDurationMs;

    // Initialize task level
    if (!listData.tasks.has(taskId)) {
      listData.tasks.set(taskId, {
        name: taskName,
        id: taskId,
        totalTime: 0,
        users: new Map()
      });
    }

    const taskData = listData.tasks.get(taskId)!;
    taskData.totalTime += entryDurationMs;

    // Initialize user level
    if (!taskData.users.has(userId)) {
      taskData.users.set(userId, {
        name: userName,
        id: userId,
        totalTime: 0,
        entries: []
      });
    }

    const userData = taskData.users.get(userId)!;
    userData.totalTime += entryDurationMs;
    userData.entries.push(entry);
  });

  // Count total tasks across all lists
  let totalTasks = 0;
  for (const [listId, listData] of hierarchy.entries()) {
    totalTasks += listData.tasks.size;
  }

  // Format the hierarchical output
  const outputLines: string[] = [];

  // Header with date range and total
  const dateRange = start_date && end_date ?
    ` (${start_date.split('T')[0]} to ${end_date.split('T')[0]})` :
    start_date ? ` (from ${start_date.split('T')[0]})` :
    end_date ? ` (until ${end_date.split('T')[0]})` : '';

  outputLines.push(`Time Entries Summary${dateRange}`);
  outputLines.push(`Total: ${formatDuration(totalTimeMs)}`);
  outputLines.push('');

  // Check if result is too large (>100 tasks)
  const TASK_LIMIT = 100;
  const isTruncated = totalTasks > TASK_LIMIT;

  if (isTruncated) {
    // Show only list-level summary
    outputLines.push(`⚠️  Large result detected (${totalTasks} tasks). Showing summary only.`);
    outputLines.push(`💡 Use list_id, space_id, or date filters for detailed view.`);
    outputLines.push('');

    for (const [listId, listData] of hierarchy.entries()) {
      const taskCount = listData.tasks.size;
      const workspaceLabel = showWorkspace && listData.workspace ? ` [${listData.workspace.name}, team_id: ${listData.workspace.teamId}]` : '';
      outputLines.push(`📋 ${listData.name} (List: ${listId})${workspaceLabel} - ${formatDuration(listData.totalTime)} across ${taskCount} task${taskCount === 1 ? '' : 's'}`);
    }
  } else {
    // Show full hierarchical display
    for (const [listId, listData] of hierarchy.entries()) {
      const workspaceLabel = showWorkspace && listData.workspace ? ` [${listData.workspace.name}, team_id: ${listData.workspace.teamId}]` : '';
      outputLines.push(`📋 ${listData.name} (List: ${listId})${workspaceLabel} - ${formatDuration(listData.totalTime)}`);

      for (const [taskId, taskData] of listData.tasks.entries()) {
        outputLines.push(`  ├─ 🎯 ${taskData.name} (Task: ${taskId}) - ${formatDuration(taskData.totalTime)}`);

        const userEntries = Array.from(taskData.users.entries());
        for (let userIndex = 0; userIndex < userEntries.length; userIndex++) {
          const [userId, userData] = userEntries[userIndex];
          const isLastUser = userIndex === userEntries.length - 1;
          const userPrefix = isLastUser ? '  └─' : '  ├─';
          outputLines.push(`${userPrefix} ${userData.name}: ${formatDuration(userData.totalTime)}`);

          // Add individual entries
          userData.entries.forEach((entry: any, entryIndex: number) => {
            const isLastEntry = entryIndex === userData.entries.length - 1;
            const entryPrefix = isLastUser ?
              (isLastEntry ? '      └─' : '      ├─') :
              (isLastEntry ? '  │   └─' : '  │   ├─');

            const entryStart = formatEntryTime(parseInt(entry.start));

            // Handle running timers
            const rawDuration = parseInt(entry.duration) || 0;
            const isRunningTimer = rawDuration < 0;
            let entryDuration: string;

            if (isRunningTimer) {
              const currentDuration = Date.now() - parseInt(entry.start);
              entryDuration = `${formatDuration(currentDuration)} (running)`;
            } else {
              entryDuration = formatDuration(rawDuration);
            }

            const entryDescription = entry.description ? ` | ${entry.description}` : '';
            outputLines.push(`${entryPrefix} ${entryStart} - ${entryDuration}${entryDescription}`);
          });
        }
      }
      outputLines.push('');
    }
  }

  return {
    content: [
      {
        type: "text" as const,
        text: outputLines.join('\n')
      }
    ],
  };
}

export function registerTimeToolsWrite(server: McpServer) {
  server.tool(
    "startTimer",
    [
      "Starts a live timer on a task for the current user.",
      "Most workspaces only allow one running timer at a time - check getRunningTimer first if unsure.",
      "Use createTimeEntry instead if you already know the duration and want to book time after the fact."
    ].join("\n"),
    {
      task_id: z.string().min(6).max(9).describe("The 6-9 character task ID to start tracking time against"),
      description: z.string().optional().describe("Optional description for the time entry"),
      billable: z.boolean().optional().describe("Optional flag marking the entry as billable")
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async ({ task_id, description, billable }) => {
      try {
        const requestBody = {
          tid: task_id,
          ...(description && { description }),
          ...(billable !== undefined && { billable })
        };

        // The task is the source of truth for which workspace this belongs to, same
        // routing approach as createTimeEntry.
        const response = await cuFetch(
          (account) => `https://api.clickup.com/api/v2/team/${account.teamId}/time_entries/start`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestBody)
          },
          `task:${task_id}`
        );

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(`Error starting timer: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
        }

        const timeEntry = await response.json();
        const entry = timeEntry.data || {};
        const account = getRoute(`task:${task_id}`)!;
        const startMs = parseInt(entry.start) || Date.now();

        return {
          content: [
            {
              type: "text" as const,
              text: [
                `Timer started successfully!`,
                `entry_id: ${entry.id || 'N/A'}`,
                `task_id: ${task_id}`,
                ...(ACCOUNTS.length > 1 ? [`workspace: ${account.name} (team_id: ${account.teamId})`] : []),
                `start_time: ${timestampToIso(startMs)}`,
                ...(description ? [`description: ${description}`] : []),
                `user: ${entry.user?.username || 'Current user'}`
              ].join('\n')
            }
          ],
        };

      } catch (error) {
        console.error('Error starting timer:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error starting timer: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "stopTimer",
    [
      "Stops the currently running timer.",
      "With several workspaces configured, pass team_id to target a specific one; otherwise the running timer is found automatically.",
      "If more than one workspace has a timer running simultaneously, this asks which team_id to stop rather than guessing - it never stops a workspace's timer without first confirming one is running there."
    ].join("\n"),
    {
      team_id: z.string().optional().describe("Optional team/workspace ID whose timer to stop. Required when multiple configured workspaces have a timer running at the same time.")
    },
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    async ({ team_id }) => {
      try {
        let account: ClickUpAccount;

        if (team_id) {
          account = getAccountForTeam(team_id);
          const entry = await fetchCurrentEntry(account);
          if (!entry) {
            return {
              content: [{ type: "text" as const, text: `No timer is currently running in workspace ${account.name} (team_id: ${account.teamId}).` }],
            };
          }
        } else {
          // No team_id given: probe every account's /current (read-only) to find the one
          // running timer. Never fire the write until exactly one workspace is confirmed.
          const perAccount = await Promise.all(
            ACCOUNTS.map(async (acc) => ({ account: acc, entry: await fetchCurrentEntry(acc) }))
          );
          const running = perAccount.filter((r) => r.entry);

          if (running.length === 0) {
            return {
              content: [{ type: "text" as const, text: "No timer is currently running in any configured workspace." }],
            };
          }

          if (running.length > 1) {
            const lines = running.map(({ account, entry }) =>
              `- ${account.name} (team_id: ${account.teamId}): ${entry.task?.name || 'Unknown task'} (task_id: ${entry.task?.id || 'unknown'})`
            );
            return {
              content: [{
                type: "text" as const,
                text: `Multiple workspaces have a timer running - pass team_id to specify which one to stop:\n${lines.join('\n')}`
              }],
            };
          }

          account = running[0].account;
        }

        // The owning account is now confirmed to have a running timer - pin the route to
        // it so cuFetch performs the write against exactly that workspace, no probing.
        const routeKey = `timer-stop:${account.teamId}`;
        registerRoute(routeKey, account);
        const response = await cuFetch(
          (acc) => `https://api.clickup.com/api/v2/team/${acc.teamId}/time_entries/stop`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          },
          routeKey
        );

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(`Error stopping timer: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
        }

        const timeEntry = await response.json();
        const entry = timeEntry.data || {};
        const startMs = parseInt(entry.start) || Date.now();
        const rawDuration = parseInt(entry.duration) || 0;
        const durationMs = rawDuration < 0 ? Date.now() - startMs : rawDuration;

        return {
          content: [
            {
              type: "text" as const,
              text: [
                `Timer stopped successfully!`,
                `entry_id: ${entry.id || 'N/A'}`,
                `task_id: ${entry.task?.id || 'N/A'}`,
                `task_name: ${entry.task?.name || 'N/A'}`,
                ...(ACCOUNTS.length > 1 ? [`workspace: ${account.name} (team_id: ${account.teamId})`] : []),
                `duration: ${formatDuration(durationMs)}`,
                `start_time: ${timestampToIso(startMs)}`,
              ].join('\n')
            }
          ],
        };

      } catch (error) {
        console.error('Error stopping timer:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error stopping timer: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "createTimeEntry",
    [
      "Creates a time entry (books time) on a task for the current user.",
      "Use decimal hours (e.g., 0.25 for 15 minutes, 0.5 for 30 minutes, 2.5 for 2.5 hours).",
      "IMPORTANT: Before booking time, check the task's status - booking time on tasks in 'backlog', 'closed', or similar inactive states usually doesn't make sense.",
      "Suggest moving the task to an active status like 'in progress' first."
    ].join("\n"),
    {
      task_id: z.string().min(6).max(9).describe("The 6-9 character task ID to book time against"),
      hours: z.number().min(0.01).max(24).describe("Hours to book (decimal format, e.g., 0.25 = 15min, 1.5 = 1h 30min)"),
      description: z.string().optional().describe("Optional description for the time entry"),
      start_time: z.string().optional().describe("Optional start time as ISO date string (e.g., '2024-10-06T09:00:00+02:00', defaults to current time)")
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async ({ task_id, hours, description, start_time }) => {
      try {
        // Convert hours to milliseconds (ClickUp API uses milliseconds)
        const durationMs = Math.round(hours * 60 * 60 * 1000);

        // Convert ISO date to timestamp if provided, otherwise use current time
        const startTimeMs = start_time ? isoToTimestamp(start_time) : Date.now();

        const requestBody = {
          tid: task_id,
          start: startTimeMs,
          duration: durationMs,
          ...(description && { description })
        };

        // The task is the source of truth for which workspace this belongs to. JSON
        // bodies are safe to retry across accounts, so this both resolves the owning
        // account and performs the write in one call.
        const response = await cuFetch(
          (account) => `https://api.clickup.com/api/v2/team/${account.teamId}/time_entries`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestBody)
          },
          `task:${task_id}`
        );

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(`Error creating time entry: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
        }

        const timeEntry = await response.json();
        const account = getRoute(`task:${task_id}`)!;

        // Format duration for display
        const displayHours = Math.floor(hours);
        const displayMinutes = Math.round((hours - displayHours) * 60);
        const durationDisplay = displayHours > 0 ?
          `${displayHours}h ${displayMinutes}m` :
          `${displayMinutes}m`;

        return {
          content: [
            {
              type: "text" as const,
              text: [
                `Time entry created successfully!`,
                `entry_id: ${timeEntry.data?.id || 'N/A'}`,
                `task_id: ${task_id}`,
                ...(ACCOUNTS.length > 1 ? [`workspace: ${account.name} (team_id: ${account.teamId})`] : []),
                `duration: ${durationDisplay}`,
                `start_time: ${timestampToIso(startTimeMs)}`,
                ...(description ? [`description: ${description}`] : []),
                `user: ${timeEntry.data?.user?.username || 'Current user'}`
              ].join('\n')
            }
          ],
        };

      } catch (error) {
        console.error('Error creating time entry:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error creating time entry: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );
}
