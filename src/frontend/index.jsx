import React from 'react';
import ForgeReconciler, { Box, Heading, Stack, Tab, TabList, TabPanel, Tabs, xcss } from '@forge/react';
import CalendarPage from './CalendarPage.jsx';
import GoogleSettings from './GoogleSettings.jsx';
import OutlookSettings from './OutlookSettings.jsx';

const gutter = xcss({ paddingInline: 'space.300', paddingBlock: 'space.300' });
const content = xcss({ width: '100%', maxWidth: '1480px' });
const panel = xcss({ paddingBlockStart: 'space.300' });

function App() {
  return (
    <Box xcss={gutter}>
      <Stack alignInline="center">
        <Box xcss={content}>
          <Stack space="space.200">
            <Heading as="h1" size="large">Jira Space Calendar</Heading>
            <Tabs id="space-calendar-tabs">
              <TabList>
                <Tab>Jira calendar</Tab>
                <Tab>Google sync</Tab>
                <Tab>Outlook sync</Tab>
              </TabList>
              <TabPanel><Box xcss={panel}><CalendarPage /></Box></TabPanel>
              <TabPanel><Box xcss={panel}><GoogleSettings /></Box></TabPanel>
              <TabPanel><Box xcss={panel}><OutlookSettings /></Box></TabPanel>
            </Tabs>
          </Stack>
        </Box>
      </Stack>
    </Box>
  );
}

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);