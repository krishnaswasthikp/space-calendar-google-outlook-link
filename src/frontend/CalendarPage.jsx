import React, { useEffect, useMemo, useState } from 'react';
import {
  Box, Button, ButtonGroup, DynamicTable, Heading, Inline, Link, SectionMessage,
  Stack, Strong, Tag, Text, Tooltip, xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { buildWeeks, currentMonth, monthRange, moveMonth, sprintColor } from '../calendar-model.mjs';

const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });

const calendarSurface = xcss({
  backgroundColor: 'elevation.surface', borderColor: 'color.border', borderWidth: 'border.width',
  borderStyle: 'solid', borderRadius: 'radius.large', overflow: 'auto',
  paddingInline: 'space.150', paddingBlockStart: 'space.050', paddingBlockEnd: 'space.150',
});
const calendarWidth = xcss({ minWidth: '630px' });
const weekdayStyle = xcss({
  paddingBlock: 'space.100', paddingInline: 'space.100',
  backgroundColor: 'elevation.surface.sunken', borderRadius: 'radius.small',
});
const todayBadge = xcss({
  backgroundColor: 'color.background.brand.bold', borderRadius: 'radius.full',
  width: '26px', height: '26px', display: 'inline-block', paddingBlockStart: 'space.025',
});
const footer = xcss({ paddingInline: 'space.100', paddingBlock: 'space.100' });

const head = {
  cells: weekdayNames.map(day => ({
    key: day, width: 100 / 7,
    content: <Box xcss={weekdayStyle}><Text size="small" weight="semibold" color="color.text.subtle">{day}</Text></Box>,
  })),
};

function todayString() {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())).toISOString().slice(0, 10);
}

function Day({ date, events, month, today, weekend, minHeight }) {
  const dateNumber = Number(date.slice(-2));
  const isToday = date === today;
  const inMonth = date.slice(0, 7) === month;
  const style = xcss({
    minHeight,
    paddingBlock: 'space.075', paddingInline: 'space.100',
    borderWidth: 'border.width', borderStyle: 'solid', borderColor: 'color.border',
    borderRadius: 'radius.medium',
    backgroundColor: isToday ? 'color.background.selected'
      : weekend || !inMonth ? 'elevation.surface.sunken' : 'elevation.surface',
  });

  return (
    <Box xcss={style}>
      <Stack space="space.050">
        <Box>
          {isToday ? (
            <Tooltip content="Today">
              <Box xcss={todayBadge}>
                <Text align="center" size="small" weight="bold" color="color.text.inverse">{dateNumber}</Text>
              </Box>
            </Tooltip>
          ) : (
            <Text size="small" weight="semibold" color={inMonth ? 'color.text' : 'color.text.subtlest'}>
              {dateNumber}
            </Text>
          )}
        </Box>
        {events.map(event => <IssueChip key={event.key} event={event} />)}
      </Stack>
    </Box>
  );
}

function IssueChip({ event }) {
  const color = sprintColor(event.sprint);
  const family = color === 'grey' ? 'gray' : color.replace('-light', '');
  const strong = color.endsWith('-light') ? 'subtler' : 'subtle';
  const style = xcss({
    backgroundColor: 'color.background.accent.' + family + '.subtlest',
    borderInlineStartColor: 'color.background.accent.' + family + '.' + strong,
    borderInlineStartWidth: 'border.width.selected', borderStyle: 'solid', borderWidth: 'border.width',
    borderColor: 'color.border',
    borderRadius: 'radius.small', paddingInline: 'space.050', paddingBlock: 'space.025',
    minWidth: '0',
    ':hover': { backgroundColor: 'color.background.accent.' + family + '.subtlest.hovered' },
  });
  const start = dateFormat.format(new Date(event.start + 'T00:00:00Z'));
  const due = dateFormat.format(new Date(event.due + 'T00:00:00Z'));
  const title = event.key + ' · ' + event.summary + ' · ' + event.sprint + ' · ' + (start === due ? start : start + ' – ' + due);

  return (
    <Box xcss={style}>
      <Tooltip content={title}>
        <Text size="small" maxLines={1}>
          <Link href={'/browse/' + encodeURIComponent(event.key)} openNewTab>
            <Strong>{event.key}</Strong>{' · ' + event.summary}
          </Link>
        </Text>
      </Tooltip>
    </Box>
  );
}

export default function CalendarPage() {
  const [month, setMonth] = useState(currentMonth);
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState(null);
  const range = useMemo(() => monthRange(month), [month]);
  const identifier = range.start + ':' + version;

  useEffect(() => {
    let ignore = false;
    invoke('calendar', range)
      .then(events => { if (!ignore) setResult({ identifier, events }); })
      .catch(error => {
        if (!ignore) setResult({ identifier, error: error.message || 'Could not load Jira issues.' });
      });
    return () => { ignore = true; };
  }, [range, identifier]);

  const visible = result?.identifier === identifier ? result : null;
  const weeks = useMemo(() => buildWeeks(range, visible?.events || []), [range, visible]);
  const sprintNames = useMemo(
    () => [...new Set((visible?.events || []).map(event => event.sprint))].sort(),
    [visible],
  );
  const today = todayString();
  const monthKey = month.toISOString().slice(0, 7);
  const label = monthFormat.format(month);
  const rows = weeks.map(days => {
    const mostIssues = Math.max(...days.map(day => day.events.length));
    const minHeight = Math.max(70, 35 + mostIssues * 25) + 'px';
    return {
      key: days[0].date,
      cells: days.map(({ date, events }, index) => ({
        key: date,
        content: <Day date={date} events={events} month={monthKey} today={today}
          weekend={index === 0 || index === 6} minHeight={minHeight} />,
      })),
    };
  });

  return (
    <Stack space="space.200">
      <Inline alignBlock="center" spread="space-between" space="space.100" rowSpace="space.100" shouldWrap>
        <Heading as="h2" size="medium">{label}</Heading>
        <Inline alignBlock="center" space="space.075" rowSpace="space.075" shouldWrap>
          <ButtonGroup>
            <Button iconBefore="chevron-left" onClick={() => setMonth(value => moveMonth(value, -1))}>Previous</Button>
            <Button onClick={() => setMonth(currentMonth())}>Today</Button>
            <Button iconAfter="chevron-right" onClick={() => setMonth(value => moveMonth(value, 1))}>Next</Button>
          </ButtonGroup>
          <Button appearance="subtle" iconBefore="refresh" isDisabled={!visible}
            onClick={() => setVersion(value => value + 1)}>Refresh</Button>
        </Inline>
      </Inline>
      {visible?.error && <SectionMessage appearance="error"><Text>{visible.error}</Text></SectionMessage>}
      <Box xcss={calendarSurface}>
        <Box xcss={calendarWidth}>
          <DynamicTable label={'Assigned Jira issues for ' + label} head={head} rows={rows} isFixedSize isLoading={!visible} />
        </Box>
        {sprintNames.length > 0 && (
          <Box xcss={footer}>
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Text size="small" weight="semibold" color="color.text.subtle">Sprint colors</Text>
              {sprintNames.map(name => <Tag key={name} text={name} color={sprintColor(name)} />)}
            </Inline>
          </Box>
        )}
        {visible?.events?.length === 0 && (
          <Box xcss={footer}><Text size="small" color="color.text.subtle">No assigned issues with eligible dates in this view.</Text></Box>
        )}
      </Box>
    </Stack>
  );
}

