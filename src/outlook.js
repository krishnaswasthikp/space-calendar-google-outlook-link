import api from '@forge/api';

export const outlookScope = 'Calendars.ReadWrite';
const oauthUrl = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const graphBase = 'https://graph.microsoft.com/v1.0';
export const jiraIssueExtPropId = 'String {66f5a359-4659-4830-9070-00047ec6ac6e} Name jiraIssueId';
export const jiraSyncExtPropId = 'String {66f5a359-4659-4830-9070-00047ec6ac6e} Name jiraSync';

export class OutlookError extends Error {
  constructor(service, status, reason) {
    super(service + ' failed (HTTP ' + status + ').');
    this.status = status;
    this.reason = reason;
  }
}

export function outlookConfig() {
  const clientId = process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error('Microsoft Outlook OAuth setup is incomplete.');
  return { clientId, clientSecret };
}

async function outlookResponse(response, service, missingAllowed = false) {
  if (missingAllowed && [404, 410].includes(response.status)) return null;
  if (response.status === 204) return {};
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = typeof data.error === 'string' ? data.error : data.error?.code;
    throw new OutlookError(service, response.status, reason);
  }
  return data;
}

export function authorizationUrl(redirectUri, state, challenge) {
  const { clientId } = outlookConfig();
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    response_mode: 'query',
    scope: 'openid profile email offline_access User.Read ' + outlookScope,
    prompt: 'select_account',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?' + params;
}

async function tokenRequest(parameters) {
  const { clientId, clientSecret } = outlookConfig();
  const response = await api.fetch(oauthUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      ...parameters,
    }).toString(),
  });
  const grant = await outlookResponse(response, 'Microsoft OAuth');
  if (!grant.access_token || !Number.isFinite(Number(grant.expires_in))) {
    throw new Error('Microsoft returned an incomplete OAuth response.');
  }
  return {
    access: grant.access_token,
    refresh: grant.refresh_token,
    scopes: typeof grant.scope === 'string' ? grant.scope.split(' ') : [],
    expiresAt: Date.now() + Number(grant.expires_in) * 1000,
  };
}

export function exchangeCode(code, verifier, redirectUri) {
  return tokenRequest({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  });
}

export function refreshAccess(refreshToken) {
  return tokenRequest({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
}

export async function outlookProfile(token) {
  const response = await api.fetch(graphBase + '/me?$select=id,displayName,mail,userPrincipalName', {
    headers: { Authorization: 'Bearer ' + token },
  });
  return outlookResponse(response, 'Microsoft profile lookup');
}

async function graphRequest(token, path, method = 'GET', body, missingAllowed) {
  const response = await api.fetch(graphBase + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return outlookResponse(response, 'Microsoft Graph Calendar', missingAllowed);
}

export const createCalendar = (token, name) =>
  graphRequest(token, '/me/calendars', 'POST', { name });

export const getCalendar = (token, calendarId) =>
  graphRequest(token, '/me/calendars/' + encodeURIComponent(calendarId), 'GET', undefined, true);

export const listCalendars = async token => {
  const page = await graphRequest(token, '/me/calendars?$top=100&$select=id,name');
  return page.value || [];
};

const eventsPath = calendarId => '/me/calendars/' + encodeURIComponent(calendarId) + '/events';

export async function* managedEvents(token, calendarId, includeBody) {
  const select = ['id', 'subject', 'start', 'end', 'isAllDay', 'categories'];
  if (includeBody) select.push('body');
  const expand = `singleValueExtendedProperties($filter=id eq '${jiraIssueExtPropId}' or id eq '${jiraSyncExtPropId}')`;
  let nextUrl =
    graphBase +
    eventsPath(calendarId) +
    '?' +
    new URLSearchParams({
      $top: '250',
      $select: select.join(','),
      $expand: expand,
    }).toString();

  while (nextUrl) {
    const response = await api.fetch(nextUrl, {
      headers: {
        Authorization: 'Bearer ' + token,
        Prefer: 'outlook.body-content-type="text"',
      },
    });
    const page = await outlookResponse(response, 'Microsoft Graph Events');
    yield* page.value || [];
    nextUrl = page['@odata.nextLink'] || null;
  }
}

export async function getEvent(token, calendarId, eventId) {
  const expand = `singleValueExtendedProperties($filter=id eq '${jiraIssueExtPropId}' or id eq '${jiraSyncExtPropId}')`;
  const response = await api.fetch(
    graphBase + eventsPath(calendarId) + '/' + encodeURIComponent(eventId) + '?$expand=' + encodeURIComponent(expand),
    {
      headers: {
        Authorization: 'Bearer ' + token,
        Prefer: 'outlook.body-content-type="text"',
      },
    },
  );
  return outlookResponse(response, 'Microsoft Graph Event', true);
}

export const insertEvent = (token, calendarId, event) =>
  graphRequest(token, eventsPath(calendarId), 'POST', event);

export const patchEvent = (token, calendarId, eventId, event) =>
  graphRequest(token, eventsPath(calendarId) + '/' + encodeURIComponent(eventId), 'PATCH', event);

export const deleteEvent = (token, calendarId, eventId) =>
  graphRequest(token, eventsPath(calendarId) + '/' + encodeURIComponent(eventId), 'DELETE', undefined, true);