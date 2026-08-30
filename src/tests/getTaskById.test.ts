import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockAgent, setGlobalDispatcher } from 'undici';

// Helper to register tool and call handler

test('getTaskById makes correct API calls', async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = 'test-key';
  process.env.CLICKUP_TEAM_ID = 'team1';

  const { registerTaskToolsRead } = await import('../tools/task-tools');

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get('https://api.clickup.com');

  client.intercept({ path: '/api/v2/team', method: 'GET' })
    .reply(200, { teams: [{ id: 'team1', members: [] }] });

  client.intercept({ path: /\/api\/v2\/task\/task123.*/, method: 'GET' })
    .reply(200, {
      id: 'task123',
      name: 'Test Task',
      markdown_description: '',
      attachments: [],
      creator: { username: 'creator', id: '1' },
      assignees: [],
      list: { id: 'list1', name: 'List' },
      space: { id: 'space1', name: 'Space' },
      status: { status: 'open', type: 'open' },
      url: 'https://app.clickup.com/t/task123',
      date_created: '0',
      date_updated: '0',
      custom_fields: [
        {
          id: 'f-stage',
          name: 'Stage',
          type: 'drop_down',
          type_config: {
            options: [
              { id: 'opt-lead', name: 'Lead', orderindex: 0 },
              { id: 'opt-won', name: 'Won', orderindex: 1 },
            ],
          },
          value: 1,
        },
        {
          // GET task returns every field defined on the list - unset ones simply have
          // no `value` key
          id: 'f-notes',
          name: 'Client Notes',
          type: 'text',
          type_config: {},
        },
      ],
    });

  client.intercept({ path: /\/api\/v2\/task\/task123\/comment.*/, method: 'GET' })
    .reply(200, { comments: [] });

  client.intercept({ path: '/api/v2/task/task123/time_in_status', method: 'GET' })
    .reply(200, { status_history: [], current_status: null });

  client.intercept({ path: /\/api\/v2\/team\/team1\/time_entries.*/, method: 'GET' })
    .reply(200, { data: [] });

  const tools: Record<string, any> = {};
  const serverStub = {
    tool: (name: string, _desc: string, _schema: any, _opts: any, handler: any) => {
      tools[name] = handler;
    }
  } as any;

  registerTaskToolsRead(serverStub, [{ user: { username: 'me', id: 'u1' } }] as any);

  const result = await tools.getTaskById({ id: 'task123' });
  const metadata = result.content.find((block: any) =>
    typeof block.text === 'string' && block.text.includes('task_id: task123')
  );
  assert.ok(metadata, 'the metadata block must be part of the response');

  // The detail view is the write-back view: a dropdown decoded to its option name,
  // plus the field_id and the options an agent needs to set it again.
  assert.match(
    metadata.text,
    /custom_stage: Won \[field_id: f-stage, type: drop_down, options: "Lead" \(id: opt-lead\), "Won" \(id: opt-won\)\]/
  );
  // ... including the fields that are defined on the list but still empty
  assert.match(metadata.text, /custom_client_notes: \(empty\) \[field_id: f-notes, type: text\]/);

  (mockAgent as any).assertNoPendingInterceptors();
  await mockAgent.close();
  t.mock.timers.reset();
});

test('getTaskById surfaces a 404 as an error instead of crashing', async (t) => {
  t.mock.timers.enable();
  process.env.CLICKUP_API_KEY = 'test-key';
  process.env.CLICKUP_TEAM_ID = 'team1';

  const { registerTaskToolsRead } = await import('../tools/task-tools');

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get('https://api.clickup.com');

  client.intercept({ path: /\/api\/v2\/task\/nope123.*/, method: 'GET' })
    .reply(404, { err: 'Task not found' });

  const tools: Record<string, any> = {};
  const serverStub = {
    tool: (name: string, _desc: string, _schema: any, _opts: any, handler: any) => {
      tools[name] = handler;
    }
  } as any;

  registerTaskToolsRead(serverStub, [{ user: { username: 'me', id: 'u1' } }] as any);

  await assert.rejects(
    () => tools.getTaskById({ id: 'nope123' }),
    /Error fetching task nope123: 404/
  );

  await mockAgent.close();
  t.mock.timers.reset();
});

