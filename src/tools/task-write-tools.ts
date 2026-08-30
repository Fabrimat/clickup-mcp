import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CONFIG } from "../shared/config";
import { ACCOUNTS, ClickUpAccount, authedFetch, cuFetch, getRoute, registerRoute } from "../shared/accounts";
import { getCurrentUser } from "../shared/utils";
import { resolveTaskAccount } from "./task-tools";
import {
  applyCustomFieldValues,
  buildCreateCustomFieldEntry,
  buildCustomFieldValuePayload,
  getListCustomFields,
  resolveCustomFieldDefinition,
} from "../shared/custom-fields";
import {
  collectMarkdownImageSources,
  convertMarkdownToClickUpBlocks,
  normalizeImageDestinations,
  rewriteMarkdownImageUrls,
} from "../clickup-text";
import {
  ResolvedMarkdownImage,
  UploadedMarkdownImage,
  resolveMarkdownImages,
  toAttachmentMap,
  uploadResolvedImages,
} from "../shared/attachments";

/**
 * Shared wording for the image support of every markdown field in this file.
 * Kept in one place so the tools stay consistent about what a client may pass.
 */
/**
 * Shared wording for what markdown ClickUp comments can actually render.
 * Kept in one place so addComment and editComment stay consistent.
 */
const COMMENT_FORMATTING_HINT = [
  "FORMATTING: Headings, **bold**, *italic*, ~~strikethrough~~, `inline code`, code blocks, links, blockquotes, bullet/numbered/nested lists and checkboxes (- [ ] / - [x]) all render natively.",
  "TABLES ARE NOT SUPPORTED by ClickUp comments - a markdown table is automatically converted to a monospace code block, which is readable but plain. Prefer bold labels or lists over tables when writing comments.",
].join("\n");

const IMAGE_SUPPORT_HINT = [
  "IMAGES: Reference images with normal markdown - `![caption](/absolute/path/to/screenshot.png)`.",
  "This server runs locally, so a local file path is read and uploaded automatically - never inline a screenshot as base64 when a path exists, it costs orders of magnitude more tokens.",
  "Also accepted: `data:` URIs, http(s) URLs (downloaded and re-uploaded), and existing ClickUp attachment URLs (embedded as-is).",
  "The caption becomes the attachment filename, which is what ClickUp displays beneath the image - so write a caption that reads well.",
].join("\n");

/**
 * Phase 1 of image handling: parse the markdown and resolve every image source
 * (read files, download URLs, decode data URIs) WITHOUT writing anything.
 *
 * Throws when any reference is unusable, listing every broken source at once.
 * Nothing has been posted to ClickUp when this throws, so the caller's generic
 * error path returns the report and the client can fix the markdown and retry.
 */
async function resolveImagesOrAbort(
  markdown: string | undefined,
  abortNotice: string
): Promise<{ markdown: string; images: ResolvedMarkdownImage[] }> {
  if (!markdown) {
    return { markdown: markdown ?? "", images: [] };
  }

  // Normalise first, then use the same string for collecting and converting - the
  // sources must line up with what the converter later looks up.
  const normalized = normalizeImageDestinations(markdown);

  const sources = collectMarkdownImageSources(normalized);
  if (sources.length === 0) {
    return { markdown: normalized, images: [] };
  }

  const { resolved, failures } = await resolveMarkdownImages(sources);
  if (failures.length > 0) {
    throw new Error(
      [
        `${failures.length} image reference(s) could not be used, so ${abortNotice}:`,
        ...failures.map((failure) => `  - ${failure.src}: ${failure.error}`),
        `Fix or remove these image references and retry.`,
      ].join("\n")
    );
  }

  return { markdown: normalized, images: resolved };
}

/**
 * Phase 2: upload the resolved images to the task.
 *
 * Throws on the first upload failure. Everything uploaded before the failure is
 * listed with its CDN URL so a retry can reference those URLs directly (existing
 * ClickUp URLs are embedded without re-uploading).
 */
async function uploadImagesOrAbort(
  taskId: string,
  images: ResolvedMarkdownImage[],
  account: ClickUpAccount,
  abortNotice: string
): Promise<UploadedMarkdownImage[]> {
  if (images.length === 0) {
    return [];
  }

  const { uploaded, failure } = await uploadResolvedImages(taskId, images, account);
  if (failure) {
    const lines = [
      `Uploading image "${failure.src}" failed, so ${abortNotice}:`,
      `  ${failure.error}`,
    ];
    if (uploaded.length > 0) {
      lines.push(
        `${uploaded.length} image(s) were already uploaded to task ${taskId} before the failure - on retry, reference these URLs directly to avoid duplicate uploads:`,
        ...uploaded.map((u) => `  - ${u.attachment.name}: ${u.attachment.url}`)
      );
    }
    throw new Error(lines.join("\n"));
  }

  return uploaded;
}

/**
 * Echo a markdown field back without repeating inline base64 payloads.
 * Without this a single data-URI screenshot would be mirrored back into the
 * response, costing as many tokens again as it did going in.
 */
function summarizeMarkdownForEcho(markdown: string): string {
  return markdown.replace(
    /(!\[[^\]]*\]\()data:([^;,)]+)[^)]*(\))/g,
    (_match, prefix: string, mimeType: string, suffix: string) =>
      `${prefix}[inline ${mimeType} data]${suffix}`
  );
}

/** Report successfully attached images so the caller can verify and link to them */
function formatAttachedImages(uploaded: UploadedMarkdownImage[]): string[] {
  if (uploaded.length === 0) {
    return [];
  }
  return [
    `images_attached: ${uploaded.length}`,
    ...uploaded.map((u) => `  - ${u.attachment.name} (${u.attachment.url})`),
  ];
}

// Shared schemas for task parameters
const taskNameSchema = z.string().min(1).describe("The name/title of the task");
const taskPrioritySchema = z.enum(["urgent", "high", "normal", "low"]).optional().describe("Optional priority level");
const taskDueDateSchema = z.string().optional().describe("Optional due date as ISO date string (e.g., '2024-10-06T23:59:59+02:00')");
const taskStartDateSchema = z.string().optional().describe("Optional start date as ISO date string (e.g., '2024-10-06T09:00:00+02:00')");
const taskTimeEstimateSchema = z.number().optional().describe("Optional time estimate in hours (will be converted to milliseconds)");
const taskTagsSchema = z.array(z.string()).optional().describe("Optional array of tag names");
const taskPointsSchema = z.number().optional().describe("Optional sprint points value for the task (as configured on the list's sprint points feature)");

/**
 * Shared wording for the custom_fields param of createTask/updateTask.
 *
 * Deliberately generic about the value shape per field type: dropdowns take the
 * option name or its UUID, users take a user id, dates take an ISO string or epoch
 * ms, numbers/text take themselves - resolveCustomFieldDefinition/buildCustomField*
 * do the actual encoding and throw with concrete guidance when a value does not fit.
 */
const CUSTOM_FIELDS_HINT = [
  "Optional custom field values to set, keyed by field NAME or field UUID - either works, matched case-insensitively by name.",
  "Field names, ids, types and (for dropdowns/labels) their option names come from getListInfo or getTaskById (verbose mode) - look there first if unsure what a field expects.",
  "An unknown or ambiguous field name is rejected with the list of candidate field ids before anything is written - retry with the UUID in that case.",
].join("\n");

const taskCustomFieldsSchema = z.record(z.unknown()).optional().describe(CUSTOM_FIELDS_HINT);

export function registerTaskToolsWrite(server: McpServer, accountUsers: { account: ClickUpAccount; user: any }[]) {
  server.tool(
    "addComment",
    (() => {
      const descriptionBase = [
        "Adds a comment to a specific task.",
        "LINKING BEST PRACTICES:",
        "- Always reference related tasks using ClickUp URLs (https://app.clickup.com/t/TASK_ID)",
        "- Task URLs become live task references (chip with task name and status), so write them bare - any custom link text on a task URL is replaced by the live task name",
        "- Include task links when mentioning dependencies, related work, or follow-ups",
        "- Link to relevant lists, spaces, or other ClickUp entities when applicable",
        "PROGRESS UPDATES: Include current status, progress information, and next steps.",
        COMMENT_FORMATTING_HINT,
        IMAGE_SUPPORT_HINT,
        "IMAGE LAYOUT: An image inside a numbered list breaks ClickUp's numbering. Write walkthrough steps as bold lines with a blank line before and after the image instead (`**1. Open the login page**`).",
        "If external links are provided, verify they are publicly accessible and incorporate relevant information.",
        "Check the task's current status - if it's in 'backlog' or similar inactive states, suggest moving it to an active status like 'in progress' when work is being done."
      ];

      if (CONFIG.primaryLanguageHint && CONFIG.primaryLanguageHint.toLowerCase() !== 'en') {
        descriptionBase.splice(1, 0,
          `For optimal results, consider writing comments in '${CONFIG.primaryLanguageHint}' unless the task is already in another language.`);
      }

      return descriptionBase.join("\n");
    })(),
    {
      task_id: z.string().min(6).max(9).describe("The 6-9 character task ID to comment on"),
      comment: z.string().min(1).describe("The comment text to add to the task"),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    async ({ task_id, comment }) => {
      try {
        // Resolve and upload referenced images first - the fragments need the
        // attachment objects from the upload response, a bare URL renders as an
        // empty tile. Any image problem aborts BEFORE the comment is posted, so
        // the caller can fix the markdown and retry without creating duplicates.
        // Resolving images needs no account, so a broken reference is caught before
        // the (possibly probing, multi-account) task lookup below even happens.
        const abortNotice = "the comment was NOT posted";
        const { markdown, images } = await resolveImagesOrAbort(comment, abortNotice);
        const account = await resolveTaskAccount(task_id);
        const uploaded = await uploadImagesOrAbort(task_id, images, account, abortNotice);

        // Convert markdown to ClickUp formatted blocks
        const commentBlocks = convertMarkdownToClickUpBlocks(markdown, toAttachmentMap(uploaded));

        const requestBody = {
          comment: commentBlocks,
          notify_all: true
        };

        const response = await authedFetch(account, `https://api.clickup.com/api/v2/task/${task_id}/comment`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody)
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(`Error adding comment: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
        }

        const commentData = await response.json();

        return {
          content: [
            {
              type: "text" as const,
              text: [
                `Comment added successfully!`,
                `comment_id: ${commentData.id || 'N/A'}`,
                `task_id: ${task_id}`,
                ...(ACCOUNTS.length > 1 ? [`Workspace: ${account.name} (team_id: ${account.teamId})`] : []),
                `comment: ${summarizeMarkdownForEcho(comment)}`,
                `date: ${timestampToIso(commentData.date || Date.now())}`,
                `user: ${commentData.user?.username || 'Current user'}`,
                ...formatAttachedImages(uploaded),
              ].join('\n')
            }
          ],
        };

      } catch (error) {
        console.error('Error adding comment:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error adding comment: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "editComment",
    (() => {
      const descriptionBase = [
        "Replaces the full text of an existing task comment - use this to correct a comment you just posted instead of adding a follow-up comment.",
        "The new text REPLACES the old one completely, it is not appended. Anything worth keeping must be repeated in `comment`.",
        `GUARDRAILS: only comments written by the API token's own user can be edited, and only within ${CONFIG.commentEditWindowHours} hours of their creation. Older comments and other people's comments must be answered with a new comment via addComment.`,
        "ClickUp shows no 'edited' marker, so people who already read the comment will not notice the change - for anything that changes meaning after a discussion has started, prefer a follow-up comment.",
        "Editing does not reset the creation date, so the edit window does not get extended by editing.",
        COMMENT_FORMATTING_HINT,
        IMAGE_SUPPORT_HINT,
        "IMAGES ON EDIT: reading a comment (getTaskById) returns its images as markdown, so passing that text back keeps them - an existing ClickUp attachment URL is re-embedded without uploading again. Only an image whose markdown you drop disappears.",
        "Task URLs (https://app.clickup.com/t/TASK_ID) become live task references, and existing references are read back as such URLs - passing the text back keeps them.",
      ];

      if (CONFIG.primaryLanguageHint && CONFIG.primaryLanguageHint.toLowerCase() !== 'en') {
        descriptionBase.splice(1, 0,
          `For optimal results, consider writing comments in '${CONFIG.primaryLanguageHint}' unless the task is already in another language.`);
      }

      return descriptionBase.join("\n");
    })(),
    {
      task_id: z.string().min(6).max(9).describe("The 6-9 character ID of the task the comment belongs to - needed to locate the comment and to upload images"),
      comment_id: z.string().min(1).describe("The ID of the comment to edit, as returned by addComment or getTaskById"),
      comment: z.string().min(1).describe("The new comment text, replacing the previous text completely"),
    },
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    },
    async ({ task_id, comment_id, comment }) => {
      try {
        // Resolve the task's owning account once - findTaskComment and getCurrentUser
        // below both need to hit that same workspace.
        const account = await resolveTaskAccount(task_id);

        const [existing, userData] = await Promise.all([
          findTaskComment(task_id, comment_id, account),
          getCurrentUser(account),
        ]);

        assertCommentIsEditable(existing, userData.user.id);

        // Same pipeline as addComment - the undocumented rich `comment` array is
        // accepted by PUT too, so formatting and images survive an edit. Images are
        // resolved and uploaded before the PUT, so a broken reference leaves the
        // existing comment untouched.
        const abortNotice = "the comment was NOT changed";
        const { markdown, images } = await resolveImagesOrAbort(comment, abortNotice);
        const uploaded = await uploadImagesOrAbort(task_id, images, account, abortNotice);

        const commentBlocks = convertMarkdownToClickUpBlocks(markdown, toAttachmentMap(uploaded));

        // Only `comment` is sent: sending `comment_text` alongside it appends that
        // string to the blocks instead of being ignored.
        const response = await authedFetch(account, `https://api.clickup.com/api/v2/comment/${comment_id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ comment: commentBlocks })
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(`Error editing comment: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
        }

        return {
          content: [
            {
              type: "text" as const,
              text: [
                `Comment edited successfully!`,
                `comment_id: ${comment_id}`,
                `task_id: ${task_id}`,
                ...(ACCOUNTS.length > 1 ? [`Workspace: ${account.name} (team_id: ${account.teamId})`] : []),
                `task_url: https://app.clickup.com/t/${task_id}`,
                `created: ${timestampToIso(existing.date)} (unchanged by the edit)`,
                `previous_text: ${existing.comment_text || '(no plain text available)'}`,
                `new_comment: ${summarizeMarkdownForEcho(comment)}`,
                ...formatAttachedImages(uploaded),
              ].join('\n')
            }
          ],
        };

      } catch (error) {
        console.error('Error editing comment:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error editing comment: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "deleteComment",
    [
      "Permanently deletes a task comment. This cannot be undone.",
      `GUARDRAILS: identical to editComment - only comments written by the API token's own user can be deleted, and only within ${CONFIG.commentEditWindowHours} hours of their creation. Older comments and other people's comments must be left alone (or answered with a new comment via addComment).`,
      "Prefer editComment over deleteComment when the goal is to correct a mistake - deleting loses the comment (and its replies, if any) entirely, editing keeps the thread intact.",
    ].join("\n"),
    {
      task_id: z.string().min(6).max(9).describe("The 6-9 character ID of the task the comment belongs to - needed to locate the comment, since ClickUp has no endpoint to look up a comment by id alone"),
      comment_id: z.string().min(1).describe("The ID of the comment to delete, as returned by addComment or getTaskById"),
    },
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    async ({ task_id, comment_id }) => {
      try {
        // Same guard-rail pipeline as editComment: only the token owner's own recent
        // comments may be touched. There is no GET /comment/{id}, so the task's
        // comment list is the only way to learn the author and age of this comment.
        const account = await resolveTaskAccount(task_id);

        const [existing, userData] = await Promise.all([
          findTaskComment(task_id, comment_id, account),
          getCurrentUser(account),
        ]);

        assertCommentIsEditable(existing, userData.user.id);

        const response = await authedFetch(account, `https://api.clickup.com/api/v2/comment/${comment_id}`, {
          method: 'DELETE',
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(`Error deleting comment: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
        }

        return {
          content: [
            {
              type: "text" as const,
              text: [
                `Comment deleted successfully!`,
                `comment_id: ${comment_id}`,
                `task_id: ${task_id}`,
                ...(ACCOUNTS.length > 1 ? [`Workspace: ${account.name} (team_id: ${account.teamId})`] : []),
                `task_url: https://app.clickup.com/t/${task_id}`,
                `deleted_text: ${existing.comment_text || '(no plain text available)'}`,
              ].join('\n')
            }
          ],
        };

      } catch (error) {
        console.error('Error deleting comment:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error deleting comment: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "updateTask",
    (() => {
      const descriptionBase = [
        "Updates various aspects of an existing task including dependencies and relationships.",
        "ALWAYS include the task URL (https://app.clickup.com/t/TASK_ID) when updating or referencing tasks.",
        "Use getListInfo first to see valid status options.",
        "SAFETY FEATURE: Description updates are APPEND-ONLY to prevent data loss - existing content is preserved.",
        "STATUS UPDATES: Use the `addComment` tool for progress reports, work logs, and status updates rather than the task description.",
        IMAGE_SUPPORT_HINT,
        "Task descriptions should contain requirements, specifications, and core task information.",
        "LINKING IN DESCRIPTIONS: When appending descriptions, include links to related tasks, lists, or external resources.",
        "IMPORTANT: When updating tasks (especially when booking time or adding progress), ensure the status makes sense for the work being done - tasks in 'backlog' or 'closed' states usually shouldn't have active work.",
        "Suggest appropriate status transitions and always provide the clickable task URL in responses.",
        "CUSTOM FIELDS: `custom_fields` sets values on existing custom fields (name or UUID keyed) - each one costs its own API call, so unknown/ambiguous names are rejected up front instead of failing midway. Use getTaskById on this task first to see which fields it has. Pass `null` for a field to CLEAR it instead of setting a value.",
        "ASSIGNEES: `assignees` only ADDS assignees, it never removes any - use `remove_assignees` to take people off the task."
      ];

      if (CONFIG.primaryLanguageHint && CONFIG.primaryLanguageHint.toLowerCase() !== 'en') {
        descriptionBase.splice(1, 0,
          `For optimal results, consider writing task names and descriptions in '${CONFIG.primaryLanguageHint}' unless the task is already in another language.`);
      }

      return descriptionBase.join("\n");
    })(),
    {
      task_id: z.string().min(6).max(9).describe("The 6-9 character task ID to update"),
      name: taskNameSchema.optional(),
      append_description: z.string().optional().describe("Optional markdown content to APPEND to existing task description (preserves existing content for safety)"),
      status: z.string().optional().describe("Optional new status name - use getListInfo to see valid options"),
      priority: taskPrioritySchema,
      due_date: taskDueDateSchema,
      start_date: taskStartDateSchema,
      time_estimate: taskTimeEstimateSchema,
      tags: taskTagsSchema.describe("Optional array of tag names (will replace existing tags)"),
      parent_task_id: z.string().optional().describe("Optional parent task ID to change parent/child relationships"),
      assignees: z.array(z.string()).optional().describe(createAssigneeDescription(accountUsers)),
      remove_assignees: z.array(z.string()).optional().describe("Optional array of user IDs to remove from the task's assignees. Independent of `assignees` (which only adds) - pass both to add some and remove others in the same call"),
      waiting_on: z.array(z.string()).optional().describe("Optional array of task IDs that this task should wait on (will replace existing waiting_on relationships)"),
      blocking: z.array(z.string()).optional().describe("Optional array of task IDs that this task should block. Note: This creates dependencies FROM those tasks TO this task (those tasks will wait on this one)"),
      linked_tasks: z.array(z.string()).optional().describe("Optional array of task IDs to link as related tasks without blocking (will replace existing linked tasks)"),
      dependency_type: z.union([z.literal(0), z.literal(1)]).optional().describe("Optional dependency kind applied when adding to `blocking`/`waiting_on`: 1 = waiting-on/blocking (default, today's behaviour), 0 = plain linked-style dependency. Does not affect `linked_tasks`, which always uses ClickUp's separate link relationship"),
      points: taskPointsSchema,
      custom_fields: taskCustomFieldsSchema,
    },
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    },
    async ({ task_id, name, append_description, status, priority, due_date, start_date, time_estimate, tags, parent_task_id, assignees, remove_assignees, blocking, waiting_on, linked_tasks, dependency_type, points, custom_fields }) => {
      try {
        // Get task details including current markdown description - this also tells
        // us which account owns the task, so every subsequent call below reuses it
        // instead of probing again.
        const taskResponse = await cuFetch(
          `https://api.clickup.com/api/v2/task/${task_id}?include_markdown_description=true`,
          undefined,
          `task:${task_id}`
        );

        if (!taskResponse.ok) {
          throw new Error(`Error fetching task: ${taskResponse.status} ${taskResponse.statusText}`);
        }

        const taskData = await taskResponse.json();
        const account = getRoute(`task:${task_id}`)!;
        if (taskData.space?.id) {
          registerRoute(`space:${taskData.space.id}`, account);
        }
        if (taskData.list?.id) {
          registerRoute(`list:${taskData.list.id}`, account);
        }

        const userData = await getCurrentUser(account);

        // Resolve every custom field key/value BEFORE anything is mutated: an
        // unknown/ambiguous field name or an unencodable value must abort the whole
        // call, the same way a broken image reference does below - a partially
        // applied update (task fields yes, custom fields no, or vice versa) would be
        // a confusing half-success. Definitions are promise-cached for 60s, so this
        // costs one extra GET at most.
        let customFieldDefinitions: any[] | undefined;
        if (custom_fields !== undefined && Object.keys(custom_fields).length > 0) {
          customFieldDefinitions = await getListCustomFields(taskData.list.id);
          for (const [key, value] of Object.entries(custom_fields)) {
            const definition = resolveCustomFieldDefinition(customFieldDefinitions, key);
            // `null` means "clear this field" - applyCustomFieldValues routes that to a
            // DELETE below, so it must NOT be run through the value encoder: that throws
            // on purpose for null (it only knows how to encode a value to POST), which
            // would make the clear path unreachable. Only a real value needs this
            // up-front encodability check; the key itself is still resolved above so an
            // unknown/ambiguous field name is still rejected before anything mutates.
            if (value !== null) {
              buildCustomFieldValuePayload(definition, value); // throws on read-only type / unencodable value; result discarded, recomputed by applyCustomFieldValues below
            }
          }
        }

        // Resolve and upload description images FIRST - an image problem must
        // abort before dependencies, tags or the task itself are touched, so the
        // caller can fix the markdown and retry the whole call cleanly.
        let appendedDescription: string | undefined;
        let uploadedImages: UploadedMarkdownImage[] = [];
        if (append_description) {
          const abortNotice = "the task was NOT updated";
          const prepared = await resolveImagesOrAbort(append_description, abortNotice);
          uploadedImages = await uploadImagesOrAbort(task_id, prepared.images, account, abortNotice);
          // Descriptions render plain markdown, so no image fragments are involved
          // here - the local paths are simply swapped for the CDN URLs.
          appendedDescription = rewriteMarkdownImageUrls(
            prepared.markdown,
            toAttachmentMap(uploadedImages)
          );
        }

        // Handle dependencies separately since they need individual API calls
        let dependencyUpdateResults: string[] = [];
        if (blocking !== undefined || waiting_on !== undefined || linked_tasks !== undefined) {
          const dependencyResults = await updateTaskDependencies(
            task_id,
            taskData,
            { blocking, waiting_on, linked_tasks, dependency_type },
            account
          );
          dependencyUpdateResults = dependencyResults;
        }

        // Handle tags separately since they need individual API calls
        let tagUpdateResults: string[] = [];
        if (tags !== undefined) {
          // Get current tags
          const currentTags = taskData.tags?.map((t: any) => t.name) || [];
          const tagsToAdd = tags.filter(tag => !currentTags.includes(tag));
          const tagsToRemove = currentTags.filter((tag: string) => !tags.includes(tag));

          // Add new tags
          for (const tagName of tagsToAdd) {
            try {
              const addTagResponse = await authedFetch(
                account,
                `https://api.clickup.com/api/v2/task/${task_id}/tag/${encodeURIComponent(tagName)}`,
                { method: 'POST' }
              );
              if (!addTagResponse.ok) {
                console.error(`Failed to add tag "${tagName}": ${addTagResponse.status}`);
                tagUpdateResults.push(`Failed to add tag: ${tagName}`);
              }
            } catch (error) {
              console.error(`Error adding tag "${tagName}":`, error);
              tagUpdateResults.push(`Error adding tag: ${tagName}`);
            }
          }

          // Remove old tags
          for (const tagName of tagsToRemove) {
            try {
              const removeTagResponse = await authedFetch(
                account,
                `https://api.clickup.com/api/v2/task/${task_id}/tag/${encodeURIComponent(tagName)}`,
                { method: 'DELETE' }
              );
              if (!removeTagResponse.ok) {
                console.error(`Failed to remove tag "${tagName}": ${removeTagResponse.status}`);
                tagUpdateResults.push(`Failed to remove tag: ${tagName}`);
              }
            } catch (error) {
              console.error(`Error removing tag "${tagName}":`, error);
              tagUpdateResults.push(`Error removing tag: ${tagName}`);
            }
          }
        }

        // Handle append-only description update with markdown support
        let finalDescription: string | undefined;
        if (appendedDescription !== undefined) {
          const currentDescription = taskData.markdown_description || "";
          const timestamp = new Date().toISOString().split('T')[0]; // YYYY-MM-DD format
          const separator = currentDescription.trim() ? "\n\n---\n" : "";
          finalDescription = currentDescription + separator + `**Edit (${timestamp}):** ${appendedDescription}`;
        }

        // Build update body without tags (they're handled separately)
        const updateBody = buildTaskRequestBody({
          name, status, priority, due_date, start_date, time_estimate, parent_task_id, assignees, points
        });

        // Add markdown description if we have content to append
        if (finalDescription !== undefined) {
          updateBody.markdown_description = finalDescription;
        }

        // Handle assignees for updates (different from creates): `assignees` adds,
        // `remove_assignees` removes - independent of each other so a caller can do
        // both in one call. Either one alone still needs the {add, rem} shape.
        if (assignees !== undefined || remove_assignees !== undefined) {
          updateBody.assignees = { add: assignees ?? [], rem: remove_assignees ?? [] };
        }

        // Check if there's anything to update (including tags, dependencies and
        // custom fields, which were/are handled separately)
        if (Object.keys(updateBody).length === 0 && tags === undefined && blocking === undefined && waiting_on === undefined && linked_tasks === undefined && customFieldDefinitions === undefined) {
          return {
            content: [
              {
                type: "text",
                text: "No updates provided. Please specify at least one field to update.",
              },
            ],
          };
        }

        // Update the task (if there are non-tag updates)
        let updatedTask = taskData;
        if (Object.keys(updateBody).length > 0) {
          const updateResponse = await authedFetch(account, `https://api.clickup.com/api/v2/task/${task_id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(updateBody)
          });

          if (!updateResponse.ok) {
            const errorData = await updateResponse.json().catch(() => ({}));
            throw new Error(`Error updating task: ${updateResponse.status} ${updateResponse.statusText} - ${JSON.stringify(errorData)}`);
          }

          updatedTask = await updateResponse.json();
        }

        // Custom fields have no batch endpoint - one POST per field, strictly AFTER
        // the PUT above so a field-level API failure never gets confused with a
        // failure of the main update. Never throws: a failure on field 3 of 5 must
        // not lose the four that worked, hence the applied/warnings split.
        let customFieldResults: { applied: string[]; warnings: string[] } = { applied: [], warnings: [] };
        if (custom_fields !== undefined && customFieldDefinitions !== undefined) {
          customFieldResults = await applyCustomFieldValues(task_id, customFieldDefinitions, custom_fields, account);
        }

        // If only tags, dependencies or custom fields were updated, fetch the task
        // again to get the updated state
        if ((tags !== undefined || blocking !== undefined || waiting_on !== undefined || linked_tasks !== undefined || custom_fields !== undefined) && Object.keys(updateBody).length === 0) {
          const refreshResponse = await authedFetch(account, `https://api.clickup.com/api/v2/task/${task_id}`);
          if (refreshResponse.ok) {
            updatedTask = await refreshResponse.json();
          }
        }

        const responseLines = formatTaskResponse(updatedTask, 'updated', {
          name, append_description, status, priority, due_date, start_date, time_estimate, tags, parent_task_id, assignees, remove_assignees, blocking, waiting_on, linked_tasks, points
        }, userData, account);

        // Add dependency update results if any
        if (dependencyUpdateResults.length > 0) {
          responseLines.push('dependency_warnings: ' + dependencyUpdateResults.join('; '));
        }

        // Add tag update results if any
        if (tagUpdateResults.length > 0) {
          responseLines.push('tag_warnings: ' + tagUpdateResults.join('; '));
        }

        // Add custom field results if any - report both what worked and what didn't,
        // by name and id, the same way tag_warnings/dependency_warnings do.
        if (customFieldResults.applied.length > 0) {
          responseLines.push('custom_fields_updated: ' + customFieldResults.applied.join('; '));
        }
        if (customFieldResults.warnings.length > 0) {
          responseLines.push('custom_field_warnings: ' + customFieldResults.warnings.join('; '));
        }

        responseLines.push(...formatAttachedImages(uploadedImages));

        return {
          content: [
            {
              type: "text" as const,
              text: responseLines.join('\n')
            }
          ],
        };

      } catch (error) {
        console.error('Error updating task:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error updating task: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "createTask",
    (() => {
      const descriptionBase = [
        "Creates a new task in a specific list and assigns it to specified users (defaults to current user).",
        "CRITICAL LINKING REQUIREMENTS:",
        "- ALWAYS search for similar existing tasks first using searchTasks to avoid duplicates",
        "- Include links to related tasks in the description (format: https://app.clickup.com/t/TASK_ID)",
        "- Reference parent/child tasks, dependencies, and related work with clickable links",
        "- The response will include the new task's clickable URL - always share this link",
        "Use getListInfo first to understand the list context and available statuses.",
        "Task descriptions support full markdown formatting including **bold**, *italic*, lists, links, and code blocks.",
        IMAGE_SUPPORT_HINT,
        "BEST PRACTICE: Every task creation should result in sharing the clickable task URL for future reference.",
        "CUSTOM FIELDS: `custom_fields` values are set in the same call that creates the task (no extra API cost) - use getListInfo on the target list first to see which fields exist and what they expect. `null` is rejected here (nothing to clear on a task that doesn't exist yet) - just omit a field to leave it unset.",
        "CUSTOM TASK TYPES: if the workspace defines custom task types (e.g. an 'Account' type in a CRM space), pass its numeric `custom_item_id` to create the task as that type instead of the standard Task - check an existing task of the desired type (its custom_item_id) or the space's settings if unsure. Omitted defaults to the standard Task type."
      ];

      if (CONFIG.primaryLanguageHint && CONFIG.primaryLanguageHint.toLowerCase() !== 'en') {
        descriptionBase.splice(1, 0,
          `For optimal results, consider writing task names and descriptions in '${CONFIG.primaryLanguageHint}' unless specified otherwise or unless the context requires another language.`);
      }

      return descriptionBase.join("\n");
    })(),
    {
      list_id: z.string().min(1).describe("The ID of the list where the task will be created. Note: ClickUp API does not support moving tasks between lists after creation - this must be done manually in the ClickUp interface"),
      name: taskNameSchema,
      description: z.string().optional().describe("Optional markdown description for the task - supports full markdown formatting"),
      status: z.string().optional().describe("Optional status name - use getListInfo to see valid options"),
      priority: taskPrioritySchema,
      due_date: taskDueDateSchema,
      start_date: taskStartDateSchema,
      time_estimate: taskTimeEstimateSchema,
      tags: taskTagsSchema,
      parent_task_id: z.string().optional().describe("Optional parent task ID to create this as a subtask"),
      assignees: z.array(z.string()).optional().describe(createAssigneeDescription(accountUsers)),
      custom_item_id: z.number().optional().describe("Optional numeric id of a custom task type defined on this workspace (e.g. 'Account', 'Bug') - creates the task as that type instead of the standard Task. Omit for the standard Task type"),
      points: taskPointsSchema,
      custom_fields: taskCustomFieldsSchema,
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    },
    async ({ list_id, name, description, status, priority, due_date, start_date, time_estimate, tags, parent_task_id, assignees, custom_item_id, points, custom_fields }) => {
      try {
        // Resolve description images BEFORE creating the task: a broken reference
        // (missing file, dead URL, non-image) must not leave a half-finished task
        // behind. Uploading has to wait until the task exists, though - ClickUp
        // attachments always belong to a task. Resolving images needs no account, so
        // this also runs before the (possibly probing, multi-account) list lookup below.
        const { markdown: normalizedDescription, images } = await resolveImagesOrAbort(
          description,
          "the task was NOT created"
        );

        // The list determines the account - every call below (task creation, tags,
        // attachments, default assignee) has to use that same account.
        const account = await resolveListAccount(list_id);
        const userData = await getCurrentUser(account);
        const currentUserId = userData.user.id;

        // Resolve every custom field key/value BEFORE the create POST: a broken
        // reference (unknown/ambiguous name, unencodable value) must not leave a
        // half-finished task behind, same rule as the image resolution above. Unlike
        // updateTask, ClickUp's create endpoint accepts custom_fields directly, so a
        // successful resolution here costs nothing beyond the one definitions GET.
        let customFieldEntries: { id: string; value: any; value_options?: any }[] | undefined;
        const customFieldLabels: string[] = [];
        if (custom_fields !== undefined && Object.keys(custom_fields).length > 0) {
          const definitions = await getListCustomFields(list_id);
          customFieldEntries = Object.entries(custom_fields).map(([key, value]) => {
            const definition = resolveCustomFieldDefinition(definitions, key);
            // `null` means "clear this field" on updateTask (routed to a DELETE by
            // applyCustomFieldValues) - but a brand new task has nothing to clear, so
            // reject this deliberately here instead of letting it fall through to
            // buildCreateCustomFieldEntry's encoder, which would throw the update-only
            // "pass null through applyCustomFieldValues" message that makes no sense
            // at creation time.
            if (value === null) {
              throw new Error(
                `Custom field "${definition.name}" (field_id: ${definition.id}) was given null - there is nothing to clear on a task that does not exist yet. Omit this field from custom_fields to leave it unset, or set it via updateTask after creation.`
              );
            }
            customFieldLabels.push(`${definition.name} (field_id: ${definition.id})`);
            return buildCreateCustomFieldEntry(definition, value);
          });
        }

        const requestBody = buildTaskRequestBody({
          name, status, priority, due_date, start_date, time_estimate, tags, assignees, parent_task_id, points
        }, currentUserId);

        // Add markdown description if provided
        if (description) {
          requestBody.markdown_description = description;
        }

        if (custom_item_id !== undefined) {
          requestBody.custom_item_id = custom_item_id;
        }

        if (customFieldEntries !== undefined) {
          requestBody.custom_fields = customFieldEntries;
        }

        const response = await authedFetch(account, `https://api.clickup.com/api/v2/list/${list_id}/task`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody)
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          throw new Error(`Error creating task: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`);
        }

        const createdTask = await response.json();

        // Tags are omitted from the create body by buildTaskRequestBody because they
        // need the dedicated tag endpoints, so apply them here - the same way
        // updateTask does - otherwise the requested tags are silently dropped.
        const tagCreateResults: string[] = [];
        if (tags !== undefined && tags.length > 0) {
          for (const tagName of tags) {
            try {
              const addTagResponse = await authedFetch(
                account,
                `https://api.clickup.com/api/v2/task/${createdTask.id}/tag/${encodeURIComponent(tagName)}`,
                { method: 'POST' }
              );
              if (!addTagResponse.ok) {
                console.error(`Failed to add tag "${tagName}": ${addTagResponse.status}`);
                tagCreateResults.push(`Failed to add tag: ${tagName}`);
              }
            } catch (error) {
              console.error(`Error adding tag "${tagName}":`, error);
              tagCreateResults.push(`Error adding tag: ${tagName}`);
            }
          }
        }

        // Images can only be attached once the task exists, so the description is
        // written first with its original sources and then rewritten to the CDN URLs.
        // At this point every source resolved successfully - only the upload API
        // itself can still fail, and then the task already exists, so that is
        // reported as a warning instead of pretending the task was not created.
        const imageWarnings: string[] = [];
        const { uploaded, failure: uploadFailure } = await uploadResolvedImages(createdTask.id, images, account);
        if (uploadFailure) {
          console.error(`Failed to attach image "${uploadFailure.src}": ${uploadFailure.error}`);
          imageWarnings.push(
            `WARNING: the task was created, but uploading image "${uploadFailure.src}" failed: ${uploadFailure.error}`,
            `The description still references the original image source. Fix the problem and add the image via updateTask.`
          );
        }
        const attachmentMap = toAttachmentMap(uploaded);
        if (description && attachmentMap.size > 0) {
          const rewritten = rewriteMarkdownImageUrls(normalizedDescription, attachmentMap);
          if (rewritten !== description) {
            const descriptionResponse = await authedFetch(account, `https://api.clickup.com/api/v2/task/${createdTask.id}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ markdown_description: rewritten })
            });
            if (!descriptionResponse.ok) {
              // The task itself exists - report the problem instead of failing the call.
              console.error(`Failed to write image URLs into description: ${descriptionResponse.status}`);
              imageWarnings.push(
                `WARNING: description update failed (${descriptionResponse.status} ${descriptionResponse.statusText}) - the images are attached to the task but not embedded in the description`
              );
            }
          }
        }

        const responseLines = formatTaskResponse(createdTask, 'created', {
          list_id, name, description, status, priority, due_date, start_date, time_estimate, tags, parent_task_id, assignees, custom_item_id, points
        }, userData, account);

        responseLines.push(...formatAttachedImages(uploaded));
        responseLines.push(...imageWarnings);
        if (tagCreateResults.length > 0) {
          responseLines.push('tag_warnings: ' + tagCreateResults.join('; '));
        }
        if (customFieldLabels.length > 0) {
          responseLines.push('custom_fields_set: ' + customFieldLabels.join('; '));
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
        console.error('Error creating task:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error creating task: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );
}

// Write-specific utility functions

/**
 * Resolve the account that owns a list, registering the route (and its space) as a
 * side effect so later calls in the same flow skip the probe.
 *
 * With a single account this never touches the network - `getRoute` short-circuits to
 * the only configured account. With several, and no route known yet, one GET on the
 * list is enough to learn the owner.
 */
async function resolveListAccount(listId: string): Promise<ClickUpAccount> {
  const cached = getRoute(`list:${listId}`);
  if (cached) {
    return cached;
  }

  const response = await cuFetch(
    `https://api.clickup.com/api/v2/list/${listId}`,
    undefined,
    `list:${listId}`
  );
  if (!response.ok) {
    throw new Error(`Error resolving list ${listId}: ${response.status} ${response.statusText}`);
  }
  const list = await response.json();
  const account = getRoute(`list:${listId}`);
  if (!account) {
    throw new Error(`Could not determine the workspace of list ${listId}`);
  }
  if (list.space?.id) {
    registerRoute(`space:${list.space.id}`, account);
  }
  return account;
}

/**
 * Personalised for the common single-account setup; generic once several workspaces
 * are configured, since the default assignee then depends on which workspace the
 * target list/task belongs to - only known once the tool actually runs.
 */
function createAssigneeDescription(accountUsers: { account: ClickUpAccount; user: any }[]): string {
  if (accountUsers.length > 1) {
    return "Optional array of user IDs to assign to the task (defaults to the current user of the task's workspace)";
  }
  const user = accountUsers[0].user;
  return `Optional array of user IDs to assign to the task (defaults to current user: ${user.username} (${user.id}))`;
}

function convertPriorityToNumber(priority: string): number {
  switch (priority) {
    case "urgent": return 1;
    case "high": return 2;
    case "normal": return 3;
    case "low": return 4;
    default: return 3;
  }
}

function convertPriorityToString(priority: number): string {
  const priorityMap = { 1: 'urgent', 2: 'high', 3: 'normal', 4: 'low' };
  return priorityMap[priority as keyof typeof priorityMap] || 'unknown';
}

function formatTimeEstimate(hours: number): string {
  const displayHours = Math.floor(hours);
  const displayMinutes = Math.round((hours - displayHours) * 60);
  return displayHours > 0 ? `${displayHours}h ${displayMinutes}m` : `${displayMinutes}m`;
}

/** A task comment as returned by GET /api/v2/task/{task_id}/comment */
interface ExistingComment {
  id: string;
  date: string;
  comment_text?: string;
  user?: { id?: number | string; username?: string };
  reply_count?: number;
}

/** Cursor into the comment list: the date and id of the last comment of the previous page */
interface CommentPageCursor {
  start: string;
  startId: string;
}

/**
 * Never page further back than this. A generous edit window would otherwise walk
 * the entire comment history of a busy ticket and eat the 100 calls/minute budget.
 */
const MAX_COMMENT_PAGES = 10;

/** One page of task comments, newest first, 25 per page */
async function fetchCommentPage(
  taskId: string,
  account: ClickUpAccount,
  cursor?: CommentPageCursor
): Promise<ExistingComment[]> {
  // Note there is no `start_date` parameter - passing one is silently ignored.
  // Older pages are reached with `start` + `start_id` of the previous page's last entry.
  const query = cursor
    ? `?${new URLSearchParams({ start: cursor.start, start_id: cursor.startId })}`
    : "";

  const response = await authedFetch(account, `https://api.clickup.com/api/v2/task/${taskId}/comment${query}`);

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(
      `Error loading comments of task ${taskId}: ${response.status} ${response.statusText} - ${JSON.stringify(errorData)}`
    );
  }

  const data = await response.json();
  return Array.isArray(data.comments) ? data.comments : [];
}

/**
 * Load a single comment of a task.
 *
 * ClickUp has no `GET /comment/{id}`, so the task's comment list is the only way
 * to learn a comment's author and age - both of which editComment and deleteComment
 * have to check before touching anything.
 *
 * The list returns the 25 newest comments per page, so a busy ticket needs paging
 * to reach the wanted comment. Paging stops as soon as a page ends outside the edit
 * window: everything older would be refused anyway, which keeps this to a single
 * request in the normal case.
 *
 * Note the list only contains top-level comments; replies inside a thread live
 * behind `/comment/{parent_id}/reply` and are therefore not editable here.
 */
async function findTaskComment(taskId: string, commentId: string, account: ClickUpAccount): Promise<ExistingComment> {
  const oldestEditableDate = Date.now() - CONFIG.commentEditWindowHours * 60 * 60 * 1000;

  let cursor: CommentPageCursor | undefined;
  let checked = 0;
  let pages = 0;
  let sawThreadedReplies = false;

  while (pages < MAX_COMMENT_PAGES) {
    const page = await fetchCommentPage(taskId, account, cursor);
    pages++;
    if (page.length === 0) {
      break;
    }

    const match = page.find((entry) => String(entry.id) === String(commentId));
    if (match) {
      return match;
    }

    checked += page.length;
    sawThreadedReplies ||= page.some((entry) => (entry.reply_count ?? 0) > 0);

    // Comments come back newest first, so once a page runs past the edit window
    // there is nothing editable further back.
    const oldest = page[page.length - 1];
    if (Number(oldest.date) < oldestEditableDate) {
      break;
    }
    cursor = { start: String(oldest.date), startId: String(oldest.id) };
  }

  const threadedHint = sawThreadedReplies
    ? " This task has threaded replies, and replies inside a thread cannot be edited - answer them with a new comment instead."
    : "";
  throw new Error(
    `Comment ${commentId} was not found on task ${taskId} (${checked} top-level comment(s) checked across ${pages} page(s), newest first).${threadedHint}`
  );
}

/**
 * The whole safety model of editComment and deleteComment.
 *
 * ClickUp cannot tell "written through this MCP" from "written by the token owner
 * in the web UI" - both carry the same user id - so the author check only keeps
 * other people's comments safe, and the time window is what keeps the tools from
 * rewriting/erasing history.
 */
function assertCommentIsEditable(comment: ExistingComment, currentUserId: number | string): void {
  const windowHours = CONFIG.commentEditWindowHours;
  if (!(windowHours > 0)) {
    throw new Error(
      `Editing comments is disabled (CLICKUP_COMMENT_EDIT_WINDOW_HOURS=${windowHours}). Add a new comment instead.`
    );
  }

  if (String(comment.user?.id ?? '') !== String(currentUserId)) {
    throw new Error(
      `Comment ${comment.id} was written by ${comment.user?.username || 'someone else'} (user_id: ${comment.user?.id ?? 'unknown'}), not by the current user (user_id: ${currentUserId}). Only your own comments can be edited - reply with a new comment instead.`
    );
  }

  const ageHours = (Date.now() - Number(comment.date)) / (1000 * 60 * 60);
  if (ageHours > windowHours) {
    throw new Error(
      `Comment ${comment.id} was created ${ageHours.toFixed(1)} hours ago (${timestampToIso(comment.date)}), which is outside the ${windowHours} hour edit window. Add a new comment instead of rewriting an old one.`
    );
  }
}

/**
 * Formats timestamp to ISO string with local timezone (not UTC)
 */
function timestampToIso(timestamp: number | string): string {
  const date = new Date(+timestamp);

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');

  // Calculate timezone offset
  const offset = date.getTimezoneOffset();
  const offsetHours = Math.floor(Math.abs(offset) / 60);
  const offsetMinutes = Math.abs(offset) % 60;
  const sign = offset <= 0 ? '+' : '-';
  const timezoneOffset = sign + String(offsetHours).padStart(2, '0') + ':' + String(offsetMinutes).padStart(2, '0');

  return `${year}-${month}-${day}T${hours}:${minutes}${timezoneOffset}`;
}

function buildTaskRequestBody(params: {
  name?: string;
  description?: string;
  status?: string;
  priority?: string;
  due_date?: string;
  start_date?: string;
  time_estimate?: number;
  tags?: string[];
  assignees?: string[];
  parent_task_id?: string;
  points?: number;
}, currentUserId?: string): any {
  const requestBody: any = {};

  if (params.name !== undefined) {
    requestBody.name = params.name;
  }

  if (params.status !== undefined) {
    requestBody.status = params.status;
  }

  if (params.priority !== undefined) {
    requestBody.priority = convertPriorityToNumber(params.priority);
  }

  if (params.due_date !== undefined) {
    requestBody.due_date = new Date(params.due_date).getTime();
  }

  if (params.start_date !== undefined) {
    requestBody.start_date = new Date(params.start_date).getTime();
  }

  if (params.time_estimate !== undefined) {
    requestBody.time_estimate = Math.round(params.time_estimate * 60 * 60 * 1000);
  }

  // Tags are handled separately via dedicated API endpoints
  // Do not include in the update request body

  if (params.assignees !== undefined) {
    requestBody.assignees = params.assignees;
  } else if (currentUserId) {
    requestBody.assignees = [currentUserId];
  }

  if (params.parent_task_id !== undefined) {
    requestBody.parent = params.parent_task_id;
  }

  if (params.points !== undefined) {
    requestBody.points = params.points;
  }

  return requestBody;
}

// Helper function to manage task dependencies
async function updateTaskDependencies(
  taskId: string,
  taskData: any,
  dependencies: {
    blocking?: string[];
    waiting_on?: string[];
    linked_tasks?: string[];
    dependency_type?: 0 | 1;
  },
  account: ClickUpAccount
): Promise<string[]> {
  const errors: string[] = [];
  // 1 = waiting-on/blocking (today's default), 0 = plain linked-style dependency.
  const dependencyType = dependencies.dependency_type ?? 1;

  // Get current dependencies
  const currentBlocking = taskData.blocking?.map((dep: any) => dep.id) || [];
  const currentWaitingOn = taskData.waiting_on?.map((dep: any) => dep.id) || [];
  const currentLinked = taskData.linked_tasks?.map((task: any) => task.id) || [];

  // Helper function to make dependency API calls
  async function modifyDependency(
    operation: 'add' | 'remove',
    type: 'blocking' | 'waiting_on' | 'linked',
    fromTaskId: string,
    toTaskId: string,
    dependsOn: string
  ): Promise<void> {
    try {
      let url: string;
      let options: RequestInit;

      if (type === 'linked') {
        // Linked tasks use a different endpoint
        url = `https://api.clickup.com/api/v2/task/${fromTaskId}/link/${toTaskId}`;
        options = { method: operation === 'add' ? 'POST' : 'DELETE' };
      } else {
        // Dependencies (blocking/waiting_on)
        if (operation === 'add') {
          url = `https://api.clickup.com/api/v2/task/${fromTaskId}/dependency`;
          options = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              depends_on: dependsOn,
              dependency_type: dependencyType
            })
          };
        } else {
          // Remove dependency
          url = `https://api.clickup.com/api/v2/task/${fromTaskId}/dependency?depends_on=${dependsOn}`;
          options = { method: 'DELETE' };
        }
      }

      const response = await authedFetch(account, url, options);
      if (!response.ok) {
        const action = operation === 'add' ? 'add' : 'remove';
        const typeLabel = type === 'linked' ? 'link' : type.replace('_', ' ');
        console.error(`Failed to ${action} ${typeLabel} "${toTaskId}": ${response.status}`);
        errors.push(`Failed to ${action} ${typeLabel}: ${toTaskId}`);
      }
    } catch (error) {
      const action = operation === 'add' ? 'adding' : 'removing';
      const typeLabel = type === 'linked' ? 'link' : type.replace('_', ' ');
      console.error(`Error ${action} ${typeLabel} "${toTaskId}":`, error);
      errors.push(`Error ${action} ${typeLabel}: ${toTaskId}`);
    }
  }

  // Process blocking dependencies (tasks that should depend on this task)
  if (dependencies.blocking !== undefined) {
    const toAdd = dependencies.blocking.filter(id => !currentBlocking.includes(id));
    const toRemove = currentBlocking.filter((id: string) => !dependencies.blocking!.includes(id));

    // To make another task depend on this one, add dependency FROM that task TO this task
    for (const depTaskId of toAdd) {
      await modifyDependency('add', 'blocking', depTaskId, depTaskId, taskId);
    }
    for (const depTaskId of toRemove) {
      await modifyDependency('remove', 'blocking', depTaskId, depTaskId, taskId);
    }
  }

  // Process waiting_on dependencies
  if (dependencies.waiting_on !== undefined) {
    const toAdd = dependencies.waiting_on.filter(id => !currentWaitingOn.includes(id));
    const toRemove = currentWaitingOn.filter((id: string) => !dependencies.waiting_on!.includes(id));

    for (const depTaskId of toAdd) {
      await modifyDependency('add', 'waiting_on', taskId, depTaskId, depTaskId);
    }
    for (const depTaskId of toRemove) {
      await modifyDependency('remove', 'waiting_on', taskId, depTaskId, depTaskId);
    }
  }

  // Process linked tasks
  if (dependencies.linked_tasks !== undefined) {
    const toAdd = dependencies.linked_tasks.filter(id => !currentLinked.includes(id));
    const toRemove = currentLinked.filter((id: string) => !dependencies.linked_tasks!.includes(id));

    for (const linkedTaskId of toAdd) {
      await modifyDependency('add', 'linked', taskId, linkedTaskId, linkedTaskId);
    }
    for (const linkedTaskId of toRemove) {
      await modifyDependency('remove', 'linked', taskId, linkedTaskId, linkedTaskId);
    }
  }

  return errors;
}

function formatTaskResponse(task: any, operation: 'created' | 'updated', params: any, userData: any, account: ClickUpAccount): string[] {
  const responseLines = [
    `Task ${operation} successfully!`,
    `task_id: ${task.id}`,
    ...(ACCOUNTS.length > 1 ? [`Workspace: ${account.name} (team_id: ${account.teamId})`] : []),
    `name: ${task.name}`,
    ...(operation === 'created' ? [`url: ${task.url}`] : []),
    `status: ${task.status?.status || 'Unknown'}`,
    `assignees: ${task.assignees?.map((a: any) => `${a.username} (${a.id})`).join(', ') || 'None'}`,
    ...(operation === 'created' && params.list_id ? [`list_id: ${params.list_id}`] : []),
    ...(operation === 'updated' ? [
      `updated_by: ${userData.user.username} (${userData.user.id})`,
      `updated_at: ${timestampToIso(Date.now())}`
    ] : [])
  ];

  if (params.priority !== undefined || task.priority) {
    const priority = task.priority ? convertPriorityToString(task.priority.priority) :
                    params.priority ? params.priority : 'unknown';
    responseLines.push(`priority: ${priority}`);
  }

  if (params.due_date !== undefined) {
    responseLines.push(`due_date: ${params.due_date}`);
  }

  if (params.start_date !== undefined) {
    responseLines.push(`start_date: ${params.start_date}`);
  }

  if (params.time_estimate !== undefined) {
    responseLines.push(`time_estimate: ${formatTimeEstimate(params.time_estimate)}`);
  }

  if (params.tags !== undefined && params.tags.length > 0) {
    responseLines.push(`tags: ${params.tags.join(', ')}`);
  }

  if (params.parent_task_id !== undefined) {
    responseLines.push(`parent_task_id: ${params.parent_task_id}`);
  }

  if (params.blocking !== undefined && params.blocking.length > 0) {
    responseLines.push(`blocking: ${params.blocking.join(', ')}`);
  }

  if (params.waiting_on !== undefined && params.waiting_on.length > 0) {
    responseLines.push(`waiting_on: ${params.waiting_on.join(', ')}`);
  }

  if (params.linked_tasks !== undefined && params.linked_tasks.length > 0) {
    responseLines.push(`linked_tasks: ${params.linked_tasks.join(', ')}`);
  }

  if (params.points !== undefined) {
    responseLines.push(`points: ${params.points}`);
  }

  if (operation === 'created' && params.custom_item_id !== undefined) {
    responseLines.push(`custom_item_id: ${params.custom_item_id}`);
  }

  if (operation === 'updated' && params.remove_assignees !== undefined && params.remove_assignees.length > 0) {
    responseLines.push(`removed_assignees: ${params.remove_assignees.join(', ')}`);
  }

  return responseLines;
}
