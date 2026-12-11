import './test-guard.mjs';

/**
 * All Quiet (https://allquiet.app, public API v1) as the alerting backend that replaces OpsGenie. It answers the
 * same questions as `OpsGenieClient` (src/opsgenie.mjs) with the same shapes, so the dashboard, the `/alerts`
 * and `/oncall` commands, the alert links and the notices work unchanged: an incident is mapped to the alert
 * shape (`{id, message, priority, status, acknowledged, owner, createdAt, url, queue, ...}`).
 *
 * Mapping:
 * - A queue (On-Call, Support, EDGE) is an All Quiet team: `on_call_team_id`, `support_team_id`, `edge_team_id`.
 *   Support may instead share the on-call team: `support_schedule` names its rotation and `support_integration` its
 *   alert source (case-insensitive patterns); the on-call people and alerts are then all the others.
 *   One API key (an organization key or a personal access token) reads all of them.
 * - Severity Critical / Warning / Minor is P1 / P3 / P5. Status Open / Resolved is open / closed.
 * - Acknowledged is the incident's `unattended` flag turned around ("Investigate" attends it).
 * - Who is on duty comes from `GET /on-call?TeamIds=` (the lowest escalation tier). All Quiet has no schedule
 *   timeline endpoint, so upcoming shifts are found by asking who is on call at later moments and bisecting
 *   where it changes (cached, see `fetchShifts`).
 *
 * The API documents no web URL for an incident and no enum for the acknowledge intent. The URL is
 * `<web_base_url>/app/incidents/<id>` (check it once with a real incident), and the acknowledge intent is taken
 * from the incident's own `allowedIntents` (the one that reads like Investigate / Acknowledge).
 */

const UA = 'teams-live/1.0';
const SEVERITY_PRIORITY = { critical: 'P1', warning: 'P3', minor: 'P5' };
const SHIFT_STEP_MS = 12 * 3600 * 1000;
const SHIFT_PRECISION_MS = 15 * 60 * 1000;
const SHIFT_CACHE_MS = 30 * 60 * 1000;
const ESCALATION_CACHE_MS = 10 * 60 * 1000;
const INTEGRATION_CACHE_MS = 10 * 60 * 1000;
const INTEGRATION_RETRY_MS = 5 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The latest of an incident's events (by modification time), where its current status and severity live. */
function latestEvent(incident) {
  const events = Array.isArray(incident.events) ? incident.events : [];
  let best = null;
  for (const e of events) {
    const t = Date.parse(e?.modification?.timestamp || '') || 0;
    if (!best || t >= best.t) best = { e, t };
  }
  return best?.e || null;
}

/**
 * Who acknowledged an incident: the user of its latest "Investigated" event. An acknowledgement made from the
 * teams-live dashboard is recorded under the token's owner, so there the visitor named in the message wins.
 */
function acknowledgedByOf(incident) {
  const events = Array.isArray(incident.events) ? incident.events : [];
  let best = null;
  let bestT = -1;
  for (const e of events) {
    if (e?.modification?.intent !== 'Investigated') continue;
    const t = Date.parse(e.modification.timestamp || '') || 0;
    if (t >= bestT) { best = e; bestT = t; }
  }
  if (!best) return '';
  const viaDashboard = /^Acknowledged by (.+?) \(teams-live dashboard\)/.exec(String(best.message || ''));
  return viaDashboard?.[1] || best.modification.user?.displayName || best.modification.user?.email || '';
}

/** An All Quiet incident as the alert the rest of the bot knows. */
export function incidentToAlert(incident, { queue = '', url = '', integrationLabels = [] } = {}) {
  const last = latestEvent(incident);
  const status = String(last?.status || 'Open').toLowerCase() === 'resolved' ? 'closed' : 'open';
  const severity = String(last?.severity || '').toLowerCase();
  const attrs = Array.isArray(incident.attributes) ? incident.attributes : [];
  const details = Object.fromEntries(attrs.filter((a) => a?.name && !a.isImage && a.value != null).map((a) => [String(a.name), String(a.value)]));
  // The incident's own labels, then those of its integration (the "edge" chip next to the integration in All Quiet).
  const labels = [...new Set([...(Array.isArray(incident.labels) ? incident.labels : []), ...integrationLabels].map((l) => String(l ?? '').trim()).filter(Boolean))];
  // The people the incident is with (All Quiet's assignees): the users it is on call for.
  const assignees = [...new Set((incident.onCallUsers || last?.onCallUsers || []).map((u) => String(u?.displayName || u?.email || '').trim()).filter(Boolean))];
  const owner = assignees[0] || '';
  const snoozedUntil = incident.snoozed?.snoozedUntil;
  // The text of the alert is the latest message the integration sent; a person's acknowledgement or comment is not.
  const fromSystem = (Array.isArray(incident.events) ? incident.events : [])
    .filter((e) => e?.message && !e.modification?.user)
    .sort((a, b) => (Date.parse(b.modification?.timestamp || '') || 0) - (Date.parse(a.modification?.timestamp || '') || 0))[0];
  const description = String(fromSystem?.message || '').trim();
  return {
    id: String(incident.id || ''),
    message: String(incident.title || ''),
    priority: SEVERITY_PRIORITY[severity] || 'P3',
    status,
    acknowledged: status === 'open' && incident.unattended === false,
    acknowledgedBy: status === 'open' && incident.unattended === false ? acknowledgedByOf(incident) : '',
    snoozed: Boolean(snoozedUntil && Date.parse(snoozedUntil) > Date.now()),
    owner,
    assignees,
    source: String(incident.integration?.displayName || ''),
    // The labels come after the team names, which is what OpsGenie tags show.
    tags: [...new Set([...(incident.teams || []).map((t) => t?.displayName), ...labels])].filter(Boolean),
    labels,
    description,
    details,
    createdAt: incident.createdAt || '',
    updatedAt: incident.lastUpdatedAt || '',
    allowedIntents: Array.isArray(incident.allowedIntents) ? incident.allowedIntents.map(String) : [],
    provider: 'allquiet',
    providerLabel: 'All Quiet',
    queue,
    url,
  };
}

export class AllQuietClient {
  constructor({
    api_key = '',
    on_call_team_id = '',
    support_team_id = '',
    edge_team_id = '',
    support_schedule = '',
    support_integration = '',
    base_url = 'https://allquiet.app',
    web_base_url = '',
    onAuthError = null,
    onSuccess = null,
  } = {}) {
    this.label = 'All Quiet';
    this.provider = 'allquiet';
    this.apiKey = api_key || '';
    this.baseUrl = (base_url || 'https://allquiet.app').replace(/\/+$/, '');
    this.webBaseUrl = (web_base_url || this.baseUrl).replace(/\/+$/, '');
    // Support without a team of its own: a schedule (rotation) and an integration (alert source) of the on-call
    // team, both found by a case-insensitive pattern on their names.
    const pattern = (v) => (String(v || '').trim() ? new RegExp(String(v).trim(), 'i') : null);
    this.supportSchedule = support_team_id ? null : pattern(support_schedule);
    this.supportIntegration = support_team_id ? null : pattern(support_integration);
    const sharedSupport = on_call_team_id && (this.supportSchedule || this.supportIntegration) ? on_call_team_id : '';
    this.teamIds = { 'On-Call': on_call_team_id, Support: support_team_id || sharedSupport, EDGE: edge_team_id };
    // The same names the notices and the dashboard use for OpsGenie: a queue's "key" is set when the queue has a team.
    this.onCallKey = on_call_team_id ? this.apiKey : '';
    this.supportKey = this.teamIds.Support ? this.apiKey : '';
    this.edgeKey = edge_team_id ? this.apiKey : '';
    this.onCallScheduleId = on_call_team_id;
    this.supportScheduleId = this.teamIds.Support;
    this.escalationCache = new Map();
    this.onAuthError = onAuthError;
    this.onSuccess = onSuccess;
    this.shiftCache = new Map();
    this.integrationCache = { at: 0, ttl: 0, labels: new Map() };
  }

  isConfigured() {
    return Boolean(this.apiKey && (this.teamIds['On-Call'] || this.teamIds.Support || this.teamIds.EDGE));
  }

  /** This client with a visitor's own token (one for All Quiet: the on-call field, else the support one), for one request. */
  as({ onCall = '', support = '' } = {}) {
    const token = String(onCall || support || '');
    if (!token) return this;
    const own = Object.create(this);
    Object.assign(own, { apiKey: token, personalKey: true, onAuthError: null, onSuccess: null });
    // Labels of the integrations are read with the shared token (and cached once), never with a visitor's.
    own.integrationLabels = () => this.integrationLabels();
    return own;
  }

  headers(key = this.apiKey) {
    return { 'X-Api-Key': key, Accept: 'application/json', 'User-Agent': UA };
  }

  async request(path, { key = this.apiKey, method = 'GET', body = null, timeout = 15_000, retry = false } = {}) {
    const run = () =>
      fetch(`${this.baseUrl}/api/public/v1${path}`, {
        method,
        headers: body ? { ...this.headers(key), 'Content-Type': 'application/json' } : this.headers(key),
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
      });
    let res;
    try {
      res = await run();
    } catch (err) {
      if (!retry) throw err;
      await new Promise((r) => setTimeout(r, 1000));
      res = await run();
    }
    return res;
  }

  async fail(res, what) {
    const text = await res.text().catch(() => '');
    const msg = `All Quiet ${what} HTTP ${res.status}: ${text || res.statusText}`;
    if (res.status === 401 || res.status === 403) this.onAuthError?.(msg);
    return new Error(msg);
  }

  /** Whether All Quiet accepts an API key or token: `{ok, status}`. */
  async checkKey(key) {
    if (!key) return { ok: false, status: 0 };
    const res = await this.request('/auth/me', { key, timeout: 10_000 });
    return { ok: res.ok, status: res.status };
  }

  alertKeys() {
    return this.apiKey ? [this.apiKey] : [];
  }

  alertUrl(alert) {
    return `${this.webBaseUrl}/app/incidents/${alert.id || alert.tinyId}`;
  }

  /** All Quiet incident links in text (`https://allquiet.app/app/incidents/<uuid>`, also on the EU host). */
  findAlertLinks(text, { allowQuotes = false } = {}) {
    const results = [];
    if (!text) return results;
    const searched = allowQuotes
      ? text
      : text
          .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '')
          .replace(/<div[^>]*itemtype="http:\/\/schema\.skype\.com\/Reply"[\s\S]*?<\/div>/gi, '');
    const seen = new Set();
    for (const match of searched.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
      try {
        const parsed = new URL(match[0].replace(/[.,;:!?)>]+$/, ''));
        if (!/(^|\.)allquiet\.(app|eu)$/i.test(parsed.hostname)) continue;
        const m = parsed.pathname.match(/\/incidents?\/([0-9a-f-]{36})(?:\/|$)/i);
        if (m && UUID.test(m[1]) && !seen.has(m[1])) {
          seen.add(m[1]);
          results.push({ id: m[1], url: `${this.webBaseUrl}/app/incidents/${m[1]}` });
        }
      } catch {
        // Not a valid URL
      }
    }
    return results;
  }

  /**
   * The labels of the inbound integrations as a map of integration id to labels, cached for ten minutes. A token
   * that may not read integrations (403) or an error leaves the labels out and is asked again after five minutes,
   * without raising an auth alert: the alerts work without labels.
   */
  async integrationLabels(key = this.apiKey) {
    const cache = this.integrationCache;
    if (Date.now() - cache.at < cache.ttl) return cache.labels;
    cache.at = Date.now();
    cache.ttl = INTEGRATION_RETRY_MS;
    try {
      const labels = new Map();
      for (let offset = 0; offset < 1000; offset += 100) {
        const res = await this.request(`/inbound-integration/search/list?${new URLSearchParams({ Limit: '100', Offset: String(offset) })}`, { key, timeout: 10_000 });
        if (!res.ok) return cache.labels;
        const data = await res.json();
        for (const i of data.inboundIntegrations || []) if (i?.id && Array.isArray(i.labels) && i.labels.length) labels.set(String(i.id), i.labels);
        if (!data.hasMore) break;
      }
      cache.labels = labels;
      cache.ttl = INTEGRATION_CACHE_MS;
    } catch {
      // Keep the labels of the last good read.
    }
    return cache.labels;
  }

  async getAlert(identifier) {
    if (!identifier) throw new Error('Alert identifier is required');
    if (!this.apiKey) throw new Error('All Quiet is not configured (missing API key)');
    const res = await this.request(`/incident/search/${encodeURIComponent(identifier)}`, { timeout: 10_000 });
    if (!res.ok) throw await this.fail(res, 'incident');
    this.onSuccess?.('All Quiet');
    const incident = await res.json();
    const integrationLabels = (await this.integrationLabels()).get(String(incident.integration?.id || '')) || [];
    return incidentToAlert(incident, { url: this.alertUrl(incident), integrationLabels });
  }

  /**
   * Acknowledges ("Investigate") or closes ("Resolve") an incident: `action` is 'acknowledge' or 'close', `user`
   * and `note` name who asked (the note, as the intent's message). Answers `{status: 'done'|'failed', text}`.
   */
  async alertAction(identifier, action, { user = '', note = '' } = {}) {
    if (!identifier || !['acknowledge', 'unacknowledge', 'close'].includes(action)) throw new Error('invalid alert action');
    if (!this.apiKey) throw new Error('All Quiet is not configured (missing API key)');
    let intent = 'Resolved';
    if (action === 'acknowledge' || action === 'unacknowledge') {
      const current = await this.getAlert(identifier).catch(() => null);
      // Acknowledging is "Investigated"; taking it back is "Escalated": the incident is unattended again (and the
      // escalation policy starts over), which is what All Quiet's own events show for an escalated incident.
      intent = action === 'acknowledge'
        ? current?.allowedIntents?.find((i) => /investigat|acknowledg/i.test(i)) || 'Investigating'
        : current?.allowedIntents?.find((i) => /escalat/i.test(i)) || 'Escalated';
    }
    const verb = action === 'close' ? 'Closed' : action === 'unacknowledge' ? 'Unacknowledged' : 'Acknowledged';
    // With a name, the message is the one line the acknowledged-by lookup reads; the dashboard's own note repeats it.
    const message = (user ? `${verb} by ${user} (teams-live dashboard)` : [note, 'teams-live dashboard'].filter(Boolean).join(' ')).slice(0, 1900);
    const res = await this.request(`/incident/${encodeURIComponent(identifier)}`, {
      method: 'PATCH',
      body: { operations: { appendIntent: { intent, message } } },
      timeout: 10_000,
    });
    if (res.ok) return { status: 'done', text: '' };
    const detail = await res.text().catch(() => '');
    return { status: 'failed', text: `All Quiet answered HTTP ${res.status}${res.status === 400 && detail ? `: ${detail.slice(0, 160)}` : ''}` };
  }

  /** The open incidents of one queue's team, newest first. */
  async fetchQueueAlerts(key, queueName) {
    const teamId = this.teamIds[queueName];
    if (!key || !teamId) return [];
    const alerts = [];
    for (let offset = 0; offset < 500; offset += 100) {
      const q = new URLSearchParams({ Statuses: 'Open', IsArchived: 'false', TeamIds: teamId, Limit: '100', Offset: String(offset), SortBy: 'Created', Asc: 'false' });
      const res = await this.request(`/incident/search/list?${q}`, { key, retry: true });
      if (!res.ok) throw await this.fail(res, 'incidents');
      const data = await res.json();
      const labels = await this.integrationLabels(key);
      // An archived incident keeps the status Open: it is not an alert any more.
      for (const incident of (data.incidents || []).filter((i) => i?.isArchived !== true)) {
        alerts.push(incidentToAlert(incident, { queue: queueName, url: this.alertUrl(incident), integrationLabels: labels.get(String(incident.integration?.id || '')) || [] }));
      }
      if (!data.hasMore) break;
    }
    this.onSuccess?.('All Quiet');
    // One team for both queues: the support integration's alerts are Support, the others On-Call.
    if (this.supportIntegration && this.teamIds.Support === this.teamIds['On-Call']) {
      const isSupport = (a) => this.supportIntegration.test(a.source || '');
      return alerts.filter((a) => (queueName === 'Support') === isSupport(a)).map((a) => ({ ...a, queue: queueName }));
    }
    return alerts;
  }

  /**
   * The latest resolved and archived incidents of the queue teams (newest change first, at most `limit`), for the
   * dashboard's "Resolved & archived" view. Archived ones are marked `archived`.
   */
  async fetchClosedAlerts({ limit = 25 } = {}) {
    const teams = [...new Set(Object.values(this.teamIds).filter(Boolean))];
    if (!this.apiKey || !teams.length) return [];
    const queueOf = (incident) => {
      const team = (incident.teams || []).map((t) => String(t?.id || '')).find((id) => teams.includes(id)) || '';
      const name = Object.entries(this.teamIds).find(([, id]) => id && id === team)?.[0] || '';
      if (this.supportIntegration && this.supportIntegration.test(String(incident.integration?.displayName || ''))) return 'Support';
      return name === 'Support' && this.teamIds.Support === this.teamIds['On-Call'] ? 'On-Call' : name;
    };
    const labels = await this.integrationLabels();
    const seen = new Map();
    for (const team of teams) {
      for (const filter of [{ Statuses: 'Resolved' }, { IsArchived: 'true' }]) {
        const q = new URLSearchParams({ ...filter, TeamIds: team, Limit: String(limit), Offset: '0', SortBy: 'LastUpdatedAt', Asc: 'false' });
        const res = await this.request(`/incident/search/list?${q}`, { retry: true });
        if (!res.ok) throw await this.fail(res, 'closed incidents');
        for (const incident of (await res.json()).incidents || []) {
          if (seen.has(incident.id)) continue;
          const alert = incidentToAlert(incident, { queue: queueOf(incident), url: this.alertUrl(incident), integrationLabels: labels.get(String(incident.integration?.id || '')) || [] });
          seen.set(incident.id, { ...alert, archived: incident.isArchived === true, updatedAt: incident.lastUpdatedAt || alert.updatedAt || alert.createdAt || '' });
        }
      }
    }
    this.onSuccess?.('All Quiet');
    return [...seen.values()].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)).slice(0, limit);
  }

  /** The escalation policy of a team and its members (membership id to address), cached for ten minutes. */
  async escalation(key, teamId) {
    const cacheKey = `${teamId}:${key.slice(-6)}`;
    const hit = this.escalationCache.get(cacheKey);
    if (hit && Date.now() - hit.at < ESCALATION_CACHE_MS) return hit.value;
    // The calls of one refresh (on call, support, their shifts) share one request.
    const value = this.loadEscalation(key, teamId);
    this.escalationCache.set(cacheKey, { at: Date.now(), value });
    value.catch(() => this.escalationCache.delete(cacheKey));
    return value;
  }

  async loadEscalation(key, teamId) {
    const res = await this.request(`/team-escalations/${encodeURIComponent(teamId)}`, { key, timeout: 10_000, retry: true });
    if (!res.ok) throw await this.fail(res, 'escalation policy');
    const policy = await res.json();
    const people = new Map();
    for (let offset = 0; offset < 1000; offset += 100) {
      const m = await this.request(`/team-membership/search/list?${new URLSearchParams({ TeamIds: teamId, Limit: '100', Offset: String(offset) })}`, { key, timeout: 10_000 });
      if (!m.ok) throw await this.fail(m, 'team memberships');
      const data = await m.json();
      for (const t of data.teamMemberships || []) people.set(String(t.id), String(t.userId));
      if (!data.hasMore) break;
    }
    const users = new Map();
    const wanted = [...new Set(people.values())];
    for (let i = 0; i < wanted.length; i += 5) {
      await Promise.all(wanted.slice(i, i + 5).map(async (id) => {
        const u = await this.request(`/user/${encodeURIComponent(id)}`, { key, timeout: 10_000 });
        if (u.ok) { const d = await u.json(); users.set(id, d.email || d.displayName || ''); }
      }));
    }
    return { policy, address: (membershipId) => users.get(people.get(String(membershipId))) || '', preview: null, zone: '' };
  }

  /**
   * Who is on duty at `at` in the schedules of a team's escalation policy, read from the policy's own preview:
   * the people of the schedules whose name matches the support pattern (`support: true`) or of all the others (the
   * first tier with anyone). The preview's times are in the team's time zone.
   */
  async fetchScheduleDuty(key, teamId, { at = null, support = false } = {}) {
    const esc = await this.escalation(key, teamId);
    const when = at ? new Date(at) : new Date();
    const local = (z) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: z, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(when).map((x) => [x.type, x.value]));
    let first = local(esc.zone || 'UTC');
    let date = `${first.year}-${first.month}-${first.day}`;
    // One preview covers four weeks, so the shift search below does not ask All Quiet again for every moment.
    let preview = esc.preview && date >= esc.preview.from && date <= esc.preview.to ? await esc.preview.data : null;
    if (!preview) {
      const to = new Date(Date.parse(`${date}T00:00:00Z`) + 27 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const body = { start: date, end: to, escalationTiers: esc.policy.escalationTiers, tierSettings: esc.policy.tierSettings };
      const data = (async () => {
        const res = await this.request(`/team-escalations/${encodeURIComponent(teamId)}/preview`, { key, method: 'POST', body, timeout: 20_000, retry: true });
        if (!res.ok) throw await this.fail(res, 'on-call preview');
        return res.json();
      })();
      esc.preview = { from: date, to, data };
      data.catch(() => { if (esc.preview?.data === data) esc.preview = null; });
      preview = await data;
      if (preview.timeZoneId && preview.timeZoneId !== esc.zone) {
        esc.zone = preview.timeZoneId;
        first = local(esc.zone);
        date = `${first.year}-${first.month}-${first.day}`;
      }
    }
    const now = `${first.hour}:${first.minute}`;
    const onNow = (schedule) => {
      const day = (schedule.days || []).find((d) => d.date === date);
      const people = [];
      for (const seg of day?.segments || []) {
        if ((seg.start || '00:00') <= now && now < (seg.end || '24:00')) for (const m of seg.members || []) people.push(esc.address(m.teamMembershipId));
      }
      return people.filter(Boolean);
    };
    const schedules = preview.schedules || [];
    const isSupport = (sc) => this.supportSchedule?.test(String(sc.displayName || ''));
    if (support) return [...new Set(schedules.filter(isSupport).flatMap(onNow))];
    for (const tier of [...new Set(schedules.map((sc) => sc.tierIndex))].sort((a, b) => a - b)) {
      const people = schedules.filter((sc) => sc.tierIndex === tier && !isSupport(sc)).flatMap(onNow);
      if (people.length) return [...new Set(people)];
    }
    return [];
  }

  /** Who is on call for a team, as addresses (display names for people without one), at `at` (default now). */
  async fetchOnDuty(key, teamId, { at = null, support = false } = {}) {
    if (!key || !teamId) return [];
    if (this.supportSchedule && teamId === this.teamIds['On-Call']) {
      const people = await this.fetchScheduleDuty(key, teamId, { at, support });
      this.onSuccess?.('All Quiet');
      return people;
    }
    const q = new URLSearchParams({ TeamIds: teamId });
    if (at) q.set('Timestamp', new Date(at).toISOString());
    const res = await this.request(`/on-call?${q}`, { key, timeout: 10_000, retry: true });
    if (!res.ok) throw await this.fail(res, 'on-call');
    this.onSuccess?.('All Quiet');
    const memberships = (await res.json()).memberships || [];
    // The people of the lowest escalation tier answer first.
    const tier = (m) => Math.min(...(m.availabilities || []).map((a) => Number(a.tier)).filter(Number.isFinite), Infinity);
    const first = Math.min(...memberships.map(tier), Infinity);
    const people = memberships.filter((m) => tier(m) === first || first === Infinity).map((m) => m.user?.email || m.user?.displayName).filter(Boolean);
    return [...new Set(people)];
  }

  /**
   * The shifts of a team for the next `weeks` (at most 4: All Quiet has no timeline endpoint): who is on call is
   * asked every twelve hours, and each change is narrowed to 15 minutes by bisection. Adjacent moments of the
   * same person are merged. Cached for half an hour per team. Shape as `OpsGenieClient.fetchShifts`.
   */
  async fetchShifts(key, teamId, { weeks = 4, support = false } = {}) {
    if (!key || !teamId) return [];
    const cacheKey = `${teamId}:${key.slice(-6)}:${support ? 's' : 'o'}`;
    const hit = this.shiftCache.get(cacheKey);
    if (hit && Date.now() - hit.at < SHIFT_CACHE_MS) return hit.shifts;
    const who = async (t) => (await this.fetchOnDuty(key, teamId, { at: t, support })).sort().join('|');
    const start = Date.now();
    const end = start + Math.min(weeks, 4) * 7 * 24 * 3600 * 1000;
    const samples = [];
    for (let t = start; t <= end; t += SHIFT_STEP_MS) samples.push(t);
    const names = [];
    for (let i = 0; i < samples.length; i += 8) names.push(...(await Promise.all(samples.slice(i, i + 8).map(who))));
    const bisect = async (lo, hi, loWho) => {
      while (hi - lo > SHIFT_PRECISION_MS) {
        const mid = lo + Math.floor((hi - lo) / 2);
        if ((await who(mid)) === loWho) lo = mid;
        else hi = mid;
      }
      return hi;
    };
    const periods = [];
    let from = start;
    for (let i = 1; i < samples.length; i++) {
      if (names[i] === names[i - 1]) continue;
      const change = await bisect(samples[i - 1], samples[i], names[i - 1]);
      for (const person of names[i - 1].split('|').filter(Boolean)) periods.push({ start: new Date(from).toISOString(), end: new Date(change).toISOString(), recipient: person });
      from = change;
    }
    for (const person of names.at(-1).split('|').filter(Boolean)) periods.push({ start: new Date(from).toISOString(), end: new Date(end).toISOString(), recipient: person });
    this.shiftCache.set(cacheKey, { at: Date.now(), shifts: periods });
    return periods;
  }

  async getAllOpenAlerts() {
    const [onCallRes, supportRes, onCallDutyRes, supportDutyRes, onCallShiftsRes, supportShiftsRes] = await Promise.allSettled([
      this.fetchQueueAlerts(this.onCallKey, 'On-Call'),
      this.fetchQueueAlerts(this.supportKey, 'Support'),
      this.fetchOnDuty(this.onCallKey, this.onCallScheduleId),
      this.fetchOnDuty(this.supportKey, this.supportScheduleId, { support: true }),
      this.fetchShifts(this.onCallKey, this.onCallScheduleId),
      this.fetchShifts(this.supportKey, this.supportScheduleId, { support: true }),
    ]);
    const ok = (r, otherwise) => (r.status === 'fulfilled' ? r.value : otherwise);
    return {
      onCallAlerts: ok(onCallRes, []),
      supportAlerts: ok(supportRes, []),
      onCallDuty: ok(onCallDutyRes, []),
      supportDuty: ok(supportDutyRes, []),
      onCallShifts: ok(onCallShiftsRes, null),
      supportShifts: ok(supportShiftsRes, null),
      onCallError: onCallRes.status === 'rejected' ? onCallRes.reason.message : null,
      supportError: supportRes.status === 'rejected' ? supportRes.reason.message : null,
    };
  }
}
