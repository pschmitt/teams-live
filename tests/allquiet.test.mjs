import test from 'node:test';
import assert from 'node:assert/strict';
import { AllQuietClient, incidentToAlert } from '../src/allquiet.mjs';
import { alertProviderRouter, cutoverInstant, pickAlertProvider } from '../src/alerts-provider.mjs';

const ID = '11111111-2222-3333-4444-555555555555';
const incident = (over = {}) => ({
  id: ID,
  title: 'Disk full',
  createdAt: '2026-12-22T08:00:00Z',
  unattended: true,
  integration: { id: 'i', displayName: 'Prometheus' },
  teams: [{ id: 't', displayName: 'Platform' }],
  onCallUsers: [{ displayName: 'Alice Example', email: 'alice@example.com' }],
  allowedIntents: ['Escalated', 'Investigating', 'Resolved'],
  events: [
    { severity: 'Warning', status: 'Open', modification: { timestamp: '2026-12-22T08:00:00Z' } },
    { severity: 'Critical', status: 'Open', message: 'It is bad', modification: { timestamp: '2026-12-22T08:05:00Z' } },
  ],
  ...over,
});

test('an incident becomes an alert: severity to priority, latest event for status, unattended inverted', () => {
  const a = incidentToAlert(incident(), { queue: 'On-Call', url: 'u' });
  assert.equal(a.priority, 'P1');
  assert.equal(a.status, 'open');
  assert.equal(a.acknowledged, false);
  assert.equal(a.owner, 'Alice Example');
  assert.equal(a.queue, 'On-Call');
  assert.equal(a.description, 'It is bad');
  assert.equal(incidentToAlert(incident({ unattended: false })).acknowledged, true);
  const closed = incidentToAlert(incident({ events: [{ severity: 'Minor', status: 'Resolved', modification: { timestamp: '2026-12-22T09:00:00Z' } }] }));
  assert.deepEqual([closed.status, closed.priority, closed.acknowledged], ['closed', 'P5', false]);
});

test('findAlertLinks recognises All Quiet incident links on both regions and ignores others', () => {
  const c = new AllQuietClient({ api_key: 'k', on_call_team_id: 't' });
  const links = c.findAlertLinks(`see https://allquiet.app/app/incidents/${ID}. and https://allquiet.eu/app/incidents/${ID} and https://example.com/incidents/${ID}`);
  assert.deepEqual(links.map((l) => l.id), [ID]);
  assert.equal(links[0].url, `https://allquiet.app/app/incidents/${ID}`);
});

test('an incident\'s labels are tags after its team names, without blanks or duplicates', () => {
  const a = incidentToAlert(incident({ labels: ['cluster-a', ' ', 'Platform', 'cluster-a', null] }), { queue: 'On-Call', url: 'u' });
  assert.deepEqual(a.labels, ['cluster-a', 'Platform']);
  assert.deepEqual(a.tags, ['Platform', 'cluster-a']);
  assert.deepEqual(incidentToAlert(incident({ labels: null }), {}).labels, []);
});

test('the labels of an incident\'s integration are tags too, read once and cached; a token without access just leaves them out', async () => {
  const c = new AllQuietClient({ api_key: 'k', on_call_team_id: 'team-1' });
  const original = globalThis.fetch;
  const asked = [];
  let integrationsStatus = 200;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (String(url).includes('/inbound-integration/')) {
      return integrationsStatus === 200
        ? Response.json({ inboundIntegrations: [{ id: 'int-1', labels: ['edge'] }, { id: 'int-2', labels: null }], hasMore: false })
        : new Response('{}', { status: integrationsStatus });
    }
    return Response.json({ incidents: [incident({ integration: { id: 'int-1', displayName: 'edge-alerts' } }), incident({ integration: { id: 'int-2' } })], hasMore: false });
  };
  try {
    let alerts = await c.fetchQueueAlerts(c.onCallKey, 'On-Call');
    assert.deepEqual(alerts[0].tags, ['Platform', 'edge']);
    assert.deepEqual(alerts[0].labels, ['edge']);
    assert.deepEqual(alerts[1].tags, ['Platform']);
    await c.fetchQueueAlerts(c.onCallKey, 'On-Call');
    assert.equal(asked.filter((u) => u.includes('/inbound-integration/')).length, 1);

    // No access: the alerts still come, without the integration labels, and no auth alert is raised.
    const denied = new AllQuietClient({ api_key: 'k', on_call_team_id: 'team-1', onAuthError: () => assert.fail('no auth alert') });
    integrationsStatus = 403;
    alerts = await denied.fetchQueueAlerts(denied.onCallKey, 'On-Call');
    assert.deepEqual(alerts[0].tags, ['Platform']);
  } finally { globalThis.fetch = original; }
});

test('the description is the integration\'s text, not a person\'s acknowledgement or comment', () => {
  const ev = (message, ts, user) => ({ severity: 'Warning', status: 'Open', message, modification: { timestamp: ts, intent: user ? 'Investigated' : 'Created', ...(user ? { user: { displayName: user } } : {}) } });
  const a = incidentToAlert(incident({ events: [ev('Acknowledged by Alice Example (teams-live dashboard)', '2026-12-22T08:10:00Z', 'Alice Example'), ev('Disk is 91% full', '2026-12-22T08:00:00Z', null)] }), {});
  assert.equal(a.description, 'Disk is 91% full');
  assert.equal(incidentToAlert(incident({ events: [ev('Acknowledged by Alice Example (teams-live dashboard)', '2026-12-22T08:10:00Z', 'Alice Example')] }), {}).description, '');
});

test('an acknowledged incident says who acknowledged it: the visitor of a dashboard ack, else the event\'s user', () => {
  const ev = (intent, message, user, ts) => ({ severity: 'Warning', status: 'Open', message, modification: { timestamp: ts, intent, ...(user ? { user: { displayName: user } } : {}) } });
  const acked = (...events) => incidentToAlert(incident({ unattended: false, events }), {});
  // From the dashboard the token's owner is the event user; the message names the visitor.
  assert.equal(acked(ev('Investigated', 'Acknowledged by Alice Example (teams-live dashboard)', 'Token Owner', '2026-12-22T08:10:00Z'), ev('Created', null, null, '2026-12-22T08:00:00Z')).acknowledgedBy, 'Alice Example');
  // In All Quiet's own UI it is the event's user; the latest "Investigated" counts, a later comment does not hide it.
  assert.equal(acked(ev('Commented', 'hm', 'Carol', '2026-12-22T08:30:00Z'), ev('Investigated', null, 'Bob Example', '2026-12-22T08:10:00Z'), ev('Created', null, null, '2026-12-22T08:00:00Z')).acknowledgedBy, 'Bob Example');
  const a = acked(ev('Created', null, null, '2026-12-22T08:00:00Z'));
  assert.equal(a.acknowledged, true);
  assert.equal(a.acknowledgedBy, '');
  assert.equal(incidentToAlert(incident(), {}).acknowledgedBy, '', 'not acknowledged: nobody');
});

test('fetchQueueAlerts asks for the open incidents of the queue team with the API key and pages', async () => {
  const c = new AllQuietClient({ api_key: 'k', on_call_team_id: 'team-1', support_team_id: 'team-2' });
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, o) => {
    if (String(url).includes('/inbound-integration/')) return Response.json({ inboundIntegrations: [], hasMore: false });
    asked.push({ url: String(url), key: o.headers['X-Api-Key'] });
    return Response.json({ incidents: [incident()], hasMore: asked.length < 2 });
  };
  try {
    const alerts = await c.fetchQueueAlerts(c.onCallKey, 'On-Call');
    assert.equal(alerts.length, 2);
    assert.match(asked[0].url, /\/api\/public\/v1\/incident\/search\/list\?Statuses=Open&IsArchived=false&TeamIds=team-1&Limit=100&Offset=0/);
    assert.match(asked[1].url, /Offset=100/);
    // The API rejects any other sort value (Urgency, LatestInteraction, LastUpdatedAt, Created, Title) with HTTP 400.
    assert.match(asked[0].url, /SortBy=Created&/);
    assert.match(asked[0].url, /IsArchived=false/, 'archived incidents are still Open: they are filtered out');
    assert.equal(asked[0].key, 'k');
    assert.equal(alerts[0].url, `https://allquiet.app/app/incidents/${ID}`);
    assert.deepEqual(await c.fetchQueueAlerts('', 'On-Call'), []);
  } finally { globalThis.fetch = original; }
});

test('fetchOnDuty answers the lowest tier', async () => {
  const c = new AllQuietClient({ api_key: 'k', on_call_team_id: 't' });
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ memberships: [
    { user: { email: 'bob@example.com' }, availabilities: [{ tier: 2 }] },
    { user: { email: 'alice@example.com' }, availabilities: [{ tier: 1 }] },
  ] });
  try { assert.deepEqual(await c.fetchOnDuty('k', 't'), ['alice@example.com']); } finally { globalThis.fetch = original; }
});

test('support as a schedule and an integration of the on-call team: duty and alerts are told apart', async () => {
  const c = new AllQuietClient({ api_key: 'k', on_call_team_id: 'team-1', support_schedule: 'support', support_integration: 'support' });
  assert.equal(c.supportKey, 'k');
  const original = globalThis.fetch;
  const day = (segments) => ({ date: '2026-12-11', segments });
  globalThis.fetch = async (url, o) => {
    const u = String(url);
    if (u.includes('/inbound-integration/')) return Response.json({ inboundIntegrations: [], hasMore: false });
    if (u.includes('/incident/search/list')) return Response.json({ incidents: [incident({ integration: { id: 'i1', displayName: 'cks-oncall' } }), incident({ id: 'other', integration: { id: 'i2', displayName: 'cks-support' } })], hasMore: false });
    if (u.includes('/team-membership/search/list')) return Response.json({ teamMemberships: [{ id: 'm1', userId: 'u1' }, { id: 'm2', userId: 'u2' }], hasMore: false });
    if (u.endsWith('/user/u1')) return Response.json({ email: 'oncall@example.com' });
    if (u.endsWith('/user/u2')) return Response.json({ email: 'support@example.com' });
    if (u.endsWith('/preview')) {
      return Response.json({ timeZoneId: 'UTC', schedules: [
        { tierIndex: 0, scheduleIndex: 0, displayName: null, days: [day([{ end: '12:00', members: [{ teamMembershipId: 'm2' }] }, { start: '12:00', members: [{ teamMembershipId: 'm1' }] }])] },
        { tierIndex: 0, scheduleIndex: 1, displayName: 'Support (business hours)', days: [day([{ start: '09:00', end: '17:00', members: [{ teamMembershipId: 'm2' }] }])] },
      ] });
    }
    if (u.includes('/team-escalations/')) return Response.json({ teamId: 'team-1', tierSettings: {}, escalationTiers: [] });
    throw new Error(`unexpected ${u}`);
  };
  try {
    const noon = new Date('2026-12-11T13:00:00Z');
    assert.deepEqual(await c.fetchOnDuty('k', 'team-1', { at: noon }), ['oncall@example.com'], 'the support rotation is not on call');
    assert.deepEqual(await c.fetchOnDuty('k', 'team-1', { at: noon, support: true }), ['support@example.com']);
    assert.deepEqual(await c.fetchOnDuty('k', 'team-1', { at: new Date('2026-12-11T18:00:00Z'), support: true }), [], 'outside business hours nobody is on support');
    const support = await c.fetchQueueAlerts('k', 'Support');
    const onCall = await c.fetchQueueAlerts('k', 'On-Call');
    assert.deepEqual(support.map((a) => a.queue + ':' + a.source), ['Support:cks-support']);
    assert.deepEqual(onCall.map((a) => a.queue + ':' + a.source), ['On-Call:cks-oncall']);
  } finally { globalThis.fetch = original; }
});

test('fetchClosedAlerts lists resolved and archived incidents of the queue teams, newest first, archived marked', async () => {
  const c = new AllQuietClient({ api_key: 'k', on_call_team_id: 't' });
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    if (String(url).includes('/inbound-integration/')) return Response.json({ inboundIntegrations: [], hasMore: false });
    const archived = String(url).includes('IsArchived=true');
    return Response.json({ incidents: [{ ...incident(), id: archived ? 'arch-1' : 'res-1', isArchived: archived, lastUpdatedAt: archived ? '2026-12-11T10:00:00Z' : '2026-12-11T11:00:00Z' }] });
  };
  try {
    const list = await c.fetchClosedAlerts({ limit: 5 });
    assert.deepEqual(list.map((a) => [a.id, a.archived]), [['res-1', false], ['arch-1', true]]);
    assert.ok(urls.some((u) => /Statuses=Resolved/.test(u) && /SortBy=LastUpdatedAt/.test(u)));
  } finally { globalThis.fetch = original; }
});

test('alertAction unacknowledges with the Escalated intent (the incident is unattended again)', async () => {
  const c = new AllQuietClient({ api_key: 'k', on_call_team_id: 't' });
  const original = globalThis.fetch;
  const patches = [];
  globalThis.fetch = async (url, o) => {
    if (o?.method === 'PATCH') { patches.push(JSON.parse(o.body)); return Response.json({}); }
    if (String(url).includes('/inbound-integration/')) return Response.json({ inboundIntegrations: [], hasMore: false });
    return Response.json({ ...incident(), allowedIntents: ['Resolved', 'Investigated', 'Escalated'] });
  };
  try {
    assert.equal((await c.alertAction(ID, 'unacknowledge', { user: 'Alice' })).status, 'done');
    assert.equal(patches[0].operations.appendIntent.intent, 'Escalated');
    assert.match(patches[0].operations.appendIntent.message, /^Unacknowledged by Alice/);
  } finally { globalThis.fetch = original; }
});

test('alertAction acknowledges with the incident\'s own investigate intent and closes with Resolved', async () => {
  const c = new AllQuietClient({ api_key: 'k', on_call_team_id: 't' });
  const original = globalThis.fetch;
  const patches = [];
  globalThis.fetch = async (url, o) => {
    if (o.method === 'PATCH') { patches.push({ url: String(url), body: JSON.parse(o.body) }); return new Response('{}', { status: 200 }); }
    return Response.json(incident());
  };
  try {
    assert.deepEqual(await c.alertAction(ID, 'acknowledge', { user: 'Alice' }), { status: 'done', text: '' });
    assert.equal(patches[0].body.operations.appendIntent.intent, 'Investigating');
    assert.equal(patches[0].body.operations.appendIntent.message, 'Acknowledged by Alice (teams-live dashboard)');
    assert.match(patches[0].url, new RegExp(`/incident/${ID}$`));
    await c.alertAction(ID, 'close');
    assert.equal(patches[1].body.operations.appendIntent.intent, 'Resolved');
    await assert.rejects(() => c.alertAction(ID, 'delete'));
  } finally { globalThis.fetch = original; }
});

test('the cutover is midnight in Berlin and the router switches at it', () => {
  assert.equal(new Date(cutoverInstant('2026-12-21')).toISOString(), '2026-12-20T23:00:00.000Z');
  const og = { provider: 'opsgenie', isConfigured: () => true };
  const aq = { provider: 'allquiet', isConfigured: () => true };
  const at = cutoverInstant('2026-12-21');
  assert.equal(pickAlertProvider({ opsgenie: og, allquiet: aq, now: at - 1 }), og);
  assert.equal(pickAlertProvider({ opsgenie: og, allquiet: aq, now: at }), aq);
  assert.equal(pickAlertProvider({ opsgenie: og, allquiet: aq, now: at - 1, provider: 'allquiet' }), aq);
  assert.equal(pickAlertProvider({ opsgenie: og, allquiet: { isConfigured: () => false }, now: at + 1 }), og, 'unconfigured All Quiet gives way');
  let now = at - 1;
  const router = alertProviderRouter({ opsgenie: og, allquiet: aq, now: () => now });
  assert.equal(router.provider, 'opsgenie');
  now = at + 1;
  assert.equal(router.provider, 'allquiet');
});
