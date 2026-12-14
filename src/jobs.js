import { InvocationError, InvocationErrorCode, Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import {
  hash,
  issuePrefix,
  msIssuePrefix,
  msUserKey,
  scan,
  userKey,
} from './store.js';
import { getAssignee } from './jira.js';

const googleQueue = new Queue({ key: 'googleCalendarSync' });
const outlookQueue = new Queue({ key: 'outlookCalendarSync' });

export function enqueue(jobs) {
  return googleQueue.push(jobs.map(body => ({
    body,
    concurrency: { key: 'google-sync-' + hash(body.accountId), limit: 1 },
  })));
}

export function enqueueOutlook(jobs) {
  return outlookQueue.push(jobs.map(body => ({
    body,
    concurrency: { key: 'outlook-sync-' + hash(body.accountId), limit: 1 },
  })));
}

export function retry(error, count = 0) {
  const rateLimited = error.status === 429 ||
    ['rateLimitExceeded', 'userRateLimitExceeded', 'ApplicationThrottled'].includes(error.reason);
  if (count >= 5 || (error.status >= 400 && error.status < 500 && !rateLimited)) return;
  return new InvocationError({
    retryAfter: Math.min(900, 20 * (2 ** count)) + (count < 5 ? Math.floor(Math.random() * 10) : 0),
    retryReason: rateLimited
      ? InvocationErrorCode.FUNCTION_UPSTREAM_RATE_LIMITED
      : InvocationErrorCode.FUNCTION_RETRY_REQUEST,
  });
}

export async function enqueueAll() {
  let googleBatch = [];
  for await (const { value } of scan('user:')) {
    if (value.status !== 'connected') continue;
    googleBatch.push({ kind: 'full', accountId: value.accountId });
    if (googleBatch.length === 50) {
      await enqueue(googleBatch);
      googleBatch = [];
    }
  }
  if (googleBatch.length) await enqueue(googleBatch);

  let outlookBatch = [];
  for await (const { value } of scan('ms-user:')) {
    if (value.status !== 'connected') continue;
    outlookBatch.push({ kind: 'full', accountId: value.accountId });
    if (outlookBatch.length === 50) {
      await enqueueOutlook(outlookBatch);
      outlookBatch = [];
    }
  }
  if (outlookBatch.length) await enqueueOutlook(outlookBatch);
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

  for (const change of event.changelog?.items || []) {
    if (change.fieldId === 'assignee' || change.field === 'assignee') {
      if (change.from) candidates.add(change.from);
      if (change.to) candidates.add(change.to);
    }
  }
  for await (const { value } of scan(issuePrefix(issueId))) candidates.add(value.accountId);
  for await (const { value } of scan(msIssuePrefix(issueId))) candidates.add(value.accountId);

  const payloadAssignee = event.issue.fields?.assignee?.accountId;
  if (payloadAssignee) candidates.add(payloadAssignee);

  if (!deleted) {
    const assignee = await getAssignee(issueId);
    if (assignee) candidates.add(assignee);
  }

  const candidateIds = [...candidates];

  // Queue Google updates
  const googleAccounts = await Promise.all(candidateIds.map(id => kvs.get(userKey(id))));
  const googleJobs = googleAccounts
    .filter(user => user?.status === 'connected')
    .map(user => ({ kind: 'issue', accountId: user.accountId, issueId, deleted }));
  for (let i = 0; i < googleJobs.length; i += 50) await enqueue(googleJobs.slice(i, i + 50));

  // Queue Outlook updates
  const outlookAccounts = await Promise.all(candidateIds.map(id => kvs.get(msUserKey(id))));
  const outlookJobs = outlookAccounts
    .filter(user => user?.status === 'connected')
    .map(user => ({ kind: 'issue', accountId: user.accountId, issueId, deleted }));
  for (let i = 0; i < outlookJobs.length; i += 50) await enqueueOutlook(outlookJobs.slice(i, i + 50));
}

export async function daily() {
  await enqueueAll();
}