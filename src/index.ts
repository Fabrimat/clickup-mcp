#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CONFIG } from "./shared/config";
import { ACCOUNTS, ClickUpAccount, disableAccount } from "./shared/accounts";
import {getCurrentUser, getSpaceSearchIndex} from "./shared/utils";
import { startHttpTransport } from "./shared/http-transport";
import { createSessionServerFactory } from "./shared/session-server";

// Import tool registration functions
import { registerTaskToolsRead } from "./tools/task-tools";
import { registerTaskToolsWrite } from "./tools/task-write-tools";
import { registerSearchTools } from "./tools/search-tools";
import { registerSpaceTools } from "./tools/space-tools";
import { registerListToolsRead, registerListToolsWrite } from "./tools/list-tools";
import { registerTimeToolsRead, registerTimeToolsWrite } from "./tools/time-tools";
import { registerDocumentToolsRead, registerDocumentToolsWrite } from "./tools/doc-tools";
import { registerChecklistTools } from "./tools/checklist-tools";
import { registerViewTools } from "./tools/view-tools";
import { registerGoalToolsRead, registerGoalToolsWrite } from "./tools/goal-tools";
import { registerChatToolsRead, registerChatToolsWrite } from "./tools/chat-tools";
import { registerSpaceResources } from "./resources/space-resources";

// Create server variable that will be initialized later
let server: McpServer;

type AccountUser = { account: ClickUpAccount; user: any };
interface StartupContext {
  accountUsers: AccountUser[];
  instructions: string;
}

/**
 * Resolves the identity of every configured account.
 *
 * One expired token must not take the whole server down: the failing account is named,
 * dropped from routing so nothing tries to use it, and the remaining workspaces keep
 * working - the same tolerance the space index already has. Only a total failure is fatal.
 */
async function resolveAccountUsers(): Promise<{ account: ClickUpAccount, user: any }[]> {
  const results = await Promise.all(ACCOUNTS.map(async (account) => {
    try {
      const userData = await getCurrentUser(account);
      return { account, user: userData.user, error: undefined as unknown };
    } catch (error) {
      return { account, user: undefined, error: error as unknown };
    }
  }));

  const describe = ({ account, error }: { account: ClickUpAccount, error: unknown }) =>
    `${account.name} (team_id: ${account.teamId}): ${error instanceof Error ? error.message : error}`;

  const failed = results.filter(result => result.error !== undefined);
  const accountUsers = results.filter(result => result.error === undefined);

  if (accountUsers.length === 0) {
    throw new Error([
      'Could not connect to any configured ClickUp workspace:',
      ...failed.map(failure => `- ${describe(failure)}`)
    ].join('\n'));
  }

  failed.forEach(failure => {
    console.error(`Skipping workspace ${describe(failure)}`);
    disableAccount(failure.account);
  });

  return accountUsers;
}

/**
 * Fetches everything the tool descriptions/instructions need (current user per
 * account, the space index) exactly once at boot. This is expensive-ish but
 * promise-cached with a 60s TTL by getCurrentUser/getSpaceSearchIndex already, so
 * building it once and handing it to every per-session server (http mode) instead
 * of refetching per session is both correct and free.
 */
async function buildStartupContext(): Promise<StartupContext> {
  console.error(`Starting ClickUp MCP in ${CONFIG.mode} mode`);

  // Fetch current user per account and spaces for enhanced tool documentation and API health check
  const [accountUsers, spacesIndex] = await Promise.all([
    resolveAccountUsers(),
    getSpaceSearchIndex()
  ]);
  const spaces = (spacesIndex as any)._docs || [];
  accountUsers.forEach(({ account, user }) => {
    console.error(`Connected as: ${user.username} (${user.email}) — workspace: ${account.name} (team_id: ${account.teamId})`);
  });

  // Filter out archived spaces and format as simple list
  const activeSpaces = spaces.filter((s: any) => !s.archived);
  const formatSpaceLine = (s: any) => `- ${s.name} (space_id: ${s.id})`;
  const formattedSpaces = ACCOUNTS.length === 1
    ? activeSpaces.map(formatSpaceLine).join('\n')
    : ACCOUNTS
      .map(account => [
        `## ${account.name} (team_id: ${account.teamId})`,
        ...activeSpaces
          .filter((s: any) => s._workspace?.teamId === account.teamId)
          .map(formatSpaceLine)
      ].join('\n'))
      .join('\n\n');

  const instructions = [
    `ClickUp is a Ticket system. It is used to track tasks, bugs, and other work items.`,
    `Is you are asked for infos about projects or tasks, search for tasks or documents in ClickUp (this MCP) first.`,
    `The following spaces/projects are available:`,
    formattedSpaces
  ].join('\n');
  console.error(`Pre-loaded ${activeSpaces.length} active spaces`);

  return { accountUsers, instructions };
}

/**
 * Builds one fresh McpServer registered with prompts and tools for the given
 * (already-fetched) startup context. stdio mode calls this once; http mode calls it
 * once per session, since a McpServer instance is not meant to be shared across
 * concurrent client connections.
 */
function createServer({ accountUsers, instructions }: StartupContext): McpServer {
  const newServer = new McpServer({
    name: "Clickup MCP",
    version: require('../package.json').version,
  }, {
    instructions
  });

  // Register prompts
  const lang = CONFIG.primaryLanguageHint === 'de' ? 'de' : 'en';
  
  // Register "my-todos" prompt
  newServer.registerPrompt(
    "my-todos",
    {
      title: lang === 'de' ? "Meine TODOs" : "My TODOs",
      description: lang === 'de'
        ? "Meine aktuellen TODO-Aufgaben aus ClickUp abrufen und nach Priorität kategorisiert analysieren"
        : "Get and analyze my current TODO tasks from ClickUp, categorized by priority"
    },
    () => {
      const messages = [{
        role: "user" as const,
        content: {
          type: "text" as const,
          text: lang === 'de' 
            ? `Kannst du in ClickUp nachsehen, was meine aktuellen TODOs sind? Bitte suche nach allen offenen Aufgaben, die mir zugewiesen sind, analysiere deren Inhalt und kategorisiere sie nach erkennbarer Priorität (dringend, hoch, normal, niedrig). Für jede Kategorie gib eine kurze Zusammenfassung dessen, was getan werden muss und hebe Fälligkeitstermine oder wichtige Details aus den Aufgabenbeschreibungen hervor.

Bitte strukturiere deine Antwort mit:
1. **Zusammenfassung**: Gesamtanzahl der Aufgaben und allgemeine Prioritätsverteilung
2. **Dringende Aufgaben**: Aufgaben, die sofortige Aufmerksamkeit benötigen (heute fällig, überfällig oder als dringend markiert)
3. **Hohe Priorität**: Wichtige Aufgaben, die bald erledigt werden sollten
4. **Normale Priorität**: Regelmäßige Aufgaben, die später geplant werden können
5. **Niedrige Priorität**: Aufgaben, die erledigt werden können, wenn Zeit vorhanden ist
6. **Empfehlungen**: Vorgeschlagene Maßnahmen oder Prioritäten für den kommenden Zeitraum

Verwende die ClickUp-Suchtools, um mir zugewiesene Aufgaben zu finden, und hole detaillierte Informationen über die wichtigsten mit getTaskById.`
            : `Can you look into ClickUp and check what my current TODO's are? Please search for all open tasks assigned to me, analyze their content, and categorize them by apparent priority (urgent, high, normal, low). For each category, provide a brief summary of what needs to be done and highlight any due dates or important details from the task descriptions.

Please structure your response with:
1. **Summary**: Total number of tasks and overall priority distribution
2. **Urgent Tasks**: Tasks that need immediate attention (due today, overdue, or marked as urgent)
3. **High Priority**: Important tasks that should be addressed soon
4. **Normal Priority**: Regular tasks that can be scheduled for later
5. **Low Priority**: Tasks that can be done when time permits
6. **Recommendations**: Suggested actions or priorities for the upcoming period

Use the ClickUp search tools to find tasks assigned to me, and get detailed information about the most important ones using getTaskById.`
        }
      }];
      return { messages };
    }
  );

  if (CONFIG.mode === 'read-minimal') {
    // Core task context tools for AI coding assistance
    // Only getTaskById and searchTasks
    registerTaskToolsRead(newServer, accountUsers);
    registerSearchTools(newServer, accountUsers);
  } else if (CONFIG.mode === 'read') {
    // All read-only tools
    registerTaskToolsRead(newServer, accountUsers);
    registerSearchTools(newServer, accountUsers);
    registerSpaceTools(newServer);
    registerSpaceResources(newServer);
    registerListToolsRead(newServer);
    registerTimeToolsRead(newServer);
    registerDocumentToolsRead(newServer);
    registerViewTools(newServer);
    registerGoalToolsRead(newServer);
    registerChatToolsRead(newServer);
  } else if (CONFIG.mode === 'write') {
    // All tools (full functionality)
    registerTaskToolsRead(newServer, accountUsers);
    registerTaskToolsWrite(newServer, accountUsers);
    registerSearchTools(newServer, accountUsers);
    registerSpaceTools(newServer);
    registerSpaceResources(newServer);
    registerListToolsRead(newServer);
    registerListToolsWrite(newServer);
    registerTimeToolsRead(newServer);
    registerTimeToolsWrite(newServer);
    registerDocumentToolsRead(newServer);
    registerDocumentToolsWrite(newServer);
    registerViewTools(newServer);
    registerGoalToolsRead(newServer);
    registerGoalToolsWrite(newServer);
    registerChatToolsRead(newServer);
    registerChatToolsWrite(newServer);
    registerChecklistTools(newServer);
  }

  return newServer;
}

// Fetched once at boot; both stdio's single server and http's per-session servers
// are built from this same context instead of refetching it.
const startupContextPromise = buildStartupContext();

async function initializeServer(): Promise<McpServer> {
  const startupContext = await startupContextPromise;
  server = createServer(startupContext);
  return server;
}

// Initialize server with enhanced documentation and export
const serverPromise = initializeServer();
// Not every import path awaits serverPromise (cli/tests only import it), so without
// this a boot failure would also surface as an unhandled rejection.
serverPromise.catch(() => {});

// Export the server promise for CLI and main usage
// Note: server is created inside the promise, so we export a getter
export { serverPromise };

// Only connect to the transport if this file is being run directly (not imported)
// OR if not being imported by CLI (to support Claude Desktop's module loading)
const isCliMode = process.argv.some(arg => arg.includes('cli.ts') || arg.includes('cli.js'));
if (require.main === module || !isCliMode) {
  if (CONFIG.transport === 'http') {
    // One server per session - the SDK's stateful streamable-HTTP pattern - but the tools
    // are registered once on a shared McpServer: registering them per session cost
    // ~0.6 MiB of zod schemas each (see session-server.ts).
    serverPromise
      .then((template) => startHttpTransport(createSessionServerFactory(template)))
      .catch((error) => {
        console.error(error instanceof Error ? error.message : error);
        // Not process.exit(1): forcing an immediate exit while undici's fetch sockets
        // from the failed startup calls are still tearing down crashes Node on Windows
        // (libuv "UV_HANDLE_CLOSING" assertion). Setting exitCode lets those finish and
        // the process exit non-zero on its own once the event loop drains.
        process.exitCode = 1;
      });
  } else {
    // Start receiving messages on stdin and sending messages on stdout after initialization
    serverPromise.then(() => {
      const transport = new StdioServerTransport();
      server.connect(transport);
    }).catch(console.error);
  }
}