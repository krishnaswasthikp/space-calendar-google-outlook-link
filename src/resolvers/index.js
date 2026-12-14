import { createHash, randomBytes } from 'node:crypto';
import { webTrigger } from '@forge/api';
import Resolver from '@forge/resolver';
import { kvs } from '@forge/kvs';
import { authorizationUrl, calendarScope, exchangeCode, googleProfile } from '../google.js';
import {
  authorizationUrl as outlookAuthorizationUrl,
  outlookScope,
  exchangeCode as outlookExchangeCode,
  outlookProfile,
} from '../outlook.js';
import { enqueue, enqueueOutlook } from '../jobs.js';
import { viewCalendar } from '../jira.js';
import {
  hash,
  pendingKey,
  stateKey,
  userKey,
  msPendingKey,
  msStateKey,
  msUserKey,
} from '../store.js';

const resolver = new Resolver();
const expiration = 600;
const ttl = { value: expiration, unit: 'SECONDS' };

function account(context) {
  if (!context.accountId) throw new Error('Sign in to Jira to manage your connection.');
  return context.accountId;
}

resolver.define('calendar', ({ context, payload }) => viewCalendar(account(context), payload));

// =====================================================
// GOOGLE RESOLVERS
// =====================================================

resolver.define('status', async ({ context }) => {
  const user = await kvs.get(userKey(account(context)));
  return {
    status: user?.status || 'disconnected',
    email: user?.email,
    lastSync: user?.lastSync,
    lastManualSync: user?.lastManualSync,
    lastSyncCounts: user?.lastSyncCounts,
    lastManualSyncCounts: user?.lastManualSyncCounts,
    error: user?.error,
    configured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
  };
});

resolver.define('connect', async ({ context }) => {
  const accountId = account(context);
  const user = await kvs.get(userKey(accountId));
  if (user?.status === 'connected') throw new Error('Google Calendar is already connected.');

  const redirectUri = await webTrigger.getUrl('google-oauth-callback');
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const url = authorizationUrl(redirectUri, state, challenge);
  await kvs.setSecret(stateKey(state), {
    accountId, redirectUri, verifier, expiresAt: Date.now() + expiration * 1000,
  }, { ttl });
  return { url };
});

resolver.define('sync', async ({ context, payload }) => {
  const accountId = account(context);
  const user = await kvs.get(userKey(accountId));
  if (user?.status !== 'connected') throw new Error('Connect Google Calendar first.');
  await enqueue([{ kind: payload?.manual === true ? 'manual' : 'full', accountId }]);
});

resolver.define('disconnect', async ({ context }) => {
  await enqueue([{ kind: 'disconnect', accountId: account(context) }]);
});

// =====================================================
// OUTLOOK RESOLVERS
// =====================================================

resolver.define('outlookStatus', async ({ context }) => {
  const user = await kvs.get(msUserKey(account(context)));
  return {
    status: user?.status || 'disconnected',
    email: user?.email,
    lastSync: user?.lastSync,
    lastManualSync: user?.lastManualSync,
    lastSyncCounts: user?.lastSyncCounts,
    lastManualSyncCounts: user?.lastManualSyncCounts,
    error: user?.error,
    configured: Boolean(process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET),
  };
});

resolver.define('outlookConnect', async ({ context }) => {
  const accountId = account(context);
  const user = await kvs.get(msUserKey(accountId));
  if (user?.status === 'connected') throw new Error('Microsoft Outlook Calendar is already connected.');

  const redirectUri = await webTrigger.getUrl('outlook-oauth-callback');
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const url = outlookAuthorizationUrl(redirectUri, state, challenge);
  await kvs.setSecret(msStateKey(state), {
    accountId, redirectUri, verifier, expiresAt: Date.now() + expiration * 1000,
  }, { ttl });
  return { url };
});

resolver.define('outlookSync', async ({ context, payload }) => {
  const accountId = account(context);
  const user = await kvs.get(msUserKey(accountId));
  if (user?.status !== 'connected') throw new Error('Connect Microsoft Outlook Calendar first.');
  await enqueueOutlook([{ kind: payload?.manual === true ? 'manual' : 'full', accountId }]);
});

resolver.define('outlookDisconnect', async ({ context }) => {
  await enqueueOutlook([{ kind: 'disconnect', accountId: account(context) }]);
});

// =====================================================
// OAUTH CALLBACKS
// =====================================================

function response(statusCode, body) {
  return {
    statusCode, body,
    headers: { 'Content-Type': ['text/plain; charset=utf-8'], 'Cache-Control': ['no-store'], 'Referrer-Policy': ['no-referrer'] },
  };
}

export async function googleCallback(event) {
  if (event.method !== 'GET') return response(405, 'Method not allowed.');
  const { state, code, error } = event.queryParameters || {};
  if (state?.length !== 1 || !/^[\w-]{43}$/.test(state[0])) {
    return response(400, 'This Google connection request is invalid.');
  }

  try {
    const key = stateKey(state[0]);
    const request = await kvs.getSecret(key);
    if (!request || request.expiresAt <= Date.now()) {
      return response(400, 'This connection request expired. Start again from Jira.');
    }
    if (error?.length || code?.length !== 1 || !code[0]) {
      await kvs.deleteSecret(key);
      return response(400, 'Google did not authorize the connection. Return to Jira to try again.');
    }

    await kvs.set('claimed:' + hash(state[0]), true, { keyPolicy: 'FAIL_IF_EXISTS', ttl });
    await kvs.deleteSecret(key);
    const grant = await exchangeCode(code[0], request.verifier, request.redirectUri);
    if (!grant.refresh) return response(400, 'Google did not grant offline access. Reconnect from Jira.');
    if (!grant.scopes.includes(calendarScope)) {
      return response(400, 'Google Calendar access is required. Reconnect from Jira and grant calendar access.');
    }
    const profile = await googleProfile(grant.access);
    if (!profile.sub) throw new Error('Google did not return an account identifier.');

    await kvs.setSecret(pendingKey(state[0]), {
      accountId: request.accountId, grant, subject: profile.sub, email: profile.email || '',
    }, { ttl: { value: 3600, unit: 'SECONDS' } });
    await enqueue([{ kind: 'connect', accountId: request.accountId, state: state[0] }]);
    return response(200, 'Google authorization received. Your initial sync is queued. Return to Jira and refresh the connection status.');
  } catch (error) {
    console.error('Google connection callback failed', error.status || error.code || 'unknown');
    return response(400, 'The Google connection could not be completed. Return to Jira and start again.');
  }
}

export async function outlookCallback(event) {
  if (event.method !== 'GET') return response(405, 'Method not allowed.');
  const { state, code, error } = event.queryParameters || {};
  if (state?.length !== 1 || !/^[\w-]{43}$/.test(state[0])) {
    return response(400, 'This Microsoft connection request is invalid.');
  }

  try {
    const key = msStateKey(state[0]);
    const request = await kvs.getSecret(key);
    if (!request || request.expiresAt <= Date.now()) {
      return response(400, 'This connection request expired. Start again from Jira.');
    }
    if (error?.length || code?.length !== 1 || !code[0]) {
      await kvs.deleteSecret(key);
      return response(400, 'Microsoft did not authorize the connection. Return to Jira to try again.');
    }

    await kvs.set('ms-claimed:' + hash(state[0]), true, { keyPolicy: 'FAIL_IF_EXISTS', ttl });
    await kvs.deleteSecret(key);
    const grant = await outlookExchangeCode(code[0], request.verifier, request.redirectUri);
    if (!grant.refresh) return response(400, 'Microsoft did not grant offline access. Reconnect from Jira.');
    const hasCalendarScope = grant.scopes.some(s => s.toLowerCase().endsWith(outlookScope.toLowerCase()));
    if (!hasCalendarScope) {
      return response(400, 'Outlook Calendar access is required. Reconnect from Jira and grant calendar access.');
    }
    const profile = await outlookProfile(grant.access);
    if (!profile.id) throw new Error('Microsoft did not return an account identifier.');

    await kvs.setSecret(msPendingKey(state[0]), {
      accountId: request.accountId,
      grant,
      subject: profile.id,
      email: profile.mail || profile.userPrincipalName || '',
    }, { ttl: { value: 3600, unit: 'SECONDS' } });
    await enqueueOutlook([{ kind: 'connect', accountId: request.accountId, state: state[0] }]);
    return response(200, 'Microsoft Outlook authorization received. Your initial sync is queued. Return to Jira and refresh the connection status.');
  } catch (err) {
    console.error('Outlook connection callback failed', err.status || err.code || err.message || 'unknown');
    return response(400, 'The Microsoft Outlook connection could not be completed. Return to Jira and start again.');
  }
}

export const handler = resolver.getDefinitions();