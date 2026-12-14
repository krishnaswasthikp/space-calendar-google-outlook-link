import React, { useEffect, useState } from 'react';
import {
  Box, Button, Heading, Inline, Lozenge, SectionMessage, Spinner, Stack, Text, xcss,
} from '@forge/react';
import { invoke, router } from '@forge/bridge';

const settings = xcss({ maxWidth: '720px' });
const card = xcss({
  padding: 'space.250', borderRadius: 'radius.large', borderWidth: 'border.width',
  borderStyle: 'solid', borderColor: 'color.border', backgroundColor: 'elevation.surface',
});
const results = xcss({
  backgroundColor: 'elevation.surface.sunken', padding: 'space.150', borderRadius: 'radius.medium',
});

function SyncResult({ label, stamp, counts }) {
  if (!stamp) return null;
  const date = new Date(stamp).toLocaleString();
  const details = counts
    ? ' · ' + counts.created + ' created, ' + counts.updated + ' updated, ' +
      counts.removed + ' removed, ' + counts.unchanged + ' unchanged, ' + counts.skipped + ' skipped'
    : '';
  return <Text>{label + ' ' + date + details}</Text>;
}

export default function OutlookSettings() {
  const [connection, setConnection] = useState(null);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    invoke('outlookStatus').then(setConnection).catch(() => setError('Could not load your Outlook connection.'));
  }, []);

  async function action(name) {
    setBusy(name);
    setNotice('');
    setError('');
    try {
      if (name === 'status') {
        setConnection(await invoke('outlookStatus'));
      } else if (name === 'connect') {
        const { url } = await invoke('outlookConnect');
        await router.open(url);
        setNotice('Finish connecting in the Microsoft window, then refresh your connection status here.');
      } else {
        const sync = name === 'sync' || name === 'manual';
        await invoke(sync ? 'outlookSync' : 'outlookDisconnect', { manual: name === 'manual' });
        setNotice(sync ? 'Outlook sync queued. Refresh status for the result.'
          : 'Disconnect queued. Refresh status to confirm.');
      }
    } catch (failure) {
      setError(failure.message || 'Could not complete the request.');
    } finally {
      setBusy('');
    }
  }

  const connected = connection?.status === 'connected';
  const reconnect = connection?.status === 'reauthorize';

  return (
    <Box xcss={settings}>
      <Stack space="space.200">
        {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
        {notice && <SectionMessage appearance="information"><Text>{notice}</Text></SectionMessage>}
        {!connection && !error && <Spinner label="Loading connection" />}
        <Box xcss={card}>
          <Stack space="space.150">
            <Inline spread="space-between" alignBlock="center" space="space.100" shouldWrap>
              <Heading as="h2" size="medium">Microsoft Outlook Calendar</Heading>
              {connection && (
                <Lozenge appearance={connected ? 'success' : reconnect ? 'moved' : 'default'}>
                  {connected ? 'Connected' : reconnect ? 'Reconnect required' : 'Disconnected'}
                </Lozenge>
              )}
            </Inline>
            {connected && connection.email && <Text>{connection.email}</Text>}
            {!connected && <Text color="color.text.subtle">Connect Microsoft Outlook to sync your assigned Jira issues.</Text>}
            {connection?.error && <SectionMessage appearance="warning"><Text>{connection.error}</Text></SectionMessage>}
            {connection && !connection.configured && (
              <SectionMessage appearance="warning"><Text>A Forge administrator needs to configure Microsoft Outlook OAuth.</Text></SectionMessage>
            )}
            <Inline space="space.100" alignBlock="center" shouldWrap>
              {connection && !connected && (
                <Button appearance="primary" isDisabled={Boolean(busy) || !connection.configured} onClick={() => action('connect')}>
                  {reconnect ? 'Reconnect Outlook' : 'Connect Outlook'}
                </Button>
              )}
              <Button appearance="subtle" iconBefore="refresh" isDisabled={Boolean(busy)}
                onClick={() => action('status')}>Refresh status</Button>
              {(connected || reconnect) && (
                <Button appearance="subtle" isDisabled={Boolean(busy)} onClick={() => action('disconnect')}>Disconnect</Button>
              )}
            </Inline>
            {(connected || reconnect) && (
              <Text size="small" color="color.text.subtle">Disconnecting leaves existing Outlook Calendar events in place.</Text>
            )}
          </Stack>
        </Box>
        {connected && (
          <>
            <Box xcss={card}>
              <Stack space="space.150">
                <Heading as="h3" size="small">Automatic sync</Heading>
                <Text color="color.text.subtle">Assigned active-sprint issues with a Start Date and a Due Date of today or later sync to Space Calendar Sprint Issues.</Text>
                {connection.lastSync && <Box xcss={results}><SyncResult label="Last sync" stamp={connection.lastSync} counts={connection.lastSyncCounts} /></Box>}
                <Inline><Button isDisabled={Boolean(busy)} onClick={() => action('sync')}>Sync active sprint now</Button></Inline>
              </Stack>
            </Box>
            <Box xcss={card}>
              <Stack space="space.150">
                <Heading as="h3" size="small">Manual sync</Heading>
                <Text color="color.text.subtle">Include dated issues from any sprint in Space Calendar Dated Issues (Manual).</Text>
                {connection.lastManualSync && <Box xcss={results}><SyncResult label="Last sync" stamp={connection.lastManualSync} counts={connection.lastManualSyncCounts} /></Box>}
                <Inline><Button isDisabled={Boolean(busy)} onClick={() => action('manual')}>Sync all dated issues</Button></Inline>
              </Stack>
            </Box>
          </>
        )}
      </Stack>
    </Box>
  );
}