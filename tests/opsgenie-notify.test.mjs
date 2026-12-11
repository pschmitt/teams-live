import test from 'node:test';
import assert from 'node:assert/strict';
import { OpsGenieNotifier, dutyKey, priorityRank } from '../src/opsgenie-notify.mjs';
import { buildOnCallHandoverCard, buildOpsGenieNoticeCard } from '../src/cards.mjs';

function fakeOpsGenie({ queues = {}, duty = {}, shifts = [], alerts = {} } = {}) {
  return {
    onCallKey: 'k-oncall',
    supportKey: 'k-support',
    edgeKey: '',
    onCallScheduleId: 'sched-oncall',
    supportScheduleId: 'sched-support',
    queues,
    duty,
    async fetchQueueAlerts(key, label) {
      const q = this.queues[key];
      if (q instanceof Error) throw q;
      return (q || []).map((a) => ({ ...a, queue: label }));
    },
    async getAlert(id) {
      if (alerts[id]) return alerts[id];
      for (const q of Object.values(this.queues)) for (const a of Array.isArray(q) ? q : []) if (a.id === id) return a;
      throw new Error('not found');
    },
    async fetchOnDuty(key, id) {
      return this.duty[id] || [];
    },
    async fetchShifts() {
      return shifts;
    },
  };
}

function recorder() {
  const sent = [];
  const edits = [];
  return {
    sent,
    edits,
    send: async (conv, payload) => {
      sent.push({ conv, payload });
      return `msg-${sent.length}`;
    },
    edit: async (conv, id, payload) => {
      edits.push({ conv, id, payload });
      return true;
    },
  };
}

const alert = (id, extra = {}) => ({ id, tinyId: id.slice(1), message: `Alert ${id}`, status: 'open', acknowledged: false, priority: 'P2', ...extra });

test('priorityRank and dutyKey', () => {
  assert.equal(priorityRank('P1'), 1);
  assert.equal(priorityRank('p3'), 3);
  assert.equal(priorityRank('x'), 5);
  assert.deepEqual(dutyKey(['B@x', 'a@x', 'b@x']), ['a@x', 'b@x']);
});

test('alerts: the first poll records, a new alert is sent, changes edit the card, a gone alert closes it', async () => {
  const og = fakeOpsGenie({ queues: { 'k-oncall': [alert('a1')], 'k-support': [] } });
  const r = recorder();
  const n = new OpsGenieNotifier({ opsgenie: og, alerts: { enable: true, conversation: 'chat' }, send: r.send, edit: r.edit });
  await n.checkAlerts();
  assert.equal(r.sent.length, 0);

  og.queues['k-support'] = [alert('a2')];
  await n.checkAlerts();
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].conv, 'chat');
  assert.equal(r.sent[0].payload.alert.id, 'a2');
  assert.equal(r.sent[0].payload.alert.queue, 'Support');

  await n.checkAlerts();
  assert.equal(r.sent.length, 1, 'no second card for the same alert');

  og.queues['k-support'] = [alert('a2', { acknowledged: true })];
  await n.checkAlerts();
  assert.equal(r.edits.length, 1);
  assert.equal(r.edits[0].id, 'msg-1');

  og.queues['k-support'] = [];
  og.getAlert = async (id) => alert(id, { status: 'closed', acknowledged: true });
  await n.checkAlerts();
  assert.equal(r.edits.length, 2);
  assert.equal(r.edits[1].payload.alert.status, 'closed');
  // a1 had no card: closing it edits nothing.
});

test('alerts: a queue that cannot be read closes nothing', async () => {
  const og = fakeOpsGenie({ queues: { 'k-oncall': [alert('a1')], 'k-support': [] } });
  const r = recorder();
  const n = new OpsGenieNotifier({ opsgenie: og, alerts: { enable: true }, send: r.send, edit: r.edit });
  await n.checkAlerts();
  og.queues['k-oncall'] = [alert('a1'), alert('a3')];
  await n.checkAlerts();
  assert.equal(r.sent.length, 1);
  og.queues['k-oncall'] = new Error('HTTP 500');
  await n.checkAlerts();
  assert.equal(r.edits.length, 0);
  assert.equal(n.state.alerts.a3.closed, undefined);
});

test('alerts: below the minimum priority they are tracked but not sent', async () => {
  const og = fakeOpsGenie({ queues: { 'k-oncall': [], 'k-support': [] } });
  const r = recorder();
  const n = new OpsGenieNotifier({ opsgenie: og, alerts: { enable: true, min_priority: 'P3' }, send: r.send, edit: r.edit });
  await n.checkAlerts();
  og.queues['k-oncall'] = [alert('a1', { priority: 'P4' }), alert('a2', { priority: 'P3' })];
  await n.checkAlerts();
  assert.deepEqual(r.sent.map((s) => s.payload.alert.id), ['a2']);
});

test('on-call: first sight records, a change sends a handover with the next shift', async () => {
  const t0 = Date.parse('2026-12-08T08:00:00Z');
  const og = fakeOpsGenie({
    duty: { 'sched-oncall': ['jane.doe@example.test'], 'sched-support': ['max.mustermann@example.test'] },
    shifts: [
      { start: '2026-12-08T07:00:00Z', end: '2026-12-15T07:00:00Z', recipient: 'john.roe@example.test' },
      { start: '2026-12-15T07:00:00Z', end: '2026-12-22T07:00:00Z', recipient: 'jane.doe@example.test' },
    ],
  });
  const r = recorder();
  const n = new OpsGenieNotifier({ opsgenie: og, oncall: { enable: true, conversation: 'kteam' }, send: r.send, edit: r.edit, now: () => t0 });
  await n.checkOnCall();
  assert.equal(r.sent.length, 0);
  await n.checkOnCall();
  assert.equal(r.sent.length, 0);

  og.duty['sched-oncall'] = ['John.Roe@example.test'];
  await n.checkOnCall();
  assert.equal(r.sent.length, 1);
  const { change } = r.sent[0].payload;
  assert.equal(r.sent[0].conv, 'kteam');
  assert.equal(change.schedule.label, 'CKS On-Call');
  assert.deepEqual(change.now.map((p) => p.name), ['John Roe']);
  assert.deepEqual(change.before.map((p) => p.name), ['Jane Doe']);
  assert.equal(change.until, '2026-12-15T07:00:00Z');
  assert.equal(change.next.name, 'Jane Doe');
});

test('cards: the alert notice and the handover card', () => {
  const card = buildOpsGenieNoticeCard(
    { ...alert('a1'), queue: 'On-Call', url: 'https://og.example.test/alert/detail/a1/details', tags: ['k8s'], createdAt: '2026-12-08T08:00:00Z' },
    { actions: [{ title: '✅ Acknowledge', url: 'https://dash.example.test/d#alerts?alert=a1&act=acknowledge' }] }
  );
  assert.equal(card.body[0].style, 'emphasis');
  const json1 = JSON.stringify(card);
  assert.match(json1, /"type":"ActionSet"/);
  assert.match(json1, /🔴 Open, not acknowledged yet/);
  assert.equal(card.actions, undefined);
  assert.match(JSON.stringify(card), /Alert · On-Call/);
  const closed = buildOpsGenieNoticeCard({ ...alert('a1'), status: 'closed', report: { closedBy: 'jane.doe@example.test' } });
  assert.match(JSON.stringify(closed), /🟢 Closed by Jane Doe/);
  assert.match(JSON.stringify(closed), /"text":"CLOSED"[^}]*"color":"Good"/);

  const h = buildOnCallHandoverCard(
    { schedule: { label: 'CKS On-Call' }, now: [{ name: 'John Roe' }], before: [{ name: 'Jane Doe' }], until: '2026-12-15T07:00:00Z', next: { name: 'Jane Doe', start: '2026-12-15T07:00:00Z' } },
    { scheduleUrl: 'https://og.example.test/schedule/whoIsOnCall' }
  );
  const json = JSON.stringify(h);
  assert.match(json, /John Roe is now on call/);
  assert.match(json, /"title":"Before","value":"Jane Doe"/);
  assert.match(json, /Tue 15 Dec, 08:00/);
});

test('on-call: a handover names both queues, and a support handover says "on support"', async () => {
  const og = fakeOpsGenie({ duty: { 'sched-oncall': ['jane.doe@example.test'], 'sched-support': ['max.mustermann@example.test'] }, shifts: [] });
  const r = recorder();
  const n = new OpsGenieNotifier({ opsgenie: og, oncall: { enable: true, conversation: 'kteam' }, send: r.send, edit: r.edit, now: () => Date.parse('2026-12-08T08:00:00Z') });
  await n.checkOnCall();
  og.duty['sched-support'] = ['john.roe@example.test'];
  await n.checkOnCall();
  assert.equal(r.sent.length, 1);
  const { change } = r.sent[0].payload;
  assert.equal(change.queue, 'support');
  assert.deepEqual(change.overview.map((o) => [o.label, o.now.map((p) => p.name)]), [['On call', ['Jane Doe']], ['Support', ['John Roe']]]);
  const json = JSON.stringify(buildOnCallHandoverCard(change, {}));
  assert.match(json, /John Roe is now on support/);
  assert.match(json, /"title":"On call","value":"Jane Doe"/);
  assert.match(json, /"title":"Support","value":"John Roe"/);
  assert.match(json, /"title":"Before","value":"Max Mustermann"/);
});

test('cards: the handover card lists several people one per line, each next to their picture', () => {
  const pic = 'data:image/png;base64,iVBORw0KGgo=';
  const h = buildOnCallHandoverCard(
    { schedule: { label: 'CKS On-Call' }, now: [{ name: 'John Roe' }, { name: 'Jane Doe' }], before: [], until: '2026-12-15T07:00:00Z' },
    { avatars: { 'John Roe': pic, 'Jane Doe': pic } }
  );
  const row = h.body[0].items.find((i) => i.type === 'ColumnSet' && i.columns[0].items[0].text === 'On call');
  const value = row.columns[1].items;
  assert.equal(value.length, 2, 'one line per person, no flow container');
  assert.deepEqual(value.map((chip) => chip.columns.at(-1).items[0].text), ['John Roe', 'Jane Doe']);
  assert.ok(value.every((chip) => chip.columns.some((c) => c.items[0].type === 'Image')));
});

test('on-call: a gap with nobody on duty and the same person coming back send nothing', async () => {
  const og = fakeOpsGenie({ duty: { 'sched-oncall': ['jane.doe@example.test'], 'sched-support': ['max.mustermann@example.test'] }, shifts: [] });
  const r = recorder();
  const n = new OpsGenieNotifier({ opsgenie: og, oncall: { enable: true, conversation: 'kteam' }, send: r.send, edit: r.edit, now: () => Date.parse('2026-12-08T08:00:00Z') });
  await n.checkOnCall();
  og.duty['sched-support'] = [];
  await n.checkOnCall();
  og.duty['sched-support'] = ['max.mustermann@example.test'];
  await n.checkOnCall();
  assert.equal(r.sent.length, 0);
  og.duty['sched-support'] = [];
  await n.checkOnCall();
  og.duty['sched-support'] = ['erika.musterfrau@example.test'];
  await n.checkOnCall();
  assert.equal(r.sent.length, 1);
  assert.deepEqual(r.sent[0].payload.change.before.map((p) => p.name), ['Max Mustermann']);
});
