import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import Fuse from "fuse.js";
import { ACCOUNTS, ClickUpAccount, authedFetch, cuFetch, getAccountForTeam, getRoute, registerRoute } from "../shared/accounts";
import { performMultiTermSearch } from "../shared/utils";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

/**
 * ClickUp answers 401/403/404 both for "wrong account" (handled by cuFetch's own
 * probing) and for "Chat isn't enabled on this workspace/plan". Once cuFetch has
 * exhausted every account (or already knows the right one via a registered route),
 * any of these three statuses means the latter - Chat is a paid/opt-in surface, not
 * every workspace has it.
 */
const CHAT_UNAVAILABLE_STATUS = new Set([401, 403, 404]);

function chatUnavailableText(where: string): string {
  return `Chat may be unavailable for ${where} (ClickUp returned 401/403/404). This means one of two things, equally likely: either Chat isn't enabled for this workspace/plan, or the id you passed is wrong/doesn't exist/isn't visible to this account. Double-check the id first, then check whether Chat is enabled for this workspace.`;
}

function isoTimestamp(value: unknown): string {
  if (value === undefined || value === null || value === "") {
    return "unknown time";
  }
  const ms = Number(value);
  if (Number.isNaN(ms)) {
    return "unknown time";
  }
  return new Date(ms).toISOString();
}

interface ChannelFetchResult {
  ok: boolean;
  unavailable: boolean;
  channels: any[];
  message?: string;
}

/**
 * Fetches one account's channels directly (not via cuFetch's single-route probing):
 * getChatChannels merges every configured account, so every account is queried in
 * parallel and a failure on one must not hide the results from the others.
 */
async function fetchAccountChannels(account: ClickUpAccount, limit: number): Promise<ChannelFetchResult> {
  try {
    const url = `https://api.clickup.com/api/v3/workspaces/${account.teamId}/chat/channels?limit=${limit}`;
    const response = await authedFetch(account, url);

    if (!response.ok) {
      if (CHAT_UNAVAILABLE_STATUS.has(response.status)) {
        return {
          ok: false,
          unavailable: true,
          channels: [],
          message: chatUnavailableText(`workspace ${account.name} (team_id: ${account.teamId})`),
        };
      }
      return {
        ok: false,
        unavailable: false,
        channels: [],
        message: `Error fetching channels for workspace ${account.name} (team_id: ${account.teamId}): ${response.status} ${response.statusText}`,
      };
    }

    const data = await response.json();
    const channels: any[] = data.data || [];
    channels.forEach((channel) => registerRoute(`chat_channel:${channel.id}`, account));
    return { ok: true, unavailable: false, channels };
  } catch (error) {
    return {
      ok: false,
      unavailable: false,
      channels: [],
      message: `Network error fetching channels for workspace ${account.name} (team_id: ${account.teamId}): ${error instanceof Error ? error.message : error}`,
    };
  }
}

function formatChannel(channel: any): string {
  const topicOrDescription = channel.topic || channel.description;
  const extra = topicOrDescription ? ` — ${topicOrDescription}` : "";
  const workspace = ACCOUNTS.length > 1 && channel._workspace
    ? ` [workspace: ${channel._workspace.name}, team_id: ${channel._workspace.teamId}]`
    : "";
  return `${channel.name} (channel_id: ${channel.id}) — ${channel.type}, ${channel.visibility}${extra}${workspace}`;
}

function formatMessage(message: any): string {
  const timestamp = isoTimestamp(message.date);
  const replies = message.replies_count
    ? ` (${message.replies_count} repl${message.replies_count === 1 ? "y" : "ies"})`
    : "";
  return `[message_id: ${message.id}] user_id: ${message.user_id} @ ${timestamp}${replies}\n${message.content ?? ""}`;
}

export function registerChatToolsRead(server: McpServer) {
  server.tool(
    "getChatChannels",
    [
      "Lists ClickUp Chat channels (channels, DMs and group DMs), merged across every configured workspace.",
      "With no `terms`, returns the most recently active channels. With `terms`, fuzzy-matches against channel names/topics/descriptions.",
      "Use the returned channel_id with getChatMessages to read a channel's messages, and with sendChatMessage to post to it.",
      "Chat is not enabled on every ClickUp workspace or plan - a workspace without it is skipped with an explanation rather than failing the whole call."
    ].join("\n"),
    {
      terms: z
        .array(z.string())
        .optional()
        .describe("Fuzzy search terms to filter channels by name/topic/description. Omit to get the most recently active channels."),
      team_id: z
        .string()
        .optional()
        .describe("Optional team_id to limit results to a single configured workspace - only useful when multiple ClickUp accounts/workspaces are configured"),
      limit: z
        .number()
        .int()
        .positive()
        .max(MAX_LIMIT)
        .optional()
        .describe(`Max channels to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})`),
    },
    {
      readOnlyHint: true
    },
    async ({ terms, team_id, limit }) => {
      try {
        // Fail fast on a typo'd team_id instead of silently filtering everything out below.
        const accounts = team_id ? [getAccountForTeam(team_id)] : ACCOUNTS;
        const fetchLimit = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT);

        const results = await Promise.all(accounts.map((account) => fetchAccountChannels(account, fetchLimit)));

        const allChannels: any[] = [];
        const problems: string[] = [];
        results.forEach((result, index) => {
          if (result.ok) {
            result.channels.forEach((channel) => {
              channel._workspace = { teamId: accounts[index].teamId, name: accounts[index].name };
              allChannels.push(channel);
            });
          } else if (result.message) {
            problems.push(result.message);
          }
        });

        if (allChannels.length === 0) {
          return {
            content: [{
              type: "text",
              text: problems.length > 0 ? problems.join("\n") : "No chat channels found."
            }],
          };
        }

        let selected: any[];
        if (terms && terms.length > 0) {
          const index = new Fuse(allChannels, {
            keys: [
              { name: "name", weight: 0.7 },
              { name: "topic", weight: 0.3 },
              { name: "description", weight: 0.2 },
            ],
            includeScore: true,
            threshold: 0.4,
            minMatchCharLength: 1,
          });
          selected = await performMultiTermSearch(index, terms);
        } else {
          selected = [...allChannels].sort((a, b) => {
            const dateA = Number(a.latest_comment_at ?? a.updated_at ?? 0);
            const dateB = Number(b.latest_comment_at ?? b.updated_at ?? 0);
            return dateB - dateA;
          });
        }

        selected = selected.slice(0, limit ?? DEFAULT_LIMIT);

        if (selected.length === 0) {
          return {
            content: [{ type: "text", text: "No chat channels matched the search terms." }],
          };
        }

        const lines = selected.map(formatChannel);
        const trailer = problems.length > 0 ? `\n\nNote:\n${problems.join("\n")}` : "";
        return {
          content: [{ type: "text", text: lines.join("\n") + trailer }],
        };
      } catch (error) {
        console.error("Error listing chat channels:", error);
        return {
          content: [{
            type: "text",
            text: `Error listing chat channels: ${error instanceof Error ? error.message : "Unknown error"}`
          }],
        };
      }
    }
  );

  server.tool(
    "getChatMessages",
    [
      "Reads messages from a ClickUp Chat channel, or - when `message_id` is provided - the replies to that specific message.",
      "Use getChatChannels first to find a channel_id.",
      "Each message is rendered with its message_id, author user_id, ISO timestamp, reply count, and content.",
      "Chat is not enabled on every ClickUp workspace or plan; if this channel's workspace doesn't have it, a clear explanation is returned instead of a raw error."
    ].join("\n"),
    {
      channel_id: z
        .string()
        .min(1)
        .describe("The channel ID to read (from getChatChannels)"),
      limit: z
        .number()
        .int()
        .positive()
        .max(MAX_LIMIT)
        .optional()
        .describe(`Max messages/replies to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})`),
      message_id: z
        .string()
        .optional()
        .describe("If provided, returns the replies to this message instead of the channel's messages"),
    },
    {
      readOnlyHint: true
    },
    async ({ channel_id, limit, message_id }) => {
      try {
        const fetchLimit = Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT);
        const isReplies = Boolean(message_id);

        // Replies live under /chat/messages/{message_id}/replies - NOT nested under the
        // channel - so channel_id is only used here to resolve the owning account (via
        // the route getChatChannels already registered for it), never to build the URL.
        const response = await cuFetch(
          (account) => isReplies
            ? `https://api.clickup.com/api/v3/workspaces/${account.teamId}/chat/messages/${message_id}/replies?limit=${fetchLimit}`
            : `https://api.clickup.com/api/v3/workspaces/${account.teamId}/chat/channels/${channel_id}/messages?limit=${fetchLimit}`,
          undefined,
          `chat_channel:${channel_id}`
        );

        if (!response.ok) {
          if (CHAT_UNAVAILABLE_STATUS.has(response.status)) {
            return {
              content: [{ type: "text", text: chatUnavailableText(isReplies ? `message ${message_id}` : `channel ${channel_id}`) }],
            };
          }
          throw new Error(
            isReplies
              ? `Error fetching replies for message ${message_id}: ${response.status} ${response.statusText}`
              : `Error fetching messages for channel ${channel_id}: ${response.status} ${response.statusText}`
          );
        }

        const account = getRoute(`chat_channel:${channel_id}`);
        const data = await response.json();
        const messages: any[] = data.data || [];

        if (messages.length === 0) {
          return {
            content: [{
              type: "text",
              text: isReplies
                ? `No replies found for message ${message_id} in channel ${channel_id}.`
                : `No messages found in channel ${channel_id}.`
            }],
          };
        }

        const workspaceLine = ACCOUNTS.length > 1 && account ? ` (workspace: ${account.name}, team_id: ${account.teamId})` : "";
        const header = isReplies
          ? `Replies to message ${message_id} in channel ${channel_id}${workspaceLine}:`
          : `Messages in channel ${channel_id}${workspaceLine}:`;

        return {
          content: [{ type: "text", text: [header, ...messages.map(formatMessage)].join("\n\n") }],
        };
      } catch (error) {
        console.error("Error fetching chat messages:", error);
        return {
          content: [{
            type: "text",
            text: `Error fetching chat messages: ${error instanceof Error ? error.message : "Unknown error"}`
          }],
        };
      }
    }
  );
}

export function registerChatToolsWrite(server: McpServer) {
  server.tool(
    "sendChatMessage",
    [
      "Posts a new message to a ClickUp Chat channel. This posts a message that other people in the workspace will see - use with care.",
      "Provide channel_id (from getChatChannels) and content in markdown format (max 40000 characters).",
      "Provide reply_to_message_id to post this as a threaded reply to an existing message instead of a top-level channel message.",
      "Returns the new message's id and the channel it landed in."
    ].join("\n"),
    {
      channel_id: z
        .string()
        .min(1)
        .describe("The channel ID to post the message in (from getChatChannels)"),
      content: z
        .string()
        .min(1)
        .max(40000)
        .describe("Message content in markdown format (max 40000 characters)"),
      reply_to_message_id: z
        .string()
        .optional()
        .describe("Optional: post as a threaded reply to this existing message_id instead of a new top-level message"),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true
    },
    async ({ channel_id, content, reply_to_message_id }) => {
      try {
        const body = JSON.stringify({
          type: "message",
          content,
          content_format: "text/md",
        });

        // Replies are posted to /chat/messages/{message_id}/replies - NOT nested under
        // the channel - so channel_id is only used here to resolve the owning account
        // (via the route getChatChannels already registered for it), never to build
        // the URL for a reply post.
        const response = await cuFetch(
          (account) => reply_to_message_id
            ? `https://api.clickup.com/api/v3/workspaces/${account.teamId}/chat/messages/${reply_to_message_id}/replies`
            : `https://api.clickup.com/api/v3/workspaces/${account.teamId}/chat/channels/${channel_id}/messages`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          },
          `chat_channel:${channel_id}`
        );

        // Hard stop on any non-2xx: never fall through to the success text below on a
        // failed post, whether that's a wrong/missing reply_to_message_id, a Chat-less
        // workspace, or anything else.
        if (!response.ok) {
          if (CHAT_UNAVAILABLE_STATUS.has(response.status)) {
            return {
              content: [{ type: "text", text: chatUnavailableText(reply_to_message_id ? `message ${reply_to_message_id}` : `channel ${channel_id}`) }],
            };
          }
          const errorText = await response.text();
          throw new Error(
            reply_to_message_id
              ? `Error posting reply to message ${reply_to_message_id}: ${response.status} ${response.statusText}. ${errorText}`
              : `Error posting message to channel ${channel_id}: ${response.status} ${response.statusText}. ${errorText}`
          );
        }

        const account = getRoute(`chat_channel:${channel_id}`);
        const message = await response.json();
        const workspaceLine = ACCOUNTS.length > 1 && account ? ` (workspace: ${account.name}, team_id: ${account.teamId})` : "";
        const destination = reply_to_message_id ? `as a reply to message ${reply_to_message_id} in channel ${channel_id}` : `to channel ${channel_id}`;

        return {
          content: [{
            type: "text",
            text: `✅ Message posted (message_id: ${message.id}) ${destination}${workspaceLine}.`
          }],
        };
      } catch (error) {
        console.error("Error sending chat message:", error);
        return {
          content: [{
            type: "text",
            text: `Error sending chat message: ${error instanceof Error ? error.message : "Unknown error"}`
          }],
        };
      }
    }
  );
}
