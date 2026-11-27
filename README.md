# Jira Space Calendar and Sync

The **Jira calendar** tab shows the signed-in user's dated issues in a month view with sprint colors, compact issue chips inside their day boxes, issue links, and month navigation. It works before Google is connected and shows issues from any sprint.

The **Google sync** tab uses one Google connection. Forge creates the **Space Calendar Sprint Issues** Google calendar and queues the initial automatic sync. It sends each issue key, summary, and dates. **Sync all dated issues** runs a separate manual sync for issues in any sprint or no sprint and includes the issue descriptions. It writes to **Space Calendar Dated Issues (Manual)**, so automatic sprint cleanup does not delete manually synced events.

For automatic sync, an issue qualifies when it is assigned to the connected Jira user, belongs to an active sprint, and has valid Start Date and Due Date values. The due date must fall on or after the start date and today. Done issues still qualify if they meet those rules. Events cover both the start and due dates. Reassignment, removal from an active sprint, deletion, and overdue dates can remove events.

## Set up in a development site

1. Install Node.js 24, npm, and the Atlassian Forge CLI. Log in to Forge with an account that can deploy this app, then run the commands from this directory.

   ```sh
   npm ci
   npm test
   forge lint
   forge deploy --non-interactive -e development
   forge install --non-interactive --site YOUR_SITE.atlassian.net --product jira --environment development
   forge webtrigger create --functionKey google-oauth-callback
   ```

   Select the development installation when creating the web trigger. If the app is already installed and its permissions changed, use `forge install --upgrade` with the same flags.

2. In Google Cloud, enable the Google Calendar API, configure the OAuth consent screen, and create a **Web application** OAuth client. Add the exact URL printed by Forge as an **Authorized redirect URI**. Configure the scopes `openid`, `email`, and `https://www.googleapis.com/auth/calendar.app.created`. For an external consent app in Testing, add the intended test users. Google refresh tokens for external apps in Testing can expire after seven days when Calendar access is requested. Use an appropriate production or internal Google configuration for ongoing use.
3. Set the OAuth client credentials in the same Forge environment and redeploy. Set the client secret as an encrypted variable.

   ```sh
   forge variables set -e development GOOGLE_CLIENT_ID YOUR_CLIENT_ID
   forge variables set --encrypt -e development GOOGLE_CLIENT_SECRET YOUR_CLIENT_SECRET
   forge deploy --non-interactive -e development
   ```

4. In Jira, open **Apps → Jira Space Calendar and Sync**, select **Google sync → Connect Google**, and finish the consent flow. Return to Jira and refresh status. Check that one eligible issue appears in Space Calendar Sprint Issues. Change its dates, reassign it, and close the sprint to verify update and removal against the development site.

The app discovers the Jira Sprint and Start Date fields. If Jira has multiple Start Date fields or a different field name, set `JIRA_START_DATE_FIELD` to the date field's Jira API ID, such as `customfield_12345`, and redeploy. Eligibility uses `Asia/Kolkata` by default. Override with the `SYNC_TIME_ZONE` environment variable and an IANA time zone. Forge sets the daily trigger time for the installation, so overdue events can remain until the next daily run.

## Sync behavior

- Jira issue changes use a per-issue sync. Sprint starts, closures and deletions queue reconciliation. The daily job catches time-based eligibility changes and missed events.
- Forge queues serialize work per Jira account. Querying Jira with that user's permissions limits what can be copied into their Google calendar.
- Connection metadata and event IDs live in Forge KVS. Google credentials and short-lived OAuth state use encrypted KVS. The Google callback runs directly on a Forge web trigger.
- Disconnecting stops future updates, clears stored credentials, and leaves the Google calendars and their existing events in place. Reconnecting the same Google account reuses its calendars if they still exist.
- Use the Jira settings page to see the latest reconciliation or any recorded error. Use Forge logs to investigate a failed job. Logs omit Google tokens and OAuth codes.

