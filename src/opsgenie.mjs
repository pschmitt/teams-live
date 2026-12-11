import './test-guard.mjs';
export function humanizeRecipient(emailOrUsername) {
  if (!emailOrUsername) return '';
  const local = emailOrUsername.includes('@') ? emailOrUsername.split('@')[0] : emailOrUsername;
  return local
    .split('.')
    .map((part) =>
      part
        .split('-')
        .map((sub) => sub.charAt(0).toUpperCase() + sub.slice(1))
        .join('-')
    )
    .join(' ');
}

export function formatOnDuty(recipients) {
  if (!recipients || recipients.length === 0) return 'Off-duty';
  const names = recipients.map(humanizeRecipient).filter(Boolean);
  return names.length > 0 ? names.join(', ') : 'Off-duty';
}

export class OpsGenieClient {
  constructor({
    on_call_key = null,
    support_key = null,
    edge_key = null,
    on_call_schedule_id = '8aa71a67-9ddd-4571-af97-06d1ddb3c7cb',
    support_schedule_id = '5a044893-0255-4246-8606-8e76949a861d',
    base_url = 'https://api.eu.opsgenie.com/v2',
    web_base_url = 'https://germanedgecloudgmbh.app.opsgenie.com',
    onAuthError = null,
    onSuccess = null,
  } = {}) {
    this.label = 'OpsGenie';
    this.provider = 'opsgenie';
    this.onCallKey = on_call_key;
    this.supportKey = support_key;
    this.edgeKey = edge_key;
    this.onCallScheduleId = on_call_schedule_id;
    this.supportScheduleId = support_schedule_id;
    this.baseUrl = (base_url || 'https://api.eu.opsgenie.com/v2').replace(/\/+$/, '');
    this.webBaseUrl = (web_base_url || 'https://germanedgecloudgmbh.app.opsgenie.com').replace(/\/+$/, '');
    this.onAuthError = onAuthError;
    this.onSuccess = onSuccess;
  }

  isConfigured() {
    return Boolean(this.onCallKey || this.supportKey || this.edgeKey);
  }

  /**
   * This client with a visitor's own team API keys (`{onCall, support}`, one per team: a team's key only reaches
   * that team's alerts), for the length of one request. A queue with a personal key is read with it; one without
   * stays with the shared key. Acknowledging, closing and reading one alert use only the personal keys. Who is on
   * duty still comes from the schedules' shared keys. Nothing is kept: the keys live in the returned object only,
   * and a refused key raises no service-wide alarm.
   */
  as({ onCall = '', support = '' } = {}) {
    if (!onCall && !support) return this;
    const own = Object.create(this);
    Object.assign(own, {
      personalKeys: [onCall, support].filter(Boolean).map(String),
      scheduleOnCallKey: this.scheduleOnCallKey ?? this.onCallKey,
      scheduleSupportKey: this.scheduleSupportKey ?? this.supportKey,
      onCallKey: onCall ? String(onCall) : this.onCallKey,
      supportKey: support ? String(support) : this.supportKey,
      onAuthError: null,
      onSuccess: null,
    });
    return own;
  }

  /** Whether OpsGenie accepts an API key: `{ok, status}`. Asks for one alert only; the key is used for this call. */
  async checkKey(key) {
    if (!key) return { ok: false, status: 0 };
    const res = await fetch(`${this.baseUrl}/alerts?limit=1`, {
      headers: { Authorization: `GenieKey ${key}`, Accept: 'application/json', 'User-Agent': 'teams-live/1.0' },
      signal: AbortSignal.timeout(10_000),
    });
    return { ok: res.ok, status: res.status };
  }

  /** The keys alerts are read and changed with: the visitor's own, else the shared ones. */
  alertKeys() {
    return this.personalKeys ? this.personalKeys : [this.onCallKey, this.supportKey, this.edgeKey].filter(Boolean);
  }

  alertUrl(alert) {
    const id = alert.id || alert.tinyId;
    return `${this.webBaseUrl}/alert/detail/${id}/details`;
  }

  /**
   * Finds OpsGenie alert links in text.
   */
  findAlertLinks(text, { allowQuotes = false } = {}) {
    const results = [];
    if (!text) return results;

    const textToSearch = allowQuotes
      ? text
      : text
          .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, '')
          .replace(/<div[^>]*itemtype="http:\/\/schema\.skype\.com\/Reply"[\s\S]*?<\/div>/gi, '');

    const seen = new Set();
    const urlMatches = textToSearch.matchAll(/https?:\/\/[^\s"'<>]+/gi);

    for (const match of urlMatches) {
      let rawUrl = match[0];
      rawUrl = rawUrl.replace(/[.,;:!?)>]+$/, '');
      try {
        const parsed = new URL(rawUrl);
        if (parsed.hostname.toLowerCase().includes('opsgenie.com')) {
          const m = parsed.pathname.match(/\/alert\/detail\/([a-zA-Z0-9\-]+)/i);
          if (m) {
            const id = m[1];
            if (!seen.has(id)) {
              seen.add(id);
              results.push({
                id,
                url: `${this.webBaseUrl}/alert/detail/${id}/details`,
              });
            }
          }
        }
      } catch {
        // Not a valid URL
      }
    }

    return results;
  }

  /**
   * Fetches single OpsGenie alert details by ID or tinyId.
   */
  /**
   * Acknowledges or closes an alert: `action` is 'acknowledge' or 'close', `user` and `note` name who asked. Each
   * queue's key is tried until one is accepted; OpsGenie then processes the request, which is followed shortly.
   * Answers `{status: 'done'|'failed'|'pending', text}`.
   */
  async alertAction(identifier, action, { user = '', note = '' } = {}) {
    if (!identifier || !['acknowledge', 'unacknowledge', 'close'].includes(action)) throw new Error('invalid alert action');
    const keys = this.alertKeys();
    if (!keys.length) throw new Error('OpsGenie is not configured (missing API keys)');
    let last = null;
    for (const key of keys) {
      const res = await fetch(`${this.baseUrl}/alerts/${encodeURIComponent(identifier)}/${action}?identifierType=id`, {
        method: 'POST',
        headers: { Authorization: `GenieKey ${key}`, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'teams-live/1.0' },
        body: JSON.stringify({ user: user || undefined, source: 'teams-live dashboard', note: note || undefined }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 202 || res.ok) {
        const requestId = (await res.json().catch(() => ({})))?.requestId;
        if (!requestId) return { status: 'pending', text: 'OpsGenie took the request.' };
        // The request is processed asynchronously: follow it for a few seconds.
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => setTimeout(r, 750));
          const st = await fetch(`${this.baseUrl}/alerts/requests/${encodeURIComponent(requestId)}`, {
            headers: { Authorization: `GenieKey ${key}`, Accept: 'application/json', 'User-Agent': 'teams-live/1.0' },
            signal: AbortSignal.timeout(10_000),
          }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
          const d = st?.data;
          if (d && typeof d.success === 'boolean') return d.success ? { status: 'done', text: '' } : { status: 'failed', text: String(d.status || 'OpsGenie refused it') };
        }
        return { status: 'pending', text: 'OpsGenie took the request and is still processing it.' };
      }
      last = res.status;
      if (res.status === 401 || res.status === 403 || res.status === 404) continue;
      break;
    }
    return { status: 'failed', text: last ? `OpsGenie answered HTTP ${last}` : 'OpsGenie did not answer' };
  }

  async getAlert(identifier) {
    if (!identifier) throw new Error('Alert identifier is required');
    const keys = this.alertKeys();
    if (keys.length === 0) throw new Error('OpsGenie is not configured (missing API keys)');

    let lastError = null;
    for (const key of keys) {
      try {
        const url = `${this.baseUrl}/alerts/${encodeURIComponent(identifier)}?identifierType=id`;
        const res = await fetch(url, {
          headers: {
            Authorization: `GenieKey ${key}`,
            Accept: 'application/json',
            'User-Agent': 'teams-live/1.0',
          },
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          this.onSuccess?.('OpsGenie');
          const data = await res.json();
          const alert = data.data;
          return {
            ...alert,
            url: this.alertUrl(alert),
          };
        }
        if (res.status === 401 || res.status === 403) {
          lastError = new Error(`OpsGenie HTTP ${res.status}`);
          continue;
        }
        if (res.status === 404) {
          const urlTiny = `${this.baseUrl}/alerts/${encodeURIComponent(identifier)}?identifierType=tinyId`;
          const resTiny = await fetch(urlTiny, {
            headers: {
              Authorization: `GenieKey ${key}`,
              Accept: 'application/json',
              'User-Agent': 'teams-live/1.0',
            },
            signal: AbortSignal.timeout(10_000),
          });
          if (resTiny.ok) {
            this.onSuccess?.('OpsGenie');
            const dataTiny = await resTiny.json();
            const alert = dataTiny.data;
            return {
              ...alert,
              url: this.alertUrl(alert),
            };
          }
        }
        lastError = new Error(`OpsGenie HTTP ${res.status}`);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error(`Alert ${identifier} not found`);
  }

  async fetchQueueAlerts(key, queueName) {
    if (!key) return [];
    const url = `${this.baseUrl}/alerts?query=status%3Aopen&limit=100&sort=createdAt&order=desc`;
    const makeFetch = () =>
      fetch(url, {
        headers: {
          Authorization: `GenieKey ${key}`,
          Accept: 'application/json',
          'User-Agent': 'teams-live/1.0',
        },
        signal: AbortSignal.timeout(15_000),
      });

    let res;
    try {
      res = await makeFetch();
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
      res = await makeFetch();
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const errStr = `OpsGenie HTTP ${res.status}: ${text || res.statusText}`;
      if (res.status === 401 || res.status === 403) {
        this.onAuthError?.(errStr);
      }
      throw new Error(errStr);
    }

    this.onSuccess?.('OpsGenie');
    const data = await res.json();
    return (data.data || []).map((alert) => ({
      ...alert,
      queue: queueName,
      provider: 'opsgenie',
      providerLabel: 'OpsGenie',
      url: this.alertUrl(alert),
    }));
  }

  /** The latest closed alerts of the queues (newest change first, at most `limit`), for the dashboard's "Closed" view. */
  async fetchClosedAlerts({ limit = 25 } = {}) {
    const seen = new Map();
    for (const [key, queue] of [[this.onCallKey, 'On-Call'], [this.supportKey, 'Support']]) {
      if (!key) continue;
      const res = await fetch(`${this.baseUrl}/alerts?query=status%3Aclosed&limit=${limit}&sort=updatedAt&order=desc`, {
        headers: { Authorization: `GenieKey ${key}`, Accept: 'application/json', 'User-Agent': 'teams-live/1.0' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`OpsGenie HTTP ${res.status}`);
      for (const alert of (await res.json()).data || []) {
        if (!seen.has(alert.id)) seen.set(alert.id, { ...alert, queue, provider: 'opsgenie', providerLabel: 'OpsGenie', url: this.alertUrl(alert) });
      }
    }
    return [...seen.values()].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)).slice(0, limit);
  }

  async fetchOnDuty(key, scheduleId) {
    if (!key || !scheduleId) return [];
    const url = `${this.baseUrl}/schedules/${scheduleId}/on-calls?flat=true`;
    const makeFetch = () =>
      fetch(url, {
        headers: {
          Authorization: `GenieKey ${key}`,
          Accept: 'application/json',
          'User-Agent': 'teams-live/1.0',
        },
        signal: AbortSignal.timeout(10_000),
      });

    let res;
    try {
      res = await makeFetch();
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
      res = await makeFetch();
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const errStr = `OpsGenie on-call HTTP ${res.status}: ${text || res.statusText}`;
      if (res.status === 401 || res.status === 403) {
        this.onAuthError?.(errStr);
      }
      throw new Error(errStr);
    }

    this.onSuccess?.('OpsGenie');
    const data = await res.json();
    return data.data?.onCallRecipients || [];
  }

  /**
   * The shifts of a schedule from now for `weeks` weeks (OpsGenie's final timeline: rotations with overrides
   * applied), as `{start, end, recipient}` with adjacent periods of the same person merged.
   */
  async fetchShifts(key, scheduleId, { weeks = 12 } = {}) {
    if (!key || !scheduleId) return [];
    const url = `${this.baseUrl}/schedules/${scheduleId}/timeline?intervalUnit=weeks&interval=${weeks}`;
    const res = await fetch(url, {
      headers: { Authorization: `GenieKey ${key}`, Accept: 'application/json', 'User-Agent': 'teams-live/1.0' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const errStr = `OpsGenie timeline HTTP ${res.status}: ${text || res.statusText}`;
      if (res.status === 401 || res.status === 403) this.onAuthError?.(errStr);
      throw new Error(errStr);
    }
    const data = await res.json();
    const periods = [];
    for (const rotation of data.data?.finalTimeline?.rotations || []) {
      for (const p of rotation.periods || []) {
        const who = p.recipient?.type === 'user' ? p.recipient.name : '';
        if (who && p.startDate && p.endDate) periods.push({ start: p.startDate, end: p.endDate, recipient: who });
      }
    }
    periods.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    const merged = [];
    for (const p of periods) {
      const last = merged.at(-1);
      if (last && last.recipient === p.recipient && Date.parse(p.start) <= Date.parse(last.end)) {
        if (Date.parse(p.end) > Date.parse(last.end)) last.end = p.end;
      } else merged.push({ ...p });
    }
    return merged;
  }

  async getAllOpenAlerts() {
    // The schedules stay with the shared keys, also when the alerts are read with a visitor's own team keys.
    const onCallSchedKey = this.scheduleOnCallKey ?? this.onCallKey;
    const supportSchedKey = this.scheduleSupportKey ?? this.supportKey;
    const [onCallRes, supportRes, onCallDutyRes, supportDutyRes, onCallShiftsRes, supportShiftsRes] = await Promise.allSettled([
      this.fetchQueueAlerts(this.onCallKey, 'On-Call'),
      this.fetchQueueAlerts(this.supportKey, 'Support'),
      this.fetchOnDuty(onCallSchedKey, this.onCallScheduleId),
      this.fetchOnDuty(supportSchedKey, this.supportScheduleId),
      this.fetchShifts(onCallSchedKey, this.onCallScheduleId),
      this.fetchShifts(supportSchedKey, this.supportScheduleId),
    ]);

    const onCallAlerts = onCallRes.status === 'fulfilled' ? onCallRes.value : [];
    const supportAlerts = supportRes.status === 'fulfilled' ? supportRes.value : [];
    const onCallDuty = onCallDutyRes.status === 'fulfilled' ? onCallDutyRes.value : [];
    const supportDuty = supportDutyRes.status === 'fulfilled' ? supportDutyRes.value : [];

    const onCallError = onCallRes.status === 'rejected' ? onCallRes.reason.message : null;
    const supportError = supportRes.status === 'rejected' ? supportRes.reason.message : null;

    // The upcoming shifts per queue; null when the timeline could not be read (unknown, not "no shifts").
    const onCallShifts = onCallShiftsRes.status === 'fulfilled' ? onCallShiftsRes.value : null;
    const supportShifts = supportShiftsRes.status === 'fulfilled' ? supportShiftsRes.value : null;

    return {
      onCallAlerts,
      supportAlerts,
      onCallDuty,
      supportDuty,
      onCallShifts,
      supportShifts,
      onCallError,
      supportError,
    };
  }
}
