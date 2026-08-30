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
