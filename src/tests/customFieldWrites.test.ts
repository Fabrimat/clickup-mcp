import { test } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher } from "undici";

/**
 * The real src/shared/custom-fields.ts is owned by another arm and is a stub that
 * throws "not implemented" at the time this file was written. These tests exercise
 * task-write-tools.ts's own logic (resolve-before-mutate ordering, wiring of the
 * create/update bodies, warning surfacing) by monkeypatching the module's exported
 * functions - TS compiles named imports to property lookups on the module object
 * (`custom_fields_1.getListCustomFields(...)`), so reassigning the property here is
 * seen by task-write-tools.ts without editing the other arm's file.
 *
 * Imported dynamically (like task-write-tools itself below) so that accounts.ts -
 * which reads CLICKUP_API_KEY/CLICKUP_TEAM_ID at module-load time - only evaluates
 * after each test has set those env vars.
 */

function makeServerStub(tools: Record<string, any>) {
  return {
    tool: (name: string, _desc: string, _schema: any, _opts: any, handler: any) => {
      tools[name] = handler;
    },
  } as any;
}

const PRIORITY_FIELD = { id: "field-priority", name: "Account Tier", type: "drop_down" };

test("createTask resolves custom_fields before creating and sends them in the create body", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerTaskToolsWrite } = await import("../tools/task-write-tools");
  const customFieldsModule = await import("../shared/custom-fields");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/user", method: "GET" })
    .reply(200, { user: { id: "u1", username: "me" } });

  let definitionsRequestedFor: string | undefined;
  (customFieldsModule as any).getListCustomFields = async (listId: string) => {
    definitionsRequestedFor = listId;
    return [PRIORITY_FIELD];
  };
  (customFieldsModule as any).resolveCustomFieldDefinition = (definitions: any[], key: string) => {
    const match = definitions.find((d) => d.name === key || d.id === key);
    if (!match) {
      throw new Error(`Unknown custom field "${key}"`);
    }
    return match;
  };
  (customFieldsModule as any).buildCreateCustomFieldEntry = (definition: any, input: unknown) => ({
    id: definition.id,
    value: input,
  });

  let bodyCaptured: any;
  client
    .intercept({ path: "/api/v2/list/list123/task", method: "POST" })
    .reply((opts) => {
      bodyCaptured = JSON.parse(String(opts.body));
      return {
        statusCode: 200,
        data: { id: "task999", name: "New Task", status: { status: "open" }, assignees: [], url: "https://app.clickup.com/t/task999" },
      };
    });

  const tools: Record<string, any> = {};
  registerTaskToolsWrite(makeServerStub(tools), [{ user: { username: "me", id: "u1" } }] as any);

  const result = await tools.createTask({
    list_id: "list123",
    name: "New Task",
    custom_fields: { "Account Tier": "Enterprise" },
  });

  assert.equal(definitionsRequestedFor, "list123");
  assert.deepEqual(bodyCaptured.custom_fields, [{ id: "field-priority", value: "Enterprise" }]);
  assert.ok(result.content[0].text.includes("Task created successfully"), result.content[0].text);
  assert.ok(
    result.content[0].text.includes("Account Tier (field_id: field-priority)"),
    result.content[0].text
  );

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("createTask aborts and creates nothing when a custom field name cannot be resolved", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerTaskToolsWrite } = await import("../tools/task-write-tools");
  const customFieldsModule = await import("../shared/custom-fields");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/user", method: "GET" })
    .reply(200, { user: { id: "u1", username: "me" } });

  (customFieldsModule as any).getListCustomFields = async () => [PRIORITY_FIELD];
  (customFieldsModule as any).resolveCustomFieldDefinition = () => {
    throw new Error('Unknown custom field "Bogus Field". Candidates: none.');
  };
  // No /list/list123/task interceptor is registered: reaching the create POST at
  // all would fail the test with an undici "no matching interceptor" error.

  const tools: Record<string, any> = {};
  registerTaskToolsWrite(makeServerStub(tools), [{ user: { username: "me", id: "u1" } }] as any);

  const result = await tools.createTask({
    list_id: "list123",
    name: "New Task",
    custom_fields: { "Bogus Field": "value" },
  });

  const text = result.content[0].text;
  assert.ok(/Unknown custom field "Bogus Field"/.test(text), text);
  assert.ok(!text.includes("Task created successfully"), text);

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("updateTask reports per-field custom_field_warnings without losing the fields that succeeded", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerTaskToolsWrite } = await import("../tools/task-write-tools");
  const customFieldsModule = await import("../shared/custom-fields");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/user", method: "GET" })
    .reply(200, { user: { id: "u1", username: "me" } });

  const OK_FIELD = { id: "field-ok", name: "Field A", type: "text" };
  const FAIL_FIELD = { id: "field-fail", name: "Field B", type: "text" };

  client
    .intercept({ path: "/api/v2/task/task123?include_markdown_description=true", method: "GET" })
    .reply(200, {
      id: "task123",
      name: "Old",
      markdown_description: "existing",
      status: { status: "open", type: "open" },
      assignees: [],
      list: { id: "list123" },
      url: "https://app.clickup.com/t/task123",
    });

  // custom_fields is the only change, so updateTask never PUTs the task itself and
  // instead refreshes it afterwards - same endpoint, no query string.
  client
    .intercept({ path: "/api/v2/task/task123", method: "GET" })
    .reply(200, {
      id: "task123",
      name: "Old",
      status: { status: "open", type: "open" },
      assignees: [],
      url: "https://app.clickup.com/t/task123",
    });

  let definitionsRequestedFor: string | undefined;
  (customFieldsModule as any).getListCustomFields = async (listId: string) => {
    definitionsRequestedFor = listId;
    return [OK_FIELD, FAIL_FIELD];
  };
  (customFieldsModule as any).resolveCustomFieldDefinition = (definitions: any[], key: string) => {
    const match = definitions.find((d: any) => d.name === key || d.id === key);
    if (!match) {
      throw new Error(`Unknown custom field "${key}"`);
    }
    return match;
  };
  (customFieldsModule as any).buildCustomFieldValuePayload = (_definition: any, input: unknown) => ({ value: input });
  (customFieldsModule as any).applyCustomFieldValues = async () => ({
    applied: ["Field A (field_id: field-ok)"],
    warnings: ["Field B (field_id: field-fail): 400 Bad Request"],
  });

  const tools: Record<string, any> = {};
  registerTaskToolsWrite(makeServerStub(tools), [{ user: { username: "me", id: "u1" } }] as any);

  const result = await tools.updateTask({
    task_id: "task123",
    custom_fields: { "Field A": "x", "Field B": "y" },
  });

  assert.equal(definitionsRequestedFor, "list123");
  const text = result.content[0].text;
  assert.ok(text.includes("Task updated successfully"), text);
  assert.ok(text.includes("custom_fields_updated: Field A (field_id: field-ok)"), text);
  assert.ok(text.includes("custom_field_warnings: Field B (field_id: field-fail): 400 Bad Request"), text);

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("updateTask clears a custom field when given null, instead of erroring on it", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerTaskToolsWrite } = await import("../tools/task-write-tools");
  const customFieldsModule = await import("../shared/custom-fields");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/user", method: "GET" })
    .reply(200, { user: { id: "u1", username: "me" } });

  const CLEAR_FIELD = { id: "field-clear", name: "Some Field", type: "text" };

  client
    .intercept({ path: "/api/v2/task/task123?include_markdown_description=true", method: "GET" })
    .reply(200, {
      id: "task123",
      name: "Old",
      markdown_description: "existing",
      status: { status: "open", type: "open" },
      assignees: [],
      list: { id: "list123" },
      url: "https://app.clickup.com/t/task123",
    });

  // custom_fields is the only change, so updateTask never PUTs the task itself and
  // instead refreshes it afterwards - same endpoint, no query string.
  client
    .intercept({ path: "/api/v2/task/task123", method: "GET" })
    .reply(200, {
      id: "task123",
      name: "Old",
      status: { status: "open", type: "open" },
      assignees: [],
      url: "https://app.clickup.com/t/task123",
    });

  (customFieldsModule as any).getListCustomFields = async () => [CLEAR_FIELD];
  (customFieldsModule as any).resolveCustomFieldDefinition = (definitions: any[], key: string) => {
    const match = definitions.find((d: any) => d.name === key || d.id === key);
    if (!match) {
      throw new Error(`Unknown custom field "${key}"`);
    }
    return match;
  };
  // Mirrors the real buildCustomFieldValuePayload: it deliberately throws on null,
  // since it only knows how to encode a value to POST, not how to clear a field.
  // If task-write-tools.ts still ran null through this on the pre-validation pass,
  // this throw would abort the update and the test below would fail.
  let encoderCalledWithNull = false;
  (customFieldsModule as any).buildCustomFieldValuePayload = (definition: any, input: unknown) => {
    if (input === null) {
      encoderCalledWithNull = true;
      throw new Error(
        `Custom field "${definition.name}" (field_id: ${definition.id}) got an empty value - pass null through applyCustomFieldValues to clear it instead`
      );
    }
    return { value: input };
  };
  let valuesPassedToApply: Record<string, unknown> | undefined;
  (customFieldsModule as any).applyCustomFieldValues = async (
    _taskId: string,
    _definitions: any[],
    values: Record<string, unknown>
  ) => {
    valuesPassedToApply = values;
    return { applied: ["Some Field (field_id: field-clear) - cleared"], warnings: [] };
  };

  const tools: Record<string, any> = {};
  registerTaskToolsWrite(makeServerStub(tools), [{ user: { username: "me", id: "u1" } }] as any);

  const result = await tools.updateTask({
    task_id: "task123",
    custom_fields: { "Some Field": null },
  });

  assert.equal(encoderCalledWithNull, false, "the value encoder must never be called with null");
  assert.deepEqual(valuesPassedToApply, { "Some Field": null });
  const text = result.content[0].text;
  assert.ok(text.includes("Task updated successfully"), text);
  assert.ok(text.includes("custom_fields_updated: Some Field (field_id: field-clear) - cleared"), text);
  assert.ok(!text.includes("custom_field_warnings"), text);

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("createTask rejects a null custom field value with a clear, deliberate message", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerTaskToolsWrite } = await import("../tools/task-write-tools");
  const customFieldsModule = await import("../shared/custom-fields");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/user", method: "GET" })
    .reply(200, { user: { id: "u1", username: "me" } });

  const CLEAR_FIELD = { id: "field-clear", name: "Some Field", type: "text" };
  (customFieldsModule as any).getListCustomFields = async () => [CLEAR_FIELD];
  (customFieldsModule as any).resolveCustomFieldDefinition = (definitions: any[], key: string) => {
    const match = definitions.find((d: any) => d.name === key || d.id === key);
    if (!match) {
      throw new Error(`Unknown custom field "${key}"`);
    }
    return match;
  };
  // No /list/list123/task interceptor is registered: reaching the create POST at
  // all would fail the test.

  const tools: Record<string, any> = {};
  registerTaskToolsWrite(makeServerStub(tools), [{ user: { username: "me", id: "u1" } }] as any);

  const result = await tools.createTask({
    list_id: "list123",
    name: "New Task",
    custom_fields: { "Some Field": null },
  });

  const text = result.content[0].text;
  assert.ok(/nothing to clear on a task that does not exist yet/.test(text), text);
  assert.ok(!text.includes("Task created successfully"), text);

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});

test("updateTask aborts before mutating anything when a custom field cannot be resolved", async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = "test-key";
  process.env.CLICKUP_TEAM_ID = "team1";

  const { registerTaskToolsWrite } = await import("../tools/task-write-tools");
  const customFieldsModule = await import("../shared/custom-fields");

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get("https://api.clickup.com");

  client
    .intercept({ path: "/api/v2/user", method: "GET" })
    .reply(200, { user: { id: "u1", username: "me" } });

  client
    .intercept({ path: "/api/v2/task/task123?include_markdown_description=true", method: "GET" })
    .reply(200, {
      id: "task123",
      name: "Old",
      status: { status: "open", type: "open" },
      assignees: [],
      list: { id: "list123" },
      url: "https://app.clickup.com/t/task123",
    });

  (customFieldsModule as any).getListCustomFields = async () => [];
  (customFieldsModule as any).resolveCustomFieldDefinition = () => {
    throw new Error('Unknown custom field "Nope"');
  };
  // No PUT/refresh GET/field POST is intercepted: any of those firing fails the test.

  const tools: Record<string, any> = {};
  registerTaskToolsWrite(makeServerStub(tools), [{ user: { username: "me", id: "u1" } }] as any);

  const result = await tools.updateTask({
    task_id: "task123",
    custom_fields: { Nope: "value" },
  });

  const text = result.content[0].text;
  assert.ok(/Unknown custom field "Nope"/.test(text), text);
  assert.ok(!text.includes("Task updated successfully"), text);

  await mockAgent.close();
  t.mock.timers.runAll();
  t.mock.timers.reset();
});
