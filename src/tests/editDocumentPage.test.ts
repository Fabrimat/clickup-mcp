// doc-tools.ts imports shared/accounts.ts, which reads CLICKUP_API_KEY/CLICKUP_TEAM_ID at
// module-load time - these must be set before the static import below runs (tsc/ts-node
// preserve source order for CJS requires, they don't hoist imports ahead of other code).
process.env.CLICKUP_API_KEY = process.env.CLICKUP_API_KEY || "test-key";
process.env.CLICKUP_TEAM_ID = process.env.CLICKUP_TEAM_ID || "team1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";
import { applyDocumentEdits, DocumentEdit } from "../tools/doc-tools";

// ---------------------------------------------------------------------------
// Engine tests - pure function, no MockAgent needed.
// ---------------------------------------------------------------------------

test("applyDocumentEdits: single replace reports its line number", () => {
  const content = ["Line 1", "Line 2", "Target line", "Line 4"].join("\n");
  const { content: result, results } = applyDocumentEdits(content, [
    { find: "Target line", replace: "Replaced line" },
  ]);

  assert.equal(result, ["Line 1", "Line 2", "Replaced line", "Line 4"].join("\n"));
  assert.equal(results[0].line, 3);
  assert.equal(results[0].index, 0);
  assert.match(results[0].summary, /1 occurrence/);
});

test("applyDocumentEdits: all:true replaces every occurrence", () => {
  const content = "foo bar foo baz foo";
  const { content: result, results } = applyDocumentEdits(content, [
    { find: "foo", replace: "qux", all: true },
  ]);

  assert.equal(result, "qux bar qux baz qux");
  assert.match(results[0].summary, /3 occurrences, first at line 1/);
});

test("applyDocumentEdits: find not found throws", () => {
  assert.throws(
    () => applyDocumentEdits("hello world", [{ find: "missing", replace: "x" }]),
    /edits\[0\]: find text not found/
  );
});

test("applyDocumentEdits: find matches twice without all throws", () => {
  assert.throws(
    () => applyDocumentEdits("foo foo", [{ find: "foo", replace: "bar" }]),
    /matches 2 times.*all: true/
  );
});

test("applyDocumentEdits: replace \"\" deletes the match", () => {
  const { content } = applyDocumentEdits("Hello, World!", [
    { find: ", World", replace: "" },
  ]);
  assert.equal(content, "Hello!");
});

test("applyDocumentEdits: $& in replace stays literal", () => {
  const { content } = applyDocumentEdits("price: 10", [
    { find: "10", replace: "$& USD" },
  ]);
  assert.equal(content, "price: $& USD");
});

test("applyDocumentEdits: heading replace keeps the heading and stops at next same-level heading", () => {
  const content = [
    "# Doc",
    "",
    "## Section A",
    "Old A text",
    "",
    "## Section B",
    "Text B",
  ].join("\n");

  const { content: result, results } = applyDocumentEdits(content, [
    { heading: "Section A", replace: "New A text" },
  ]);

  assert.equal(
    result,
    ["# Doc", "", "## Section A", "New A text", "## Section B", "Text B"].join("\n")
  );
  assert.equal(results[0].line, 3);
  assert.equal(results[0].subHeadingsRemoved, 0);
});

test("applyDocumentEdits: heading replace swallows sub-sections and reports subHeadingsRemoved", () => {
  const content = [
    "## Section A",
    "Old text",
    "",
    "### Sub A1",
    "sub content",
    "",
    "### Sub A2",
    "sub content 2",
    "",
    "## Section B",
    "Text B",
  ].join("\n");

  const { content: result, results } = applyDocumentEdits(content, [
    { heading: "Section A", replace: "New text" },
  ]);

  assert.equal(result, ["## Section A", "New text", "## Section B", "Text B"].join("\n"));
  assert.equal(results[0].subHeadingsRemoved, 2);
});

test("applyDocumentEdits: ## prefix disambiguates duplicate heading text, bare text errors", () => {
  const content = [
    "## Notes",
    "Body at level 2",
    "",
    "### Notes",
    "Body at level 3",
  ].join("\n");

  assert.throws(
    () => applyDocumentEdits(content, [{ heading: "Notes", replace: "x" }]),
    /is ambiguous/
  );

  const { content: result } = applyDocumentEdits(content, [
    { heading: "### Notes", replace: "New body at level 3" },
  ]);
  assert.equal(
    result,
    ["## Notes", "Body at level 2", "", "### Notes", "New body at level 3"].join("\n")
  );
});

test("applyDocumentEdits: heading not found lists available headings", () => {
  const content = ["# Title", "Intro", "## Section A", "Body"].join("\n");
  assert.throws(
    () => applyDocumentEdits(content, [{ heading: "Nonexistent", replace: "x" }]),
    (err: any) => {
      assert.match(err.message, /heading not found/);
      assert.match(err.message, /# Title/);
      assert.match(err.message, /## Section A/);
      return true;
    }
  );
});

test("applyDocumentEdits: a # line inside a fenced code block is not a heading", () => {
  const content = [
    "# Title",
    "",
    "```",
    "# Not a heading",
    "```",
    "",
    "## Real Heading",
    "Body",
  ].join("\n");

  const { content: result } = applyDocumentEdits(content, [
    { heading: "Real Heading", replace: "New body" },
  ]);
  assert.equal(
    result,
    ["# Title", "", "```", "# Not a heading", "```", "", "## Real Heading", "New body"].join("\n")
  );
});

test("applyDocumentEdits: a # line inside a ~~~ fenced code block is not a heading", () => {
  const content = [
    "# Title",
    "",
    "~~~",
    "# Not a heading",
    "~~~",
    "",
    "## Real Heading",
    "Body",
  ].join("\n");

  const { content: result } = applyDocumentEdits(content, [
    { heading: "Real Heading", replace: "New body" },
  ]);
  assert.equal(
    result,
    ["# Title", "", "~~~", "# Not a heading", "~~~", "", "## Real Heading", "New body"].join("\n")
  );
});

test("applyDocumentEdits: an unclosed fence hides later headings", () => {
  const content = [
    "# Title",
    "",
    "```",
    "# hidden heading",
    "",
    "## also hidden",
  ].join("\n");

  // The heading before the fence still resolves.
  const { content: okResult } = applyDocumentEdits(content, [
    { heading: "Title", replace: "New intro" },
  ]);
  assert.ok(okResult.startsWith("# Title\nNew intro"));

  // Nothing after the unclosed fence is a heading.
  assert.throws(
    () => applyDocumentEdits(content, [{ heading: "hidden heading", replace: "x" }]),
    /heading not found/
  );
});

test("applyDocumentEdits: ## Title ## is matched by \"Title\"", () => {
  const content = ["## Title ##", "Body text"].join("\n");
  const { content: result } = applyDocumentEdits(content, [
    { heading: "Title", replace: "New body" },
  ]);
  assert.equal(result, ["## Title ##", "New body"].join("\n"));
});

test("applyDocumentEdits: ## C# is matched by \"C#\" - a trailing # with no preceding space is text, not a closing sequence", () => {
  const content = ["## C#", "Body text"].join("\n");
  const { content: result } = applyDocumentEdits(content, [
    { heading: "C#", replace: "New body" },
  ]);
  assert.equal(result, ["## C#", "New body"].join("\n"));
});

test("applyDocumentEdits: section at EOF with no trailing newline replaces cleanly", () => {
  const content = ["# Doc", "", "## Last", "Body line"].join("\n");
  const { content: result } = applyDocumentEdits(content, [
    { heading: "Last", replace: "New body" },
  ]);
  assert.equal(result, ["# Doc", "", "## Last", "New body"].join("\n"));
});

test("applyDocumentEdits: a replacement without a trailing newline does not glue to the next heading", () => {
  const content = ["## A", "Body A", "## B", "Body B"].join("\n");
  const { content: result } = applyDocumentEdits(content, [
    { heading: "A", replace: "New A" },
  ]);
  assert.equal(result, ["## A", "New A", "## B", "Body B"].join("\n"));
});

test("applyDocumentEdits: append lands after the last non-blank line with one blank line before the next heading", () => {
  const content = ["## Section", "Line 1", "Line 2", "", "", "## Next", "Text"].join("\n");
  const { content: result, results } = applyDocumentEdits(content, [
    { heading: "Section", append: "Appended line" },
  ]);
  assert.equal(
    result,
    ["## Section", "Line 1", "Line 2", "Appended line", "", "## Next", "Text"].join("\n")
  );
  assert.equal(results[0].line, 1);
});

test("applyDocumentEdits: append on a section with a sub-heading lands after the sub-section, not before it", () => {
  const content = [
    "## Section",
    "Intro text",
    "",
    "### Sub",
    "Sub content",
    "",
    "## Next",
    "Text",
  ].join("\n");
  const { content: result } = applyDocumentEdits(content, [
    { heading: "Section", append: "New line" },
  ]);
  assert.equal(
    result,
    ["## Section", "Intro text", "", "### Sub", "Sub content", "New line", "", "## Next", "Text"].join("\n")
  );
});

test("applyDocumentEdits: append becomes the whole body when the section is entirely blank", () => {
  const content = ["## Section", "", "", "## Next", "Text"].join("\n");
  const { content: result } = applyDocumentEdits(content, [
    { heading: "Section", append: "Appended" },
  ]);
  assert.equal(result, ["## Section", "Appended", "", "## Next", "Text"].join("\n"));
});

test("applyDocumentEdits: delete_section removes heading and body, including sub-sections", () => {
  const content = ["## A", "Body A", "### Sub", "Sub body", "", "## B", "Body B"].join("\n");
  const { content: result, results } = applyDocumentEdits(content, [
    { heading: "A", delete_section: true },
  ]);
  assert.equal(result, ["## B", "Body B"].join("\n"));
  assert.equal(results[0].subHeadingsRemoved, 1);
  assert.equal(results[0].linesRemoved, 5);
});

test("applyDocumentEdits: edits apply sequentially, edit 2 seeing edit 1's insertion", () => {
  const { content, results } = applyDocumentEdits("X", [
    { find: "X", replace: "Y found here" },
    { find: "found here", replace: "Z" },
  ]);
  assert.equal(content, "Y Z");
  assert.equal(results[1].line, 1);
});

test("applyDocumentEdits: a whitespace-only result throws and points at updateDocumentPage", () => {
  const content = "# Title\nBody";
  assert.throws(
    () => applyDocumentEdits(content, [{ heading: "Title", delete_section: true }]),
    /empty or whitespace-only.*updateDocumentPage/
  );
});

test("applyDocumentEdits: CRLF content and CRLF find are both normalized", () => {
  const content = "Header\r\nFoo\r\nBar\r\n";
  const { content: result } = applyDocumentEdits(content, [
    { find: "Foo\nBar", replace: "Baz" },
  ]);
  assert.equal(result, "Header\nBaz\n");
  assert.ok(!result.includes("\r"));
});

test("applyDocumentEdits: validation - both find and heading provided", () => {
  assert.throws(
    () => applyDocumentEdits("x", [{ find: "x", heading: "h", replace: "y" } as DocumentEdit]),
    /provide exactly one of "find" or "heading"/
  );
});

test("applyDocumentEdits: validation - neither find nor heading provided", () => {
  assert.throws(
    () => applyDocumentEdits("x", [{ replace: "y" } as DocumentEdit]),
    /provide exactly one of "find" or "heading"/
  );
});

test("applyDocumentEdits: validation - heading with both replace and append", () => {
  assert.throws(
    () => applyDocumentEdits("# H\nBody", [{ heading: "H", replace: "a", append: "b" }]),
    /exactly one of "replace", "append", or "delete_section"/
  );
});

test("applyDocumentEdits: validation - all is only valid with find", () => {
  assert.throws(
    () => applyDocumentEdits("# H\nBody", [{ heading: "H", replace: "a", all: true }]),
    /"all" is only valid together with "find"/
  );
});

test("applyDocumentEdits: validation - find without replace", () => {
  assert.throws(
    () => applyDocumentEdits("x", [{ find: "x" } as DocumentEdit]),
    /requires a "replace" string/
  );
});

test("applyDocumentEdits: validation - find with append is not allowed", () => {
  assert.throws(
    () => applyDocumentEdits("x", [{ find: "x", replace: "y", append: "z" } as DocumentEdit]),
    /not allowed together with "find"/
  );
});

test("applyDocumentEdits: validation - empty edits array", () => {
  assert.throws(() => applyDocumentEdits("x", []), /at least one edit is required/);
});

// ---------------------------------------------------------------------------
// Handler tests - GET -> PUT wiring, MockAgent + serverStub pattern.
// ---------------------------------------------------------------------------

test("editDocumentPage performs a GET then a PUT with the edited content", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerDocumentToolsWrite } = await import("../tools/doc-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({
      path: "/api/v3/workspaces/team1/docs/doc123/pages/page1?content_format=text%2Fmd",
      method: "GET",
    })
    .reply(200, { id: "page1", name: "Page One", content: "# Title\n\nOld body\n" });

  let bodyCaptured: any;
  client
    .intercept({ path: "/api/v3/workspaces/team1/docs/doc123/pages/page1", method: "PUT" })
    .reply((opts) => {
      bodyCaptured = JSON.parse(String(opts.body));
      return { statusCode: 200, data: { page: { id: "page1", name: "Page One" } } };
    });

  const tools: Record<string, any> = {};
  const serverStub = {
    tool: (name: string, _desc: string, _schema: any, _opts: any, handler: any) => {
      tools[name] = handler;
    },
  } as any;

  registerDocumentToolsWrite(serverStub);

  const result = await tools.editDocumentPage({
    doc_id: "doc123",
    page_id: "page1",
    edits: [{ find: "Old body", replace: "New body" }],
  });

  assert.equal(bodyCaptured.content_edit_mode, "replace");
  assert.equal(bodyCaptured.content_format, "text/md");
  assert.ok(bodyCaptured.content.includes("New body"));
  assert.ok(!bodyCaptured.content.includes("Old body"));
  assert.ok(result.content[0].text.includes("Successfully edited page"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("editDocumentPage performs no PUT when an edit fails", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerDocumentToolsWrite } = await import("../tools/doc-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({
      path: "/api/v3/workspaces/team1/docs/doc123/pages/page1?content_format=text%2Fmd",
      method: "GET",
    })
    .reply(200, { id: "page1", name: "Page One", content: "# Title\n\nSomething else\n" });

  let putCalled = false;
  client
    .intercept({ path: "/api/v3/workspaces/team1/docs/doc123/pages/page1", method: "PUT" })
    .reply(() => {
      putCalled = true;
      return { statusCode: 200, data: { page: { id: "page1", name: "Page One" } } };
    });

  const tools: Record<string, any> = {};
  const serverStub = {
    tool: (name: string, _desc: string, _schema: any, _opts: any, handler: any) => {
      tools[name] = handler;
    },
  } as any;

  registerDocumentToolsWrite(serverStub);

  const result = await tools.editDocumentPage({
    doc_id: "doc123",
    page_id: "page1",
    edits: [{ find: "Nonexistent text", replace: "x" }],
  });

  assert.equal(putCalled, false);
  assert.ok(result.content[0].text.includes("find text not found"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("editDocumentPage dry_run performs no PUT", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerDocumentToolsWrite } = await import("../tools/doc-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({
      path: "/api/v3/workspaces/team1/docs/doc123/pages/page1?content_format=text%2Fmd",
      method: "GET",
    })
    .reply(200, { id: "page1", name: "Page One", content: "# Title\n\nOld body\n" });

  let putCalled = false;
  client
    .intercept({ path: "/api/v3/workspaces/team1/docs/doc123/pages/page1", method: "PUT" })
    .reply(() => {
      putCalled = true;
      return { statusCode: 200, data: { page: { id: "page1", name: "Page One" } } };
    });

  const tools: Record<string, any> = {};
  const serverStub = {
    tool: (name: string, _desc: string, _schema: any, _opts: any, handler: any) => {
      tools[name] = handler;
    },
  } as any;

  registerDocumentToolsWrite(serverStub);

  const result = await tools.editDocumentPage({
    doc_id: "doc123",
    page_id: "page1",
    edits: [{ find: "Old body", replace: "New body" }],
    dry_run: true,
  });

  assert.equal(putCalled, false);
  assert.ok(result.content[0].text.includes("Dry run"));
  assert.ok(result.content[0].text.includes("nothing written"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("editDocumentPage performs no PUT when the edit produces identical content", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerDocumentToolsWrite } = await import("../tools/doc-tools");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({
      path: "/api/v3/workspaces/team1/docs/doc123/pages/page1?content_format=text%2Fmd",
      method: "GET",
    })
    .reply(200, { id: "page1", name: "Page One", content: "# Title\n\nBody\n" });

  let putCalled = false;
  client
    .intercept({ path: "/api/v3/workspaces/team1/docs/doc123/pages/page1", method: "PUT" })
    .reply(() => {
      putCalled = true;
      return { statusCode: 200, data: { page: { id: "page1", name: "Page One" } } };
    });

  const tools: Record<string, any> = {};
  const serverStub = {
    tool: (name: string, _desc: string, _schema: any, _opts: any, handler: any) => {
      tools[name] = handler;
    },
  } as any;

  registerDocumentToolsWrite(serverStub);

  const result = await tools.editDocumentPage({
    doc_id: "doc123",
    page_id: "page1",
    edits: [{ find: "Body", replace: "Body" }],
  });

  assert.equal(putCalled, false);
  assert.ok(result.content[0].text.includes("No changes"));

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});
