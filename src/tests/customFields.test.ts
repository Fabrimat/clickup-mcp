import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockAgent, setGlobalDispatcher } from 'undici';

process.env.CLICKUP_API_KEY = 'test-key';
process.env.CLICKUP_TEAM_ID = 'team1';

const ACCOUNT = { apiKey: 'test-key', teamId: 'team1', name: 'Test Workspace' } as any;

/**
 * A task payload shaped the way GET /v2/task/{id} really answers: every field defined
 * on the list is present, the unset ones simply have no `value` key, two fields share
 * the name "Company", and every problematic type is represented.
 */
function taskWithFields(): any {
  return {
    id: 'task123',
    custom_fields: [
      {
        id: 'f-company-rel',
        name: 'Company',
        type: 'tasks',
        type_config: {},
        value: [{ id: 'abc123', name: 'Acme GmbH', status: { status: 'open' } }],
      },
      {
        id: 'f-company-txt',
        name: 'Company',
        type: 'short_text',
        type_config: {},
        value: 'Acme Holding',
      },
      {
        id: 'f-stage',
        name: 'Stage',
        type: 'drop_down',
        type_config: {
          options: [
            { id: 'opt-lead', name: 'Lead', color: null, orderindex: 0 },
            { id: 'opt-won', name: 'Won', color: '#00ff00', orderindex: 1 },
          ],
        },
        value: 1,
      },
      {
        id: 'f-topics',
        name: 'Topics',
        type: 'labels',
        type_config: {
          options: [
            { id: 'lbl-ops', label: 'Operations', color: '#ff0000' },
            { id: 'lbl-legal', label: 'Legal', color: '#0000ff' },
          ],
        },
        value: ['lbl-legal', 'lbl-ops'],
      },
      {
        id: 'f-reviewers',
        name: 'Reviewers',
        type: 'users',
        type_config: {},
        value: [
          { id: 111, username: 'Alice', email: 'alice@example.com' },
          { id: 222, username: 'Bob', email: 'bob@example.com' },
        ],
      },
      {
        id: 'f-kickoff',
        name: 'Kickoff',
        type: 'date',
        type_config: { date_time: false },
        // 2026-08-30T00:00:00Z
        value: '1788048000000',
      },
      {
        id: 'f-budget',
        name: 'Budget',
        type: 'currency',
        type_config: { currency_type: 'EUR', precision: 2, default: null },
        value: '1500.5',
      },
      {
        id: 'f-office',
        name: 'Office',
        type: 'location',
        type_config: {},
        value: {
          location: { lat: 52.52, lng: 13.405 },
          formatted_address: 'Unter den Linden 1, 10117 Berlin, Germany',
        },
      },
      {
        id: 'f-notes',
        name: 'Client Notes',
        type: 'text',
        type_config: {},
        // no `value` key at all - the field exists on the list but was never filled in
      },
      {
        id: 'f-billable',
        name: 'Billable',
        type: 'checkbox',
        type_config: {},
        value: 'false',
      },
    ],
  };
}

test('renderCustomFields (verbose) disambiguates colliding names, exposes field ids and keeps empty fields', async () => {
  const { renderCustomFields } = await import('../shared/custom-fields');
  const lines = renderCustomFields(taskWithFields(), true);
  const text = lines.join('\n');

  // Defect 1: two fields named "Company" must not emit the same key
  const companyKeys = lines
    .filter((line) => line.startsWith('custom_company'))
    .map((line) => line.split(':')[0]);
  assert.deepEqual(companyKeys, ['custom_company_f-company-rel', 'custom_company_f-company-txt']);
  // unique names stay clean
  assert.ok(text.includes('custom_stage:'));

  // Defect 2: the field id is what makes a write-back possible
  assert.match(text, /custom_stage: Won \[field_id: f-stage, type: drop_down/);
  assert.match(text, /options: "Lead" \(id: opt-lead\), "Won" \(id: opt-won\)/);

  // Defect 3: a field the API returned without a `value` key is still listed
  assert.match(text, /custom_client_notes: \(empty\) \[field_id: f-notes, type: text\]/);

  // Defect 4: users render usernames, not [object Object]
  assert.match(text, /custom_reviewers: Alice \(user_id: 111\), Bob \(user_id: 222\)/);

  // Defect 5: labels resolve their UUIDs through type_config.options[].label
  assert.match(text, /custom_topics: Legal, Operations/);
  assert.ok(!text.includes('lbl-legal:'));

  // Defect 6: a linked task keeps its id
  assert.match(text, /custom_company_f-company-rel: Acme GmbH \(task_id: abc123, status: open\)/);

  // Defect 7: dates are ISO, not epoch ms
  assert.match(text, /custom_kickoff: 2026-08-30 \[field_id: f-kickoff, type: date, date_time: false\]/);

  // Defect 8: currency keeps currency_type and precision
  assert.match(text, /custom_budget: 1500\.50 EUR \[field_id: f-budget, type: currency, currency: EUR, precision: 2\]/);

  // Defect 9: location uses formatted_address instead of JSON
  assert.match(
    text,
    /custom_office: Unter den Linden 1, 10117 Berlin, Germany \(lat: 52\.52, lng: 13\.405\)/
  );

  // a false checkbox is a value, not an absence
  assert.match(text, /custom_billable: false \[field_id: f-billable, type: checkbox\]/);
});

test('renderCustomFields (compact) drops schema and empty fields but keeps disambiguation', async () => {
  const { renderCustomFields } = await import('../shared/custom-fields');
  const lines = renderCustomFields(taskWithFields(), false);
  const text = lines.join('\n');

  assert.ok(!text.includes('field_id'), 'search results must not pay for the field schema');
  assert.ok(!text.includes('options:'));
  assert.ok(!text.includes('(empty)'));
  assert.ok(!text.includes('custom_client_notes'));

  // key disambiguation is correctness, not verbosity
  assert.ok(text.includes('custom_company_f-company-rel: Acme GmbH (task_id: abc123, status: open)'));
  assert.ok(text.includes('custom_company_f-company-txt: Acme Holding'));
  assert.ok(text.includes('custom_stage: Won'));
  assert.ok(text.includes('custom_budget: 1500.50 EUR'));
});

test('renderCustomFields returns nothing for a task without custom fields', async () => {
  const { renderCustomFields } = await import('../shared/custom-fields');
  assert.deepEqual(renderCustomFields({ id: 'x' }, true), []);
  assert.deepEqual(renderCustomFields({ id: 'x', custom_fields: [] }, false), []);
});

test('normalizeCustomFieldValue decodes the remaining types and never crashes', async () => {
  const { normalizeCustomFieldValue } = await import('../shared/custom-fields');

  // dropdown selected by UUID instead of orderindex
  assert.equal(
    normalizeCustomFieldValue({
      id: 'f',
      name: 'Stage',
      type: 'drop_down',
      type_config: { options: [{ id: 'opt-won', name: 'Won', orderindex: 1 }] },
      value: 'opt-won',
    }),
    'Won'
  );

  // date with a time part
  assert.match(
    normalizeCustomFieldValue({
      id: 'f',
      name: 'Due',
      type: 'date',
      type_config: { date_time: true },
      value: 1788048000000,
    }),
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[+-]\d{2}:\d{2}$/
  );

  assert.equal(
    normalizeCustomFieldValue({
      id: 'f',
      name: 'Progress',
      type: 'manual_progress',
      type_config: { start: 0, end: 100 },
      value: { current: 20, start: 0, end: 100, percent_complete: 20 },
    }),
    '20 of 100 - 20%'
  );

  assert.equal(
    normalizeCustomFieldValue({
      id: 'f',
      name: 'Auto',
      type: 'automatic_progress',
      type_config: {},
      value: { percent_complete: 66 },
    }),
    '66%'
  );

  assert.equal(
    normalizeCustomFieldValue({
      id: 'f',
      name: 'Rating',
      type: 'emoji',
      type_config: { count: 5, code_point: '2b50' },
      value: 3,
    }),
    '3/5'
  );

  // undocumented shapes must render, not throw
  assert.equal(
    normalizeCustomFieldValue({ id: 'f', name: 'Calc', type: 'formula', type_config: {}, value: { value: 42 } }),
    '42'
  );
  assert.equal(
    normalizeCustomFieldValue({ id: 'f', name: 'Roll', type: 'rollup', type_config: {}, value: [1, 2] }),
    '1, 2'
  );

  // no value at all
  assert.equal(normalizeCustomFieldValue({ id: 'f', name: 'Empty', type: 'text', type_config: {} }), '');
  assert.equal(normalizeCustomFieldValue(undefined), '');
});

const DEFINITIONS: any[] = [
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
  },
  {
    id: 'f-topics',
    name: 'Topics',
    type: 'labels',
    type_config: {
      options: [
        { id: 'lbl-ops', label: 'Operations' },
        { id: 'lbl-legal', label: 'Legal' },
      ],
    },
  },
  { id: 'f-reviewers', name: 'Reviewers', type: 'users', type_config: {} },
  { id: 'f-related', name: 'Related', type: 'tasks', type_config: {} },
  { id: 'f-kickoff', name: 'Kickoff', type: 'date', type_config: { date_time: true } },
  { id: 'f-deadline', name: 'Deadline', type: 'date', type_config: { date_time: false } },
  { id: 'f-budget', name: 'Budget', type: 'currency', type_config: { currency_type: 'EUR', precision: 2 } },
  { id: 'f-office', name: 'Office', type: 'location', type_config: {} },
  { id: 'f-progress', name: 'Progress', type: 'manual_progress', type_config: { start: 0, end: 100 } },
  { id: 'f-rating', name: 'Rating', type: 'emoji', type_config: { count: 5 } },
  { id: 'f-billable', name: 'Billable', type: 'checkbox', type_config: {} },
  { id: 'f-notes', name: 'Client Notes', type: 'text', type_config: {} },
  { id: 'f-calc', name: 'Calc', type: 'formula', type_config: {} },
  { id: 'f-votes', name: 'Votes', type: 'voting', type_config: {} },
  { id: 'f-company-a', name: 'Company', type: 'tasks', type_config: {} },
  { id: 'f-company-b', name: 'Company', type: 'short_text', type_config: {} },
];

test('resolveCustomFieldDefinition matches by id, name and rendered key, and throws on ambiguity', async () => {
  const { resolveCustomFieldDefinition } = await import('../shared/custom-fields');

  assert.equal(resolveCustomFieldDefinition(DEFINITIONS, 'f-stage').name, 'Stage');
  assert.equal(resolveCustomFieldDefinition(DEFINITIONS, 'stage').id, 'f-stage');
  assert.equal(resolveCustomFieldDefinition(DEFINITIONS, 'STAGE').id, 'f-stage');
  assert.equal(resolveCustomFieldDefinition(DEFINITIONS, 'custom_client_notes').id, 'f-notes');
  // the disambiguated key emitted by renderCustomFields round-trips
  assert.equal(resolveCustomFieldDefinition(DEFINITIONS, 'custom_company_f-company-b').id, 'f-company-b');

  assert.throws(
    () => resolveCustomFieldDefinition(DEFINITIONS, 'Company'),
    (error: Error) =>
      /Ambiguous custom field "Company"/.test(error.message) &&
      error.message.includes('f-company-a') &&
      error.message.includes('f-company-b')
  );

  assert.throws(
    () => resolveCustomFieldDefinition(DEFINITIONS, 'Nope'),
    /Unknown custom field "Nope"\. Available fields: /
  );

  assert.throws(() => resolveCustomFieldDefinition(DEFINITIONS, '  '), /must be a field name or field id/);
});

test('buildCustomFieldValuePayload encodes every writable type from LLM-friendly input', async () => {
  const { buildCustomFieldValuePayload, resolveCustomFieldDefinition } = await import(
    '../shared/custom-fields'
  );
  const def = (key: string) => resolveCustomFieldDefinition(DEFINITIONS, key);

  // dropdown: name, orderindex and UUID all encode to the UUID
  assert.deepEqual(buildCustomFieldValuePayload(def('Stage'), 'won'), { value: 'opt-won' });
  assert.deepEqual(buildCustomFieldValuePayload(def('Stage'), 1), { value: 'opt-won' });
  assert.deepEqual(buildCustomFieldValuePayload(def('Stage'), 'opt-lead'), { value: 'opt-lead' });

  // labels: full replacement, names resolved to option UUIDs
  assert.deepEqual(buildCustomFieldValuePayload(def('Topics'), ['Legal', 'lbl-ops']), {
    value: ['lbl-legal', 'lbl-ops'],
  });
  assert.deepEqual(buildCustomFieldValuePayload(def('Topics'), []), { value: [] });

  // users: bare id list expands into the add/rem envelope
  assert.deepEqual(buildCustomFieldValuePayload(def('Reviewers'), [111, '222']), {
    value: { add: [111, 222], rem: [] },
  });
  assert.deepEqual(buildCustomFieldValuePayload(def('Reviewers'), { add: [111], rem: [987] }), {
    value: { add: [111], rem: [987] },
  });

  // tasks
  assert.deepEqual(buildCustomFieldValuePayload(def('Related'), 'abc123'), {
    value: { add: ['abc123'], rem: [] },
  });

  // date: ISO in, epoch ms + value_options out
  const iso = buildCustomFieldValuePayload(def('Kickoff'), '2026-08-30T12:00:00Z');
  assert.deepEqual(iso, { value: Date.parse('2026-08-30T12:00:00Z'), value_options: { time: true } });
  const dateOnly = buildCustomFieldValuePayload(def('Deadline'), 1788048000000);
  assert.deepEqual(dateOnly, { value: 1788048000000, value_options: { time: false } });

  assert.deepEqual(
    buildCustomFieldValuePayload(def('Office'), {
      lat: 52.52,
      lng: 13.405,
      formatted_address: 'Unter den Linden 1, Berlin',
    }),
    { value: { location: { lat: 52.52, lng: 13.405 }, formatted_address: 'Unter den Linden 1, Berlin' } }
  );

  assert.deepEqual(buildCustomFieldValuePayload(def('Progress'), 20), { value: { current: 20 } });
  assert.deepEqual(buildCustomFieldValuePayload(def('Rating'), 3), { value: 3 });
  assert.deepEqual(buildCustomFieldValuePayload(def('Billable'), 'true'), { value: true });
  assert.deepEqual(buildCustomFieldValuePayload(def('Billable'), false), { value: false });
  assert.deepEqual(buildCustomFieldValuePayload(def('Budget'), '1500.5'), { value: 1500.5 });
  assert.deepEqual(buildCustomFieldValuePayload(def('Client Notes'), 'hello'), { value: 'hello' });
});

test('buildCustomFieldValuePayload throws on read-only types and unusable values', async () => {
  const { buildCustomFieldValuePayload, resolveCustomFieldDefinition } = await import(
    '../shared/custom-fields'
  );
  const def = (key: string) => resolveCustomFieldDefinition(DEFINITIONS, key);

  assert.throws(() => buildCustomFieldValuePayload(def('Calc'), 1), /formula\) is calculated by ClickUp/);
  assert.throws(() => buildCustomFieldValuePayload(def('Votes'), 1), /voting\) is calculated by ClickUp/);
  assert.throws(
    () => buildCustomFieldValuePayload({ id: 'x', name: 'Auto', type: 'automatic_progress' }, 1),
    /cannot be written/
  );
  assert.throws(
    () => buildCustomFieldValuePayload({ id: 'x', name: 'Roll', type: 'rollup' }, 1),
    /cannot be written/
  );

  assert.throws(() => buildCustomFieldValuePayload(def('Stage'), 'Nope'), /Unknown option "Nope"/);
  assert.throws(() => buildCustomFieldValuePayload(def('Rating'), 9), /between 0 and 5/);
  assert.throws(() => buildCustomFieldValuePayload(def('Kickoff'), 'next tuesday'), /epoch milliseconds or an ISO date/);
  assert.throws(() => buildCustomFieldValuePayload(def('Office'), 'Berlin'), /does not geocode/);
  assert.throws(() => buildCustomFieldValuePayload(def('Budget'), 'lots'), /expects a number/);
  assert.throws(() => buildCustomFieldValuePayload(def('Billable'), 'maybe'), /expects true or false/);
  assert.throws(() => buildCustomFieldValuePayload(def('Reviewers'), ['alice']), /numeric user ids/);
  assert.throws(() => buildCustomFieldValuePayload(def('Stage'), null), /pass null through applyCustomFieldValues/);
});

test('buildCustomFieldValuePayload never guesses between options with the same name', async () => {
  const { buildCustomFieldValuePayload } = await import('../shared/custom-fields');
  const definition = {
    id: 'f-dup',
    name: 'Owner',
    type: 'drop_down',
    type_config: {
      options: [
        { id: 'opt-1', name: 'Team A', orderindex: 0 },
        { id: 'opt-2', name: 'Team A', orderindex: 1 },
      ],
    },
  };

  assert.throws(
    () => buildCustomFieldValuePayload(definition, 'Team A'),
    (error: Error) =>
      /Ambiguous option "Team A"/.test(error.message) &&
      error.message.includes('opt-1') &&
      error.message.includes('opt-2')
  );
});

test('buildCreateCustomFieldEntry returns {id, value} and flattens the add/rem envelope', async () => {
  const { buildCreateCustomFieldEntry, resolveCustomFieldDefinition } = await import(
    '../shared/custom-fields'
  );
  const def = (key: string) => resolveCustomFieldDefinition(DEFINITIONS, key);

  assert.deepEqual(buildCreateCustomFieldEntry(def('Stage'), 'Won'), {
    id: 'f-stage',
    value: 'opt-won',
  });
  // the create body ignores value_options, so it must not depend on them
  assert.deepEqual(buildCreateCustomFieldEntry(def('Kickoff'), 1788048000000), {
    id: 'f-kickoff',
    value: 1788048000000,
  });
  // ... and it takes plain id arrays, there is nothing to remove on a new task
  assert.deepEqual(buildCreateCustomFieldEntry(def('Reviewers'), [111, 222]), {
    id: 'f-reviewers',
    value: [111, 222],
  });
  assert.deepEqual(buildCreateCustomFieldEntry(def('Related'), ['abc123']), {
    id: 'f-related',
    value: ['abc123'],
  });
  assert.throws(() => buildCreateCustomFieldEntry(def('Calc'), 1), /cannot be written/);
});

test('applyCustomFieldValues posts one request per field and turns API failures into warnings', async (t) => {
  t.mock.timers.enable();
  const { applyCustomFieldValues } = await import('../shared/custom-fields');

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get('https://api.clickup.com');

  const bodies: Record<string, any> = {};
  const capture = (fieldId: string) => (options: any) => {
    bodies[fieldId] = JSON.parse(options.body as string);
    return {};
  };

  client
    .intercept({ path: '/api/v2/task/task123/field/f-stage', method: 'POST' })
    .reply(200, capture('f-stage'));
  client
    .intercept({ path: '/api/v2/task/task123/field/f-budget', method: 'POST' })
    .reply(400, { err: 'Field value invalid' });
  client
    .intercept({ path: '/api/v2/task/task123/field/f-reviewers', method: 'POST' })
    .reply(200, capture('f-reviewers'));

  const result = await applyCustomFieldValues(
    'task123',
    DEFINITIONS,
    { Stage: 'Won', Budget: 10, Reviewers: [111] },
    ACCOUNT
  );

  assert.deepEqual(result.applied, [
    'Stage (field_id: f-stage)',
    'Reviewers (field_id: f-reviewers)',
  ]);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /Could not set Budget \(field_id: f-budget\): 400/);

  assert.deepEqual(bodies['f-stage'], { value: 'opt-won' });
  assert.deepEqual(bodies['f-reviewers'], { value: { add: [111], rem: [] } });

  (mockAgent as any).assertNoPendingInterceptors();
  await mockAgent.close();
  t.mock.timers.reset();
});

test('applyCustomFieldValues clears a field with DELETE and rejects unknown keys before writing anything', async (t) => {
  t.mock.timers.enable();
  const { applyCustomFieldValues } = await import('../shared/custom-fields');

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get('https://api.clickup.com');

  client
    .intercept({ path: '/api/v2/task/task123/field/f-notes', method: 'DELETE' })
    .reply(200, {});

  const cleared = await applyCustomFieldValues('task123', DEFINITIONS, { 'Client Notes': null }, ACCOUNT);
  assert.deepEqual(cleared, { applied: ['Client Notes (field_id: f-notes)'], warnings: [] });

  // A caller mistake must surface as an error, not as a warning on a half-written task:
  // the valid field in the same batch is never sent.
  client.intercept({ path: '/api/v2/task/task123/field/f-stage', method: 'POST' }).reply(200, {});
  await assert.rejects(
    () => applyCustomFieldValues('task123', DEFINITIONS, { Stage: 'Won', Nope: 1 }, ACCOUNT),
    /Unknown custom field "Nope"/
  );
  assert.equal((mockAgent as any).pendingInterceptors().length, 1, 'nothing may be written before resolution succeeds');

  await mockAgent.close();
  t.mock.timers.reset();
});

test('getListCustomFields caches the promise so concurrent callers share one request', async (t) => {
  t.mock.timers.enable();
  const { getListCustomFields } = await import('../shared/custom-fields');

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get('https://api.clickup.com');

  let calls = 0;
  client.intercept({ path: '/api/v2/list/list1/field', method: 'GET' }).reply(200, () => {
    calls++;
    return { fields: [{ id: 'f-stage', name: 'Stage', type: 'drop_down', type_config: { options: [] } }] };
  });

  const [first, second] = await Promise.all([
    getListCustomFields('list1'),
    getListCustomFields('list1'),
  ]);
  const third = await getListCustomFields('list1');

  assert.equal(calls, 1, 'concurrent callers must share one request');
  assert.equal(first[0].id, 'f-stage');
  assert.equal(second, first);
  assert.equal(third, first);

  // the cache is evicted after the rate limit window
  client.intercept({ path: '/api/v2/list/list1/field', method: 'GET' }).reply(200, () => {
    calls++;
    return { fields: [] };
  });
  t.mock.timers.tick(60000);
  await getListCustomFields('list1');
  assert.equal(calls, 2, 'the cache must expire after 60s');

  (mockAgent as any).assertNoPendingInterceptors();
  await mockAgent.close();
  t.mock.timers.reset();
});

test('getListCustomFields does not cache a failure', async (t) => {
  t.mock.timers.enable();
  const { getListCustomFields } = await import('../shared/custom-fields');

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get('https://api.clickup.com');

  client.intercept({ path: '/api/v2/list/list2/field', method: 'GET' }).reply(500, { err: 'boom' });
  await assert.rejects(() => getListCustomFields('list2'), /Error fetching custom fields for list list2: 500/);

  client
    .intercept({ path: '/api/v2/list/list2/field', method: 'GET' })
    .reply(200, { fields: [{ id: 'f-a', name: 'A', type: 'text' }] });
  const fields = await getListCustomFields('list2');
  assert.equal(fields[0].id, 'f-a');

  (mockAgent as any).assertNoPendingInterceptors();
  await mockAgent.close();
  t.mock.timers.reset();
});

test('getListCustomFields does not let a failed attempt evict the retry that replaced it', async (t) => {
  t.mock.timers.enable();
  const { getListCustomFields } = await import('../shared/custom-fields');

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
  const client = mockAgent.get('https://api.clickup.com');

  // t=0: the first attempt fails and is evicted right away, but its 60s timer was
  // already armed and must not touch whatever is cached when it fires.
  client.intercept({ path: '/api/v2/list/list3/field', method: 'GET' }).reply(500, { err: 'boom' });
  await assert.rejects(() => getListCustomFields('list3'), /500/);

  // t=30s: the retry succeeds and gets its own deadline at t=90s.
  t.mock.timers.tick(30000);
  client
    .intercept({ path: '/api/v2/list/list3/field', method: 'GET' })
    .reply(200, { fields: [{ id: 'f-a', name: 'A', type: 'text' }] });
  const retried = await getListCustomFields('list3');

  // t=60s: the failed attempt deadline passes. The retry must still be cached - a
  // third request here would find no interceptor left and blow up.
  t.mock.timers.tick(31000);
  const stillCached = await getListCustomFields('list3');
  assert.equal(stillCached, retried, 'the stale timer must not evict the fresh entry');
  assert.equal(stillCached[0].id, 'f-a');

  (mockAgent as any).assertNoPendingInterceptors();
  await mockAgent.close();
  t.mock.timers.reset();
});
