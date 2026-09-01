import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import Fuse from "fuse.js";
import { ACCOUNTS, authedFetch, ClickUpAccount, cuFetch, getRoute, registerRoute } from "../shared/accounts";
import { generateDocumentUrl, getSpaceDetails, performMultiTermSearch } from "../shared/utils";

/**
 * Helper function to recursively extract all pages from nested page structure
 */
function extractAllPages(pageGroup: any): any[] {
  const allPages = [];

  // Add the page itself
  allPages.push({
    id: pageGroup.id,
    name: pageGroup.name,
    doc_id: pageGroup.doc_id,
    parent_page_id: pageGroup.parent_page_id || null
  });

  // Recursively add nested pages
  if (pageGroup.pages && Array.isArray(pageGroup.pages)) {
    pageGroup.pages.forEach((nestedPage: any) => {
      allPages.push(...extractAllPages(nestedPage));
    });
  }

  return allPages;
}

/**
 * Helper function to display page hierarchy with proper indentation
 */
function displayPageHierarchy(pageGroup: any, currentPageId: string, depth: number = 0): string[] {
  const result = [];
  const indent = '  '.repeat(depth); // 2 spaces per level
  const isCurrentPage = pageGroup.id === currentPageId;
  const prefix = isCurrentPage ? '▶️ ' : '   ';
  const pageIndicator = isCurrentPage ? ' ← **Currently viewing**' : '';

  // Display this page
  result.push(`${indent}${prefix}${pageGroup.name} (${pageGroup.id})${pageIndicator}`);

  // Recursively display nested pages
  if (pageGroup.pages && Array.isArray(pageGroup.pages)) {
    pageGroup.pages.forEach((nestedPage: any) => {
      result.push(...displayPageHierarchy(nestedPage, currentPageId, depth + 1));
    });
  }

  return result;
}

/**
 * Resolves which account owns the parent (space or list) a new document is being
 * created in. Both branches short-circuit to a free getRoute() lookup - with a
 * single account that always resolves immediately without an extra request. Only
 * with several accounts and an unrouted parent does this cost one extra call.
 */
async function resolveParentAccount(
  space_id?: string,
  list_id?: string
): Promise<{ account: ClickUpAccount; usedFallback: boolean }> {
  if (space_id) {
    let account = getRoute(`space:${space_id}`);
    if (!account) {
      await getSpaceDetails(space_id).catch(() => undefined);
      account = getRoute(`space:${space_id}`);
    }
    return account ? { account, usedFallback: false } : { account: ACCOUNTS[0], usedFallback: true };
  }
  if (list_id) {
    let account = getRoute(`list:${list_id}`);
    if (!account) {
      const response = await cuFetch(
        `https://api.clickup.com/api/v2/list/${list_id}`,
        undefined,
        `list:${list_id}`
      );
      if (response.ok) {
        account = getRoute(`list:${list_id}`);
      }
    }
    return account ? { account, usedFallback: false } : { account: ACCOUNTS[0], usedFallback: true };
  }
  return { account: ACCOUNTS[0], usedFallback: true };
}

// Cache for the per-account doc listing used by searchDocuments. Keyed by teamId, and
// caches the PROMISE (not the resolved array) so concurrent searchDocuments calls that
// land before the first request finishes share it instead of each firing their own.
const docListingCache = new Map<string, Promise<any[]>>();

/**
 * Lists every doc visible to one account, tagging each with the account that owns it
 * (both for display and so results can registerRoute() themselves).
 *
 * There is no server-side text search on this endpoint, so searchDocuments matches
 * client-side over this listing. Capped at 2 pages (200 docs) per account to keep the
 * fan-out bounded against the shared 100 req/min budget.
 */
function getDocumentListing(account: ClickUpAccount): Promise<any[]> {
  const cached = docListingCache.get(account.teamId);
  if (cached) {
    return cached;
  }

  const fetchPromise = (async (): Promise<any[]> => {
    const docs: any[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 2; page++) {
      const params = new URLSearchParams({ limit: '100' });
      if (cursor) {
        params.set('next_cursor', cursor);
      }

      const routeKey = `doc-list:${account.teamId}`;
      registerRoute(routeKey, account);
      const response = await cuFetch(
        (acc) => `https://api.clickup.com/api/v3/workspaces/${acc.teamId}/docs?${params}`,
        undefined,
        routeKey
      );

      if (!response.ok) {
        console.error(`Error listing docs for workspace ${account.name} (team_id: ${account.teamId}): ${response.status} ${response.statusText}`);
        break;
      }

      const data = await response.json();
      const pageDocs: any[] = Array.isArray(data.docs) ? data.docs : [];
      pageDocs.forEach((doc) => { doc._account = account; });
      docs.push(...pageDocs);

      cursor = data.next_cursor;
      if (!cursor) {
        break;
      }
    }

    return docs;
  })();

  docListingCache.set(account.teamId, fetchPromise);

  // Auto-cleanup after 60 seconds - the ClickUp rate limit window this cache exists to
  // protect resets on the same cadence. Guarded on promise identity: a failed fetch is
  // evicted early (below) and immediately retried, so an unguarded timer from the
  // failed attempt would evict the fresh entry and cut its TTL short.
  const eviction = setTimeout(() => {
    if (docListingCache.get(account.teamId) === fetchPromise) {
      docListingCache.delete(account.teamId);
      console.error(`Auto-cleaned doc listing cache for ${account.teamId}`);
    }
  }, 60000);

  // A failure (e.g. a network blip) must not poison the cache for a whole minute - drop
  // it right away so the next caller retries, and disarm the timer that has nothing left
  // to clean up. The handler hangs off a derived promise, so callers awaiting the cached
  // one still see the rejection.
  fetchPromise.catch(() => {
    clearTimeout(eviction);
    if (docListingCache.get(account.teamId) === fetchPromise) {
      docListingCache.delete(account.teamId);
    }
  });

  return fetchPromise;
}

/**
 * Fuse index over a doc listing, matching by name (primary) and id - same option shape
 * as the space search index in shared/utils.ts.
 */
function createDocFuseIndex(docs: any[]): Fuse<any> {
  return new Fuse(docs, {
    keys: [
      { name: 'name', weight: 0.7 },
      { name: 'id', weight: 0.6 }
    ],
    includeScore: true,
    threshold: 0.4,
    minMatchCharLength: 1,
  });
}

// ---------------------------------------------------------------------------
// editDocumentPage engine: pure string transforms only (no HTTP, no globals) so it can be
// unit-tested without MockAgent. The tool handler below does the single GET + single PUT
// and hands the page's markdown through here.
// ---------------------------------------------------------------------------

export interface DocumentEdit {
  find?: string;
  heading?: string;
  replace?: string;
  append?: string;
  delete_section?: boolean;
  all?: boolean;
}

export interface DocumentEditResult {
  /** 0-based index into the edits array this result belongs to. */
  index: number;
  summary: string;
  /** 1-based line where the change starts. */
  line: number;
  linesRemoved: number;
  linesAdded: number;
  /** Sub-headings inside a replaced/removed section body; always 0 for find/replace edits. */
  subHeadingsRemoved: number;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/** Splits replacement/append text into lines - "" means zero lines (nothing to insert). */
function linesOf(text: string): string[] {
  return text.length === 0 ? [] : text.split('\n');
}

function lineSpan(text: string): number {
  return text.length === 0 ? 0 : text.split('\n').length;
}

function lineNumberAt(content: string, charIndex: number): number {
  return 1 + (content.slice(0, charIndex).match(/\n/g) || []).length;
}

function truncateForMessage(text: string, max = 80): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

interface HeadingInfo {
  level: number;
  text: string;
  lineIndex: number;
}

/**
 * Strips the trailing "#"s an ATX heading may be closed with, plus surrounding whitespace.
 * Per CommonMark, a closing sequence must be preceded by a space/tab - "## C#" has no
 * closing sequence (the "#" is part of the text), while "## Title ##" does.
 */
function stripHeadingText(raw: string): string {
  return raw.replace(/[ \t]+#+[ \t]*$/, '').trimEnd();
}

/**
 * Finds every ATX heading (`#` at column 0) outside fenced code blocks. Setext
 * (underline-style) headings are deliberately not recognized - the tool description says so.
 * A fence only closes on a line starting with the SAME marker character (``` vs ~~~); an
 * unclosed fence swallows the rest of the document, so nothing after it can be a heading.
 * ponytail: the fence match is a prefix check, not full CommonMark fence matching - a 4-backtick
 * fence closed early by a 3-backtick line, or a fence indented 1-3 spaces, aren't handled.
 * ClickUp's markdown export emits neither; tighten this (backtick-run length + indent) if a
 * page ever does.
 */
function parseHeadings(lines: string[]): HeadingInfo[] {
  const headings: HeadingInfo[] = [];
  let fenceChar: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^(```|~~~)/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      fenceChar = fenceChar === marker ? null : (fenceChar ?? marker);
      continue;
    }
    if (fenceChar !== null) {
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})[ \t]+(.*)$/);
    if (headingMatch) {
      headings.push({
        level: headingMatch[1].length,
        text: stripHeadingText(headingMatch[2]),
        lineIndex: i,
      });
    }
  }

  return headings;
}

function parseHeadingQuery(raw: string): { level: number | null; text: string } {
  const match = raw.match(/^(#{1,6})[ \t]*(.*)$/);
  if (match) {
    return { level: match[1].length, text: stripHeadingText(match[2]) };
  }
  return { level: null, text: stripHeadingText(raw) };
}

/**
 * Resolves a caller-supplied `heading` value to exactly one heading in the document.
 * Comparison is case-insensitive on the raw (NOT markdown-normalized) trimmed text - see
 * the tool description. A leading "#" run in the query constrains the level, which is the
 * escape hatch for a heading text that exists at more than one level.
 */
function resolveHeading(headings: HeadingInfo[], rawQuery: string, editIndex: number): HeadingInfo {
  const { level, text } = parseHeadingQuery(rawQuery);
  const needle = text.trim().toLowerCase();
  let candidates = headings.filter((h) => h.text.trim().toLowerCase() === needle);
  if (level !== null) {
    candidates = candidates.filter((h) => h.level === level);
  }

  const headingRef = (h: HeadingInfo) => `${'#'.repeat(h.level)} ${h.text}`;
  const describe = (h: HeadingInfo) => `${headingRef(h)} (line ${h.lineIndex + 1})`;

  if (candidates.length === 0) {
    const available = headings.length > 0
      ? headings.map(describe).join('; ')
      : 'the document has no headings';
    throw new Error(`edits[${editIndex}]: heading not found: ${JSON.stringify(rawQuery)}. Available headings: ${available}`);
  }

  if (candidates.length > 1) {
    throw new Error(
      `edits[${editIndex}]: heading "${rawQuery}" is ambiguous - matches: ${candidates.map(describe).join('; ')}. ` +
      `Prefix "#" characters to pick a level, e.g. "${headingRef(candidates[0])}".`
    );
  }

  return candidates[0];
}

/**
 * A section's body is every line after the heading up to (excluding) the next heading
 * whose level is <= the target's - so nested sub-headings are part of the body. Returns
 * `nextHeadingIndex: null` (bodyEnd = end of document) when the section runs to EOF.
 */
function sectionBounds(
  headings: HeadingInfo[],
  target: HeadingInfo,
  totalLines: number
): { bodyEnd: number; nextHeadingIndex: number | null } {
  const targetIdx = headings.indexOf(target);
  for (let i = targetIdx + 1; i < headings.length; i++) {
    if (headings[i].level <= target.level) {
      return { bodyEnd: headings[i].lineIndex, nextHeadingIndex: headings[i].lineIndex };
    }
  }
  return { bodyEnd: totalLines, nextHeadingIndex: null };
}

/**
 * Purely literal find/replace - never regex, and never String.prototype.replace (which
 * treats "$&"/"$1" in the replacement as back-reference syntax). split().join() keeps a
 * literal "$" in `replace` completely literal.
 */
function applyFindReplace(
  content: string,
  edit: DocumentEdit,
  index: number
): { content: string; result: DocumentEditResult } {
  const find = edit.find!;
  const replace = edit.replace!;

  const positions: number[] = [];
  for (let from = content.indexOf(find); from !== -1; from = content.indexOf(find, from + find.length)) {
    positions.push(from);
  }

  if (positions.length === 0) {
    throw new Error(`edits[${index}]: find text not found: ${JSON.stringify(truncateForMessage(find))}`);
  }
  if (positions.length > 1 && !edit.all) {
    throw new Error(
      `edits[${index}]: find text matches ${positions.length} times - pass "all: true" to replace every occurrence, or extend "find" to a longer, unique snippet`
    );
  }

  const occurrences = edit.all ? positions.length : 1;
  const line = lineNumberAt(content, positions[0]);
  const newContent = edit.all
    ? content.split(find).join(replace)
    : content.slice(0, positions[0]) + replace + content.slice(positions[0] + find.length);

  return {
    content: newContent,
    result: {
      index,
      summary: occurrences > 1
        ? `find/replace, ${occurrences} occurrences, first at line ${line}`
        : `find/replace, 1 occurrence at line ${line}`,
      line,
      linesRemoved: lineSpan(find) * occurrences,
      linesAdded: lineSpan(replace) * occurrences,
      subHeadingsRemoved: 0,
    },
  };
}

/**
 * The three `heading`-scoped ops share resolution: find the one matching heading, work out
 * its body's line range, then replace / append-to / delete that body. Operating on a line
 * array (rather than raw string splicing) is what guarantees a replacement or appended
 * block can never glue onto the following heading line, with or without a trailing newline.
 */
function applyHeadingEdit(
  content: string,
  edit: DocumentEdit,
  index: number
): { content: string; result: DocumentEditResult } {
  const lines = content.split('\n');
  const headings = parseHeadings(lines);
  const target = resolveHeading(headings, edit.heading!, index);
  const bodyStart = target.lineIndex + 1;
  const { bodyEnd, nextHeadingIndex } = sectionBounds(headings, target, lines.length);
  const subHeadingsRemoved = headings.filter((h) => h.lineIndex >= bodyStart && h.lineIndex < bodyEnd).length;
  const line = target.lineIndex + 1;
  const ref = `${'#'.repeat(target.level)} ${target.text}`;

  if (edit.delete_section) {
    const removed = bodyEnd - target.lineIndex;
    const newLines = [...lines.slice(0, target.lineIndex), ...lines.slice(bodyEnd)];
    return {
      content: newLines.join('\n'),
      result: {
        index,
        summary: `heading delete_section: "${ref}", removed ${removed} line(s) at line ${line}`,
        line,
        linesRemoved: removed,
        linesAdded: 0,
        subHeadingsRemoved,
      },
    };
  }

  const oldBody = lines.slice(bodyStart, bodyEnd);

  if (edit.replace !== undefined) {
    const newBody = linesOf(edit.replace);
    const newLines = [...lines.slice(0, bodyStart), ...newBody, ...lines.slice(bodyEnd)];
    return {
      content: newLines.join('\n'),
      result: {
        index,
        summary: `heading replace: "${ref}", body replaced at line ${line}`,
        line,
        linesRemoved: oldBody.length,
        linesAdded: newBody.length,
        subHeadingsRemoved,
      },
    };
  }

  // append: lands after the last non-blank body line; when a heading follows, exactly one
  // blank line is preserved between the new content and that heading. If the body is
  // entirely blank, the appended text becomes the whole body (plus that separating blank line).
  const appendLines = linesOf(edit.append!);
  let lastContentIdx = -1;
  for (let i = oldBody.length - 1; i >= 0; i--) {
    if (oldBody[i].trim() !== '') {
      lastContentIdx = i;
      break;
    }
  }
  const kept = lastContentIdx === -1 ? [] : oldBody.slice(0, lastContentIdx + 1);
  const newBody = nextHeadingIndex !== null ? [...kept, ...appendLines, ''] : [...kept, ...appendLines];
  const newLines = [...lines.slice(0, bodyStart), ...newBody, ...lines.slice(bodyEnd)];

  return {
    content: newLines.join('\n'),
    result: {
      index,
      summary: `heading append: "${ref}", appended after line ${line}`,
      line,
      linesRemoved: oldBody.length,
      linesAdded: newBody.length,
      subHeadingsRemoved,
    },
  };
}

/**
 * Applies find/replace and heading-scoped edits to a document page's markdown, in array
 * order, each edit seeing the previous edit's output (the standard file-edit-tool
 * convention). Throws on the first invalid or unresolved edit and mutates nothing in that
 * case - the editDocumentPage tool relies on this for an all-or-nothing write.
 */
export function applyDocumentEdits(
  content: string,
  edits: DocumentEdit[]
): { content: string; results: DocumentEditResult[] } {
  if (!edits || edits.length === 0) {
    throw new Error('edits: at least one edit is required');
  }

  // Shape validation for every edit up front, before any content is touched - a later
  // edit's invalid shape must not leave earlier edits half-applied.
  edits.forEach((edit, i) => {
    const hasFind = edit.find !== undefined;
    const hasHeading = edit.heading !== undefined;
    if (hasFind === hasHeading) {
      throw new Error(`edits[${i}]: provide exactly one of "find" or "heading"`);
    }

    if (hasFind) {
      if (edit.find!.length === 0) {
        throw new Error(`edits[${i}]: "find" must not be empty`);
      }
      if (typeof edit.replace !== 'string') {
        throw new Error(`edits[${i}]: "find" requires a "replace" string (use "" to delete the match)`);
      }
      if (edit.append !== undefined || edit.delete_section !== undefined) {
        throw new Error(`edits[${i}]: "append" and "delete_section" are not allowed together with "find" - use "replace"`);
      }
    } else {
      if (edit.all !== undefined) {
        throw new Error(`edits[${i}]: "all" is only valid together with "find"`);
      }
      const opCount = [edit.replace !== undefined, edit.append !== undefined, edit.delete_section !== undefined]
        .filter(Boolean).length;
      if (opCount !== 1) {
        throw new Error(`edits[${i}]: with "heading", provide exactly one of "replace", "append", or "delete_section"`);
      }
      if (edit.replace !== undefined && typeof edit.replace !== 'string') {
        throw new Error(`edits[${i}]: "replace" must be a string`);
      }
      if (edit.append !== undefined && typeof edit.append !== 'string') {
        throw new Error(`edits[${i}]: "append" must be a string`);
      }
      if (edit.delete_section !== undefined && edit.delete_section !== true) {
        throw new Error(`edits[${i}]: "delete_section" must be true`);
      }
    }
  });

  // CRLF -> LF, on the content AND every string payload, so a find written with "\n"
  // matches content that arrived as "\r\n" and a mixed-line-ending PUT is impossible.
  let current = normalizeNewlines(content);
  const results: DocumentEditResult[] = [];

  edits.forEach((rawEdit, i) => {
    const edit: DocumentEdit = {
      find: rawEdit.find !== undefined ? normalizeNewlines(rawEdit.find) : undefined,
      heading: rawEdit.heading !== undefined ? normalizeNewlines(rawEdit.heading) : undefined,
      replace: rawEdit.replace !== undefined ? normalizeNewlines(rawEdit.replace) : undefined,
      append: rawEdit.append !== undefined ? normalizeNewlines(rawEdit.append) : undefined,
      delete_section: rawEdit.delete_section,
      all: rawEdit.all,
    };

    const { content: next, result } = edit.find !== undefined
      ? applyFindReplace(current, edit, i)
      : applyHeadingEdit(current, edit, i);

    current = next;
    results.push(result);
  });

  if (current.trim().length === 0) {
    throw new Error(
      'edits: the result would be empty or whitespace-only - if that is intentional, use updateDocumentPage for a deliberate full replacement'
    );
  }

  return { content: current, results };
}

/** A short excerpt around a result's line, for dry_run previews (never the whole page). */
function contextSnippet(content: string, aroundLine: number, radius = 2): string {
  const lines = content.split('\n');
  const start = Math.max(0, aroundLine - 1 - radius);
  const end = Math.min(lines.length, aroundLine - 1 + radius + 1);
  return lines.slice(start, end).map((text, i) => `  ${start + i + 1}| ${text}`).join('\n');
}

export function registerDocumentToolsRead(server: McpServer) {
  server.tool(
    "readDocument",
    [
      "Get a ClickUp document with page structure and content.",
      "Documents can be discovered via searchSpaces (which includes documents in space tree) or by direct URL from the user or within tasks.",
      "Always use the document URL when referencing documents in conversations or sharing with others.",
      "The response provides complete document metadata, page structure, and requested page content.",
      `Document URLs look like this: ${generateDocumentUrl('doc_id', ACCOUNTS[0].teamId, 'page_id')}`,
    ].join("\n"),
    {
      doc_id: z
        .string()
        .min(1)
        .describe("The document ID to read"),
      page: z
        .string()
        .optional()
        .describe("Optional specific page ID or name to read (defaults to first page)")
    },
    {
      readOnlyHint: true
    },
    async ({ doc_id, page }) => {
      try {
        // First get the document details - the v3 docs API embeds the team id in the
        // URL, so this is what resolves (or confirms) the owning account.
        const docResponse = await cuFetch(
          (account) => `https://api.clickup.com/api/v3/workspaces/${account.teamId}/docs/${doc_id}`,
          undefined,
          `doc:${doc_id}`
        );

        if (!docResponse.ok) {
          throw new Error(`Error fetching document: ${docResponse.status} ${docResponse.statusText}`);
        }

        // The account is now known - reuse it directly for every follow-up call.
        const account = getRoute(`doc:${doc_id}`)!;

        const pagesResponse = await authedFetch(account, `https://api.clickup.com/api/v3/workspaces/${account.teamId}/docs/${doc_id}/pageListing`);

        if (!pagesResponse.ok) {
          throw new Error(`Error fetching pages: ${pagesResponse.status} ${pagesResponse.statusText}`);
        }

        const docData = await docResponse.json();
        const pagesData = await pagesResponse.json();

        const doc = docData; // Document data is flat
        // Extract all pages while preserving hierarchy for display
        const pages: any[] = [];
        const hierarchicalPages = pagesData; // Keep original structure for hierarchy display

        // Extract flat list of pages for searching and navigation
        pagesData.forEach((pageGroup: any) => {
          pages.push(...extractAllPages(pageGroup));
        });

        if (pages.length === 0) {
          return {
            content: [{
              type: "text",
              text: `📄 **Document: ${doc.name}** (doc_id: ${doc_id})
📎 Document URL: ${generateDocumentUrl(doc_id, account.teamId)}${ACCOUNTS.length > 1 ? `\nWorkspace: ${account.name} (team_id: ${account.teamId})` : ''}

⚠️ This document exists but has no pages yet.

**Next steps:**
- Use \`createDocumentOrPage\` with doc_id="${doc_id}" to add the first page
- Example: createDocumentOrPage(doc_id="${doc_id}", name="Introduction", content="Your content here")`
            }],
          };
        }

        // Determine which page to read
        let targetPage = null;
        if (page) {
          // Look for page by ID first, then by name
          targetPage = pages.find((p: any) => p.id === page || p.name === page);
          if (!targetPage) {
            return {
              content: [{
                type: "text",
                text: `Page "${page}" not found in document "${doc.name}". Available pages: ${pages.map((p: any) => `"${p.name}" (${p.id})`).join(', ')}`
              }],
            };
          }
        } else {
          // Default to first page
          targetPage = pages[0];
        }

        // Get the specific page content
        const pageResponse = await authedFetch(account, `https://api.clickup.com/api/v3/workspaces/${account.teamId}/docs/${doc_id}/pages/${targetPage.id}`);

        if (!pageResponse.ok) {
          throw new Error(`Error fetching page content: ${pageResponse.status} ${pageResponse.statusText}`);
        }

        const pageData = await pageResponse.json();
        const pageContent = pageData; // Page data is flat

        // Build the response
        const result = [];

        // Document header with metadata
        result.push(`doc_id: ${doc.id}`)
        result.push(`Document Title: ${doc.name}`);
        result.push(`Document URL: ${generateDocumentUrl(doc_id, account.teamId)}`);
        if (ACCOUNTS.length > 1) {
          result.push(`Workspace: ${account.name} (team_id: ${account.teamId})`);
        }
        result.push(`Current page_id: ${targetPage.id}`);
        result.push(`Current Page Title: ${pageContent.name}`);
        result.push(`Current Page URL: ${generateDocumentUrl(doc_id, account.teamId, targetPage.id)}`);

        // Page structure overview with hierarchy
        result.push('Page Structure:');
        hierarchicalPages.forEach((pageGroup: any) => {
          result.push(...displayPageHierarchy(pageGroup, targetPage.id));
        });

        // Current page content
        if (pageContent.content && pageContent.content.trim()) {
          result.push(`Page Content:`);
          return {
            content: [
              {type: "text", text: result.join('\n')},
              {type: "text", text: pageContent.content},
            ],
          };
        } else {
          result.push('*This page is empty.*');
          result.push('');
          result.push('**💡 To add content to this page:**');
          result.push(`Use \`updateDocumentPage\` with doc_id="${doc_id}", page_id="${targetPage.id}" and your content.`);
          result.push(`Example: updateDocumentPage(doc_id="${doc_id}", page_id="${targetPage.id}", content="Your content here")`);
          return {
            content: [
              {type: "text", text: result.join('\n')},
            ],
          };
        }

      } catch (error) {
        console.error('Error reading document:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error reading document ${doc_id}: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "searchDocuments",
    [
      "Searches documents by name across all configured workspaces - use this to discover a doc_id before calling readDocument.",
      "There is no server-side text search for docs, so this fetches the doc listing and fuzzy-matches names client-side.",
      "If no search terms are given, returns the most recently updated documents instead.",
      "Returns doc_id, URL, and parent context for each hit - call readDocument with the doc_id to get its content."
    ].join("\n"),
    {
      terms: z
        .array(z.string())
        .optional()
        .describe("Search terms to fuzzy-match against document names. If omitted, returns the most recently updated documents."),
      space_id: z
        .string()
        .optional()
        .describe("Optional space ID to restrict results to documents parented directly under that space."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Maximum number of documents to return (default 20).")
    },
    {
      readOnlyHint: true
    },
    async ({ terms, space_id, limit }) => {
      try {
        const resultLimit = limit ?? 20;

        const perAccount = await Promise.all(ACCOUNTS.map((account) => getDocumentListing(account)));
        let allDocs: any[] = perAccount.flat();

        if (space_id) {
          allDocs = allDocs.filter((doc) => doc.parent?.id === space_id);
        }

        let matchingDocs: any[];
        if (!terms || terms.length === 0) {
          matchingDocs = [...allDocs].sort((a, b) => {
            const aUpdated = parseInt(a.date_updated || a.date_created || '0');
            const bUpdated = parseInt(b.date_updated || b.date_created || '0');
            return bUpdated - aUpdated;
          });
        } else {
          const searchIndex = createDocFuseIndex(allDocs);
          matchingDocs = await performMultiTermSearch(searchIndex, terms);
        }

        matchingDocs = matchingDocs.slice(0, resultLimit);

        if (matchingDocs.length === 0) {
          return {
            content: [{ type: "text", text: "No documents found matching the search criteria." }],
          };
        }

        // Every returned doc's account is known - register it so a follow-up
        // readDocument routes straight to the right workspace without probing.
        matchingDocs.forEach((doc) => {
          if (doc.id && doc._account) {
            registerRoute(`doc:${doc.id}`, doc._account);
          }
        });

        const lines = matchingDocs.map((doc) => {
          const account: ClickUpAccount = doc._account;
          const workspaceLabel = ACCOUNTS.length > 1 ? ` [Workspace: ${account.name} (team_id: ${account.teamId})]` : '';
          const parentLabel = doc.parent?.id ? ` (parent_id: ${doc.parent.id}, parent_type: ${doc.parent.type})` : '';
          return `📄 ${doc.name} (doc_id: ${doc.id})${workspaceLabel}${parentLabel}\n   URL: ${generateDocumentUrl(doc.id, account.teamId)}`;
        });

        return {
          content: [{
            type: "text",
            text: `Found ${matchingDocs.length} document(s):\n\n${lines.join('\n')}\n\nUse readDocument with a doc_id above to read its content.`
          }],
        };

      } catch (error) {
        console.error('Error searching documents:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error searching documents: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );
}

export function registerDocumentToolsWrite(server: McpServer) {
  server.tool(
    "updateDocumentPage",
    [
      "Updates an existing document page's content and/or name.",
      "Use this when you have both doc_id and page_id from readDocument.",
      "Content is in markdown format and can be replaced or appended.",
      "For a targeted change to just part of a page (a find/replace or a single heading's section), prefer editDocumentPage instead - same 2 API calls, without resending the whole page content.",
      "Always reference documents by their URLs when sharing with users."
    ].join("\n"),
    {
      doc_id: z
        .string()
        .min(1)
        .describe("The document ID containing the page (from readDocument)"),
      page_id: z
        .string()
        .min(1)
        .describe("The page ID to update (from readDocument)"),
      name: z
        .string()
        .optional()
        .describe("Optional: new name for the page"),
      content: z
        .string()
        .optional()
        .describe("Optional: page content in markdown format"),
      append: z
        .boolean()
        .optional()
        .describe("Whether to append content to existing page content (default: false - replaces content)")
    },
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    async ({ doc_id, page_id, name, content, append = false }) => {
      try {
        const requestBody: any = {};

        if (name) {
          requestBody.name = name;
        }

        if (content !== undefined) {
          requestBody.content = content;
          requestBody.content_edit_mode = append ? 'append' : 'replace';
        }

        if (Object.keys(requestBody).length === 0) {
          return {
            content: [{
              type: "text",
              text: "Error: At least one of 'name' or 'content' must be provided for update."
            }],
          };
        }

        // JSON bodies are safe to retry across accounts (a wrong-account PUT 401s with
        // no side effect), so this resolves the account and performs the write in one go.
        const response = await cuFetch(
          (account) => `https://api.clickup.com/api/v3/workspaces/${account.teamId}/docs/${doc_id}/pages/${page_id}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestBody),
          },
          `doc:${doc_id}`
        );

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(`Error updating page: ${response.status} ${response.statusText}. ${errorText}`);
        }

        // Handle potentially empty response
        const responseText = await response.text();
        let updatedPage: any = {};

        if (responseText && responseText.trim()) {
          try {
            const data = JSON.parse(responseText);
            updatedPage = data.page || data;
          } catch (e) {
            // If JSON parsing fails, continue with empty updatedPage object
            console.error('Warning: Could not parse response JSON, but update was successful');
          }
        }

        const pageName = updatedPage.name || name || "page";
        const account = getRoute(`doc:${doc_id}`)!;
        const workspaceLine = ACCOUNTS.length > 1 ? `\nWorkspace: ${account.name} (team_id: ${account.teamId})` : '';

        return {
          content: [{
            type: "text",
            text: `✅ Successfully updated page "${pageName}" (page_id: ${page_id})${workspaceLine}\n\nPage URL: ${generateDocumentUrl(doc_id, account.teamId, page_id)}`
          }],
        };

      } catch (error) {
        console.error('Error updating document page:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error updating page: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "editDocumentPage",
    [
      "Applies one or more targeted edits to an existing document page instead of re-sending the whole page content. Costs 2 API calls per call (1 GET + 1 PUT), no matter how many edits are passed.",
      "Each edit targets its change with exactly one of \"find\" (literal text, never a regex) or \"heading\" (a markdown section).",
      "find/replace: \"find\" must match exactly once unless \"all: true\" is set; \"replace\" is required (\"\" deletes the match).",
      "heading ops: \"heading\" resolves to one ATX heading (\"# Title\" at the start of a line, outside fenced code blocks - Setext/underline-style headings are not supported), then exactly one of \"replace\" (replaces the section's body, keeping the heading), \"append\" (adds text after the section's last non-blank line - since the body includes any sub-sections, that lands after them too, right before the next same-or-higher-level heading or EOF; to insert before a sub-section, target that sub-heading directly), or \"delete_section: true\" (removes the heading and its whole body, including sub-sections).",
      "Heading text is matched case-insensitively against the raw text after the leading \"#\"s and trailing \"#\"s, with NO markdown normalization - a heading written as \"## **Bold** title\" must be addressed as \"**Bold** title\". If a heading's text exists at more than one level, prefix \"heading\" with the right number of \"#\"s to disambiguate (e.g. \"### Notes\" vs \"## Notes\").",
      "Edits are applied in the order given, each one seeing the previous edit's result. If ANY edit fails - an unmatched or ambiguous find/heading, or an invalid field combination - the ENTIRE call fails and NOTHING is written, so it is always safe to attempt.",
      "This tool does its own fresh read of the page before editing, so a \"find\" copied from an older readDocument (or a previous editDocumentPage call) fails loudly on a stale anchor instead of silently corrupting the page.",
      "Caveat: the page is round-tripped through markdown (exported as markdown, edited, re-imported), so ClickUp-specific blocks (banners/callouts, synced blocks, columns, toggles, embeds) may be simplified even in sections no edit touched.",
      "Set dry_run: true to preview what each edit would do (with a little surrounding context) without writing anything.",
      "For a deliberate full rewrite of a page's content, use updateDocumentPage instead."
    ].join("\n"),
    {
      doc_id: z
        .string()
        .min(1)
        .describe("The document ID containing the page (from readDocument)"),
      page_id: z
        .string()
        .min(1)
        .describe("The page ID to edit (from readDocument)"),
      edits: z
        .array(z.object({
          find: z
            .string()
            .optional()
            .describe("Literal text to find (never a regex). Exactly one of \"find\" or \"heading\" is required per edit."),
          heading: z
            .string()
            .optional()
            .describe("A markdown heading to target, e.g. \"Notes\" or \"## Notes\" to constrain the level when the text is ambiguous. Matched case-insensitively against the raw heading text (no markdown normalization). ATX headings only, outside fenced code blocks."),
          replace: z
            .string()
            .optional()
            .describe("With \"find\": the literal replacement text (\"\" deletes the match). With \"heading\": replaces the section's body, keeping the heading line."),
          append: z
            .string()
            .optional()
            .describe("Only with \"heading\": text appended after the section's last non-blank body line - since the body includes any sub-sections, this lands after them too, right before the next same-or-higher-level heading. To insert before a sub-section, target that sub-heading directly."),
          delete_section: z
            .boolean()
            .optional()
            .describe("Only with \"heading\": set true to remove the heading line and its entire body, including sub-sections."),
          all: z
            .boolean()
            .optional()
            .describe("Only with \"find\": replace every occurrence instead of requiring exactly one match."),
        }))
        .min(1)
        .describe("One or more edits, applied in order - each edit sees the previous edit's result. If any edit fails, the whole call fails and nothing is written."),
      dry_run: z
        .boolean()
        .optional()
        .describe("If true, reports what each edit would do (with surrounding context) without writing anything. Default false."),
    },
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    async ({ doc_id, page_id, edits, dry_run }) => {
      try {
        // A GET is safe to retry across accounts, so this both resolves the owning account
        // and fetches the page in one call - same pattern as readDocument. content_format is
        // spelled out so the edits below always see markdown, never ClickUp's native blocks.
        const pageResponse = await cuFetch(
          (account) => `https://api.clickup.com/api/v3/workspaces/${account.teamId}/docs/${doc_id}/pages/${page_id}?content_format=text%2Fmd`,
          undefined,
          `doc:${doc_id}`
        );

        if (!pageResponse.ok) {
          throw new Error(`Error fetching page: ${pageResponse.status} ${pageResponse.statusText}`);
        }

        const account = getRoute(`doc:${doc_id}`)!;
        const pageData = await pageResponse.json();
        const originalContent: string = pageData.content ?? "";

        // Any validation or anchor error throws here, before any write is attempted.
        const { content: editedContent, results } = applyDocumentEdits(originalContent, edits);

        const workspaceLine = ACCOUNTS.length > 1 ? `\nWorkspace: ${account.name} (team_id: ${account.teamId})` : '';
        const pageUrl = generateDocumentUrl(doc_id, account.teamId, page_id);
        const editLines = results.map((r) =>
          `${r.index}: ${r.summary} (-${r.linesRemoved}/+${r.linesAdded} lines${r.subHeadingsRemoved ? `, ${r.subHeadingsRemoved} sub-heading(s) removed` : ''})`
        );

        if (dry_run) {
          const preview = results.map((r, i) => `${editLines[i]}\n${contextSnippet(editedContent, r.line)}`);
          return {
            content: [{
              type: "text",
              text: `🔍 Dry run for "${pageData.name}" (page_id: ${page_id}) - nothing written.${workspaceLine}\n\n${preview.join('\n\n')}`
            }],
          };
        }

        if (editedContent === originalContent.replace(/\r\n/g, '\n')) {
          return {
            content: [{
              type: "text",
              text: `No changes - the edits produced content identical to the current page. Nothing was written.`
            }],
          };
        }

        const putResponse = await authedFetch(account, `https://api.clickup.com/api/v3/workspaces/${account.teamId}/docs/${doc_id}/pages/${page_id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: editedContent,
            content_edit_mode: 'replace',
            content_format: 'text/md',
          }),
        });

        if (!putResponse.ok) {
          const errorText = await putResponse.text();
          throw new Error(`Error updating page: ${putResponse.status} ${putResponse.statusText}. ${errorText}`);
        }

        const netDelta = results.reduce((sum, r) => sum + r.linesAdded - r.linesRemoved, 0);

        return {
          content: [{
            type: "text",
            text: `✅ Successfully edited page "${pageData.name}" (page_id: ${page_id})${workspaceLine}\n\n${editLines.join('\n')}\n\nNet line delta: ${netDelta >= 0 ? '+' : ''}${netDelta}\nPage URL: ${pageUrl}\n\n⚠️ Content was round-tripped through markdown - ClickUp-specific blocks (banners, synced blocks, columns, toggles, embeds) may have been simplified even outside the edited sections.`
          }],
        };

      } catch (error) {
        console.error('Error editing document page:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error editing page: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "createDocumentOrPage",
    [
      "Creates a new document with its first page, OR adds a page to an existing document.",
      "To create a NEW document: provide space_id OR list_id + name + content",
      "To add a page to EXISTING document: provide doc_id + name + content",
      "To create a sub-page: provide doc_id + parent_page_id + name + content",
      "Content is in markdown format and supports ClickUp's markdown features.",
      "Always reference documents by their URLs when sharing with users."
    ].join("\n"),
    {
      space_id: z
        .string()
        .optional()
        .describe("Create NEW document in this space (mutually exclusive with list_id and doc_id)"),
      list_id: z
        .string()
        .optional()
        .describe("Create NEW document in this list (mutually exclusive with space_id and doc_id)"),
      doc_id: z
        .string()
        .optional()
        .describe("Add page to EXISTING document with this ID (mutually exclusive with space_id and list_id)"),
      parent_page_id: z
        .string()
        .optional()
        .describe("Optional: when provided with doc_id, creates a sub-page under this parent page"),
      name: z
        .string()
        .min(1)
        .describe("Name for the document/page being created"),
      content: z
        .string()
        .optional()
        .describe("Optional: page content in markdown format")
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    },
    async ({ space_id, list_id, doc_id, parent_page_id, name, content }) => {
      try {
        // Validate mutually exclusive parameters
        const locationParams = [space_id, list_id, doc_id].filter(Boolean).length;
        if (locationParams !== 1) {
          return {
            content: [{
              type: "text",
              text: "Error: Provide exactly ONE of: space_id (new doc in space), list_id (new doc in list), or doc_id (page in existing doc)."
            }],
          };
        }

        if (parent_page_id && !doc_id) {
          return {
            content: [{
              type: "text",
              text: "Error: parent_page_id requires doc_id to be provided."
            }],
          };
        }

        // Case 1: Create new document in space or list
        if (space_id || list_id) {
          // A brand new document has no doc_id yet to route by, so the parent
          // (space or list) is what tells us which account it belongs to.
          const { account, usedFallback } = await resolveParentAccount(space_id, list_id);
          const parentId = space_id || list_id;
          const parentType = space_id ? 4 : 6; // 4=Space, 6=List

          // Create new document
          const docRequestBody = {
            name: name,
            create_page: false,
            parent: {
              id: parentId,
              type: parentType
            }
          };

          const docResponse = await authedFetch(account, `https://api.clickup.com/api/v3/workspaces/${account.teamId}/docs`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(docRequestBody),
          });

          if (!docResponse.ok) {
            const errorText = await docResponse.text();
            throw new Error(`Error creating document: ${docResponse.status} ${docResponse.statusText}. ${errorText}`);
          }

          const docData = await docResponse.json();
          const newDocId = docData.id;
          registerRoute(`doc:${newDocId}`, account);

          // Create the first page
          const pageRequestBody = {
            name: name,
            content: content || '',
          };

          const pageResponse = await authedFetch(account, `https://api.clickup.com/api/v3/workspaces/${account.teamId}/docs/${newDocId}/pages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(pageRequestBody),
          });

          if (!pageResponse.ok) {
            const errorText = await pageResponse.text();
            throw new Error(`Error creating first page: ${pageResponse.status} ${pageResponse.statusText}. ${errorText}`);
          }

          const pageData = await pageResponse.json();
          const firstPage = pageData.page || pageData;

          const fallbackNote = usedFallback && ACCOUNTS.length > 1
            ? `\n⚠️ Could not determine the workspace of the parent - created in the default workspace (${account.name}, team_id: ${account.teamId}).`
            : '';
          // The fallback note above already names the workspace, so only add the
          // standard label when the account was resolved normally.
          const workspaceLine = !usedFallback && ACCOUNTS.length > 1
            ? `\nWorkspace: ${account.name} (team_id: ${account.teamId})`
            : '';

          return {
            content: [{
              type: "text",
              text: `✅ Successfully created new document "${name}" (doc_id: ${newDocId})${workspaceLine}\n\nDocument URL: ${generateDocumentUrl(newDocId, account.teamId)}\nFirst Page URL: ${generateDocumentUrl(newDocId, account.teamId, firstPage.id)}${fallbackNote}`
            }],
          };
        }

        // Case 2: Add page to existing document or create sub-page
        if (doc_id) {
          const pageRequestBody: any = {
            name: name,
            content: content || '',
          };

          if (parent_page_id) {
            pageRequestBody.parent_page_id = parent_page_id;
          }

          // JSON bodies are safe to retry across accounts, so this both resolves the
          // owning account and performs the write in one call.
          const response = await cuFetch(
            (account) => `https://api.clickup.com/api/v3/workspaces/${account.teamId}/docs/${doc_id}/pages`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(pageRequestBody),
            },
            `doc:${doc_id}`
          );

          if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`Error creating page: ${response.status} ${response.statusText}. ${errorText}`);
          }

          const data = await response.json();
          const newPage = data.page || data;
          const account = getRoute(`doc:${doc_id}`)!;

          const pageType = parent_page_id ? "sub-page" : "page";
          const parentInfo = parent_page_id ? ` under parent page ${parent_page_id}` : "";
          const workspaceLine = ACCOUNTS.length > 1 ? `\nWorkspace: ${account.name} (team_id: ${account.teamId})` : '';

          return {
            content: [{
              type: "text",
              text: `✅ Successfully created ${pageType} "${newPage.name}" (page_id: ${newPage.id})${parentInfo}${workspaceLine}\n\nPage URL: ${generateDocumentUrl(doc_id, account.teamId, newPage.id)}`
            }],
          };
        }

        return {
          content: [{ type: "text", text: "Error: Unexpected state in document/page creation." }],
        };

      } catch (error) {
        console.error('Error creating document or page:', error);
        return {
          content: [
            {
              type: "text",
              text: `Error creating document or page: ${error instanceof Error ? error.message : 'Unknown error'}`,
            },
          ],
        };
      }
    }
  );
}
