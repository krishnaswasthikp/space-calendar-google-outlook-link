import { shiftDate } from './rules.mjs';

const colors = ['blue', 'green', 'purple', 'yellow', 'teal', 'red',
  'blue-light', 'green-light', 'purple-light', 'yellow-light', 'teal-light', 'red-light'];

export function currentMonth(now = new Date()) {
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1));
}

export function moveMonth(month, offset) {
  return new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + offset, 1));
}

export function monthRange(month) {
  const first = month.toISOString().slice(0, 10);
  const start = shiftDate(first, -month.getUTCDay());
  const nextMonth = moveMonth(month, 1);
  const end = shiftDate(nextMonth.toISOString().slice(0, 10), (7 - nextMonth.getUTCDay()) % 7);
  return { start, end };
}

export function sprintColor(name) {
  if (!name || name === 'No Sprint') return 'grey';
  let hash = 0;
  for (const char of name) hash = (Math.imul(hash, 31) + char.codePointAt(0)) >>> 0;
  return colors[hash % colors.length];
}

export function sprintName(value) {
  const sprint = Array.isArray(value) ? value.at(-1) : value;
  if (typeof sprint === 'string') return sprint.match(/name=([^,\]]+)/)?.[1].trim() || sprint;
  return sprint?.name || 'No Sprint';
}

export function buildWeeks({ start, end }, events) {
  const sorted = [...events].sort((left, right) => left.start.localeCompare(right.start) ||
    right.due.localeCompare(left.due) || left.key.localeCompare(right.key));
  const weeks = [];
  for (let weekStart = start; weekStart < end; weekStart = shiftDate(weekStart, 7)) {
    const days = Array.from({ length: 7 }, (_, offset) => {
      const date = shiftDate(weekStart, offset);
      return {
        date,
        events: sorted.filter(event => event.start <= date && event.due >= date),
      };
    });
    weeks.push(days);
  }
  return weeks;
}
