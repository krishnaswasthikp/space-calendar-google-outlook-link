import api from '@forge/api';

export const calendarScope = 'https://www.googleapis.com/auth/calendar.app.created';
const oauthUrl = 'https://oauth2.googleapis.com/token';
const calendarBase = 'https://www.googleapis.com/calendar/v3';

export class GoogleError extends Error {
  constructor(service, status, reason) {
    super(service + ' failed (HTTP ' + status + ').');
    this.status = status;
    this.reason = reason;
  }
}

export function googleConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error('Google OAuth setup is incomplete.');
  return { clientId, clientSecret };
}

async function googleResponse(response, service, missingAllowed = false) {
  if (missingAllowed && [404, 410].includes(response.status)) return null;
  if (response.status === 204) return {};
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = typeof data.error === 'string' ? data.error : data.error?.errors?.[0]?.reason;
    throw new GoogleError(service, response.status, reason);
  }
  return data;
}

export function authorizationUrl(redirectUri, state, challenge) {
  const { clientId } = googleConfig();
  const params = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
    scope: 'openid email ' + calendarScope,
    access_type: 'offline', prompt: 'consent', state,
    code_challenge: challenge, code_challenge_method: 'S256',
  });
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + params;
}

async function tokenRequest(parameters) {
  const { clientId, clientSecret } = googleConfig();
  const response = await api.fetch(oauthUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId, client_secret: clientSecret, ...parameters,
    }).toString(),
  });
  const grant = await googleResponse(response, 'Google OAuth');
  if (!grant.access_token || !Number.isFinite(Number(grant.expires_in))) {
    throw new Error('Google returned an incomplete OAuth response.');
  }
  return {
    access: grant.access_token, refresh: grant.refresh_token,
    scopes: typeof grant.scope === 'string' ? grant.scope.split(' ') : [],
    expiresAt: Date.now() + Number(grant.expires_in) * 1000,
  };
}

export function exchangeCode(code, verifier, redirectUri) {
  return tokenRequest({
    grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri,
  });
}

export function refreshAccess(refreshToken) {
  return tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
}

export async function googleProfile(token) {
  const response = await api.fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: 'Bearer ' + token },
  });
  return googleResponse(response, 'Google account lookup');
}

async function calendarRequest(token, path, method = 'GET', body, missingAllowed) {
  const response = await api.fetch(calendarBase + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return googleResponse(response, 'Google Calendar', missingAllowed);
}

export const createCalendar = (token, timeZone, summary) =>
  calendarRequest(token, '/calendars', 'POST', { summary, timeZone });

export const getCalendar = (token, calendarId) =>
  calendarRequest(token, '/calendars/' + encodeURIComponent(calendarId), 'GET', undefined, true);

const eventsPath = calendarId => '/calendars/' + encodeURIComponent(calendarId) + '/events';

export async function* managedEvents(token, calendarId, includeDescription) {
  let pageToken;
  do {
    const query = new URLSearchParams({
      privateExtendedProperty: 'jiraSync=1', maxResults: '250',
      fields: 'nextPageToken,items(id,status,summary,colorId,start,end,extendedProperties' +
        (includeDescription ? ',description)' : ')'),
    });
    if (pageToken) query.set('pageToken', pageToken);
    const page = await calendarRequest(token, eventsPath(calendarId) + '?' + query);
    yield* page.items || [];
    pageToken = page.nextPageToken;
  } while (pageToken);
}

export const getEvent = (token, calendarId, eventId) =>
  calendarRequest(token, eventsPath(calendarId) + '/' + encodeURIComponent(eventId),
    'GET', undefined, true);

export const insertEvent = (token, calendarId, event) =>
  calendarRequest(token, eventsPath(calendarId), 'POST', event);

export const patchEvent = (token, calendarId, eventId, event) =>
  calendarRequest(token, eventsPath(calendarId) + '/' + encodeURIComponent(eventId), 'PATCH', event);

export const deleteEvent = (token, calendarId, eventId) =>
  calendarRequest(token, eventsPath(calendarId) + '/' + encodeURIComponent(eventId),
    'DELETE', undefined, true);