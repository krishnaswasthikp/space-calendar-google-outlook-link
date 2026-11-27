export function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

export function shiftDate(value, days) {
  const date = new Date(value + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function localToday(timeZone, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone, day: '2-digit', month: '2-digit', year: 'numeric',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return [values.year, values.month, values.day].join('-');
}

export function datesForIssue(issue, fields, accountId, today) {
  const data = issue?.fields;
  if (data?.assignee?.accountId !== accountId) return null;
  const start = data[fields.start];
  const due = data.duedate;
  if (!isDate(start) || !isDate(due) || due < start || due < today) return null;
  return { start, due };
}

function descriptionText(node) {
  if (typeof node === 'string') return node;
  if (node?.type === 'text') return node.text || '';
  if (node?.type === 'hardBreak') return '\n';
  if (!Array.isArray(node?.content)) return '';
  const separator = ['doc', 'bulletList', 'orderedList', 'listItem'].includes(node.type) ? '\n' : '';
  return node.content.map(descriptionText).join(separator);
}

export function calendarEvent(issue, fields, accountId, today, manual = false) {
  const dates = datesForIssue(issue, fields, accountId, today);
  if (!dates) return null;

  const data = issue.fields;
  const sprints = [data[fields.sprint]].flat();
  const active = sprints.some(sprint => String(sprint?.state).toLowerCase() === 'active');
  if (!manual && !active) return null;

  // Google Calendar uses an exclusive end date for all-day events.
  const event = {
    summary: issue.key + ': ' + (data.summary || issue.key),
    start: { date: dates.start },
    end: { date: shiftDate(dates.due, 1) },
    extendedProperties: {
      private: { jiraSync: '1', jiraIssueId: String(issue.id) },
    },
  };
  if (manual) {
    // Calendar can render HTML descriptions. Encode the source as plain text.
    const description = descriptionText(data.description);
    event.description = [
      'Jira Issue: ' + issue.key, 'Start Date: ' + dates.start, 'Due Date: ' + dates.due, '', description,
    ].join('\n').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  }
  return event;
}

export function matchesEvent(current, desired) {
  return current.summary === desired.summary &&
    (desired.description === undefined || current.description === desired.description) &&
    current.start?.date === desired.start.date &&
    current.end?.date === desired.end.date &&
    current.extendedProperties?.private?.jiraSync === '1' &&
    current.extendedProperties?.private?.jiraIssueId === desired.extendedProperties.private.jiraIssueId;
}
