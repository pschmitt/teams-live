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

test('fetchQueueAlerts asks for the open incidents of the queue team with the API key and pages', async () => {
  const c = new AllQuietClient({ api_key: 'k', on_call_team_id: 'team-1', support_team_id: 'team-2' });
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, o) => {
    asked.push({ url: String(url), key: o.headers['X-Api-Key'] });
    return Response.json({ incidents: [incident()], hasMore: asked.length < 2 });
  };
  try {
    const alerts = await c.fetchQueueAlerts(c.onCallKey, 'On-Call');
    assert.equal(alerts.length, 2);
    assert.match(asked[0].url, /\/api\/public\/v1\/incident\/search\/list\?Statuses=Open&TeamIds=team-1&Limit=100&Offset=0/);
    assert.match(asked[1].url, /Offset=100/);
    // The API rejects any other sort value (Urgency, LatestInteraction, LastUpdatedAt, Created, Title) with HTTP 400.
    assert.match(asked[0].url, /SortBy=Created&/);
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
