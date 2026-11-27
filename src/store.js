import { createHash } from 'node:crypto';
import { kvs, WhereConditions } from '@forge/kvs';

export const hash = value => createHash('sha256').update(value).digest('hex');
export const userKey = id => 'user:' + hash(id);
export const tokenKey = id => 'token:' + hash(id);
export const issuePrefix = issueId => 'issue:' + issueId + ':';
export const issueKey = (issueId, id, manual = false) =>
  (manual ? 'manual-' : '') + issuePrefix(issueId) + hash(id);
export const stateKey = state => 'oauth:' + hash(state);
export const pendingKey = state => 'pending:' + hash(state);

export async function* scan(prefix) {
  let cursor;
  do {
    let query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor) query = query.cursor(cursor);
    const page = await query.getMany();
    yield* page.results;
    cursor = page.nextCursor;
  } while (cursor);
}
