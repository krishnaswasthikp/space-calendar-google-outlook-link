import { kvs } from '@forge/kvs';
import {
  msUserKey,
  msTokenKey,
  msIssueKey,
  msPendingKey,
} from './store.js';
import { getFields, getIssue, eligibleCandidates } from './jira.js';
import { calendarEvent, localToday, sprintColorIndex } from './rules.mjs';
import {
  createCalendar,
  getCalendar,
  listCalendars,
  getEvent,
  managedEvents,
  insertEvent,
  patchEvent,
  deleteEvent,
  refreshAccess,
  jiraIssueExtPropId,
  jiraSyncExtPropId,
} from './outlook.js';
import { retry } from './jobs.js';

const timeZone = () => process.env.SYNC_TIME_ZONE || 'Asia/Kolkata';

const OUTLOOK_CATEGORY_COLORS = [
  'Blue category',
  'Green category',
  'Orange category',
  'Purple category',
  'Red category',
  'Yellow category',
];

function toGraphTimeZone(ianaZone) {
  if (ianaZone === 'Asia/Kolkata' || ianaZone === 'Asia/Calcutta') {
    return 'India Standard Time';
  }
  return 'UTC';
}

function toOutlookEvent(googleStyleEvent, issueId) {
  if (!googleStyleEvent) return null;
  const tz = toGraphTimeZone(timeZone());
  const sprint = googleStyleEvent.extendedProperties?.private?.jiraSprint || '';
  const category = OUTLOOK_CATEGORY_COLORS[sprintColorIndex(sprint, OUTLOOK_CATEGORY_COLORS.length)];

  const event = {
    subject: googleStyleEvent.summary,
    isAllDay: true,
    categories: [category],
    start: {
      dateTime: `${googleStyleEvent.start.date}T00:00:00`,
      timeZone: tz,
    },
    end: {
      dateTime: `${googleStyleEvent.end.date}T00:00:00`,
      timeZone: tz,
    },
    singleValueExtendedProperties: [
      { id: jiraSyncExtPropId, value: '1' },
      { id: jiraIssueExtPropId, value: String(issueId) },
    ],
  };

  if (googleStyleEvent.description !== undefined) {
    event.body = {
      contentType: 'text',
      content: googleStyleEvent.description,
    };
  }
  return event;
}

function extractExtProp(event, propId) {
  const props = event?.singleValueExtendedProperties || [];
  return props.find(p => p.id === propId)?.value;
}

function matchesOutlookEvent(current, desired) {
  const currentStart = current?.start?.dateTime?.slice(0, 10);
  const desiredStart = desired.start.dateTime.slice(0, 10);
  const currentEnd = current?.end?.dateTime?.slice(0, 10);
  const desiredEnd = desired.end.dateTime.slice(0, 10);

  const currentCategories = Array.isArray(current?.categories) ? current.categories : [];
  const desiredCategories = Array.isArray(desired?.categories) ? desired.categories : [];
  const categoriesMatch =
    currentCategories.length === desiredCategories.length &&
    desiredCategories.every(cat => currentCategories.includes(cat));

  const bodyMatches =
    desired.body === undefined ||
    (current?.body?.content || '').trim() === (desired.body.content || '').trim();

  return (
    current?.subject === desired.subject &&
    categoriesMatch &&
    bodyMatches &&
    currentStart === desiredStart &&
    currentEnd === desiredEnd &&
    extractExtProp(current, jiraSyncExtPropId) === '1' &&
    extractExtProp(current, jiraIssueExtPropId) === extractExtProp(desired, jiraIssueExtPropId)
  );
}

async function accessToken(accountId) {
  const key = msTokenKey(accountId);
  const grant = await kvs.getSecret(key);
  if (!grant?.refresh) {
    const error = new Error('Microsoft Outlook needs to be reconnected.');
    error.reason = 'invalid_grant';
    throw error;
  }
  if (grant.access && grant.expiresAt > Date.now() + 60_000) return grant.access;
  const next = await refreshAccess(grant.refresh);
  await kvs.setSecret(key, { ...next, refresh: next.refresh || grant.refresh });
  return next.access;
}

async function ensureCalendar(user, token, verify, manual = false) {
  const field = manual ? 'manualCalendarId' : 'calendarId';
  const calendarId = user[field];
  if (calendarId && (!verify || await getCalendar(token, calendarId))) return user;
  const title = manual ? 'Space Calendar Dated Issues (Manual)' : 'Space Calendar Sprint Issues';
  const existing = (await listCalendars(token)).find(cal => cal.name === title);
  const calendar = existing || (await createCalendar(token, title));
  if (!calendar.id) throw new Error('Microsoft Graph did not return a calendar ID.');
  const updated = { ...user, [field]: calendar.id };
  await kvs.set(msUserKey(user.accountId), updated);
  return updated;
}

async function updateIssue(user, token, issueId, desired, listedEvent) {
  const key = msIssueKey(issueId, user.accountId, user.manual);
  const previous = await kvs.get(key);
  const reference = previous?.calendarId === user.calendarId ? previous : undefined;
  const eventId = listedEvent?.id || reference?.eventId;

  if (!desired) {
    const removed = eventId && (await deleteEvent(token, user.calendarId, eventId));
    if (previous) await kvs.delete(key);
    return removed ? 'removed' : 'unchanged';
  }

  const current = listedEvent || (eventId && (await getEvent(token, user.calendarId, eventId)));
  if (current) {
    if (reference?.eventId !== current.id) {
      await kvs.set(key, {
        accountId: user.accountId,
        calendarId: user.calendarId,
        eventId: current.id,
      });
    }
    if (matchesOutlookEvent(current, desired)) return 'unchanged';
    await patchEvent(token, user.calendarId, current.id, desired);
    return 'updated';
  }

  const created = await insertEvent(token, user.calendarId, desired);
  if (!created?.id) throw new Error('Microsoft Graph did not return an event ID.');
  await kvs.set(key, {
    accountId: user.accountId,
    calendarId: user.calendarId,
    eventId: created.id,
  });
  return 'created';
}

async function reconcile(user, token, fields, today) {
  const wanted = new Map();
  const counts = { created: 0, updated: 0, removed: 0, unchanged: 0, skipped: 0 };

  for await (const issue of eligibleCandidates(user.accountId, fields, today, user.manual)) {
    const baseEvent = calendarEvent(issue, fields, user.accountId, today, user.manual);
    const desired = toOutlookEvent(baseEvent, issue.id);
    if (desired) wanted.set(String(issue.id), desired);
    else counts.skipped += 1;
  }

  const existing = new Map();
  const duplicates = [];
  for await (const event of managedEvents(token, user.calendarId, true)) {
    const issueId = extractExtProp(event, jiraIssueExtPropId);
    if (!issueId) continue;
    if (existing.has(issueId)) duplicates.push(event.id);
    else existing.set(issueId, event);
  }

  for (const [issueId, event] of existing) {
    let desired = wanted.get(issueId);
    if (!desired) {
      const latest = await getIssue(user.accountId, issueId, fields, user.manual);
      const baseEvent = calendarEvent(latest, fields, user.accountId, today, user.manual);
      desired = toOutlookEvent(baseEvent, issueId);
    }
    const result = await updateIssue(user, token, issueId, desired, event);
    counts[result] += 1;
    wanted.delete(issueId);
  }

  for (const [issueId, desired] of wanted) {
    const result = await updateIssue(user, token, issueId, desired);
    counts[result] += 1;
  }

  for (const id of duplicates) {
    if (await deleteEvent(token, user.calendarId, id)) counts.removed += 1;
  }

  return counts;
}

async function activate(accountId, state) {
  const key = msUserKey(accountId);
  const previous = await kvs.get(key);
  if (previous?.status === 'connected') {
    await kvs.deleteSecret(msPendingKey(state));
    return previous;
  }
  const pending = await kvs.getSecret(msPendingKey(state));
  if (!pending || pending.accountId !== accountId) return null;

  await kvs.setSecret(msTokenKey(accountId), pending.grant);
  const user = {
    accountId,
    status: 'connected',
    subject: pending.subject,
    email: pending.email,
    calendarId: previous?.subject === pending.subject ? previous.calendarId : null,
    manualCalendarId: previous?.subject === pending.subject ? previous.manualCalendarId || null : null,
  };
  await kvs.set(key, user);
  await kvs.deleteSecret(msPendingKey(state));
  return user;
}

export async function outlookWorker(event) {
  const { kind, accountId, issueId, deleted, state } = event.body;
  const key = msUserKey(accountId);
  try {
    let user = await kvs.get(key);
    if (kind === 'disconnect') {
      if (!user) return;
      await kvs.set(key, {
        accountId,
        status: 'disconnected',
        subject: user.subject,
        calendarId: user.calendarId,
        manualCalendarId: user.manualCalendarId || null,
      });
      await kvs.deleteSecret(msTokenKey(accountId));
      return;
    }
    if (kind === 'connect') user = await activate(accountId, state);
    if (user?.status !== 'connected') return;
    if (kind === 'issue' && !user.calendarId && deleted) return;

    const today = localToday(timeZone());
    const fields = deleted ? undefined : await getFields();
    if (kind === 'issue') {
      const issue = deleted ? null : await getIssue(accountId, issueId, fields);
      const baseEvent = calendarEvent(issue, fields, accountId, today);
      const desired = toOutlookEvent(baseEvent, issueId);
      const reference = await kvs.get(msIssueKey(issueId, accountId));
      if (!desired && (!user.calendarId || reference?.calendarId !== user.calendarId)) return;
      const token = await accessToken(accountId);
      user = await ensureCalendar(user, token, false);
      await updateIssue(user, token, issueId, desired);
      if (user.error) await kvs.set(key, { ...user, error: null });
      return;
    }

    const token = await accessToken(accountId);
    const manual = kind === 'manual';
    user = await ensureCalendar(user, token, true, manual);
    const target = manual ? { accountId, calendarId: user.manualCalendarId, manual } : user;
    const counts = await reconcile(target, token, fields, today);
    const stamp = new Date().toISOString();
    const result = manual
      ? { lastManualSync: stamp, lastManualSyncCounts: counts }
      : { lastSync: stamp, lastSyncCounts: counts };
    await kvs.set(key, { ...user, ...result, error: null });
  } catch (error) {
    console.error('Outlook sync job failed', kind, error.message);
    const user = await kvs.get(key);
    if (user?.status === 'connected' && (error.reason === 'invalid_grant' || error.reason === 'InvalidAuthenticationToken')) {
      await kvs.set(key, { ...user, status: 'reauthorize', error: 'Reconnect Microsoft Outlook.' });
      await kvs.deleteSecret(msTokenKey(accountId));
      return;
    }
    if (user?.status === 'connected') await kvs.set(key, { ...user, error: error.message });
    if (error.status === 401 && user?.status === 'connected') {
      const grant = await kvs.getSecret(msTokenKey(accountId));
      if (grant) await kvs.setSecret(msTokenKey(accountId), { refresh: grant.refresh, expiresAt: 0 });
      return retry(new Error('Retry with a refreshed Microsoft token.'), event.retryContext?.retryCount);
    }
    return retry(error, event.retryContext?.retryCount);
  }
}