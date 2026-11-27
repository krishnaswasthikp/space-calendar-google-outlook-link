import { InvocationError, InvocationErrorCode, Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import { hash, issuePrefix, scan, userKey } from './store.js';
import { getAssignee } from './jira.js';

const queue = new Queue({ key: 'googleCalendarSync' });

export function enqueue(jobs) {
  return queue.push(jobs.map(body => ({
    body,
    concurrency: { key: 'google-sync-' + hash(body.accountId), limit: 1 },
  })));
}

export function retry(error, count = 0) {
  const rateLimited = error.status === 429 ||
    ['rateLimitExceeded', 'userRateLimitExceeded'].includes(error.reason);
  if (count >= 5 || (error.status >= 400 && error.status < 500 && !rateLimited)) return;
  return new InvocationError({
    retryAfter: Math.min(900, 20 * (2 ** count)) + (count < 5 ? Math.floor(Math.random() * 10) : 0),
    retryReason: rateLimited
      ? InvocationErrorCode.FUNCTION_UPSTREAM_RATE_LIMITED
      : InvocationErrorCode.FUNCTION_RETRY_REQUEST,
  });
}

export async function enqueueAll() {
  let batch = [];
  for await (const { value } of scan('user:')) {
    if (value.status !== 'connected') continue;
    batch.push({ kind: 'full', accountId: value.accountId });
    if (batch.length === 50) {
      await enqueue(batch);
      batch = [];
    }
  }
  if (batch.length) await enqueue(batch);
}

export async function jiraEvent(event) {
  if (event.eventType?.startsWith('avi:jira-software:')) {
    await enqueueAll();
    return;
  }

  const issueId = String(event.issue?.id || '');
  if (!/^\d+$/.test(issueId)) return;
  const deleted = event.eventType === 'avi:jira:deleted:issue';
  const candidates = new Set();

  // Jira's updated event supplies the previous assignee on reassignment.
  for (const change of event.changelog?.items || []) {
    if (change.fieldId === 'assignee' || change.field === 'assignee') {
      if (change.from) candidates.add(change.from);
      if (change.to) candidates.add(change.to);
    }
  }
  for await (const { value } of scan(issuePrefix(issueId))) candidates.add(value.accountId);
  const payloadAssignee = event.issue.fields?.assignee?.accountId;
  if (payloadAssignee) candidates.add(payloadAssignee);

  // The app only reads the assignee here. The worker checks issue visibility as
  // the individual Jira user before sending issue details to Google.
  if (!deleted) {
    const assignee = await getAssignee(issueId);
    if (assignee) candidates.add(assignee);
  }
  const accounts = await Promise.all([...candidates].map(id => kvs.get(userKey(id))));
  const jobs = accounts.filter(user => user?.status === 'connected')
    .map(user => ({ kind: 'issue', accountId: user.accountId, issueId, deleted }));
  for (let i = 0; i < jobs.length; i += 50) await enqueue(jobs.slice(i, i + 50));
}

export async function daily() {
  await enqueueAll();
}
