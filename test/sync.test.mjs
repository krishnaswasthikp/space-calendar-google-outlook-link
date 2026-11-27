import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const rows = new Map();
const secrets = new Map();
const jobs = [];
const calendars = new Map();
const calls = [];
const jiraUsers = ['jira-a', 'jira-b'];
let assignee = jiraUsers[0];
let sprintState = 'active';
let title = 'Initial title';
let signedInUser = 'jira-a';

const copy = value => structuredClone(value);
const get = map => async key => copy(map.get(key));
const remove = map => async key => map.delete(key);
const set = map => async (key, value, options) => {
  if (options?.keyPolicy === 'FAIL_IF_EXISTS' && map.has(key)) throw new Error('Duplicate key');
  map.set(key, copy(value));
};

function issue() {
  return {
    id: '12345', key: 'TEST-1',
    fields: {
      summary: title, assignee: { accountId: assignee }, description: 'Handle <sample> items.',
      customfield_10123: '2099-06-01', duedate: '2099-06-07',
      customfield_10124: [{ state: sprintState }],
    },
  };
}

const ok = data => new Response(JSON.stringify(data));
const missing = () => new Response('', { status: 404 });

function jira(accountId) {
  accountId ||= signedInUser;
  return {
    requestJira: async (path, options) => {
      calls.push({ accountId, path });
      if (path === '/rest/api/3/field') return ok([
        { id: 'customfield_10123', name: 'Start Date', custom: true, schema: { type: 'date' } },
        { id: 'customfield_10124', name: 'Sprint', schema: { custom: 'com.pyxis.greenhopper.jira:gh-sprint' } },
      ]);
      if (path === '/rest/api/3/search/jql') {
        const { jql, fields } = JSON.parse(options.body);
        const calendarView = jql.includes('cf[10123] <=');
        assert.match(jql, calendarView ? /cf\[10123\] <=/ : /cf\[10123\] IS NOT EMPTY/);
        assert.equal(fields.includes('description'), !calendarView && !jql.includes('openSprints()'));
        return ok({ isLast: true, issues: accountId === assignee ? [issue()] : [] });
      }
      if (path.endsWith('?fields=assignee')) return ok({ fields: { assignee: { accountId: assignee } } });
      if (path.includes('/issue/12345?fields=')) return ok(issue());
      throw new Error('Unexpected Jira path ' + path);
    },
  };
}

async function google(url, options) {
  const { hostname, pathname, searchParams } = new URL(url);
  const { method = 'GET', body } = options;
  calls.push({ hostname, pathname, method });

  if (hostname === 'oauth2.googleapis.com') {
    const form = new URLSearchParams(body);
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('redirect_uri'), 'https://example.com/oauth');
    assert.equal(form.get('code_verifier').length, 43);
    return ok({
      access_token: 'access-' + form.get('code'), refresh_token: 'refresh-' + form.get('code'),
      expires_in: 3600,
      scope: form.get('code') === 'missing-scope' ? 'openid' : 'openid https://www.googleapis.com/auth/calendar.app.created',
    });
  }

  const who = options.headers.Authorization.split('access-')[1];
  if (hostname === 'openidconnect.googleapis.com') {
    return ok({ sub: 'google-' + who, email: who + '@example.com' });
  }

  const [, , , collection, calendarId, eventCollection, eventId] = pathname.split('/');
  assert.equal(collection, 'calendars');
  if (!calendarId) {
    const summary = JSON.parse(body).summary;
    const id = who + (summary.includes('Manual') ? '-manual' : '-calendar');
    calendars.set(id, new Map());
    return ok({ id });
  }
  const events = calendars.get(calendarId);
  if (!events) return missing();
  if (!eventCollection) return ok({ id: calendarId });
  if (method === 'GET' && !eventId) {
    assert.equal(searchParams.get('privateExtendedProperty'), 'jiraSync=1');
    return ok({ items: [...events.values()] });
  }
  if (method === 'GET') return events.has(eventId) ? ok(events.get(eventId)) : missing();
  if (method === 'DELETE') {
    events.delete(eventId);
    return new Response(null, { status: 204 });
  }
  const data = JSON.parse(body);
  const id = eventId || data.id;
  assert.ok(id);
  events.set(id, { ...data, id });
  return ok(events.get(id));
}

mock.module('@forge/api', {
  defaultExport: { asApp: () => jira('app'), asUser: jira, fetch: google },
  namedExports: {
    route: (parts, ...values) => parts.reduce((result, part, i) => result + part + (values[i] ?? ''), ''),
    webTrigger: { getUrl: async () => 'https://example.com/oauth' },
  },
});
mock.module('@forge/kvs', {
  namedExports: {
    WhereConditions: { beginsWith: prefix => prefix },
    kvs: {
      get: get(rows), set: set(rows), delete: remove(rows),
      getSecret: get(secrets), setSecret: set(secrets), deleteSecret: remove(secrets),
      query: () => ({
        where: (_field, prefix) => ({
          limit: () => ({ getMany: async () => ({
            results: [...rows].filter(([key]) => key.startsWith(prefix))
              .map(([key, value]) => ({ key, value: copy(value) })),
          }) }),
        }),
      }),
    },
  },
});
mock.module('@forge/resolver', {
  defaultExport: class {
    definitions = {};
    define(name, run) { this.definitions[name] = run; }
    getDefinitions() { return this.definitions; }
  },
});
mock.module('@forge/events', {
  namedExports: {
    Queue: class { async push(events) { jobs.push(...events); } },
    InvocationError: class { constructor(options) { Object.assign(this, options); } },
    InvocationErrorCode: {
      FUNCTION_RETRY_REQUEST: 'retry', FUNCTION_UPSTREAM_RATE_LIMITED: 'rateLimited',
    },
  },
});

const { handler, googleCallback, jiraEvent, daily, worker } = await import('../src/index.js');
process.env.GOOGLE_CLIENT_ID = 'test-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-secret';

async function drain() {
  while (jobs.length) {
    const job = jobs.shift();
    assert.equal(job.concurrency.limit, 1);
    assert.equal(await worker(job), undefined);
  }
}

async function connect(accountId, code) {
  const context = { accountId };
  const { url } = await handler.connect({ context });
  const params = new URL(url).searchParams;
  assert.equal(params.get('access_type'), 'offline');
  assert.equal(params.get('code_challenge_method'), 'S256');
  const event = { method: 'GET', queryParameters: { state: [params.get('state')], code: [code] } };
  assert.equal((await googleCallback(event)).statusCode, 200);
  assert.equal((await googleCallback(event)).statusCode, 400);
  await drain();
  const status = await handler.status({ context });
  assert.equal(status.status, 'connected');
  assert.ok(status.lastSync);
}

test('declining Calendar access does not enroll the Jira user', async () => {
  const context = { accountId: 'jira-other' };
  const { url } = await handler.connect({ context });
  const state = new URL(url).searchParams.get('state');
  const result = await googleCallback({
    method: 'GET', queryParameters: { state: [state], code: ['missing-scope'] },
  });
  assert.equal(result.statusCode, 400);
  assert.match(result.body, /Google Calendar access is required/);
  assert.equal(jobs.length, 0);
  assert.equal((await handler.status({ context })).status, 'disconnected');
  calls.length = 0;
});

test('the Jira calendar works independently from Google enrollment', async () => {
  const context = { accountId: jiraUsers[0] };
  const events = await handler.calendar({ context, payload: { start: '2099-05-31', end: '2099-07-12' } });
  assert.equal(events[0].key, 'TEST-1');
  assert.equal((await handler.status({ context })).status, 'disconnected');
  assert.equal(calendars.size, 0);
});

test('Google enrollment, issue jobs, and manual sync maintain their own calendar events', async () => {
  await connect(jiraUsers[0], 'alice');
  await connect(jiraUsers[1], 'bob');
  const alice = calendars.get('alice-calendar');
  const bob = calendars.get('bob-calendar');
  assert.equal(alice.size, 1);
  assert.equal(bob.size, 0);
  assert.equal(calls.filter(call => call.hostname === 'oauth2.googleapis.com').length, 2);
  assert.ok([...secrets.values()].some(value => value.refresh === 'refresh-alice'));
  assert.ok(!JSON.stringify([...rows]).includes('refresh-alice'));

  title = 'Updated title';
  await jiraEvent({ eventType: 'avi:jira:updated:issue', issue: { id: '12345' } });
  await drain();
  assert.equal([...alice.values()][0].summary, 'TEST-1: Updated title');

  sprintState = 'closed';
  const context = { accountId: jiraUsers[0] };
  const calendar = await handler.calendar({ context, payload: { start: '2099-05-31', end: '2099-07-12' } });
  assert.equal(calendar[0].key, 'TEST-1');
  assert.equal(calendar[0].due, '2099-06-07');
  await assert.rejects(handler.calendar({ context, payload: { start: '2099-01-01', end: '2099-07-12' } }), /valid calendar range/);
  await handler.sync({ context, payload: { manual: true } });
  await drain();
  const manual = calendars.get('alice-manual');
  assert.equal(manual.size, 1);
  assert.match([...manual.values()][0].description, /Handle &lt;sample&gt; items/);
  assert.equal((await handler.status({ context })).lastManualSyncCounts.created, 1);
  await daily();
  await drain();
  assert.equal(alice.size, 0);
  assert.equal(manual.size, 1);

  sprintState = 'active';
  await jiraEvent({ eventType: 'avi:jira-software:started:sprint' });
  await drain();
  assert.equal(alice.size, 1);

  assignee = jiraUsers[1];
  await jiraEvent({
    eventType: 'avi:jira:updated:issue', issue: { id: '12345' },
    changelog: { items: [{ fieldId: 'assignee', from: jiraUsers[0], to: jiraUsers[1] }] },
  });
  await drain();
  assert.equal(alice.size, 0);
  assert.equal(bob.size, 1);

  sprintState = 'closed';
  await daily();
  await drain();
  assert.equal(bob.size, 0);

  const bobContext = { accountId: jiraUsers[1] };
  await handler.disconnect({ context: bobContext });
  await drain();
  assert.equal((await handler.status({ context: bobContext })).status, 'disconnected');
  assert.ok(![...secrets.values()].some(value => value.refresh === 'refresh-bob'));
});
