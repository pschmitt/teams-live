#!/usr/bin/env node
import { closePendingBrowserAuth } from './browser-auth.mjs';
import { loadConfig } from './config.mjs';
import { AuthManager } from './auth.mjs';
import { GitLabClient } from './gitlab.mjs';
import { JiraClient } from './jira.mjs';
import { YouTrackClient } from './youtrack.mjs';
import { routeIssueTrackers } from './issue-trackers.mjs';
import { ConfluenceClient } from './confluence.mjs';
import { OpsGenieClient, humanizeRecipient } from './opsgenie.mjs';
import { AllQuietClient } from './allquiet.mjs';
import { alertProviderRouter } from './alerts-provider.mjs';
import { OpsGenieNotifier } from './opsgenie-notify.mjs';
import { MeetingNotifier } from './meeting-notify.mjs';
import { GitHubClient } from './github.mjs';
import { getCalendarView, getThreadMembers, resolveProfiles } from './teams.mjs';
import { HRWorksClient } from './hrworks.mjs';
import { ScreenshotClient } from './screenshot.mjs';
import { TrouterClient } from './trouter.mjs';
import { MergeRequestWatcher } from './watcher.mjs';
import { GitLabWebhookServer } from './webhook.mjs';
import { ApproveServer } from './approve.mjs';
import { openGeoIp } from './geoip.mjs';
import { WebhookReconciler, isStrongSecret, MIN_SECRET_LENGTH } from './webhook-reconcile.mjs';
import { ensureOAuthApplication } from './oauth-reconcile.mjs';
import path from 'node:path';
import { SystemdWatchdog } from './systemd.mjs';
import { HealthMonitor } from './health.mjs';
import { getMessageAuthStatus } from 'msteams-mcp/dist/auth/token-extractor.js';
import { createLogger } from './logger.mjs';

const log = createLogger('main');

/**
 * What the dashboard shows besides the merge requests, read by the bot with its own accounts: the active sprint,
 * the open alerts with who is on duty, and the rest of the week's meetings (declined ones left out).
 */
function dashboardSources({ jira: sharedJira, opsgenie: sharedOpsgenie, hrworks, github }) {
  // Each source gets the visitor's own keys (`{jira, opsgenie}`, from their browser, for this request only) when
  // they brought some; without them the shared accounts are used. The keys are never kept.
  const jira = sharedJira;
  const opsgenie = sharedOpsgenie;
  const jiraFor = (keys) => sharedJira.as(keys?.jira, keys?.youtrack);
  // YouTrack tickets (the details panel) are read with the visitor's own YouTrack token when they brought one.
  const youtrackFor = (keys) => sharedJira.youtrack?.as?.(keys?.youtrack) ?? sharedJira.youtrack;
  const opsgenieFor = (keys) => sharedOpsgenie.as({ onCall: keys?.opsgenie_oncall, support: keys?.opsgenie_support });
  return {
    // GitHub pull requests, listed with the merge requests (read with the bot's token).
    github: github.isConfigured() ? () => github.listPullRequests() : null,
    githubPr: github.isConfigured() ? (project, number) => github.getPullRequest(project, number) : null,
    sprint: jira.isConfigured() ? (keys) => jiraFor(keys).getActiveSprintTasks() : null,
    helpdesk: jira.isConfigured() && jira.helpdeskJql ? (keys) => jiraFor(keys).cachedHelpdeskTickets() : null,
    // A ticket for the preview drawer, with what the sprint list leaves out (description, reporter, labels, dates).
    issue: jira.isConfigured()
      ? async (key, keys) => {
          if (jira.trackerFor?.(key) === jira.youtrack) return youtrackFor(keys).getIssueDetails(key);
          const fields = 'summary,status,assignee,reporter,priority,issuetype,description,labels,created,updated';
          const res = await jiraFor(keys).request(`rest/api/2/issue/${encodeURIComponent(key)}?fields=${fields}`, { resource: true });
          const f = res.fields || {};
          return {
            key: res.key,
            summary: f.summary || '(No summary)',
            status: f.status?.name || 'Unknown',
            statusCategory: f.status?.statusCategory?.key || '',
            assignee: f.assignee?.displayName || 'Unassigned',
            reporter: f.reporter?.displayName || '',
            priority: f.priority?.name || '',
            issueType: f.issuetype?.name || '',
            description: typeof f.description === 'string' ? f.description : '',
            labels: Array.isArray(f.labels) ? f.labels : [],
            created: f.created || '',
            updated: f.updated || '',
            url: jira.issueUrl(res.key),
          };
        }
      : null,
    // The tickets a merge request names in its branch or title (the same rules as the cards).
    // The merge requests a ticket links explicitly in Jira (remote links to GitLab merge requests).
    issueLinks: jira.isConfigured()
      ? async (key, keys) => {
          // YouTrack tickets keep no remote links to merge requests.
          if (jira.trackerFor?.(key) === jira.youtrack) return [];
          const links = (await jiraFor(keys).request(`rest/api/2/issue/${encodeURIComponent(key)}/remotelink`, { resource: true })) || [];
          return (Array.isArray(links) ? links : [])
            .map((l) => ({ url: String(l.object?.url || ''), title: String(l.object?.title || '') }))
            .filter((l) => /\/-\/merge_requests\/\d+/.test(l.url));
        }
      : null,
    // The tickets a merge request's description names, for the detail panel.
    issueRefs: jira.isConfigured() ? (text) => jira.findIssueKeys(text) : null,
    issueKeys: jira.isConfigured() ? (mr) => jira.findAssociatedIssues({ title: mr.title, source_branch: mr.source, author: mr.author }).map((i) => i.key) : null,
    alert: opsgenie.isConfigured() ? (id, keys) => opsgenieFor(keys).getAlert(id) : null,
    // Acknowledge or close an alert from the dashboard, noting who asked.
    alertAction: opsgenie.isConfigured() ? (id, action, opts, keys) => opsgenieFor(keys).alertAction(id, action, opts) : null,
    // Settings' "Test" button: does the service accept this visitor's key? Answers `{ok, text}`; nothing is kept.
    testKey:
      jira.isConfigured() || opsgenie.isConfigured()
        ? async (service, keys) => {
            try {
              if (service === 'youtrack') {
                if (!jira.youtrack?.isConfigured?.()) return { ok: false, text: 'YouTrack is not set up on this server.' };
                const me = await youtrackFor(keys).request('api/users/me?fields=login,fullName');
                return { ok: true, text: `YouTrack accepts the token${me?.fullName || me?.login ? `: signed in as ${me.fullName || me.login}` : ''}.` };
              }
              if (service === 'jira') {
                if (!jira.isConfigured()) return { ok: false, text: 'Jira is not set up on this server.' };
                const me = await jiraFor(keys).request('rest/api/2/myself');
                return { ok: true, text: `Jira accepts the token${me?.displayName ? `: signed in as ${me.displayName}` : ''}.` };
              }
              const key = keys?.[service];
              const r = await sharedOpsgenie.checkKey(key);
              return r.ok ? { ok: true, text: `${sharedOpsgenie.label} accepts the key.` } : { ok: false, text: r.status === 401 || r.status === 403 ? `${sharedOpsgenie.label} refused the key (HTTP ${r.status}).` : `${sharedOpsgenie.label} answered HTTP ${r.status}.` };
            } catch (err) {
              const status = err.status;
              const name = service === 'jira' ? 'Jira' : service === 'youtrack' ? 'YouTrack' : 'OpsGenie';
              return { ok: false, text: status === 401 || status === 403 ? `${name} refused the key (HTTP ${status}).` : `Could not reach ${name} to test the key.` };
            }
          }
        : null,
    // Moves a sprint ticket to a board column with the Jira transition that leads there: the target status's
    // category (to do, in progress) or, for review, a target status named like it. Returns the new status name.
    // A YouTrack ticket gets the State of the matching column of its board.
    move: jira.isConfigured()
      ? async (key, column, keys) => {
          if (jira.trackerFor?.(key) === jira.youtrack) return youtrackFor(keys).moveToColumn(key, column);
          const j = jiraFor(keys);
          const path = `rest/api/2/issue/${encodeURIComponent(key)}/transitions`;
          const { transitions = [] } = (await j.request(path, { resource: true })) || {};
          const isReview = (t) => /review/i.test(t.to?.name || t.name || '');
          const pick = transitions.find((t) =>
            column === 'inReview' ? isReview(t) : column === 'inProgress' ? t.to?.statusCategory?.key === 'indeterminate' && !isReview(t) : t.to?.statusCategory?.key === 'new',
          );
          if (!pick) throw Object.assign(new Error('Jira offers no transition to that column for this ticket.'), { userFacing: true });
          await j.request(path, { method: 'POST', body: { transition: { id: pick.id } }, resource: true });
          return pick.to?.name || pick.name;
        }
      : null,
    // Ranks a sprint ticket directly above `before` or below `after` (Jira Software's board order).
    rank: jira.isConfigured()
      ? async (key, { before, after }, keys) => {
          if ([key, before, after].some((k) => k && jira.trackerFor?.(k) === jira.youtrack)) {
            throw Object.assign(new Error('YouTrack tickets keep the order of their YouTrack board.'), { userFacing: true });
          }
          const body = { issues: [key], ...(before ? { rankBeforeIssue: before } : { rankAfterIssue: after }) };
          const res = await jiraFor(keys).request('rest/agile/1.0/issue/rank', { method: 'PUT', body, resource: true });
          const bad = (res?.entries || []).find((e) => e.status >= 400);
          if (bad) throw new Error((bad.errors || []).join(' ') || `HTTP ${bad.status}`);
        }
      : null,
    alerts: opsgenie.isConfigured()
      ? async (keys) => {
          const r = await opsgenieFor(keys).getAllOpenAlerts();
          // A failed queue must not read as "No open alerts": with nothing from the other queue, say what failed
          // (rate limited, refused, down), also when the other queue has no team of its own to fail.
          const failure = r.onCallError || r.supportError;
          if (failure && !r.onCallAlerts.length && !r.supportAlerts.length) throw new Error(failure);
          // A refused personal key is said so, also when the other team's key works.
          const refused = (keys?.opsgenie_oncall || keys?.opsgenie_support) && [r.onCallError, r.supportError].find((e) => /HTTP (401|403)\b/.test(e || ''));
          if (refused) throw new Error(refused);
          return {
            alerts: [...r.onCallAlerts, ...r.supportAlerts],
            // Each person with the address OpsGenie knows: the dashboard finds their Teams photo by it.
            duty: [
              { queue: 'On-call', people: (r.onCallDuty || []).map((p) => ({ name: humanizeRecipient(p), email: String(p).includes('@') ? String(p) : '' })) },
              { queue: 'Support', people: (r.supportDuty || []).map((p) => ({ name: humanizeRecipient(p), email: String(p).includes('@') ? String(p) : '' })) },
            ],
            // The next four weeks of each schedule (null: the timeline could not be read).
            shifts: [['On-call', r.onCallShifts], ['Support', r.supportShifts]].map(([queue, list]) => ({
              queue,
              shifts: Array.isArray(list) ? list.map((s) => ({ name: humanizeRecipient(s.recipient), email: String(s.recipient).includes('@') ? String(s.recipient) : '', start: s.start, end: s.end })) : null,
            })),
          };
        }
      : null,
    // The latest closed (OpsGenie) or resolved and archived (All Quiet) alerts, read when the visitor asks for them.
    closedAlerts: opsgenie.isConfigured() ? (keys) => opsgenieFor(keys).fetchClosedAlerts({ limit: 25 }) : null,
    // The HR WORKS team and its absences around today (the Leave and Team leave cards).
    leave: hrworks && (hrworks.token || hrworks.tokenFile)
      ? async () => {
          // The last team calendar, also an old one (it is saved across restarts), refreshed in the background.
          const saved = hrworks.cachedTeamAbsences();
          let data = saved?.data;
          if (!saved?.fresh) {
            const read = hrworks.getTeamAbsences();
            if (data) read.catch(() => {});
            else data = await read;
          }
          if (!data) throw new Error('the HR WORKS team calendar is unavailable');
          const day = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(d);
          // The Team leave card pages from eight weeks back to twelve weeks ahead of this week.
          const from = day(new Date(Date.now() - 63 * 24 * 60 * 60 * 1000));
          const until = day(new Date(Date.now() + 84 * 24 * 60 * 60 * 1000));
          // Who is in the team comes from the team calendar, their absences from everything HR WORKS answered.
          return hrworks.teamLeave(data, from, until);
        }
      : null,
    meetings: async () => {
      // From a week back (the Calendar card's Earlier toggle) to a week ahead; the card tells them apart by their end.
      const now = Date.now();
      const start = new Date(now - 7 * 24 * 60 * 60 * 1000);
      const end = new Date(now + 7 * 24 * 60 * 60 * 1000);
      const res = await getCalendarView({ startDate: start.toISOString(), endDate: end.toISOString(), limit: 150 });
      if (!res.ok) throw new Error(res.error?.message || 'calendar view failed');
      return (res.value?.meetings || [])
        .filter((m) => m.myResponse !== 'Declined')
        .map((m) => ({ subject: m.subject, startTime: m.startTime, endTime: m.endTime, joinUrl: m.joinUrl || '', organizer: m.organizer?.name || '' }))
        .sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
    },
  };
}

// CLI args
const args = process.argv.slice(2);
let configPath = null;
const configIdx = args.indexOf('--config');
if (configIdx !== -1 && args[configIdx + 1]) {
  configPath = args[configIdx + 1];
}

const VERBOSE = args.includes('--verbose');
const ALL = VERBOSE || args.includes('--all');
const JSON_MODE = args.includes('--json');
const COLOR = !JSON_MODE && process.stdout.isTTY && !process.env.NO_COLOR;

const paint = (code, text) => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);
const dim = (text) => paint('2', text);
const NICK_COLORS = [31, 32, 33, 34, 35, 36, 91, 92, 93, 94, 95, 96];

function nick(name) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return paint(NICK_COLORS[hash % NICK_COLORS.length], name);
}

function clock(time) {
  const d = time ? new Date(time) : new Date();
  return d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
}

const names = new Map();

function channelLabel(event, selfMri) {
  if (event.threadTopic) return `#${event.threadTopic}`;
  const dm = /^19:([0-9a-f-]{36})_([0-9a-f-]{36})@unq\.gbl\.spaces$/.exec(event.conversationId ?? '');
  if (dm) {
    const selfOid = selfMri?.split(':').pop();
    const otherMri = `8:orgid:${dm[1] === selfOid ? dm[2] : dm[1]}`;
    return `@${names.get(otherMri) ?? otherMri.slice(8, 16)}`;
  }
  return `#${(event.conversationId ?? '?').replace(/^19:/, '').slice(0, 16)}`;
}

function formatHuman(event, selfMri) {
  if (event.fromMri && event.from) names.set(event.fromMri, event.from);
  const prefix = `${dim(`[${clock(event.time)}]`)} ${channelLabel(event, selfMri)}`;
  const who = event.from || names.get(event.fromMri) || event.fromMri || '?';

  if (event.messageType === 'Control/Typing') return `${prefix} ${dim(`* ${who} is typing`)}`;
  if (event.messageType && !event.content) return `${prefix} ${dim(`* ${event.kind} ${event.messageType ?? ''}`.trim())}`;

  const tag = event.kind === 'MessageUpdate' ? dim(event.content ? ' (edited)' : ' (deleted)') : '';
  const body = (event.content ?? '').replace(/\n+/g, '\n    ');
  return `${prefix} <${nick(who)}>${tag} ${body}`;
}

let stopping = false;

async function main() {
  log('Starting teams-live...');
  const config = loadConfig(configPath);

  log(`Watched conversations: ${config.conversations.map((c) => `${c.name || ''} (${c.id})`).join(', ')}`);
  if (config.browser_daemon.url) {
    log(`Browser-daemon configured: ${config.browser_daemon.url} (profile: ${config.browser_daemon.profile})`);
  }
  log(`GitLab host: ${config.gitlab.host} (token present: ${!!config.gitlab.token})`);

  const authManager = new AuthManager(config);

  let watcher = null;
  let health = null;

  const handleAuthError = (service, errorMsg) => {
    if (health) health.setServiceStatus(service.toLowerCase(), false, errorMsg);
    if (watcher) watcher.notifyAdminAuthExpired(service, errorMsg);
  };

  const handleServiceSuccess = (service) => {
    if (health) health.setServiceStatus(service.toLowerCase(), true);
    if (watcher) watcher.notifyAdminAuthRecovered(service);
  };

  const gitlab = new GitLabClient({
    ...config.gitlab,
    onAuthError: (err) => handleAuthError('GitLab', err),
    onSuccess: () => handleServiceSuccess('GitLab'),
  });
  const jiraClient = new JiraClient({
    ...config.jira,
    helpdeskJql: config.jira.helpdesk_jql,
    helpdeskCacheFile: config.gitlab?.state_dir ? path.join(config.gitlab.state_dir, 'helpdesk-cache.json') : null,
    onAuthError: (err) => handleAuthError('Jira', err),
    onSuccess: () => handleServiceSuccess('Jira'),
  });
  const youtrack = new YouTrackClient({
    ...config.youtrack,
    onAuthError: (err) => handleAuthError('YouTrack', err),
    onSuccess: () => handleServiceSuccess('YouTrack'),
  });
  // Tickets go to YouTrack once it has their project, otherwise to Jira (see issue-trackers.mjs).
  const jira = routeIssueTrackers(jiraClient, youtrack);
  if (youtrack.isConfigured()) {
    const refresh = () => youtrack.refreshProjects({ force: true }).catch((err) => log.warn(`Could not read the YouTrack projects: ${err.message}`));
    void refresh();
    setInterval(refresh, 60 * 60 * 1000).unref();
  }
  const confluence = new ConfluenceClient({
    ...config.confluence,
    onAuthError: (err) => handleAuthError('Confluence', err),
    onSuccess: () => handleServiceSuccess('Confluence'),
  });
  const opsgenieClient = new OpsGenieClient({
    ...config.opsgenie,
    onAuthError: (err) => handleAuthError('OpsGenie', err),
    onSuccess: () => handleServiceSuccess('OpsGenie'),
  });
  const allquietClient = new AllQuietClient({
    ...config.allquiet,
    onAuthError: (err) => handleAuthError('OpsGenie', err),
    onSuccess: () => handleServiceSuccess('OpsGenie'),
  });
  // Alerts come from OpsGenie until the cutover day and from All Quiet after it (config `alerts`); the name `opsgenie`
  // below stands for whichever is active.
  const opsgenie = alertProviderRouter({ opsgenie: opsgenieClient, allquiet: allquietClient, ...config.alerts });

  const github = new GitHubClient(config.github);

  // The helpdesk list stays warm, so a visitor does not wait for Jira.
  if (config.gitlab?.approve?.dashboard?.enable && jira.isConfigured() && jira.helpdeskJql) {
    const warm = () => jira.cachedHelpdeskTickets().catch((err) => log.warn(`Could not read the helpdesk tickets: ${err.message}`));
    void warm();
    setInterval(warm, 5 * 60 * 1000).unref();
  }

  let trouter = null;
  let webhookServer = null;
  let webhookReconciler = null;
  let approveServer = null;
  let opsgenieNotifier = null;
  let meetingNotifier = null;

  const hrworks = new HRWorksClient({
    ...config.home_assistant,
    cache_file: config.gitlab?.state_dir ? path.join(config.gitlab.state_dir, 'hrworks-cache.json') : null,
    onAuthError: (err) => handleAuthError('HomeAssistant', err),
    onSuccess: () => handleServiceSuccess('HomeAssistant'),
  });

  const screenshot = new ScreenshotClient(config.browser_daemon);

  health = new HealthMonitor({
    gitlab,
    jira,
    youtrack,
    confluence,
    opsgenie,
    hrworks,
    screenshot,
    authManager,
    getTrouter: () => trouter,
  });
  health.start(15_000);

  watcher = new MergeRequestWatcher({ config, gitlab, github, jira, confluence, opsgenie, hrworks, screenshot, authManager, health });
  const systemd = new SystemdWatchdog();

  const cleanup = async (signal = 'SIGTERM') => {
    if (stopping) return;
    stopping = true;
    log(`Shutting down teams-live (signal: ${signal})...`);
    systemd.notify(['--stopping', '--status=Shutting down...']);
    systemd.stop();
    watcher.stop();
    authManager.stop();
    await closePendingBrowserAuth();
    if (health) health.stop();
    try {
      await watcher.sendShutdownAnnouncement(signal);
    } catch (err) {
      log(`Failed to send shutdown announcement: ${err.message}`);
    }
    webhookReconciler?.stop();
    opsgenieNotifier?.stop();
    meetingNotifier?.stop();
    if (webhookServer) {
      await webhookServer.stop().catch((e) => log(`Error stopping webhook server: ${e.message}`));
    }
    if (approveServer) {
      await approveServer.stop().catch((e) => log(`Error stopping approval server: ${e.message}`));
    }
    if (trouter) trouter.close();
    process.exit(0);
  };

  process.on('SIGINT', () => cleanup('SIGINT'));
  process.on('SIGTERM', () => cleanup('SIGTERM'));

  // Start GitLab webhook server and reconcile the group webhook if enabled
  if (config.gitlab?.webhook?.enable) {
    const whCfg = config.gitlab.webhook;
    const manage = Boolean(whCfg.auto_setup && whCfg.url && gitlab.token && whCfg.secret);
    if (whCfg.auto_setup && whCfg.url && whCfg.secret && !isStrongSecret(whCfg.secret)) {
      log.warn(`The GitLab webhook secret is shorter than ${MIN_SECRET_LENGTH} characters: hooks are registered but never replaced or cleaned up.`);
    }
    if (whCfg.auto_setup && whCfg.url && !whCfg.secret) {
      log.warn('No GitLab webhook secret configured: the hook is registered without one and never replaced or cleaned up.');
    }
    if (manage) {
      webhookReconciler = new WebhookReconciler({
        gitlab,
        url: whCfg.url,
        secret: whCfg.secret,
        stateFile: path.join(config.gitlab.state_dir, 'webhook-reconcile.json'),
        events: { merge_requests: true, pipeline: true },
        adoptHooks: whCfg.adopt_hooks,
        acceptSharedSecret: whCfg.accept_shared_secret,
        log,
      });
      // The receiver must know the generation tokens before any hook exists.
      try {
        webhookReconciler.loadState();
      } catch (err) {
        log.warn(`Webhook state unusable (${err.message}): hook management is off`);
        webhookReconciler = null;
      }
    }
    webhookServer = new GitLabWebhookServer({
      port: whCfg.port,
      host: whCfg.host,
      path: whCfg.path,
      secret: whCfg.secret,
      acceptedTokens: webhookReconciler && webhookReconciler.managed ? () => webhookReconciler.acceptedTokens() : null,
      onDelivery: webhookReconciler ? (genId) => webhookReconciler.noteDelivery(genId) : null,
      onEvent: (eventType, payload) => {
        watcher.handleWebhookEvent(eventType, payload);
      },
    });
    watcher.setWebhookServer(webhookServer);

    try {
      await webhookServer.start();
    } catch (err) {
      log(`Failed to start GitLab webhook server: ${err.message}`);
    }

    const publishStatus = (result) => {
      watcher.setWebhookSetupStatus({
        ok: result.ok,
        action: result.action,
        hookId: result.hook?.id ?? null,
        url: whCfg.url,
        group: gitlab.group,
        pendingCleanup: result.pendingCleanup ?? 0,
        error: result.error,
        timestamp: Date.now(),
      });
    };

    if (whCfg.auto_setup && whCfg.url && gitlab.token) {
      if (!webhookReconciler) {
        // No secret: register only, never replace or delete anything.
        webhookReconciler = new WebhookReconciler({
          gitlab,
          url: whCfg.url,
          secret: whCfg.secret,
          stateFile: path.join(config.gitlab.state_dir, 'webhook-reconcile.json'),
          events: { merge_requests: true, pipeline: true },
          adoptHooks: whCfg.adopt_hooks,
          intervalMs: 0,
          log,
        });
      }
      log(`Reconciling the GitLab group webhook for ${whCfg.url}...`);
      const result = await webhookReconciler.start();
      log(`GitLab group webhook status: ${result.action}${result.ok ? '' : ` (${result.error})`}`);
      publishStatus(result);
      webhookReconciler.onStatus = publishStatus;
    } else if (whCfg.enable) {
      watcher.setWebhookSetupStatus({
        ok: true,
        action: 'manual',
        hookId: null,
        url: whCfg.url || null,
        group: gitlab.group,
        timestamp: Date.now(),
      });
    }
  }

  // Approve button: capability-link confirmation page (fails closed when misconfigured)
  const apCfg = config.gitlab?.approve;
  if (apCfg?.enable) {
    if (config.teams?.rich_messages !== true) {
      log.warn('GitLab approval flow is enabled but teams.rich_messages is off: no Approve button will be shown.');
    }
    let geoip = null;
    if (apCfg.geoip_database) {
      try {
        geoip = openGeoIp(apCfg.geoip_database);
      } catch (err) {
        log.warn(`GeoIP database not used (${apCfg.geoip_database}): ${err.message}`);
      }
    }
    try {
      const configuredOauth = apCfg.oauth?.client_id && apCfg.oauth?.client_secret
        ? { clientId: apCfg.oauth.client_id, clientSecret: apCfg.oauth.client_secret }
        : null;
      if (!configuredOauth && (apCfg.oauth?.client_id || apCfg.oauth?.client_secret)) {
        throw new Error('Configure both GitLab OAuth client ID and secret, or neither');
      }
      let oauth = configuredOauth;
      if (apCfg.oauth?.auto_setup) {
        try {
          oauth = await ensureOAuthApplication({ gitlab, baseUrl: apCfg.base_url, stateFile: apCfg.oauth.state_file || path.join(config.gitlab.state_dir, 'gitlab-oauth.json') });
          log('GitLab OAuth application is ready');
        } catch (err) {
          if (!configuredOauth) throw new Error(`GitLab OAuth automatic setup failed: ${err.message}`);
          log.warn(`GitLab OAuth automatic setup failed${configuredOauth ? '; using configured credentials' : ''}: ${err.message}`);
        }
      }
      approveServer = new ApproveServer({
        gitlab,
        baseUrl: apCfg.base_url,
        host: apCfg.host,
        port: apCfg.port,
        linkTtlSeconds: apCfg.link_ttl_seconds,
        mergeEnabled: apCfg.merge_enabled === true,
        rebaseEnabled: apCfg.rebase_enabled !== false,
        avatarOf: (name) => watcher.webAvatarOf(name),
        avatarWarm: (names) => watcher.webAvatarWarm(names),
        personInfo: (name) => watcher.personInfo(name),
        personAbsence: (info) => watcher.personAbsence(info),
        // A cached photo of a person ({name, email}) or null, without the initials fallback.
        avatarPeek: (person) => (watcher.suppressAvatars ? null : watcher.avatarService?.peek?.(person)) || null,
        recordApprover: (project, iid, user) => watcher.recordWebApprover(project, iid, user),
        stateFile: path.join(config.gitlab.state_dir, 'approve-links.json'),
        dashSessionFile: path.join(config.gitlab.state_dir, 'dashboard-sessions.json'),
        pushFile: path.join(config.gitlab.state_dir, 'dashboard-push.json'),
        refreshCards: (project, iid) => watcher.refreshMrCards(project, iid),
        locateCard: (project, iid) => watcher.mrCardMessage(project, iid),
        geoip,
        oauth: oauth ? { ...oauth, allowedUsers: apCfg.oauth.allowed_users } : null,
        dashboard: apCfg.dashboard?.enable
          ? {
              enable: true,
              group: config.gitlab.group,
              path: apCfg.dashboard.path,
              timeZone: apCfg.dashboard.time_zone,
              push: apCfg.dashboard.push,
              alertsHiddenLabels: apCfg.dashboard.alerts_hidden_labels,
              // Where a visitor creates a personal key (Settings). Jira's page is on the configured server.
              keyLinks: {
                jira: jira.baseUrl ? `${jira.baseUrl}/secure/ViewProfile.jspa?selectedTab=com.atlassian.pats.pats-plugin:jira-user-personal-access-tokens` : '',
                // Only with a configured YouTrack: the settings show its row only when this link is set.
                youtrack: youtrack.isConfigured() ? `${youtrack.baseUrl}/users/me?tab=account-security` : '',
                // The alerting backend changes on the cutover day without a restart: read it when asked.
                get alerting() {
                  return opsgenie.active().provider;
                },
                get opsgenie_oncall() {
                  return opsgenie.active().provider === 'allquiet'
                    ? config.allquiet.key_url || `${opsgenie.active().webBaseUrl}/app/account/security`
                    : config.opsgenie.on_call_key_url || 'https://support.atlassian.com/opsgenie/docs/api-key-management/';
                },
                get opsgenie_support() {
                  return opsgenie.active().provider === 'allquiet' ? '' : config.opsgenie.support_key_url || 'https://support.atlassian.com/opsgenie/docs/api-key-management/';
                },
              },
              sources: dashboardSources({ jira, opsgenie, hrworks, github }),
            }
          : null,
      });
      await approveServer.start();
      watcher.setApproveFlow(approveServer);
    } catch (err) {
      log.warn(`GitLab approval flow not started: ${err.message}`);
      approveServer = null;
    }
  }

  // Initial auth check / self-heal
  let currentAuth = await authManager.ensureValidAuth();
  if (stopping) return;
  watcher.setSelfMri(currentAuth.userMri);
  authManager.startProactiveRefresh(config.teams.token_refresh_interval_minutes);

  // Historical scan
  try {
    await watcher.watchHistory();
  } catch (err) {
    log(`Initial history scan failed: ${err.message}`);
  }

  if (stopping) return;

  // Start polling GitLab
  // Who the bot's GitLab accounts are, so MR cards can show who an approval was made for.
  watcher.refreshBotNames().catch(() => {});
  watcher.startPolling();

  // OpsGenie notices: new alerts and on-call handovers as cards in a chat (both off by default).
  const notifyCfg = config.opsgenie.notify || {};
  if (opsgenie.isConfigured() && (notifyCfg.alerts?.enable || notifyCfg.oncall?.enable)) {
    // The Acknowledge and Close buttons open the alert on the dashboard, which acts as the signed-in visitor.
    const dashBase = approveServer?.dashboard && apCfg?.base_url ? new URL(approveServer.dashPath, apCfg.base_url).href : '';
    const alertLink = (alert, action) =>
      dashBase && /^[A-Za-z0-9-]{1,80}$/.test(String(alert.id || '')) ? `${dashBase}#alerts?alert=${encodeURIComponent(alert.id)}&act=${action}` : '';
    // All Quiet: the on-call team's escalation policy (its rotations), else the app.
    const scheduleUrl = () =>
      opsgenie.provider === 'allquiet'
        ? config.allquiet.on_call_team_id
          ? `${opsgenie.webBaseUrl}/app/teams/${encodeURIComponent(config.allquiet.on_call_team_id)}/escalations`
          : `${opsgenie.webBaseUrl}/app`
        : `${opsgenie.webBaseUrl}/schedule/whoIsOnCall`;
    opsgenieNotifier = new OpsGenieNotifier({
      opsgenie,
      stateFile: config.gitlab?.state_dir ? path.join(config.gitlab.state_dir, 'opsgenie-notify.json') : null,
      alerts: notifyCfg.alerts,
      oncall: notifyCfg.oncall,
      send: (conv, payload) => watcher.opsGenieNotice(conv, payload, { alertLink, scheduleUrl: scheduleUrl() }),
      edit: (conv, messageId, payload) => watcher.opsGenieNotice(conv, payload, { messageId, alertLink, scheduleUrl: scheduleUrl() }),
      log: (msg) => log(msg),
    });
    opsgenieNotifier.start();
  }

  // Meeting reminders: a card before each meeting of the calendar, kept up to date as it goes on (off by default).
  if (config.meetings?.reminders?.enable) {
    meetingNotifier = new MeetingNotifier({
      config: config.meetings.reminders,
      stateFile: config.gitlab?.state_dir ? path.join(config.gitlab.state_dir, 'meeting-notify.json') : null,
      fetchMeetings: async ({ start, end }) => {
        const res = await getCalendarView({ startDate: start.toISOString(), endDate: end.toISOString(), limit: 50 });
        if (!res.ok) throw new Error(res.error?.message || 'calendar view failed');
        return res.value?.meetings || [];
      },
      // Who is invited: the members of the meeting chat, presenters first, without the bot account and the organizer.
      fetchAttendees: async (meeting, max) => {
        if (!meeting.threadId) return null;
        const res = await getThreadMembers(meeting.threadId);
        if (!res.ok) throw new Error(res.error?.message || 'thread members failed');
        const self = String(watcher.selfMri || '').toLowerCase();
        const rank = (m) => (/organizer/i.test(m.meetingRole) ? 0 : /presenter/i.test(m.meetingRole) ? 1 : 2);
        const members = res.value.filter((m) => m.mri.startsWith('8:orgid:') && m.mri.toLowerCase() !== self).sort((a, b) => rank(a) - rank(b));
        const head = members.slice(0, max + 1);
        const prof = await resolveProfiles(head.map((m) => m.mri));
        const profiles = prof.ok ? prof.value?.profiles : null;
        const organizer = String(meeting.organizer?.email || '').toLowerCase();
        const people = head
          .map((m) => profiles?.get?.(m.mri))
          .filter((p) => p?.displayName && !(organizer && String(p.email || '').toLowerCase() === organizer))
          .slice(0, max)
          .map((p) => ({ name: p.displayName, email: p.email || '' }));
        // The organizer is a member of the chat too, unless that is the bot account itself.
        return { total: Math.max(people.length, members.length - (meeting.isOrganizer ? 0 : 1)), people };
      },
      send: (conv, payload) => watcher.meetingNotice(conv, payload),
      edit: (conv, messageId, payload) => watcher.meetingNotice(conv, payload, { messageId }),
      log: (msg) => log(msg),
    });
    meetingNotifier.start();
  }

  // Startup announcement (self-chat only)
  watcher.sendStartupAnnouncement().catch((err) => {
    log(`Startup announcement failed: ${err.message}`);
  });

  trouter = new TrouterClient({
    verbose: VERBOSE,
    all: ALL,
    getAuth: () => authManager.getCachedAuth() ?? currentAuth,
    registrationIntervalMs: config.teams.registration_interval_minutes * 60 * 1000,
    maxSessionMs: config.teams.max_session_minutes * 60 * 1000,
    onEvent: (event) => {
      if (JSON_MODE) {
        console.log(JSON.stringify(event));
      } else {
        console.log(formatHuman(event, currentAuth.userMri));
      }
      watcher.handleIncomingEvent(event);
    },
  });

  // Start systemd watchdog
  systemd.start(() => {
    const h = health.getHealth();
    return {
      ok: h.status !== 'unhealthy',
      status:
        h.status === 'healthy'
          ? `Connected 🟢 (token: ${h.teams.minutes_remaining}m)`
          : `Degraded (${h.errors.join(', ')})`,
    };
  });

  // Fallback for pushes that Teams silently stops delivering: poll the watched
  // conversations; a message found there but never pushed forces a reconnect.
  watcher.startHistoryPoll(config.teams.history_poll_interval_seconds * 1000, {
    onMissedPush: (count) => {
      if (trouter?.isConnected()) trouter.reconnect(`history poll found ${count} message(s) that were never pushed`);
    },
  });

  // Main reconnect loop
  let connectCount = 0;
  while (!stopping) {
    try {
      currentAuth = await authManager.ensureValidAuth();
      if (stopping) break;
      watcher.setSelfMri(currentAuth.userMri);
      systemd.ready('Connecting to Trouter...');
      if (connectCount++ > 0) {
        // Catch messages sent while the previous session was down.
        watcher.pollHistory({ reason: 'reconnect' }).catch((err) => log(`Catch-up history scan failed: ${err.message}`));
      }
      await trouter.connect(currentAuth);
    } catch (err) {
      log(`Connection error: ${err.message}`);
      // If error might be auth-related, force browser-daemon reauth on next round
      if (err.message.includes('401') || err.message.includes('Unauthorized') || err.message.includes('auth')) {
        try {
          currentAuth = await authManager.ensureValidAuth({ forceDaemon: true });
        } catch (e) {
          log(`Failed to re-authenticate: ${e.message}`);
        }
      }
    }

    if (!stopping) {
      const waitSec = config.teams.reconnect_interval_seconds || 5;
      log(`Reconnecting in ${waitSec} seconds...`);
      await new Promise((r) => setTimeout(r, waitSec * 1000));
    }
  }
}

main().catch((err) => {
  if (stopping) return;
  log.error('Fatal error in teams-live:', err);
  process.exit(1);
});
