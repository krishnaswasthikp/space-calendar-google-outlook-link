import assert from 'node:assert/strict';
import test from 'node:test';
import { calendarEvent, isDate, localToday, matchesEvent } from '../src/rules.mjs';

const fields = { start: 'customfield_10123', sprint: 'customfield_10020' };
const accountId = 'jira-user';
const today = '2026-11-27';

function issue(overrides = {}) {
  return {
    id: '10024', key: 'TEAM-24',
    fields: {
      summary: 'Review checkout',
      assignee: { accountId },
      [fields.start]: '2026-11-26',
      duedate: today,
      [fields.sprint]: [{ state: 'closed' }, { state: 'active' }],
      ...overrides,
    },
  };
}

test('an assigned active sprint issue due today becomes an inclusive all-day event', () => {
  const event = calendarEvent(issue(), fields, accountId, today);
  assert.equal(event.summary, 'TEAM-24: Review checkout');
  assert.deepEqual(event.start, { date: '2026-11-26' });
  assert.deepEqual(event.end, { date: '2026-11-28' });
  assert.equal(event.extendedProperties.private.jiraIssueId, '10024');
});

test('done issues still qualify while the rest of the rules are met', () => {
  const finished = issue({ status: { statusCategory: { key: 'done' } } });
  assert.ok(calendarEvent(finished, fields, accountId, today));
});

test('reassigned, deleted, and unassigned issues are excluded for the old Jira user', () => {
  assert.equal(calendarEvent(issue({ assignee: { accountId: 'new-assignee' } }), fields, accountId, today), null);
  assert.equal(calendarEvent(issue({ assignee: null }), fields, accountId, today), null);
  assert.equal(calendarEvent(null, fields, accountId, today), null);
});

test('closed or future sprints, missing and invalid dates, overdue and reversed ranges are excluded', () => {
  const ineligible = [
    { [fields.sprint]: [{ state: 'closed' }, { state: 'future' }] },
    { [fields.start]: null },
    { duedate: null },
    { [fields.start]: '2026-11-31' },
    { duedate: '2026-11-26' },
    { [fields.start]: '2026-11-28' },
  ];
  for (const change of ineligible) {
    assert.equal(calendarEvent(issue(change), fields, accountId, today), null, JSON.stringify(change));
  }
  assert.equal(isDate('2024-02-29'), true);
  assert.equal(isDate('2026-02-29'), false);
});

test('date eligibility uses the selected time zone across midnight', () => {
  const instant = new Date('2026-11-27T18:31:00Z');
  assert.equal(localToday('UTC', instant), '2026-11-27');
  assert.equal(localToday('Asia/Kolkata', instant), '2026-11-28');
});

test('reconciliation skips events with unchanged synced fields', () => {
  const event = calendarEvent(issue(), fields, accountId, today);
  assert.equal(matchesEvent({ ...event, id: 'eventId', colorId: '4' }, event), true);
  assert.equal(matchesEvent({ ...event, summary: 'Outdated title' }, event), false);
  assert.equal(matchesEvent({ ...event, end: { date: '2026-11-27' } }, event), false);
});
