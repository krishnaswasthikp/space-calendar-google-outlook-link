import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { sprintName } from './calendar-model.mjs';
import { datesForIssue, isDate, localToday, shiftDate } from './rules.mjs';

const sprintType = 'com.pyxis.greenhopper.jira:gh-sprint';

async function jiraJson(response) {
  if (!response.ok) {
    const error = new Error('Jira request failed (HTTP ' + response.status + ').');
    error.status = response.status;
    throw error;
  }
  return response.json();
}


export async function getFields() {
  const override = process.env.JIRA_START_DATE_FIELD;
  const cached = await kvs.get('jira-fields');

  if (cached?.override === (override || '') && cached.expiresAt > Date.now()) {
    return cached;
  }

  const response = await api.asApp().requestJira(route`/rest/api/3/field`);
  const fields = await jiraJson(response);

  console.log('=== JIRA FIELD DIAGNOSTICS ===');

  console.log(
    'Start Date candidates:',
    JSON.stringify(
      fields.filter(field =>
        field.name?.trim().toLowerCase() === 'start date'
      ).map(field => ({
        id: field.id,
        name: field.name,
        custom: field.custom,
        type: field.schema?.type,
      }))
    )
  );

  console.log(
    'Sprint candidates:',
    JSON.stringify(
      fields.filter(field =>
        field.schema?.custom === sprintType
      ).map(field => ({
        id: field.id,
        name: field.name,
        custom: field.custom,
        schema: field.schema,
      }))
    )
  );

  const starts = fields.filter(field =>
    field.custom &&
    field.schema?.type === 'date' &&
    (override
      ? field.id === override
      : field.name?.trim().toLowerCase() === 'start date')
  );

  const sprint = fields.find(field =>
    field.schema?.custom === sprintType
  );

  if (starts.length !== 1 || !sprint ||
      !/^customfield_\d+$/.test(starts[0]?.id || '')) {
    throw new Error(
      `Jira configuration issue: ${starts.length} matching Start Date fields; ` +
      `Sprint field found: ${Boolean(sprint)}.`
    );
  }

  const result = {
    start: starts[0].id,
    sprint: sprint.id,
    override: override || '',
    expiresAt: Date.now() + 60 * 60 * 1000,
  };

  await kvs.set('jira-fields', result);
  return result;
}


function issueFields(fields, includeDescription) {
  const names = ['summary', 'project', 'assignee', 'duedate', fields.start, fields.sprint];
  if (includeDescription) names.push('description');
  return names;
}

export async function getIssue(accountId, issueId, fields, includeDescription = false) {
  const names = issueFields(fields, includeDescription).join(',');
  const response = await api.asUser(accountId).requestJira(
    route`/rest/api/3/issue/${issueId}?fields=${names}`,
  );
  // A 404 can also mean the user lost visibility of the issue.
  if (response.status === 404) return null;
  return jiraJson(response);
}

export async function getAssignee(issueId) {
  const response = await api.asApp().requestJira(
    route`/rest/api/3/issue/${issueId}?fields=assignee`,
  );
  if (response.status === 404) return null;
  const issue = await jiraJson(response);
  return issue.fields?.assignee?.accountId;
}

function assigneeClause(accountId) {
  const user = accountId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return 'assignee = "' + user + '"';
}

function startClause(fields) {
  return 'cf[' + fields.start.slice('customfield_'.length) + ']';
}

async function* searchIssues(client, jql, fields) {
  let nextPageToken;
  do {
    const response = await client.requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jql, fields, maxResults: 100, nextPageToken }),
    });
    const page = await jiraJson(response);
    if (!Array.isArray(page.issues) || (page.isLast === false && !page.nextPageToken)) {
      throw new Error('Jira issue search did not return a complete page.');
    }
    yield* page.issues;
    nextPageToken = page.isLast ? undefined : page.nextPageToken;
  } while (nextPageToken);
}

export function eligibleCandidates(accountId, fields, today, manual = false) {
  const clauses = [
    assigneeClause(accountId),
    startClause(fields) + ' IS NOT EMPTY',
    'duedate >= "' + shiftDate(today, -1) + '"',
  ];
  if (!manual) clauses.push('sprint in openSprints()');

  // Apply exact date eligibility again in the worker after the JQL prefilter.
  return searchIssues(api.asUser(accountId), clauses.join(' AND ') + ' ORDER BY key ASC',
    issueFields(fields, manual));
}

export async function viewCalendar(accountId, range) {
  const { start, end } = range || {};
  if (!isDate(start) || !isDate(end) || end <= start || end > shiftDate(start, 42)) {
    throw new Error('Choose a valid calendar range of up to 42 days.');
  }

  const fields = await getFields();
  const today = localToday(process.env.SYNC_TIME_ZONE || 'Asia/Kolkata');
  const clauses = [
    assigneeClause(accountId),
    startClause(fields) + ' <= "' + shiftDate(end, -1) + '"',
    'duedate >= "' + (start > today ? start : today) + '"',
  ];
  const jql = clauses.join(' AND ') + ' ORDER BY ' + startClause(fields) + ' ASC, key ASC';
  const events = [];
  for await (const issue of searchIssues(api.asUser(), jql, issueFields(fields, false))) {
    const dates = datesForIssue(issue, fields, accountId, today);
    if (!dates || dates.start >= end || dates.due < start) continue;
    events.push({
      key: issue.key,
      summary: issue.fields.summary || issue.key,
      project: issue.fields.project?.name || '',
      sprint: sprintName(issue.fields[fields.sprint]),
      ...dates,
    });
  }
  return events;
}