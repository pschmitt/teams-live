import './test-guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { humanizeRecipient } from './opsgenie.mjs';

/**
 * Posts OpsGenie events to Teams chats, both off by default:
 *
 * - **Alerts**: a card for every new open alert of the configured queues, at the minimum priority or higher. The
 *   card is edited in place when the alert is acknowledged, changes owner or closes, so the chat shows its state.
 * - **On-call**: a handover card whenever the people on duty of a schedule change (any rotation, overrides
 *   included: OpsGenie's on-call answer is the final one). A new shift of the same people and a gap with nobody
 *   on duty (outside business hours) send nothing.
 *
 * Nothing is announced for what already existed when the notifier first ran: the first poll only records it.
 * State (the alerts with their card message ids, the people on duty per schedule) is kept in its own file, so a
 * restart neither repeats a card nor misses a handover that happened while it was down.
 *
 * Sending is the caller's business: `send(conversation, {kind, ...})` answers the server message id (or null),
 * `edit(conversation, messageId, {kind, ...})` answers whether it worked. The payload kinds are `alert` and
 * `oncall`; see main.mjs for the cards.
 */

const PRIORITIES = ['P1', 'P2', 'P3', 'P4', 'P5'];
const KEEP_CLOSED_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED = 500;

export const QUEUE_LABELS = { oncall: 'On-Call', support: 'Support', edge: 'EDGE' };

/** Priority rank (P1 = 1), 5 for anything unknown. */
export function priorityRank(p) {
  const i = PRIORITIES.indexOf(String(p || '').toUpperCase());
  return i < 0 ? 5 : i + 1;
}

/** What of an alert the card shows; a change of it is what makes the card be edited. */
export function alertSignature(a) {
  return JSON.stringify([String(a.status || 'open'), Boolean(a.acknowledged), String(a.owner || ''), String(a.priority || ''), Boolean(a.snoozed)]);
}

/** The people on duty as a sorted list of addresses (the order OpsGenie answers in carries no meaning). */
export function dutyKey(recipients) {
  return [...new Set((recipients || []).map((r) => String(r).trim().toLowerCase()).filter(Boolean))].sort();
}

export class OpsGenieNotifier {
  constructor({ opsgenie, stateFile = null, alerts = {}, oncall = {}, send, edit, log = () => {}, now = () => Date.now() }) {
    this.opsgenie = opsgenie;
    this.stateFile = stateFile;
    this.alertsCfg = {
      enable: alerts.enable === true,
      conversation: String(alerts.conversation || '48:notes'),
      minRank: priorityRank(alerts.min_priority || 'P5'),
      queues: Array.isArray(alerts.queues) && alerts.queues.length ? alerts.queues.map(String) : ['oncall', 'support'],
      intervalMs: Math.max(15, Number(alerts.interval_seconds) || 60) * 1000,
    };
    this.oncallCfg = {
      enable: oncall.enable === true,
      conversation: String(oncall.conversation || '48:notes'),
      schedules: Array.isArray(oncall.schedules) && oncall.schedules.length ? oncall.schedules : null,
      intervalMs: Math.max(30, Number(oncall.interval_seconds) || 300) * 1000,
    };
    this.send = send;
    this.edit = edit;
    this.log = log;
    this.now = now;
    this.timers = [];
    this.busy = { alerts: false, oncall: false };
    this.state = this.load();
  }

  load() {
    const empty = { alerts: null, duty: {} };
    if (!this.stateFile) return empty;
    try {
      const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return { alerts: s.alerts && typeof s.alerts === 'object' ? s.alerts : null, duty: s.duty && typeof s.duty === 'object' ? s.duty : {}, provider: s.provider || 'opsgenie' };
    } catch {
      return empty;
    }
  }

  save() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      this.log(`Could not save the OpsGenie notifier state: ${err.message}`);
    }
  }

  /** The queues of the alert notices as `[{queue, label, key}]`, only those with a key. */
  alertQueues() {
    const keys = { oncall: this.opsgenie.onCallKey, support: this.opsgenie.supportKey, edge: this.opsgenie.edgeKey };
    return this.alertsCfg.queues.filter((q) => keys[q]).map((q) => ({ queue: q, label: QUEUE_LABELS[q] || q, key: keys[q] }));
  }

  /** The schedules of the handover notices as `[{id, label, key}]`. */
  schedules() {
    if (this.oncallCfg.schedules) {
      return this.oncallCfg.schedules
        .map((s) => ({ id: String(s.id || ''), label: String(s.label || s.name || 'On-call'), queue: s.queue === 'support' ? 'support' : 'oncall', key: this.opsgenie[s.queue === 'support' ? 'supportKey' : s.queue === 'edge' ? 'edgeKey' : 'onCallKey'] }))
        .filter((s) => s.id && s.key);
    }
    return [
      { id: this.opsgenie.onCallScheduleId, label: 'CKS On-Call', queue: 'oncall', key: this.opsgenie.onCallKey },
      { id: this.opsgenie.supportScheduleId, label: 'CKS Support', queue: 'support', key: this.opsgenie.supportKey },
    ].filter((s) => s.id && s.key);
  }

  start() {
    if (this.alertsCfg.enable && this.alertQueues().length) {
      const run = () => this.pollAlerts().catch((err) => this.log(`OpsGenie alert notices: ${err.message}`));
      void run();
      this.timers.push(setInterval(run, this.alertsCfg.intervalMs));
      this.log(`OpsGenie alert notices on (${this.alertQueues().map((q) => q.label).join(', ')} → ${this.alertsCfg.conversation})`);
    }
    if (this.oncallCfg.enable && this.schedules().length) {
      const run = () => this.pollOnCall().catch((err) => this.log(`OpsGenie on-call notices: ${err.message}`));
      void run();
      this.timers.push(setInterval(run, this.oncallCfg.intervalMs));
      this.log(`OpsGenie on-call notices on (${this.schedules().map((s) => s.label).join(', ')} → ${this.oncallCfg.conversation})`);
    }
    for (const t of this.timers) t.unref?.();
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  async pollAlerts() {
    if (this.busy.alerts) return;
    this.busy.alerts = true;
    try {
      await this.checkAlerts();
    } finally {
      this.busy.alerts = false;
    }
  }

  /** A change of backend (OpsGenie to All Quiet) starts afresh: the recorded ids belong to the other system. */
  syncProvider() {
    const provider = this.opsgenie.provider || 'opsgenie';
    if (this.state.provider === provider) return;
    if (this.state.provider) this.log(`Alert notices: the alerting backend is now ${provider}, recording what is open there first`);
    this.state = { alerts: null, duty: {}, provider };
    this.save();
  }

  async checkAlerts() {
    this.syncProvider();
    const queues = this.alertQueues();
    const results = await Promise.allSettled(queues.map((q) => this.opsgenie.fetchQueueAlerts(q.key, q.label)));
    const open = new Map();
    let complete = true;
    results.forEach((r, i) => {
      if (r.status !== 'fulfilled') {
        complete = false;
        this.log(`OpsGenie alert notices: ${queues[i].label} could not be read: ${r.reason?.message || r.reason}`);
        return;
      }
      for (const a of r.value) if (a?.id && !open.has(a.id)) open.set(a.id, a);
    });
    const now = this.now();

    // First run: what is open now was there before us.
    if (!this.state.alerts) {
      if (!complete) return;
      this.state.alerts = {};
      for (const [id, a] of open) this.state.alerts[id] = { seen: now, sig: alertSignature(a), msg: null };
      this.save();
      this.log(`OpsGenie alert notices: ${open.size} open alert(s) recorded, new ones from now on`);
      return;
    }

    const tracked = this.state.alerts;
    let dirty = false;
    for (const [id, a] of open) {
      const t = tracked[id];
      if (!t) {
        tracked[id] = { seen: now, sig: alertSignature(a), msg: null };
        dirty = true;
        if (priorityRank(a.priority) > this.alertsCfg.minRank) continue;
        const full = await this.opsgenie.getAlert(id).then((x) => ({ ...a, ...x, queue: a.queue }), () => a);
        tracked[id].sig = alertSignature(full);
        const msg = await this.send(this.alertsCfg.conversation, { kind: 'alert', alert: full }).catch((err) => {
          this.log(`OpsGenie alert notice for #${a.tinyId || id} failed: ${err.message}`);
          return null;
        });
        tracked[id].msg = msg || null;
        tracked[id].conv = this.alertsCfg.conversation;
        if (msg) this.log(`OpsGenie alert notice sent for #${a.tinyId || id} (${a.priority})`);
        continue;
      }
      const sig = alertSignature(a);
      if (sig !== t.sig) {
        t.sig = sig;
        dirty = true;
        if (t.msg) await this.refreshCard(t, a);
      }
    }

    // Gone from the open lists: closed (or deleted). Only when every queue answered, so an outage closes nothing.
    if (complete) {
      for (const [id, t] of Object.entries(tracked)) {
        if (open.has(id) || t.closed) continue;
        t.closed = now;
        dirty = true;
        if (!t.msg) continue;
        const a = await this.opsgenie.getAlert(id).catch(() => null);
        if (a) await this.refreshCard(t, { ...a, status: a.status || 'closed' });
      }
    }

    // Closed alerts are forgotten after a day; the tracked set stays bounded.
    for (const [id, t] of Object.entries(tracked)) if (t.closed && now - t.closed > KEEP_CLOSED_MS) { delete tracked[id]; dirty = true; }
    const ids = Object.keys(tracked);
    if (ids.length > MAX_TRACKED) {
      ids.sort((x, y) => tracked[x].seen - tracked[y].seen).slice(0, ids.length - MAX_TRACKED).forEach((id) => delete tracked[id]);
      dirty = true;
    }
    if (dirty) this.save();
  }

  async refreshCard(t, alert) {
    const ok = await this.edit(t.conv || this.alertsCfg.conversation, t.msg, { kind: 'alert', alert }).catch(() => false);
    if (!ok) this.log(`OpsGenie alert card for #${alert.tinyId || alert.id} could not be updated`);
  }

  async pollOnCall() {
    if (this.busy.oncall) return;
    this.busy.oncall = true;
    try {
      await this.checkOnCall();
    } finally {
      this.busy.oncall = false;
    }
  }

  async checkOnCall() {
    this.syncProvider();
    let dirty = false;
    const person = (r) => ({ name: humanizeRecipient(r), email: r.includes('@') ? r : undefined });
    // Every schedule is read first: a handover notice names the people of all of them, on call and support.
    const schedules = this.schedules();
    const read = [];
    for (const s of schedules) {
      try {
        // Support may be a rotation of the on-call team itself (the same id): it gets its own state key and read.
        const stateKey = s.queue === 'support' && schedules.some((o) => o !== s && o.id === s.id) ? `${s.id}:support` : s.id;
        read.push({ s, stateKey, recipients: await this.opsgenie.fetchOnDuty(s.key, s.id, { support: s.queue === 'support' }) });
      } catch (err) {
        this.log(`OpsGenie on-call notices: ${s.label} could not be read: ${err.message}`);
      }
    }
    const overview = read.map(({ s, recipients }) => ({ queue: s.queue, label: s.queue === 'support' ? 'Support' : 'On call', now: dutyKey(recipients).map(person) }));
    for (const { s, recipients, stateKey } of read) {
      const now = dutyKey(recipients);
      // A gap with nobody on duty (a business-hours schedule at night) is no handover: the last people stay
      // recorded, so the same person coming back the next morning is not announced either.
      if (now.length === 0) continue;
      const before = this.state.duty[stateKey];
      if (before && JSON.stringify(before.people) === JSON.stringify(now)) continue;
      this.state.duty[stateKey] = { people: now, since: this.now() };
      dirty = true;
      if (!before) continue; // first sight of this schedule: nothing changed hands
      const shifts = await this.opsgenie.fetchShifts(s.key, s.id, { weeks: 4, support: s.queue === 'support' }).catch(() => null);
      const t = this.now();
      const current = shifts?.find((p) => Date.parse(p.start) <= t && Date.parse(p.end) > t && now.includes(String(p.recipient).toLowerCase()));
      const next = shifts?.find((p) => Date.parse(p.start) > t && !now.includes(String(p.recipient).toLowerCase()));
      const change = {
        schedule: { id: s.id, label: s.label },
        queue: s.queue,
        overview,
        now: now.map(person),
        before: before.people.map(person),
        until: current?.end || null,
        next: next ? { name: humanizeRecipient(next.recipient), email: String(next.recipient).includes('@') ? next.recipient : undefined, start: next.start } : null,
      };
      const msg = await this.send(this.oncallCfg.conversation, { kind: 'oncall', change }).catch((err) => {
        this.log(`OpsGenie on-call notice for ${s.label} failed: ${err.message}`);
        return null;
      });
      if (msg) this.log(`OpsGenie on-call notice sent for ${s.label}`);
    }
    if (dirty) this.save();
  }
}
