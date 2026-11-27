import { randomUUID } from 'node:crypto';
import { kvs } from '@forge/kvs';
import { userKey, tokenKey, issueKey, pendingKey } from './store.js';
import { getFields, getIssue, eligibleCandidates } from './jira.js';
import { calendarEvent, localToday, matchesEvent } from './rules.mjs';
import {
  createCalendar, getCalendar, getEvent, managedEvents, insertEvent, patchEvent,
  deleteEvent, refreshAccess,
} from './google.js';
import { retry } from './jobs.js';

const timeZone = () => process.env.SYNC_TIME_ZONE || 'Asia/Kolkata';

async function accessToken(accountId) {
  const key = tokenKey(accountId);
  const grant = await kvs.getSecret(key);
  if (!grant?.refresh) {
    const error = new Error('Google needs to be reconnected.');
    error.reason = 'invalid_grant';
    throw error;
  }
  // Reuse an access token across issue updates for this user until near expiry.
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
  const calendar = await createCalendar(token, timeZone(), title);
  if (!calendar.id) throw new Error('Google did not return a calendar ID.');
  const updated = { ...user, [field]: calendar.id };
  await kvs.set(userKey(user.accountId), updated);
  return updated;
}

async function updateIssue(user, token, issueId, desired, listedEvent) {
  const key = issueKey(issueId, user.accountId, user.manual);
  const previous = await kvs.get(key);
  const reference = previous?.calendarId === user.calendarId ? previous : undefined;
  const eventId = listedEvent?.id || reference?.eventId;

  if (!desired) {
    const removed = eventId && await deleteEvent(token, user.calendarId, eventId);
    if (previous) await kvs.delete(key);
    return removed ? 'removed' : 'unchanged';
  }

  const current = listedEvent || (eventId && await getEvent(token, user.calendarId, eventId));
  if (current && current.status !== 'cancelled') {
    if (reference?.eventId !== current.id) {
      await kvs.set(key, { accountId: user.accountId, calendarId: user.calendarId, eventId: current.id });
    }
    if (matchesEvent(current, desired)) return 'unchanged';
    await patchEvent(token, user.calendarId, current.id, desired);
    return 'updated';
  }

  // Store the chosen ID before inserting so a retry can find a successful
  // insertion even if the first Calendar response was lost.
  let nextId = current?.status === 'cancelled' ? undefined : eventId;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    nextId ||= randomUUID().replace(/-/g, '');
    if (nextId !== reference?.eventId) {
      await kvs.set(key, { accountId: user.accountId, calendarId: user.calendarId, eventId: nextId });
    }
    try {
      await insertEvent(token, user.calendarId, { ...desired, id: nextId });
      return 'created';
    } catch (error) {
      if (error.status !== 409 || attempt > 0) throw error;
      const existing = await getEvent(token, user.calendarId, nextId);
      if (existing && existing.status !== 'cancelled') {
        if (matchesEvent(existing, desired)) return 'unchanged';
        await patchEvent(token, user.calendarId, nextId, desired);
        return 'updated';
      }
      // Google can reserve the ID of a deleted event. Use a new ID if so.
      nextId = undefined;
    }
  }
}

async function reconcile(user, token, fields, today) {
  const wanted = new Map();
  const counts = { created: 0, updated: 0, removed: 0, unchanged: 0, skipped: 0 };
  for await (const issue of eligibleCandidates(user.accountId, fields, today, user.manual)) {
    const desired = calendarEvent(issue, fields, user.accountId, today, user.manual);
    if (desired) wanted.set(String(issue.id), desired);
    else counts.skipped += 1;
  }

  const existing = new Map();
  const duplicates = [];
  for await (const event of managedEvents(token, user.calendarId, user.manual)) {
    const issueId = event.extendedProperties?.private?.jiraIssueId;
    if (!issueId || event.status === 'cancelled') continue;
    if (existing.has(issueId)) duplicates.push(event.id);
    else existing.set(issueId, event);
  }

  for (const [issueId, event] of existing) {
    let desired = wanted.get(issueId);
    if (!desired) {
      // Confirm removals with the issue endpoint because Jira search can lag behind edits.
      const latest = await getIssue(user.accountId, issueId, fields, user.manual);
      desired = calendarEvent(latest, fields, user.accountId, today, user.manual);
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
  const key = userKey(accountId);
  const previous = await kvs.get(key);
  if (previous?.status === 'connected') {
    await kvs.deleteSecret(pendingKey(state));
    return previous;
  }
  const pending = await kvs.getSecret(pendingKey(state));
  if (!pending || pending.accountId !== accountId) return null;

  await kvs.setSecret(tokenKey(accountId), pending.grant);
  const user = {
    accountId, status: 'connected', subject: pending.subject, email: pending.email,
    calendarId: previous?.subject === pending.subject ? previous.calendarId : null,
    manualCalendarId: previous?.subject === pending.subject ? previous.manualCalendarId || null : null,
  };
  await kvs.set(key, user);
  await kvs.deleteSecret(pendingKey(state));
  return user;
}

export async function worker(event) {
  const { kind, accountId, issueId, deleted, state } = event.body;
  const key = userKey(accountId);
  try {
    let user = await kvs.get(key);
    if (kind === 'disconnect') {
      if (!user) return;
      // Preserve only calendar identity so reconnecting the same Google account can reuse it.
      await kvs.set(key, {
        accountId, status: 'disconnected', subject: user.subject, calendarId: user.calendarId,
        manualCalendarId: user.manualCalendarId || null,
      });
      await kvs.deleteSecret(tokenKey(accountId));
      return;
    }
    if (kind === 'connect') user = await activate(accountId, state);
    if (user?.status !== 'connected') return;
    if (kind === 'issue' && !user.calendarId && deleted) return;

    const today = localToday(timeZone());
    const fields = deleted ? undefined : await getFields();
    if (kind === 'issue') {
      const issue = deleted ? null : await getIssue(accountId, issueId, fields);
      const desired = calendarEvent(issue, fields, accountId, today);
      const reference = await kvs.get(issueKey(issueId, accountId));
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
    console.error('Calendar sync job failed', kind, error.message);
    const user = await kvs.get(key);
    if (user?.status === 'connected' && error.reason === 'invalid_grant') {
      await kvs.set(key, { ...user, status: 'reauthorize', error: 'Reconnect Google Calendar.' });
      await kvs.deleteSecret(tokenKey(accountId));
      return;
    }
    if (user?.status === 'connected') await kvs.set(key, { ...user, error: error.message });
    if (error.status === 401 && user?.status === 'connected') {
      const grant = await kvs.getSecret(tokenKey(accountId));
      if (grant) await kvs.setSecret(tokenKey(accountId), { refresh: grant.refresh, expiresAt: 0 });
      return retry(new Error('Retry with a refreshed Google token.'), event.retryContext?.retryCount);
    }
    return retry(error, event.retryContext?.retryCount);
  }
}
