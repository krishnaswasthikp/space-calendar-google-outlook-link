import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWeeks, currentMonth, monthRange, moveMonth, sprintColor, sprintName } from '../src/calendar-model.mjs';

test('the month grid spans six Sunday-to-Saturday weeks across years', () => {
  const january = currentMonth(new Date(2027, 0, 15));
  assert.deepEqual(monthRange(january), { start: '2026-12-27', end: '2027-02-07' });
  assert.equal(moveMonth(january, -1).toISOString().slice(0, 10), '2026-12-01');
  const weeks = buildWeeks(monthRange(january), []);
  assert.equal(weeks.length, 6);
  assert.equal(weeks.at(-1).at(-1).date, '2027-02-06');
});

test('four- and five-week months end on the next Sunday without blank weeks', () => {
  const february = monthRange(currentMonth(new Date(2026, 1, 12)));
  const november = monthRange(currentMonth(new Date(2026, 10, 27)));
  assert.deepEqual(february, { start: '2026-02-01', end: '2026-03-01' });
  assert.deepEqual(november, { start: '2026-11-01', end: '2026-12-06' });
  assert.equal(buildWeeks(february, []).length, 4);
  assert.equal(buildWeeks(november, []).length, 5);
});

test('each day lists its overlapping issues and multi-day issues continue across weeks', () => {
  const longer = { key: 'TEAM-1', start: '2026-12-28', due: '2027-01-04' };
  const collision = { key: 'TEAM-2', start: '2026-12-29', due: '2026-12-30' };
  const sameLane = { key: 'TEAM-3', start: '2026-12-31', due: '2026-12-31' };
  const [first, second] = buildWeeks(monthRange(currentMonth(new Date(2027, 0, 1))), [collision, sameLane, longer]);
  assert.deepEqual(first.map(day => day.events), [
    [], [longer], [longer, collision], [longer, collision],
    [longer, sameLane], [longer], [longer],
  ]);
  assert.deepEqual(second.slice(0, 3).map(day => day.events), [[longer], [longer], []]);
});

test('sprint labels support current and legacy Jira fields', () => {
  assert.equal(sprintName([{ name: 'Old' }, { name: 'Sprint 24' }]), 'Sprint 24');
  assert.equal(sprintName('Sprint[id=24,name=Sprint 24,state=ACTIVE]'), 'Sprint 24');
  assert.equal(sprintName([]), 'No Sprint');
  assert.equal(sprintColor('No Sprint'), 'grey');
  assert.equal(sprintColor('Sprint 24'), sprintColor('Sprint 24'));
  const spectrum = Array.from({ length: 7 }, (_, index) => sprintColor('Sprint ' + (24 + index)));
  assert.equal(new Set(spectrum).size, 7);
});
