import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';

import { ApproveServer } from '../src/approve.mjs';
import { liveScript } from '../src/approve-page.mjs';
import { BATCH_APPROVAL_SCRIPT } from '../src/batch-approval-page.mjs';
import { closedAlertsList, DEFAULT_LAYOUT, peopleSection, dailySection, dashboardBody, alertDetail, diffsSection, issueDetail, DASHBOARD_CSS, mergeAbsences, teamLeaveSection, dashboardPeople, leaveSection, linkify, oncallSection, mergeButton, personDetail, personRef, mrDetail, sprintSection, NOTIFY_DEFAULTS, NOTIFY_KINDS, normalizeNotifySettings, wantsEvent, alertsSection, dashboardScript, defaultFilter, jiraWikiToHtml, issueStatusTone, markdownToHtml, isBotMr, meetingsSection, mrFilters, mrsSection, normalizeMr, notifyEvents, serviceWorkerScript, settingsSection, statsSection, webLink } from '../src/dashboard.mjs';

// The signed-in dashboard: GitLab sign-in without a card link, only for members of the configured group,
// merge requests read with the visitor's token, the bot's sources shown next to them, inline approvals sent once.

const ORIGIN = 'https://approve.example.com';
const GL = 'git.example.com';
const SHA = 'b'.repeat(40);
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };

const node = (over = {}) => ({
  iid: '7',
  title: 'Example change',
  webUrl: `https://${GL}/group/app/-/merge_requests/7`,
  draft: false,
  updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
  sourceBranch: 'feature',
  targetBranch: 'main',
  diffHeadSha: SHA,
  detailedMergeStatus: 'NOT_APPROVED',
  approved: false,
  approvalsRequired: 2,
  approvalsLeft: 1,
  project: { fullPath: 'group/app' },
  author: { username: 'bob', name: 'Bob Example', bot: false },
  reviewers: { nodes: [{ username: 'alice' }] },
  approvedBy: { nodes: [{ username: 'carol', name: 'Carol Example' }] },
  headPipeline: { status: 'SUCCESS' },
  userPermissions: { canApprove: true },
  ...over,
});

async function withDashboard({ member = true, nodes = [node()], sources = {}, enable = true, path = '', dashSessionFile = null, pushFile = null, now = Date.now, mergeEnabled = false, personInfo = null, personAbsence = null } = {}, fn) {
  const gitlab = { host: GL, mrLink: (p, i) => `https://${GL}/${p}/-/merge_requests/${i}`, async getMr() { return {}; } };
  const server = new ApproveServer({
    gitlab,
    baseUrl: `${ORIGIN}/approve`,
    port: 0,
    oauth: { clientId: 'cid', clientSecret: 'sec', allowedUsers: [] },
    dashboard: { enable, group: 'group', sources, timeZone: 'UTC', path },
    dashSessionFile,
    pushFile,
    now,
    mergeEnabled,
    personInfo,
    personAbsence,
    mergePollMs: 0,
    mergePollAttempts: 2,
    sleep: async () => {},
  });
  await server.start();
  const base = `http://127.0.0.1:${server.port}`;
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (!u.startsWith(`https://${GL}/`)) return original(url, options);
    seen.push({ url: u, options });
    if (u.endsWith('/oauth/token')) {
      const grant = new URLSearchParams(options.body);
      if (grant.get('grant_type') === 'refresh_token') return grant.get('refresh_token') === 'ref' ? Response.json({ access_token: 'tok2', refresh_token: 'ref2', expires_in: 7200 }) : new Response('{}', { status: 400 });
      return Response.json({ access_token: 'tok', refresh_token: 'ref', expires_in: 7200 });
    }
    if (u.endsWith('/api/v4/user')) return Response.json({ id: 9, username: 'alice', name: 'Alice Example' });
    if (u.includes('/groups/group/members/all/9')) return member ? Response.json({ state: 'active', access_level: 30 }) : new Response('{}', { status: 404 });
    if (u.endsWith('/api/graphql')) return Response.json({ data: { group: { mergeRequests: { pageInfo: { hasNextPage: false }, nodes } } } });
    if (u.endsWith('/merge_requests/7')) return Response.json({ state: 'opened', draft: false, sha: SHA, author: { username: 'bob' } });
    if (u.endsWith('/merge_requests/7/approvals')) return Response.json({ approved_by: [], user_can_approve: true });
    if (u.endsWith('/merge_requests/7/approve') && options.method === 'POST') return Response.json({});
    return new Response('{}', { status: 404 });
  };
  try {
    await fn({ base, server, seen });
  } finally {
    globalThis.fetch = original;
    await server.stop();
  }
}

async function signIn(base, dash = '/approve/dashboard') {
  const start = await fetch(`${base}${dash}/signin`, { redirect: 'manual' });
  const location = new URL(start.headers.get('location'));
  const back = await fetch(`${base}/approve/oauth/callback?code=thecode&state=${location.searchParams.get('state')}`);
  const cookie = /tl_dash=[^;]+/.exec(back.headers.get('set-cookie') || '')?.[0] || '';
  return { start, location, back, cookie };
}

test('the dashboard is off unless enabled', async () => {
  await withDashboard({ enable: false }, async ({ base }) => {
    assert.equal((await fetch(`${base}/approve/dashboard`)).status, 404);
    assert.equal((await fetch(`${base}/approve/dashboard/signin`, { redirect: 'manual' })).status, 404);
  });
});

test('signed out, the dashboard offers the GitLab sign-in and its data endpoint answers 401', async () => {
  await withDashboard({}, async ({ base }) => {
    const gate = await fetch(`${base}/approve/dashboard`);
    assert.equal(gate.status, 200);
    assert.match(await gate.text(), /Sign in with GitLab/);
    assert.equal((await fetch(`${base}/approve/dashboard/data`)).status, 401);
  });
});

test('sign-in uses PKCE without a card link and opens a session for a group member', async () => {
  await withDashboard({}, async ({ base, seen }) => {
    const { start, location, back, cookie } = await signIn(base);
    assert.equal(start.status, 302);
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(location.searchParams.get('redirect_uri'), `${ORIGIN}/approve/oauth/callback`);
    assert.equal(back.status, 200);
    assert.ok(cookie, 'a dashboard session cookie');
    assert.match(back.headers.get('set-cookie'), /tl_dash=[^;]+; Path=\/approve\/dashboard; Max-Age=\d+; HttpOnly; SameSite=Lax; Secure/);
    const member = seen.find((c) => c.url.includes('/members/all/9'));
    assert.equal(member.options.headers.Authorization, 'Bearer tok', 'membership is asked with the visitor’s own token');
  });
});

test('a GitLab user outside the group gets no session', async () => {
  await withDashboard({ member: false }, async ({ base }) => {
    const { back, cookie } = await signIn(base);
    assert.equal(back.status, 403);
    assert.equal(cookie, '');
    assert.match(await back.text(), /not a member/);
  });
});

test('the page shows the merge requests read as the visitor, escaped, with the bot sources next to them', async () => {
  const sources = {
    sprint: async () => ({ total: 1, todo: [{ key: 'ABC-1', summary: 'Rotate <keys>', assignee: 'Alice Example', status: 'Open', url: 'https://jira.example.com/browse/ABC-1' }], inProgress: [], inReview: [] }),
    alerts: async () => { throw new Error('boom'); },
    meetings: async () => [{ subject: 'Standup', startTime: new Date(Date.now() + 3_600_000).toISOString(), endTime: new Date(Date.now() + 5_400_000).toISOString(), joinUrl: 'javascript:alert(1)', organizer: '' }],
  };
  await withDashboard({ nodes: [node({ title: 'Fix <script>alert(1)</script>' })], sources }, async ({ base, seen }) => {
    const { cookie } = await signIn(base);
    const res = await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Fix &lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!html.includes('<script>alert(1)'));
    assert.match(html, /data-approve data-project="group\/app" data-iid="7"/);
    assert.match(html, /data-f="human review"/);
    assert.match(html, /data-mrf="review"/, 'what waits for the visitor is shown first');
    assert.match(html, /<h2 id="h-mrs">[\s\S]*?<\/h2><div class="chips hchips"[^>]*><button type="button" data-mrf-to="review">/, 'the filters sit in the card header');
    assert.match(html, /<h2 id="h-sprint">[\s\S]*?<\/h2><button type="button" class="toggle chip-h" data-sprintmine-toggle/, 'Only mine sits in the sprint header, outside the edit tools');
    assert.ok(html.includes('Rotate &lt;keys&gt;'));
    assert.match(html, /<li class="tk mine"/, 'the visitor’s own ticket is marked');
    assert.match(html, /Could not read OpsGenie right now/, 'a failing source is named, not its error');
    assert.ok(!html.includes('boom'));
    assert.ok(!html.includes('javascript:'), 'only http(s) links');
    const graphql = seen.find((c) => c.url.endsWith('/api/graphql'));
    assert.equal(graphql.options.headers.Authorization, 'Bearer tok');
    const csp = res.headers.get('content-security-policy');
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
    assert.ok(csp.includes(`'sha256-${crypto.createHash('sha256').update(script).digest('base64')}'`), 'the inline script is allowed by its hash');
    const data = await (await fetch(`${base}/approve/dashboard/data`, { headers: { Cookie: cookie } })).json();
    assert.ok(data.sections.mrs.includes('Fix &lt;script&gt;'));
    assert.ok(data.csrf);
  });
});

test('an inline approval is one POST as the visitor, checked like the approval page', async () => {
  await withDashboard({}, async ({ base, seen }) => {
    const { cookie } = await signIn(base);
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    const csrf = /id="dash-csrf" value="([^"]+)"/.exec(html)[1];
    const post = (body, headers = { Origin: ORIGIN }) =>
      fetch(`${base}/approve/dashboard/approve`, { method: 'POST', headers: { ...FORM, Accept: 'application/json', Cookie: cookie, ...headers }, body: new URLSearchParams(body).toString() });
    const writes = () => seen.filter((c) => c.url.endsWith('/approve') && c.options.method === 'POST').length;

    assert.equal((await post({ csrf, project: 'group/app', iid: '7', sha: SHA }, { Origin: 'https://evil.example.com' })).status, 403);
    assert.equal((await post({ csrf: 'x', project: 'group/app', iid: '7', sha: SHA })).status, 403);
    assert.equal((await post({ csrf, project: 'other/app', iid: '7', sha: SHA })).status, 403, 'only the dashboard’s group');
    assert.equal(writes(), 0);

    const ok = await post({ csrf, project: 'group/app', iid: '7', sha: SHA });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).status, 'approved');
    assert.equal(writes(), 1);
    const write = seen.find((c) => c.url.endsWith('/approve') && c.options.method === 'POST');
    assert.equal(write.options.headers.Authorization, 'Bearer tok');
    assert.deepEqual(JSON.parse(write.options.body), { sha: SHA });

    const changed = await post({ csrf, project: 'group/app', iid: '7', sha: 'c'.repeat(40) });
    assert.equal((await changed.json()).status, 'failed', 'a head that moved is refused');
    assert.equal(writes(), 1);
  });
});

test('sign-out ends the dashboard session', async () => {
  await withDashboard({}, async ({ base }) => {
    const { cookie } = await signIn(base);
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)" data-csrf/.exec(html)[1];
    const out = await fetch(`${base}/approve/dashboard/signout`, { method: 'POST', redirect: 'manual', headers: { ...FORM, Origin: ORIGIN, Cookie: cookie }, body: new URLSearchParams({ csrf }).toString() });
    assert.equal(out.status, 303);
    assert.equal((await fetch(`${base}/approve/dashboard/data`, { headers: { Cookie: cookie } })).status, 401);
  });
});

test('filters: review requests, own and bot merge requests', () => {
  const mr = normalizeMr(node());
  assert.deepEqual(mrFilters(mr, 'Alice'), ['human', 'review']);
  assert.deepEqual(mrFilters(mr, 'bob'), ['human', 'mine']);
  const approved = normalizeMr(node({ approvedBy: { nodes: [{ username: 'alice', name: 'Alice' }] } }));
  assert.deepEqual(mrFilters(approved, 'alice'), ['human'], 'approved already: no longer waiting');
  const draft = normalizeMr(node({ draft: true }));
  assert.ok(!mrFilters(draft, 'alice').includes('review'));
  assert.ok(isBotMr(normalizeMr(node({ author: { username: 'renovate-bot', name: 'Renovate', bot: true } }))));
  assert.equal(defaultFilter([mr], 'alice'), 'review');
  assert.equal(defaultFilter([mr], 'zoe'), 'human');
});

test('the merge request tiles open the list with their filter', () => {
  const ctx = { username: 'alice', name: 'Alice', host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const tiles = statsSection({ mrs: { items: [normalizeMr(node())] }, sprint: { data: {} }, alerts: { data: { alerts: [] } } }, ctx);
  assert.deepEqual(Object.keys(tiles), ['st-review', 'st-mine', 'st-sprint', 'st-alerts'], 'one card per tile');
  assert.match(tiles['st-review'], /data-view-to="mrs" data-mrf-set="review" aria-label="Review requested: 1, merge request waits for you"><span class="v">1<\/span>/);
  assert.match(tiles['st-mine'], /data-view-to="mrs" data-mrf-set="mine"/);
  assert.match(tiles['st-sprint'], /data-view-to="sprint" aria-label/, 'other tiles only switch the view');
  assert.match(dashboardScript('/dashboard'), /getAttribute\('data-mrf-set'\)/);
});

test('the summary tiles are cards: hideable and movable, on top by default, kept together when a saved layout lacks them', () => {
  assert.deepEqual(DEFAULT_LAYOUT.rows[0].cols.map((c) => c.cards[0]), ['st-review', 'st-mine', 'st-sprint', 'st-alerts']);
  const body = dashboardBody({ data: { mrs: { items: [] }, sprint: { data: {} }, alerts: { data: { alerts: [] } }, meetings: { data: [] } }, ctx: { username: 'alice', name: 'Alice', host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' }, csrf: 'x', filter: 'human', updated: 'now' });
  assert.match(body, /<section class="box box-st-review box-st" data-sec="st-review"[^>]*><header><h2 id="h-st-review"><svg[\s\S]*?Review requested<\/h2>[\s\S]*?data-hide[\s\S]*?data-grip/);
  assert.doesNotMatch(body, /class="stats"/);
  assert.match(dashboardScript('/dashboard'), /if\(k\.indexOf\('st-'\)===0\)\{[^}]*--w','3'/, 'missing tiles share one row');
});

test('detail panels: the external link is a row of the panel, merge requests show status and repository', () => {
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const mr = mrDetail({ mr: { iid: 7, state: 'merged', title: 'T', web_url: `https://${GL}/group/app/-/merge_requests/7`, references: { full: 'group/app!7' } } }, ctx);
  assert.match(mr.html, /<dt>Status<\/dt><dd><span class="dstate"><span class="pill pill-merged">Merged<\/span><\/span>/, 'no merge status once merged');
  assert.doesNotMatch(mr.html, /<dt>(Reviewers|Changes|Labels|Updated|Merge status)<\/dt>/, 'a compact panel');
  assert.match(mr.html, /<dt>Repo<\/dt><dd><a class="dref" href="https:\/\/git\.example\.com\/group\/app"[^>]*>group\/app<\/a>/);
  assert.match(mr.html, /<dt>GitLab<\/dt><dd><a class="dlink" href="https:\/\/git\.example\.com\/group\/app\/-\/merge_requests\/7"[^>]*><img class="dlogo" src="[^"]+"[^>]*>Open in GitLab<svg/, 'with the service logo');
  assert.match(issueDetail({ key: 'ABC-1', summary: 's', status: 'Open', url: 'https://jira.example.com/browse/ABC-1' }, ctx).html, /<dt>Jira<\/dt><dd><a class="dlink" href="https:\/\/jira\.example\.com\/browse\/ABC-1"/);
  assert.match(alertDetail({ message: 'm', url: 'https://app.opsgenie.com/alert/detail/x' }, ctx).html, /<dt>OpsGenie<\/dt><dd><a class="dlink"/);
  assert.doesNotMatch(issueDetail({ key: 'ABC-1', summary: 's', status: 'Open', url: 'javascript:alert(1)' }, ctx).html, /dlink/, 'no unsafe link');
  assert.doesNotMatch(dashboardScript('/dashboard'), /data-drawer-link/, 'the header has no link any more');
});


test('settings: with All Quiet there is one row for a personal access token, under All Quiet and its token page', () => {
  const aq = settingsSection({ alerting: 'allquiet', opsgenie_oncall: 'https://allquiet.example.com/app/account/security', opsgenie_support: '' });
  assert.equal(aq.match(/data-byo="/g).length, 2, 'Jira and All Quiet only');
  assert.match(aq, /data-byo="opsgenie_oncall"[\s\S]*?<b>All Quiet<\/b>/);
  assert.doesNotMatch(aq, /data-byo="opsgenie_support"/);
  assert.match(aq, /href="https:\/\/allquiet\.example\.com\/app\/account\/security"[^>]*>Create a token/);
  assert.match(aq, /Personal access token/);
  // Every row has the same three lines (name, state, link): the scope hint is a tooltip, not a line.
  assert.match(aq, /placeholder="Personal access token" title="Needs read access to incidents and on-call/);
  assert.doesNotMatch(aq, /<small>Needs read access/);
  assert.match(aq, /data-byo="opsgenie_oncall"[^>]*><img class="byo-logo" src="data:image\/png;base64,/, 'a logo, not OpsGenie\'s');
  assert.notEqual(aq.match(/data-byo="opsgenie_oncall"[^>]*><img class="byo-logo" src="([^"]+)"/)?.[1], settingsSection({ alerting: 'opsgenie' }).match(/data-byo="opsgenie_oncall"[^>]*><img class="byo-logo" src="([^"]+)"/)?.[1]);
  assert.match(aq, /reads Jira, YouTrack and All Quiet with a shared account/);
  const og = settingsSection({ alerting: 'opsgenie' });
  assert.match(og, /data-byo="opsgenie_support"/);
  assert.match(og, /<b>OpsGenie, on-call team<\/b>/);
  assert.match(og, /reads Jira, YouTrack and OpsGenie with a shared account/);
});

test('an acknowledged alert says ACK\'d by whom, where the button was; an open one keeps its ACK button', () => {
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const html = alertsSection({ data: { alerts: [
    { id: 'a1', message: 'Open one', priority: 'P1', queue: 'On-Call' },
    { id: 'a2', message: 'Taken', priority: 'P1', queue: 'On-Call', acknowledged: true, acknowledgedBy: 'Alice <Example>' },
    { id: 'a3', message: 'Taken, nobody known', priority: 'P3', queue: 'On-Call', acknowledged: true },
  ] } }, ctx);
  assert.match(html, /<span class="aack" title="ACK&#39;d by Alice &lt;Example&gt;">[\s\S]*?<span class="aack-l">ACK&#39;d<\/span><span class="aack-n"><button type="button" class="pref" data-person="Alice &lt;Example&gt;" title="About Alice &lt;Example&gt;"><(?:img|span)[^>]*class="av[^>]*>[\s\S]*?<\/button><\/span><\/span><\/span>/, 'the photo as a person button inside the pill, no name');
  assert.doesNotMatch(html, /ACK&#39;d by <\/span>/, 'no "by name" in the list pill');
  assert.match(html, /<span class="aack" title="ACK&#39;d">/);
  assert.equal(html.match(/data-aact="acknowledge"/g).length, 1, 'only the open alert has an ACK button');
  const named = alertsSection({ data: { alerts: [{ id: 'a2', message: 'Taken', priority: 'P1', queue: 'On-Call', acknowledged: true, acknowledgedBy: 'Alice Example' }] } }, ctx);
  assert.doesNotMatch(named, /· acknowledged/, 'the line under the title no longer repeats a named ack');
  const detail = alertDetail({ id: 'a2', message: 'Taken', priority: 'P1', status: 'open', acknowledged: true, acknowledgedBy: 'Alice <Example>' }, ctx).html;
  assert.match(detail, /<span class="pill pill-warn">Open<\/span><span class="pill pill-ok pill-ack">[\s\S]*?<span>Acknowledged by <button type="button" class="pref" data-person="Alice &lt;Example&gt;"[\s\S]*?Alice &lt;Example&gt;<\/button><\/span><\/span>/);
  assert.match(alertDetail({ id: 'a3', message: 'm', status: 'open', acknowledged: true }, ctx).html, /<span>Acknowledged<\/span>/);
  const closed = alertDetail({ id: 'a4', message: 'm', status: 'closed', acknowledged: true, acknowledgedBy: 'Alice Example' }, ctx).html;
  assert.match(closed, /<span class="pill pill-ok">Closed<\/span>/);
  assert.doesNotMatch(closed, /Acknowledged/);
  assert.match(detail, /data-aact="acknowledge"|data-aact="close"/, 'the action buttons stay on the Status row');
});

test('alerts show their labels as wrapping chips under the title, escaped and capped', () => {
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const html = alertsSection({ data: { alerts: [
    { id: 'a1', message: 'Critical Sensor', priority: 'P1', queue: 'On-Call', labels: ['edge', '<b>x</b>', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8'] },
    { id: 'a2', message: 'No labels', priority: 'P3', queue: 'On-Call' },
  ] } }, ctx);
  assert.match(html, /<div class="albl"><span class="lbl">edge<\/span><span class="lbl">&lt;b&gt;x&lt;\/b&gt;<\/span>/);
  assert.match(html, /<span class="lbl" title="l7, l8">\+2<\/span>/);
  assert.equal(html.match(/class="albl"/g).length, 1);
});
test('alerts: every row renders, the extra ones behind a Show N more button', () => {
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const alerts = Array.from({ length: 15 }, (_, i) => ({ id: `a${i}`, message: `Alert ${i}`, priority: 'P3', queue: 'Q' }));
  const html = alertsSection({ data: { alerts } }, ctx);
  assert.equal(html.match(/<li class="al/g).length, 15, 'no row is dropped');
  assert.equal(html.match(/<li class="al[^"]* al-more"/g).length, 3, 'rows past the twelfth are marked');
  assert.match(html, /data-amore aria-expanded="false">Show 3 more</);
  assert.doesNotMatch(html, /more in the alerting tool/);
  const few = alertsSection({ data: { alerts: alerts.slice(0, 5) } }, ctx);
  assert.match(few, /data-amore aria-expanded="false" hidden>/);
});

test('alerts: label filter is built from the labels in the data, escaped, with No label only when needed', () => {
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const labeled = alertsSection({ data: { alerts: [
    { id: 'a1', message: 'One', priority: 'P1', labels: ['team-b', '<i>x</i>'] },
    { id: 'a2', message: 'Two', priority: 'P2', labels: ['team-a'] },
    { id: 'a3', message: 'Three', priority: 'P3', labels: ['team-a'] },
  ] } }, ctx);
  assert.match(labeled, /data-albf="&lt;i&gt;x&lt;\/i&gt;"/);
  assert.match(labeled, /data-albf="team-a" aria-pressed="true"[^>]*>team-a<span class="n">2<\/span>/);
  assert.match(labeled, /data-albf="team-b" aria-pressed="true"/);
  assert.doesNotMatch(labeled, /data-albf=""/, 'no No-label chip without unlabelled alerts');
  assert.doesNotMatch(labeled, /<i>x/);
  assert.match(labeled, /data-lbls="\[&quot;team-b&quot;,&quot;&lt;i&gt;x&lt;\/i&gt;&quot;\]"/);
  const mixed = alertsSection({ data: { alerts: [{ id: 'a1', message: 'One', priority: 'P1', labels: ['team-a'] }, { id: 'a2', message: 'Two', priority: 'P1' }] } }, ctx);
  assert.match(mixed, /data-albf="" aria-pressed="true"[^>]*>No label<span class="n">1<\/span>/);
  const none = alertsSection({ data: { alerts: [{ id: 'a1', message: 'One', priority: 'P1' }] } }, ctx);
  assert.doesNotMatch(none, /data-albf/, 'no filter chips without any label');
});

test('alerts: labels from the config start switched off; an alert with any off label is hidden and counted', () => {
  const alerts = [
    { id: 'a1', message: 'Both', priority: 'P1', labels: ['team-a', 'team-b'] },
    { id: 'a2', message: 'Only b', priority: 'P2', labels: ['team-b'] },
    { id: 'a3', message: 'Only a', priority: 'P3', labels: ['team-a'] },
    { id: 'a4', message: 'Plain', priority: 'P4' },
  ];
  const html = alertsSection({ data: { alerts } }, { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC', alertsHiddenLabels: ['team-b', 'unused'] });
  assert.match(html, /data-albf="team-a" aria-pressed="true"/);
  assert.match(html, /data-albf="team-b" aria-pressed="false"/);
  assert.match(html, /data-def="\[&quot;team-b&quot;,&quot;unused&quot;\]"/);
  const row = (id) => html.match(new RegExp(`<li class="al[^"]*"[^>]*data-alert="${id}"`))[0];
  assert.match(row('a1'), /lf-hide/);
  assert.match(row('a2'), /lf-hide/);
  assert.doesNotMatch(row('a3'), /lf-hide/);
  assert.doesNotMatch(row('a4'), /lf-hide/);
  assert.match(html, /data-albh role="status"><span data-albh-n>2 hidden<\/span> <button type="button" class="linkbtn" data-albf-all>Show all/);
  const plain = alertsSection({ data: { alerts } }, { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' });
  assert.doesNotMatch(plain, /lf-hide"/);
  assert.match(plain, /data-albh role="status" hidden>/);
});

test('alerts: the ACK button is animated (hover, press, in flight, done) and only with motion allowed', () => {
  const html = alertsSection({ data: { alerts: [{ id: 'a1', message: 'One', priority: 'P1' }] } }, { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' });
  assert.match(html, /class="btn btn-secondary btn-sm btn-ack" data-aact="acknowledge"/);
  const css = DASHBOARD_CSS;
  assert.match(css, /@media \(prefers-reduced-motion:no-preference\)\{\.btn-ack\{/);
  for (const c of ['.btn-ack:hover', '.btn-ack:active', '.btn-ack.is-busy', '.btn-ack.is-done svg path', '@keyframes aack-draw', '@keyframes aack-in']) assert.ok(css.includes(c), c);
  const script = dashboardScript('/dashboard');
  assert.match(script, /classList\.add\('is-busy'\)/);
  assert.match(script, /classList\.add\('is-done'\)/);
});

test('alerts: the page script applies the label filter, keeps it in localStorage and re-applies it after a refresh', () => {
  const script = dashboardScript('/dashboard');
  assert.match(script, /localStorage\.getItem\('tl-alf'\)/);
  assert.match(script, /if\(k==='alerts'\)alapply\(\)/);
  assert.match(script, /\[data-albf\]/);
});

test('sections: links stay on their hosts, failures read plainly', () => {
  assert.equal(webLink('javascript:alert(1)'), '');
  assert.equal(webLink('https://teams.example.com/x'), 'https://teams.example.com/x');
  const ctx = { username: 'alice', name: 'Alice', host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const offHost = mrsSection({ items: [normalizeMr(node({ webUrl: 'https://evil.example.com/x' }))] }, ctx);
  assert.ok(!offHost.includes('evil.example.com'), 'merge request links only on the GitLab host');
  assert.match(alertsSection({ data: { alerts: [], duty: [{ queue: 'On-call', who: 'Alice Example' }] } }, ctx), /No open alerts/);
  assert.match(oncallSection({ data: { alerts: [], duty: [{ queue: 'On-call', who: 'Alice Example' }] } }, ctx), /Alice Example/);
  // Nobody on duty (the weekend): the next person of that queue, muted, with when they take over.
  const weekend = { ...ctx, now: Date.parse('2026-12-13T10:00:00Z') };
  const off = oncallSection({ data: { duty: [{ queue: 'Support', people: [] }], shifts: [{ queue: 'Support', shifts: [
    { name: 'Dave Example', start: '2026-12-21T08:00:00Z', end: '2026-12-21T17:00:00Z' },
    { name: 'Bob Example', start: '2026-12-15T08:00:00Z', end: '2026-12-15T17:00:00Z' },
  ] }] } }, weekend);
  assert.match(off, /<li class="duty-next">[\s\S]*?Bob Example[\s\S]*?Support · off-duty, next from Tue 15 Dec 08:00/);
  assert.ok(!off.includes('Dave Example'));
  assert.match(oncallSection({ data: { duty: [{ queue: 'Support', people: [] }], shifts: [{ queue: 'Support', shifts: [] }] } }, weekend), />Off-duty</);
  assert.match(meetingsSection({ data: [] }, ctx), /No more meetings/);
});

test('the dashboard can live on its own path; its old address leads there', async () => {
  await withDashboard({ path: '/dashboard' }, async ({ base }) => {
    const moved = await fetch(`${base}/approve/dashboard`, { redirect: 'manual' });
    assert.equal(moved.status, 308);
    assert.equal(moved.headers.get('location'), '/dashboard');
    const { back, cookie } = await signIn(base, '/dashboard');
    assert.match(await back.text(), /url=\/dashboard"/);
    assert.match(back.headers.get('set-cookie'), /tl_dash=[^;]+; Path=\/dashboard;/);
    const html = await (await fetch(`${base}/dashboard`, { headers: { Cookie: cookie } })).text();
    assert.match(html, /action="https:\/\/approve\.example\.com\/dashboard\/signout"/);
    assert.ok(html.includes('"/dashboard"'), 'the script talks to the dashboard path');
    assert.equal((await fetch(`${base}/dashboard/data`, { headers: { Cookie: cookie } })).status, 200);
    assert.equal((await fetch(`${base}/dashboard/nope`)).status, 404);
  });
  assert.throws(() => new ApproveServer({ gitlab: { host: GL }, baseUrl: `${ORIGIN}/approve`, oauth: { clientId: 'c', clientSecret: 's' }, dashboard: { enable: true, group: 'g', path: 'dashboard' } }), /dashboard\.path/);
});

test('dashboard sessions survive a restart, saved encrypted, and renew the GitLab token before it expires', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-dash-'));
  const file = path.join(dir, 'dashboard-sessions.json');
  let clock = Date.now();
  const now = () => clock;
  try {
    let cookie;
    await withDashboard({ dashSessionFile: file, now }, async ({ base }) => {
      ({ cookie } = await signIn(base));
    });
    const saved = fs.readFileSync(file, 'utf8');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!saved.includes('tok') && !saved.includes('ref') && !saved.includes('alice'), 'tokens and names are encrypted');
    clock += 3 * 3600 * 1000; // past the access token's two hours
    await withDashboard({ dashSessionFile: file, now }, async ({ base, seen }) => {
      const page = await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } });
      assert.equal(page.status, 200);
      assert.match(await page.text(), /data-approve/, 'signed in after the restart, no new sign-in');
      const grant = seen.filter((c) => c.url.endsWith('/oauth/token')).map((c) => new URLSearchParams(c.options.body).get('grant_type'));
      assert.deepEqual(grant, ['refresh_token']);
      const graphql = seen.find((c) => c.url.endsWith('/api/graphql'));
      assert.equal(graphql.options.headers.Authorization, 'Bearer tok2', 'the renewed token is used');
      assert.ok(seen.some((c) => c.url.includes('/members/all/9') && c.options.headers.Authorization === 'Bearer tok2'), 'membership is checked again');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a session whose token cannot be renewed ends', async () => {
  let clock = Date.now();
  await withDashboard({ now: () => clock, member: true }, async ({ base, server }) => {
    const { cookie } = await signIn(base);
    for (const s of server.dashSessions.values()) s.refreshToken = 'revoked';
    clock += 3 * 3600 * 1000;
    const page = await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } });
    assert.match(await page.text(), /Sign in with GitLab/);
    assert.equal(server.dashSessions.size, 0);
  });
});

test('details: only tickets and alerts the dashboard shows, read by the bot, escaped', async () => {
  const reads = [];
  const sources = {
    sprint: async () => ({ total: 1, todo: [{ key: 'ABC-1', summary: 'S', assignee: 'Alice Example', status: 'Open' }], inProgress: [], inReview: [] }),
    alerts: async () => ({ alerts: [{ id: 'abc-123', message: 'Disk full', priority: 'P2', createdAt: new Date().toISOString() }], duty: [] }),
    issueKeys: (mr) => (mr.title.includes('ABC-2') ? ['ABC-2'] : []),
    issue: async (key) => { reads.push(key); return { key, summary: '<b>x</b>', status: 'Open', assignee: 'Alice Example', description: 'line <script>', url: 'https://jira.example.com/browse/' + key }; },
    alert: async (id) => { reads.push(id); if (id !== 'abc-123') throw new Error('secret detail'); return { id, message: 'Disk full', priority: 'P2', details: { host: '<h>' }, url: 'https://opsgenie.example.com/a' }; },
  };
  await withDashboard({ nodes: [node({ title: 'ABC-2: fix it' })], sources }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const get = (q) => fetch(`${base}/approve/dashboard/${q}`, { headers: { Cookie: cookie } });
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    assert.match(html, /class="tchip" data-issue="ABC-2"/, 'the linked ticket is a chip on the merge request');
    const sprint = await (await get('issue?key=ABC-1')).json();
    assert.ok(sprint.html.includes('line &lt;script&gt;') && sprint.title.includes('&lt;b&gt;') === false);
    assert.equal((await get('issue?key=ABC-2')).status, 200, 'a ticket named by a listed merge request');
    assert.equal((await get('issue?key=ABC-9')).status, 404, 'not on the dashboard');
    assert.equal((await get('issue?key=../x')).status, 404);
    const alert = await (await get('alert?id=abc-123')).json();
    assert.ok(alert.html.includes('&lt;h&gt;'));
    assert.equal((await get('alert?id=other')).status, 404);
    assert.deepEqual(reads, ['ABC-1', 'ABC-2', 'abc-123'], 'nothing else is read');
  });
});

test('moving a ticket: one transition for a ticket on the board, after Origin and CSRF checks', async () => {
  const moves = [];
  const sources = {
    sprint: async () => ({ total: 1, todo: [{ key: 'ABC-1', summary: 'S', assignee: 'A', status: 'Open' }], inProgress: [], inReview: [] }),
    move: async (key, to) => { moves.push([key, to]); return 'In Review'; },
  };
  await withDashboard({ sources }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    assert.match(html, /data-col="inReview"/);
    assert.match(html, /data-issue="ABC-1" role="button"/);
    const csrf = /id="dash-csrf" value="([^"]+)"/.exec(html)[1];
    const post = (body, origin = ORIGIN) => fetch(`${base}/approve/dashboard/move`, { method: 'POST', headers: { ...FORM, Accept: 'application/json', Cookie: cookie, Origin: origin }, body: new URLSearchParams(body).toString() });
    assert.equal((await post({ csrf, key: 'ABC-1', to: 'inReview' }, 'https://evil.example.com')).status, 403);
    assert.equal((await post({ csrf: 'x', key: 'ABC-1', to: 'inReview' })).status, 403);
    assert.equal((await post({ csrf, key: 'ABC-7', to: 'inReview' })).status, 404, 'not on the board');
    assert.equal((await post({ csrf, key: 'ABC-1', to: 'done' })).status, 400);
    assert.equal(moves.length, 0);
    const ok = await (await post({ csrf, key: 'ABC-1', to: 'inReview' })).json();
    assert.deepEqual(ok, { status: 'moved', text: 'ABC-1 moved to In Review.' });
    assert.deepEqual(moves, [['ABC-1', 'inReview']]);
  });
});

test('ordering a ticket: a rank next to a ticket on the board, also within its column, and with a move', async () => {
  const moves = [];
  const ranks = [];
  const sources = {
    sprint: async () => ({ total: 3, todo: [{ key: 'ABC-1', summary: 'S', assignee: 'A', status: 'Open' }], inProgress: [], inReview: [{ key: 'ABC-2', summary: 'S', assignee: 'A', status: 'In Review' }, { key: 'ABC-3', summary: 'S', assignee: 'A', status: 'In Review' }] }),
    move: async (key, to) => { moves.push([key, to]); return 'In Review'; },
    rank: async (key, at) => { ranks.push([key, at]); },
  };
  await withDashboard({ sources }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    const csrf = /id="dash-csrf" value="([^"]+)"/.exec(html)[1];
    const post = (body) => fetch(`${base}/approve/dashboard/move`, { method: 'POST', headers: { ...FORM, Accept: 'application/json', Cookie: cookie, Origin: ORIGIN }, body: new URLSearchParams(body).toString() });
    assert.equal((await post({ csrf, key: 'ABC-3', to: 'inReview', before: 'ABC-9' })).status, 404, 'the neighbour must be on the board');
    assert.equal((await post({ csrf, key: 'ABC-3', to: 'inReview', before: 'x' })).status, 400);
    assert.deepEqual(await (await post({ csrf, key: 'ABC-3', to: 'inReview', before: 'ABC-2' })).json(), { status: 'moved', text: 'ABC-3 ranked above ABC-2.' });
    assert.deepEqual(moves, [], 'no transition within a column');
    assert.deepEqual(await (await post({ csrf, key: 'ABC-1', to: 'inReview', after: 'ABC-3' })).json(), { status: 'moved', text: 'ABC-1 moved to In Review.' });
    assert.deepEqual(moves, [['ABC-1', 'inReview']]);
    assert.deepEqual(ranks, [['ABC-3', { before: 'ABC-2' }], ['ABC-1', { after: 'ABC-3' }]]);
  });
});

test('sprint board: an "Only mine" toggle in the card header, per-column counts of the visitor’s tickets', () => {
  const html = sprintSection({ data: { todo: [{ key: 'ABC-1', summary: 's', assignee: 'Alice' }, { key: 'ABC-2', summary: 's', assignee: 'Bob' }], inProgress: [], inReview: [] } }, { name: 'Alice', avatars: {} });
  assert.doesNotMatch(html, /data-sprintmine-toggle/, 'not in the refreshed body');
  assert.match(html, /data-col="todo"><h4>To do<span data-col-count><span class="n-all">2<\/span><span class="n-mine">1<\/span>/);
  assert.match(html, /<li class="tk mine" data-key="ABC-1"/);
  const script = dashboardScript('/dashboard');
  assert.match(script, /tl-sprintmine/);
  assert.match(script, /if\(k==='sprint'\)\{smn\(\);tselUpdate\(\)\}/, 'the header count and the selection follow a refresh');
});

test('merge request panel: the pipeline and its stages on one row, the diff of each file below', () => {
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const mr = { iid: 7, state: 'opened', title: 'T', web_url: `https://${GL}/group/app/-/merge_requests/7`, head_pipeline: { id: 5, status: 'running', web_url: `https://${GL}/group/app/-/pipelines/5` } };
  const diffs = [
    { old_path: 'a.js', new_path: 'a.js', diff: '@@ -1,2 +1,2 @@\n-old <b>\n+new\n same\n' },
    { old_path: 'big.bin', new_path: 'big.bin', diff: '', too_large: true },
    { old_path: 'n.txt', new_path: 'n.txt', new_file: true, diff: '@@ -0,0 +1 @@\n+x\n' },
  ];
  const { html } = mrDetail({ mr, jobs: [{ stage: 'test', name: 'unit', status: 'running' }], diffs }, ctx);
  assert.match(html, /<span class="pipe-row"><span class="pipe">[\s\S]*?<\/span><span class="stages">/, 'stages sit next to the pipeline link');
  assert.match(html, /<h3 class="dsub">Changes <span class="dsum">3 files · <span class="dadd">\+2<\/span> <span class="ddel">−1<\/span>/, 'totals in the heading');
  assert.match(html, /<select class="dsel" data-diff-sel aria-label="File" hidden><option value="0">a\.js  \+1 −1<\/option><option value="1">big\.bin  \+0 −0<\/option><option value="2">n\.txt \(added\)  \+1 −0<\/option><\/select>/, 'one selector for the files');
  assert.match(html, /data-diff-step="1"/);
  assert.match(html, /<div class="dpick" data-diff-pick><button type="button" class="dpick-btn" data-diff-open aria-haspopup="listbox" aria-expanded="false" aria-label="File"><span class="dpick-cur" data-diff-cur><span class="fn"><b>a\.js<\/b><\/span><span class="dstat"><span class="dadd">\+1<\/span> <span class="ddel">−1<\/span><\/span><\/span>/, 'a custom picker shows the current file');
  assert.match(html, /<ul class="dpick-list" role="listbox" data-diff-list hidden><li role="option" tabindex="-1" data-diff-to="0" aria-selected="true">/);
  assert.match(html, /<div class="dpane" data-diff-pane="0"><div class="diff-scroll">|<div class="dpane" data-diff-pane="0"><p class="note/, 'the first file is shown, without a second path line');
  assert.match(html, /data-diff-pane="1" hidden>/, 'the others wait');
  assert.match(html, /<tr class="dl-hunk"><td class="ln"><\/td><td class="ln"><\/td><td class="dc">@@ -1,2 \+1,2 @@<\/td><\/tr><tr class="dl-del"><td class="ln">1<\/td><td class="ln"><\/td><td class="dc"><span class="dm">−<\/span>old &lt;b&gt;<\/td><\/tr><tr class="dl-add"><td class="ln"><\/td><td class="ln">1<\/td><td class="dc"><span class="dm">\+<\/span>new<\/td><\/tr><tr class="dl-ctx"><td class="ln">2<\/td><td class="ln">2<\/td>/, 'old and new line numbers, escaped');
  assert.match(html, /big\.bin[\s\S]*?too large or binary/);
  assert.equal(diffsSection(null), '', 'nothing when GitLab gave no diffs');
  assert.doesNotMatch(diffsSection([{ new_path: 'f', diff: '+a\n' }]), /data-diff-step/, 'no previous and next for one file');
  assert.match(dashboardScript('/dashboard'), /data-diff-sel/);
});

test('detail panels open from a prefetched copy: on hover, focus, touch and when idle, kept 30 s, dropped after a write', () => {
  const script = dashboardScript('/dashboard');
  assert.match(script, /addEventListener\('pointerover'[\s\S]*?prefetch\(el\)/);
  assert.match(script, /addEventListener\('focusin'[\s\S]*?prefetch\(el\)/);
  assert.match(script, /requestIdleCallback/);
  assert.match(script, /if\(c0&&c0\.x\)show\(c0\.x\)/, 'a cached copy shows at once');
  assert.doesNotMatch(script, /DC=\{\}/, 'a write drops only what it changed, not every panel');
  assert.equal((script.match(/busy--;dinv\('\/mr\?ref='\+encodeURIComponent\(ref\)\)/g) || []).length, 2, 'approving and merging drop that merge request');
  assert.match(script, /busy--;dinv\('\/issue\?key='/, 'moving drops that ticket');
  assert.match(script, /sessionStorage\.setItem\('tl-dc'/, 'kept for reloads in the tab');
  assert.match(script, /function forget\(\)\{try\{sessionStorage\.removeItem\('tl-dc'\)/, 'and forgotten at sign-out');
  assert.match(script, /if\(x\.pending\)pendLater\(q,n,0\)/, 'a panel still waiting for a source asks again');
});

test('the page script parses (a syntax error would leave the whole page inert)', () => {
  assert.doesNotThrow(() => new Function(dashboardScript('/dashboard')));
  assert.doesNotThrow(() => new Function(liveScript('/approve/state')));
  assert.doesNotThrow(() => new Function(BATCH_APPROVAL_SCRIPT));
});

test('alert panels: URLs in the source, description and details are links, everything else stays escaped', () => {
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const html = alertDetail({ message: 'm', source: 'http://alertmanager.example.com:9093/#/alerts?receiver=x', description: 'Runbook https://docs.example.com/runbook.md.\n<b>x</b> javascript:alert(1)', details: { runbook: 'see https://docs.example.com/a' } }, ctx).html;
  assert.match(html, /<dt>Source<\/dt><dd><a href="http:\/\/alertmanager\.example\.com:9093\/#\/alerts\?receiver=x" target="_blank" rel="noopener noreferrer">/);
  assert.match(html, /Runbook <a href="https:\/\/docs\.example\.com\/runbook\.md"[^>]*>https:\/\/docs\.example\.com\/runbook\.md<\/a>\./, 'the full stop stays outside');
  assert.match(html, /see <a href="https:\/\/docs\.example\.com\/a"/);
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt; javascript:alert\(1\)/);
  assert.equal(linkify('(https://e.example.com/Foo_(bar))'), '(<a href="https://e.example.com/Foo_(bar)" target="_blank" rel="noopener noreferrer">https://e.example.com/Foo_(bar)</a>)');
});

test('people are buttons that open the person panel; a placeholder name stays text', () => {
  assert.match(personRef('Alice <Example>', {}), /^<button type="button" class="pref" data-person="Alice &lt;Example&gt;" title="About Alice &lt;Example&gt;">/);
  assert.doesNotMatch(personRef('Unassigned', {}), /<button/);
  assert.equal(personRef('', {}), '');
  const ctx = { username: 'alice', name: 'Alice', host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  assert.match(oncallSection({ data: { alerts: [], duty: [{ queue: 'On-call', people: [{ name: 'Carol Example' }] }] } }, ctx), /<span class="duty-p"><button type="button" class="pref" data-person="Carol Example"[^>]*>[\s\S]*?<b>Carol Example<\/b><\/button>/);
  assert.match(mrsSection({ items: [normalizeMr(node())] }, ctx), /· <button type="button" class="pref" data-person="Bob Example"/);
  const script = dashboardScript('/dashboard');
  assert.match(script, /'\/person\?name='\+encodeURIComponent\(pp\)/);
  assert.match(script, /var pr=e\.target\.closest\('\[data-person\]'\);if\(pr\)\{e\.preventDefault\(\);openDetail\(pr\)/, 'a person wins over the row it sits in');
  const people = dashboardPeople({ mrs: { items: [normalizeMr(node())] }, sprint: { data: { todo: [{ assignee: 'Erin Example' }] } }, alerts: { data: { duty: [{ people: [{ name: 'Carol Example' }] }, { who: 'Dave Example' }] } }, meetings: { data: [{ organizer: 'Frank Example' }] } });
  assert.deepEqual([...people].sort(), ['Bob Example', 'Carol Example', 'Dave Example', 'Erin Example', 'Frank Example'].sort());
});

test('the person panel: Teams status, HR WORKS, chat, call and email; nothing invented when unknown', () => {
  const ctx = { avatars: {} };
  const html = personDetail({ found: true, name: 'Carol Example', email: 'carol@example.com', mri: '8:orgid:00000000-0000-0000-0000-000000000001', jobTitle: 'Engineer', department: 'Platform', presence: { availability: 'Busy', activity: 'InAMeeting' }, absence: { state: 'present', upcoming: { category: 'Vacation', startDate: '2026-12-01', endDate: '2026-12-05' } } }, ctx).html;
  assert.match(html, /<b>Carol Example<\/b><span>Engineer<\/span>/);
  assert.match(html, /href="https:\/\/teams\.microsoft\.com\/l\/chat\/0\/0\?users=carol%40example\.com"/);
  assert.match(html, /href="https:\/\/teams\.microsoft\.com\/l\/call\/0\/0\?users=carol%40example\.com"/);
  assert.match(html, /href="mailto:carol@example\.com"/);
  assert.match(html, /<span class="pill pill-bad">Busy<\/span><span class="note">In a meeting<\/span>/);
  assert.match(html, /<span class="pill pill-ok">Present<\/span><span class="note">Next: Vacation \(2026-12-01 – 2026-12-05\)<\/span>/);
  const away = personDetail({ found: true, name: 'C', absence: { state: 'away', current: { category: 'Sick', startDate: '2026-11-25' } } }, ctx).html;
  assert.match(away, /pill-bad">Away<\/span><span class="note">Sick \(2026-11-25\)/);
  assert.doesNotMatch(away, /Chat in Teams|mailto/, 'no links without an address');
  assert.match(personDetail({ found: false, name: 'Zed', reason: 'Several people in the Teams directory have this name.' }, ctx).html, /Several people/);
});

test('the person endpoint answers only for people the visitor\'s dashboard shows', async () => {
  const asked = [];
  const personInfo = async (name) => { asked.push(name); return { found: true, name, email: 'bob@example.com', presence: { availability: 'Available' } }; };
  await withDashboard({ personInfo }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const get = (name) => fetch(`${base}/approve/dashboard/person?name=${encodeURIComponent(name)}`, { headers: { Cookie: cookie } });
    assert.equal((await fetch(`${base}/approve/dashboard/person?name=Bob%20Example`)).status, 401);
    assert.equal((await get('Mallory Example')).status, 404, 'not on the dashboard');
    assert.ok(!asked.includes('Mallory Example'));
    const res = await get('Bob Example');
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.title, 'Bob Example');
    assert.match(d.html, /pill-ok">Available/);
    await get('Bob Example');
    assert.equal(asked.filter((n) => n === 'Bob Example').length, 1, 'looked up once, then cached');
  });
});

test('the Leave card lists HR WORKS absences of the week, its people open the person panel', () => {
  const ctx = { avatars: {}, now: Date.parse('2026-11-25T10:00:00Z'), timeZone: 'Europe/Berlin' };
  const html = leaveSection({ data: [
    { name: 'Erin Example', category: 'Vacation', startDate: '2026-11-24', endDate: '2026-11-28' },
    { name: 'Frank Example', category: 'Sick', startDate: '2026-11-25', endDate: '2026-11-25' },
    { name: 'Gina Example', category: 'Vacation', startDate: '2026-11-30', endDate: '2026-12-02' },
  ] }, ctx);
  assert.match(html, /^<ul class="plist"><li class="now" data-key="leave:Erin Example@2026-11-24"><svg[^>]*>[\s\S]*?<\/svg><span class="duty-who"><span class="duty-p"><button[^>]*data-person="Erin Example"[^>]*>[\s\S]*?<b>Erin Example<\/b><\/button><\/span><small>Vacation · until Sat 28 Nov<\/small>/, 'the On-call look: icon, photo, bold name, muted note');
  const oncall = oncallSection({ data: { duty: [{ queue: 'On-call', people: [{ name: 'Carol Example' }] }] } }, ctx);
  assert.match(oncall, /<ul class="plist duty"><li><svg[^>]*>[\s\S]*?<\/svg><span class="duty-who"><span class="duty-p"><button[^>]*data-person="Carol Example"/, 'both lists share one structure');
  assert.doesNotMatch(meetingsSection({ data: [] }, ctx), /leave/, 'no longer inside the meetings');
  assert.match(html, /<small>Sick · today<\/small>/);
  assert.match(html, /<li data-key="leave:Gina Example@2026-11-30">[\s\S]*?Gina Example[\s\S]*?<small>Vacation · Mon 30 Nov – Wed 2 Dec<\/small>/);
  assert.match(leaveSection({ off: true }, ctx), /HR WORKS is not configured/);
  assert.match(leaveSection({ pending: true }, ctx), /Reading HR WORKS/);
  assert.match(leaveSection({ data: [] }, ctx), /Nobody on leave this week/);
  assert.ok(dashboardPeople({ leave: { data: [{ name: 'Erin Example' }] } }).has('Erin Example'));
  assert.ok(dashboardPeople({ alerts: { data: { alerts: [{ id: 'a1', acknowledged: true, acknowledgedBy: 'Dana Example' }] } } }).has('Dana Example'), 'the acknowledger gets a photo too');
});

test('the On-call card: who is on duty, and the visitor\'s own current or next shift (matched by name)', () => {
  const ctx = { name: 'Philippa Müller', avatars: {}, now: Date.parse('2026-11-25T10:00:00Z'), timeZone: 'Europe/Berlin' };
  const shifts = [
    { queue: 'On-call', shifts: [
      { name: 'Louis Example', start: '2026-11-24T08:00:00Z', end: '2026-12-01T08:00:00Z' },
      { name: 'Philippa Mueller', start: '2026-12-01T08:00:00Z', end: '2026-12-08T08:00:00Z' },
    ] },
    { queue: 'Support', shifts: null },
  ];
  const html = oncallSection({ data: { duty: [{ queue: 'On-call', people: [{ name: 'Louis Example' }] }], shifts } }, ctx);
  assert.match(html, /<div class="myshift" data-tohead title="Your next shift: On-call, Tue 1 Dec 09:00 – Tue 8 Dec 09:00">[\s\S]*<b>Next shift<\/b> · On-call · Tue 1 Dec 09:00/);
  assert.match(html, /data-person="Louis Example"/);
  const now = oncallSection({ data: { duty: [], shifts: [{ queue: 'Support', shifts: [{ name: 'Philippa Müller', start: '2026-11-25T08:00:00Z', end: '2026-11-26T08:00:00Z' }] }] } }, ctx);
  assert.match(now, /<div class="myshift now" data-tohead title="You are on duty now \(Support\)[^"]*">[\s\S]*<b>On duty<\/b> · Support until Thu 26 Nov 09:00/);
  assert.match(oncallSection({ data: { duty: [], shifts: [{ queue: 'On-call', shifts: [] }] } }, ctx), /No shift for you in the next 12 weeks/);
  assert.doesNotMatch(oncallSection({ data: { duty: [{ queue: 'On-call', people: [] }], shifts: [{ queue: 'On-call', shifts: null }] } }, ctx), /myshift/, 'nothing claimed when the timeline is unknown');
});

test('the sprint card has no summary bar any more; alerts and on-call, meetings and leave are separate cards', () => {
  const ctx = { username: 'alice', name: 'Alice', host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  assert.doesNotMatch(sprintSection({ data: { todo: [{ key: 'ABC-1', summary: 's', assignee: 'Alice' }] } }, ctx), /sbar|slegend/);
});

test('meetings: Today and Tomorrow pills filter the list; every meeting of both days is listed', () => {
  const now = Date.parse('2026-11-25T08:00:00Z');
  const at = (day, h) => new Date(Date.parse(`2026-11-${day}T00:00:00Z`) + h * 3_600_000).toISOString();
  const data = [];
  for (let h = 9; h < 15; h++) data.push({ subject: `Today ${h}`, startTime: at(25, h), endTime: at(25, h + 0.5) });
  for (let h = 9; h < 13; h++) data.push({ subject: `Tomorrow ${h}`, startTime: at(26, h), endTime: at(26, h + 0.5) });
  data.push({ subject: 'Later', startTime: at(28, 9), endTime: at(28, 10) });
  const html = meetingsSection({ data }, { avatars: {}, now, timeZone: 'UTC' });
  assert.equal((html.match(/class="mt[^"]*" data-md="today"/g) || []).length, 6);
  assert.equal((html.match(/class="mt[^"]*" data-md="tomorrow"/g) || []).length, 4, 'all of tomorrow, beyond the first eight');
  assert.doesNotMatch(html, /Later/, 'later days only up to eight in all');
  assert.match(html, /<li class="day" data-md="today">Today<\/li>/);
  assert.match(html, /<li class="none only-tomorrow">No meetings tomorrow\.<\/li>/);
  assert.match(DASHBOARD_CSS, /\.dash\[data-mtf=today\] \.mlist \[data-md\]:not\(\[data-md=today\]\)/);
  const script = dashboardScript('/dashboard');
  assert.match(script, /var mf=e\.target\.closest\('\[data-mtf-to\]'\);if\(mf\)\{mtf\(/);
  assert.match(script, /localStorage\.setItem\('tl-mtf',on\)/);
});

test('meetings: the Earlier toggle shows the meetings that are over, muted and without a join button', () => {
  const now = Date.parse('2026-11-25T12:00:00Z');
  const at = (day, h) => new Date(Date.parse(`2026-11-${day}T00:00:00Z`) + h * 3_600_000).toISOString();
  const data = [
    { subject: 'Last week', startTime: at(19, 9), endTime: at(19, 10), joinUrl: 'https://teams.example.com/old' },
    { subject: 'Yesterday sync', startTime: at(24, 9), endTime: at(24, 10) },
    { subject: 'Morning standup', startTime: at(25, 9), endTime: at(25, 10), joinUrl: 'https://teams.example.com/m', organizer: 'Alice Example' },
    { subject: 'Running now', startTime: at(25, 11), endTime: at(25, 13), joinUrl: 'https://teams.example.com/n' },
    { subject: 'Afternoon', startTime: at(25, 15), endTime: at(25, 16) },
  ];
  const html = meetingsSection({ data }, { avatars: {}, now, timeZone: 'UTC' });
  const past = (html.match(/<li class="mt past"/g) || []).length;
  assert.equal(past, 3);
  assert.match(html, /<li class="eh past" data-md="later">Earlier<\/li>/);
  assert.match(html, /<li class="day past" data-md="today">Earlier today<\/li>/);
  assert.match(html, /<li class="day past" data-md="later">Yesterday<\/li>/);
  assert.ok(html.indexOf('Yesterday sync') < html.indexOf('Last week'), 'newest first');
  assert.ok(html.indexOf('Afternoon') < html.indexOf('Morning standup'), 'upcoming before earlier');
  const morning = html.slice(html.indexOf('Morning standup'), html.indexOf('Yesterday</li>'));
  assert.doesNotMatch(morning, /teams\.example\.com/, 'no join for an ended meeting');
  assert.match(html, /<li class="mt now" data-md="today"[^>]*>[\s\S]*?Join/);
  // Only past meetings: the upcoming part says so, the earlier part is still there.
  const only = meetingsSection({ data: data.slice(0, 2) }, { avatars: {}, now, timeZone: 'UTC' });
  assert.match(only, /none-up">No more meetings this week/);
  assert.match(only, /Yesterday sync/);
  assert.match(DASHBOARD_CSS, /\.mlist \.past,\.mlist \.eh\{display:none\}/);
  assert.match(DASHBOARD_CSS, /\.dash\[data-mprev="1"\] \.mlist \.mt\.past\{display:grid\}/);
  assert.match(DASHBOARD_CSS, /\.mt\.past\{opacity/);
  const script = dashboardScript('/dashboard');
  assert.match(script, /if\(e\.target\.closest\('\[data-mprev-toggle\]'\)\)\{mprev\(/);
  assert.match(script, /localStorage\.setItem\('tl-mprev'/);
  assert.match(script, /localStorage\.getItem\('tl-mprev'\)==='1'/);
  assert.match(script, /\.mlist \.mt:not\(\.past\)\[data-md=/, 'the pill counts ignore earlier meetings');
  // Notifications and the pills only ever look at upcoming meetings.
  const ev = notifyEvents({ mrs: { items: [] }, sprint: { data: {} }, alerts: { data: {} }, meetings: { data } }, { now, timeZone: 'UTC' });
  assert.deepEqual(ev.filter((e) => e.k === 'meeting').map((e) => e.t), ['Afternoon']);
});

test('detail panels do not wait for the whole dashboard: the last known data is enough when it lists the item', async () => {
  let clock = Date.now();
  const personInfo = async (name) => ({ found: true, name, absence: { state: 'pending' } });
  await withDashboard({ personInfo, now: () => clock }, async ({ base, seen }) => {
    const { cookie } = await signIn(base);
    await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } });
    const lists = () => seen.filter((c) => c.url.endsWith('/api/graphql')).length;
    const before = lists();
    clock += 120_000;
    const res = await fetch(`${base}/approve/dashboard/mr?ref=${encodeURIComponent('group/app!7')}`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.equal(lists(), before, 'the merge request list was not read again');
    assert.match(res.headers.get('server-timing'), /^check;dur=[\d.]+, fetch;dur=[\d.]+, photos;dur=[\d.]+$/);
    assert.equal((await fetch(`${base}/approve/dashboard/mr?ref=${encodeURIComponent('group/app!8')}`, { headers: { Cookie: cookie } })).status, 404);
    assert.equal(lists(), before + 1, 'an unknown item waits for fresh data once');
    const person = await (await fetch(`${base}/approve/dashboard/person?name=${encodeURIComponent('Bob Example')}`, { headers: { Cookie: cookie } })).json();
    assert.equal(person.pending, true);
    assert.match(person.html, /data-pending>Checking HR WORKS/);
  });
});

test('a slow or failing HR WORKS never holds up the dashboard: the Leave card shows its last answer or that it is loading', async () => {
  let calls = 0;
  await withDashboard({ sources: { leave: () => { calls++; return new Promise(() => {}); } } }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const started = Date.now();
    const page = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    const data = await (await fetch(`${base}/approve/dashboard/data`, { headers: { Cookie: cookie } })).json();
    assert.ok(Date.now() - started < 2_000, 'no wait for HR WORKS');
    assert.match(page, /Reading HR WORKS/);
    assert.match(data.sections.leave, /Reading HR WORKS/);
    assert.equal(calls, 1, 'one read in flight, not one per refresh');
  });
});

test('the person panel reads the absence fresh for every request, while the directory answer stays cached', async () => {
  let state = 'pending';
  const asked = [];
  const personInfo = async (name) => { asked.push(name); return { found: true, name, directory: { displayName: name } }; };
  const personAbsence = async () => (state === 'pending' ? { state } : { state: 'away', current: { category: 'Vacation', startDate: '2026-11-25' } });
  await withDashboard({ personInfo, personAbsence }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const get = async () => (await fetch(`${base}/approve/dashboard/person?name=${encodeURIComponent('Bob Example')}`, { headers: { Cookie: cookie } })).json();
    const first = await get();
    assert.equal(first.pending, true);
    state = 'away';
    const second = await get();
    assert.equal(second.pending, false);
    assert.match(second.html, /pill-bad">Away<\/span><span class="note">Vacation/);
    assert.equal(asked.filter((n) => n === 'Bob Example').length, 1, 'the directory was asked once');
  });
});

test('offline mode: a 5xx from the server (a restart behind the proxy) serves the last dashboard, not the error', async () => {
  const handlers = {};
  const store = new Map([['/dashboard', new Response('<p>saved</p>', { status: 200, headers: { 'X-TL-Offline': '1' } })]]);
  const caches = { open: async () => ({ match: async (k) => store.get(k)?.clone(), put: async (k, v) => store.set(k, v) }), delete: async () => true };
  let answer = () => new Response('Bad Gateway', { status: 502 });
  const self = { addEventListener: (k, fn) => { handlers[k] = fn; }, location: { origin: 'https://dash.example.com' }, registration: {}, clients: {} };
  new Function('self', 'caches', 'fetch', 'Response', 'Headers', 'URL', serviceWorkerScript('/dashboard'))(self, caches, async () => answer(), Response, Headers, URL);
  const run = async (path) => {
    let reply;
    handlers.fetch({ request: { method: 'GET', url: `https://dash.example.com${path}` }, respondWith: (p) => { reply = p; }, waitUntil: () => {} });
    return reply;
  };
  const res = await run('/dashboard');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-TL-From-Cache'), '1');
  assert.equal(await res.text(), '<p>saved</p>');
  const none = await run('/dashboard/data');
  assert.equal(none.status, 502, 'nothing saved: the error goes through');
  answer = () => new Response('<p>new</p>', { status: 200, headers: { 'X-TL-Offline': '1' } });
  assert.equal(await (await run('/dashboard')).text(), '<p>new</p>');
  const script = dashboardScript('/dashboard');
  assert.match(script, /net\(!nc&&r\.status<500,nc\?'the saved copy \(the server did not answer\)':'HTTP '\+r\.status\)/, 'the page shows the offline bar for a 5xx, and says why');
  assert.match(script, /addEventListener\('beforeunload',function\(\)\{leaving=true\}\)/, 'a refresh a reload cancels is no outage');
  assert.match(script, /function\(e\)\{if\(!leaving\)net\(false,'no answer: '/);
  assert.match(script, /\.catch\(function\(err\)\{d\.setAttribute\('data-refresh-error',/, 'a script error while applying the data is noted on the page, not shown as offline');
});

test('the person panel shows their absences like the Team leave card, with its own arrows', () => {
  const now = Date.parse('2026-11-25T10:00:00Z');
  const days = [
    { startDate: '2026-11-19', endDate: '2026-11-30', category: 'Absent', status: 'approved' },
    { startDate: '2026-12-03', endDate: '2026-12-03', category: 'Krankheit' },
    { startDate: '2026-12-25', endDate: '2026-12-25', category: 'public holidays', holiday: '1st Day of Christmas' },
    { startDate: '2026-12-21', endDate: '2026-12-25', category: 'Annual vacation' },
  ];
  const panel = personDetail({ found: true, name: 'Dan Example', absence: { state: 'away', current: { category: 'Absent' }, days } }, { avatars: {}, now, timeZone: 'Europe/Berlin' }).html;
  assert.match(panel, /<h3 class="dsub">Absences<\/h3><div class="tl tl-solo" data-tlp-box><div class="tlnav tl-bar"><small class="tlr" data-tlp-label>23 Nov – 18 Dec 2026<\/small><button[^>]*data-tlp-step="-1"[\s\S]*data-tlp-step="0" title="Back to this week" disabled>/, 'its own arrows, on this week');
  assert.equal((panel.match(/<div class="tl-p" data-tlp-page=/g) || []).length, 5);
  assert.equal((panel.match(/data-key="tl:Dan Example"/g) || []).length, 5, 'one row, on every page');
  assert.match(panel, /<span class="tl-c ab ab-leave" style="grid-column:span 5" title="Dan Example: Absent, approved \(2026-11-19 – 2026-11-30\)"><\/span>/, 'a bar like on the card');
  assert.match(panel, /<span class="tl-c ab ab-sick" title="Dan Example: Krankheit \(2026-12-03\)"><\/span>/);
  assert.match(panel, /<span class="tl-c ab ab-leave tl-o" style="grid-column:span 5"[^>]*><i><\/i><i><\/i><i><\/i><i><\/i><i class="hol" title="1st Day of Christmas"><\/i><\/span>/, 'a holiday in the leave stays hatched');
  assert.match(personDetail({ found: true, name: 'Dan Example', absence: { state: 'present', days: [] } }, { avatars: {}, now, timeZone: 'Europe/Berlin' }).html, /No absences in these four weeks\./);
  assert.match(dashboardScript('/dashboard'), /tlp\(\+tb\.getAttribute\('data-tlp-step'\),tb\.closest\('\[data-tlp-box\]'\)\)/, 'the panel arrows page the panel only');
  assert.match(DASHBOARD_CSS, /\[data-tlp-box\]\[data-tlp="-1"\]>\.tl-p\[data-tlp-page="-1"\]/);
  assert.match(DASHBOARD_CSS, /\.dash\[data-tlp="1"\] \.tl:not\(\[data-tlp-box\]\)>\.tl-p\[data-tlp-page="1"\]/, 'the card arrows leave an open panel alone');
  assert.match(dashboardScript('/dashboard'), /\.alist \[data-alert\][\s\S]*\.plist \[data-person\]/, 'alerts and people are prefetched when idle');
});

test('the palette lists the people of the dashboard with where they are; whereis and other short commands narrow it', () => {
  const ctx = { avatars: {}, now: Date.parse('2026-12-22T10:00:00Z'), timeZone: 'Europe/Berlin' };
  const data = { leave: { data: { team: ['Alice Example', 'Bob Example', 'Carol Example'], absences: [
    { name: 'Alice Example', category: 'Annual vacation', startDate: '2026-12-21', endDate: '2026-12-31' },
    { name: 'Bob Example', category: 'Absent', startDate: '2027-01-04', endDate: '2027-01-05' },
    { name: 'Carol Example', category: 'Absent', startDate: '2026-12-01', endDate: '2026-12-02' },
  ] } }, meetings: { data: [{ subject: 'Sync', startTime: '2026-12-22T12:00:00Z', endTime: '2026-12-22T12:30:00Z', organizer: 'Dan Example' }] } };
  const html = peopleSection(data, ctx);
  assert.match(html, /<li data-pp="Alice Example" data-where="Annual vacation until [^"]+" data-away="1"><\/li>/);
  assert.match(html, /<li data-pp="Bob Example" data-where="Present · next: Absent [^"]+"><\/li>/);
  assert.match(html, /<li data-pp="Carol Example" data-where="Present"><\/li>/, 'what has ended is no note');
  assert.match(html, /<li data-pp="Dan Example" data-where=""><\/li>/, 'outside the team: no note until opened');
  const script = dashboardScript('/dashboard');
  assert.match(script, /\[data-sec-body="people"\] \[data-pp\][\s\S]*g:'People'/, 'a People group');
  assert.match(script, /var PCMD=\{whereis:\['People'\]/, 'whereis lists the people');
  assert.match(script, /mrs:\['Merge requests'\]/);
});

test('after the dashboard data loads, the people it shows are looked up in the background', async () => {
  const asked = [];
  const personInfo = async (name) => { asked.push(name); return { found: true, name }; };
  await withDashboard({ personInfo }, async ({ base }) => {
    const { cookie } = await signIn(base);
    await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } });
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(asked.includes('Bob Example'), 'the merge request author was warmed');
    const before = asked.length;
    await fetch(`${base}/approve/dashboard/person?name=${encodeURIComponent('Bob Example')}`, { headers: { Cookie: cookie } });
    assert.equal(asked.length, before, 'the panel used the warmed answer');
  });
  assert.match(dashboardScript('/dashboard'), /if\(who\)\{var av=el\.querySelector\('img\.av'\)/, 'the panel opens with the name and photo at once');
});

test('the Team leave card: a row per team member over four weeks of weekdays, absences marked', () => {
  const ctx = { avatars: {}, now: Date.parse('2026-11-25T10:00:00Z'), timeZone: 'Europe/Berlin' };
  const leave = { data: { team: ['Alice Example', 'Bob Example', 'Dan Example', 'Erin Example'], absences: [
    { name: 'Dan Example', category: 'Urlaub', startDate: '2026-11-19', endDate: '2026-11-30' },
    { name: 'Erin Example', category: 'Urlaub', startDate: '2026-11-24', endDate: '2026-11-27' },
    { name: 'Bob Example', category: 'Krankheit', startDate: '2026-12-01', endDate: '2026-12-01' },
  ] } };
  const all = teamLeaveSection(leave, ctx);
  const pages = all.split('<div class="tl-p" ').slice(1);
  assert.deepEqual(pages.map((x) => x.match(/^data-tlp-page="(-?\d)"/)[1]), ['-2', '-1', '0', '1', '2'], 'eight weeks back to twelve ahead, a page per four weeks');
  assert.match(all, /data-tlp-page="-1" aria-label="26 Oct – 20 Nov 2026"/, 'each page names its range');
  assert.match(pages[1], /title="Dan Example: Urlaub \(2026-11-19 – 2026-11-30\)"/, 'an earlier page shows earlier leave');
  assert.match(pages[3], /Nobody in the team is on leave in these four weeks\./);
  const html = pages[2];
  assert.equal((html.match(/class="tl-d/g) || []).length, 20, 'Monday to Friday for four weeks');
  assert.match(html, /<span class="tl-d" title="Monday 23 November"><small>Nov<\/small>23<\/span>/, 'starts on this week\'s Monday');
  assert.equal((html.match(/<span class="tl-gap"><\/span>/g) || []).length, 3 * 5, 'a spacer between the weeks, in the header and each row');
  assert.doesNotMatch(html, /class="[^"]*\bwk\b/, 'no margin that would make Mondays narrower');
  assert.match(html, /style="--day-cols:minmax\(1\.35rem,1fr\)( minmax\(1\.35rem,1fr\)){4} 4px minmax/);
  assert.equal((html.match(/<div class="tl-row[^"]*" data-key="tl:/g) || []).length, 4, 'every team member');
  assert.match(html, /<div class="tl-row tl-here" data-key="tl:Alice Example"><span class="tl-n"><button[^>]*data-person="Alice Example"/, 'present people are rows too');
  assert.match(html, /<span class="tl-c ab ab-leave" style="grid-column:span 4" title="Erin Example: Urlaub \(2026-11-24 – 2026-11-27\)"><\/span>/, 'Erin: one bar, Tuesday to Friday');
  assert.match(html, /<span class="tl-c ab ab-leave" style="grid-column:span 5" title="Dan Example: Urlaub \(2026-11-19 – 2026-11-30\)"><\/span><span class="tl-gap"><\/span><span class="tl-c ab ab-leave" title="Dan Example: Urlaub/, 'Dan: a bar per week, none over the weekend');
  assert.equal((html.match(/tl-c ab ab-leave/g) || []).length, 3);
  assert.doesNotMatch(html, /tl-c[^"]*today/, 'today is marked in the header only, no outlined empty cells');
  assert.match(html, /<span class="tl-c ab ab-sick" title="Bob Example: Krankheit \(2026-12-01\)"><\/span>/, 'a single day has no span');
  assert.match(teamLeaveSection({ pending: true }, ctx), /Reading HR WORKS/);
  assert.match(leaveSection(leave, ctx), /Erin Example/, 'the Leave card reads the same data');
  assert.doesNotMatch(leaveSection(leave, { ...ctx, now: Date.parse('2026-11-10T10:00:00Z') }), /Bob Example/, 'the Leave card shows this week only');
  assert.doesNotMatch(leaveSection(leave, { ...ctx, now: Date.parse('2026-12-02T10:00:00Z') }), /Erin Example|Bob Example/, 'nor what has ended');
  assert.ok(dashboardPeople({ leave }).has('Alice Example'));
});

test('the Team leave card: touching entries are one bar, public holidays a hatched column with their name', () => {
  const ctx = { avatars: {}, now: Date.parse('2026-12-21T10:00:00Z'), timeZone: 'Europe/Berlin' };
  const leave = { data: { team: ['Alice Example', 'Bob Example', 'Carol Example'], absences: [
    { name: 'Alice Example', category: 'Absent', startDate: '2026-12-21', endDate: '2026-12-21' },
    { name: 'Alice Example', category: 'Absent', startDate: '2026-12-22', endDate: '2026-12-24' },
    { name: 'Alice Example', category: 'public holidays', startDate: '2026-12-25', endDate: '2026-12-25', holiday: '1st Day of Christmas' },
    { name: 'Bob Example', category: 'public holidays', startDate: '2026-12-25', endDate: '2026-12-25', holiday: '1st Day of Christmas' },
    { name: 'Bob Example', category: 'public holidays', startDate: '2027-01-01', endDate: '2027-01-01' },
    { name: 'Carol Example', category: 'Absent', startDate: '2026-12-23', endDate: '2026-12-25' },
    { name: 'Carol Example', category: 'public holidays', startDate: '2026-12-25', endDate: '2026-12-25', holiday: '1st Day of Christmas' },
  ] } };
  const html = teamLeaveSection(leave, ctx);
  assert.match(html, /<span class="tl-c ab ab-leave" style="grid-column:span 4" title="Alice Example: Absent \(2026-12-21 – 2026-12-24\)"><\/span><span class="tl-c hol" title="1st Day of Christmas"><\/span>/, 'Monday to Thursday one bar, then the holiday');
  assert.match(html, /class="tl-d hol" title="Friday 25 December · 1st Day of Christmas"/, 'the name HR WORKS gives it');
  assert.match(html, /class="tl-d hol" title="Friday 1 January · Public holiday"/, 'no name: just a public holiday');
  assert.match(html, /<span class="tl-c ab ab-leave tl-o" style="grid-column:span 3" title="Carol Example: Absent[^"]*"><i><\/i><i><\/i><i class="hol" title="1st Day of Christmas"><\/i><\/span>/, 'a holiday in a leave is hatched over the bar');
  assert.doesNotMatch(html, /ab-leave[^>]*title="Bob Example/, 'a holiday is no leave');
  assert.match(html, /<i class="hol"><\/i>Public holiday/);
  assert.doesNotMatch(leaveSection(leave, ctx), /Bob Example/, 'the Leave card lists no holidays');
});

test('after a restart the Leave card shows saved HR WORKS data at once, not "Reading HR WORKS"', async () => {
  await withDashboard({ sources: { leave: async () => [{ name: 'Erin Example', category: 'Vacation', startDate: '2000-01-01', endDate: '2999-01-01' }] } }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const page = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    assert.match(page, /data-person="Erin Example"/);
    assert.doesNotMatch(page, /Reading HR WORKS/);
  });
});

test('drafts are hidden by default; the Drafts button shows them and is remembered', () => {
  const body = dashboardBody({ data: { mrs: { items: [] }, sprint: { data: {} }, alerts: { data: { alerts: [] } }, meetings: { data: [] } }, ctx: { username: 'alice', name: 'Alice', host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' }, csrf: 'x', filter: 'human', updated: 'now' });
  assert.match(body, /<div class="dash" id="dash" data-view="overview" data-nodraft="1"/, 'hidden from the first paint');
  assert.match(body, /data-nodraft-toggle aria-pressed="false" title="Show draft merge requests">Drafts<span/);
  const script = dashboardScript('/dashboard');
  assert.match(script, /d\.setAttribute\('data-nodraft',localStorage\.getItem\('tl-drafts'\)==='1'\?'0':'1'\)/);
  assert.match(script, /aria-pressed',String\(d\.getAttribute\('data-nodraft'\)!=='1'\)/, 'pressed means shown');
});

test('mobile: Team leave keeps the people pinned while scrolling; tickets move only after a long press', () => {
  assert.match(DASHBOARD_CSS, /\.tl-n\{[^}]*position:sticky;left:0;z-index:1;background:var\(--panel\);box-shadow:-1rem 0 0 var\(--panel\)/, 'the people column stays put and covers the padding to its left');
  assert.match(DASHBOARD_CSS, /@media \(max-width:40rem\)\{\.tl-grid\{--first:2rem\}/, 'only the photos on a narrow screen');
  assert.match(DASHBOARD_CSS, /@media \(hover:hover\) and \(pointer:fine\)\{\.tk\[data-issue\]\{touch-action:none\}\}/, 'touch scrolls over tickets');
  const script = dashboardScript('/dashboard');
  assert.match(script, /if\(tk\.touch\)\{var me=tk;me\.timer=setTimeout\([\s\S]*?,450\)/, 'a touch arms the ticket after a long press');
  assert.match(script, /if\(tk\.touch&&!tk\.armed\)\{if\(Math\.abs[^}]*>8\)\{clearTimeout\(tk\.timer\);tk=null\}return\}/, 'moving before that is a scroll');
  assert.match(script, /addEventListener\('touchmove',function\(e\)\{if\(tk&&tk\.touch&&tk\.armed\)e\.preventDefault\(\)\},\{passive:false\}\)/, 'an armed ticket does not scroll the page');
});

test('a ticket panel lists its merge requests: on the dashboard, found in GitLab, or linked in Jira', async () => {
  const sources = {
    sprint: async () => ({ todo: [{ key: 'ABC-1', summary: 'Ticket', status: 'Open', assignee: 'Alice Example' }] }),
    issue: async (key) => ({ key, summary: 'Ticket', status: 'Open', url: 'https://jira.example.com/browse/ABC-1' }),
    issueKeys: () => ['ABC-1'],
    issueLinks: async () => [{ url: `https://${GL}/group/other/-/merge_requests/3`, title: 'Linked in Jira' }],
  };
  await withDashboard({ sources }, async ({ base, seen }) => {
    const { cookie } = await signIn(base);
    const mock = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
      if (String(url).includes('/api/v4/groups/group/merge_requests?')) {
        seen.push({ url: String(url), options });
        return Response.json([
          { iid: 5, title: 'ABC-1: done before', description: '', source_branch: 'x', references: { full: 'group/app!5' }, web_url: `https://${GL}/group/app/-/merge_requests/5`, state: 'merged' },
          { iid: 6, title: 'unrelated ABC-12', description: '', source_branch: 'y', references: { full: 'group/app!6' }, web_url: `https://${GL}/group/app/-/merge_requests/6`, state: 'opened' },
          { iid: 7, title: 'Example change', description: 'Fixes ABC-1', source_branch: 'feature', references: { full: 'group/app!7' }, web_url: `https://${GL}/group/app/-/merge_requests/7`, state: 'opened' },
        ]);
      }
      return mock(url, options);
    };
    await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } });
    const d = await (await fetch(`${base}/approve/dashboard/issue?key=ABC-1`, { headers: { Cookie: cookie } })).json();
    assert.match(d.html, /<h3 class="dsub">Merge requests<\/h3><ul class="dmrs">/);
    assert.match(d.html, /<button type="button" class="dmr" data-mr="group\/app!7"[^>]*><span class="mrst mrst-ok" role="img" title="Open" aria-label="Open"><svg class="gli"[^>]*>.*?<\/svg><\/span><span class="t" title="group\/app!7">/, 'the listed one opens its panel');
    assert.match(d.html, /<a class="dmr" href="https:\/\/git\.example\.com\/group\/app\/-\/merge_requests\/5"[^>]*><span class="mrst mrst-merged" role="img" title="Merged" aria-label="Merged"><svg class="gli"[^>]*>.*?<\/svg><\/span><span class="t" title="group\/app!5">ABC-1: done before<\/span>/);
    assert.match(d.html, /<span class="mrst mrst-idle" role="img" title="Linked" aria-label="Linked"><svg class="gli"[^>]*>.*?<\/svg><\/span><span class="t" title="group\/other!3">Linked in Jira<\/span>/);
    assert.doesNotMatch(d.html, /group\/app!6/, 'ABC-12 is not ABC-1');
    assert.equal((d.html.match(/data-mr="group\/app!7"/g) || []).length, 1, 'one entry per merge request');
    const search = seen.find((c) => c.url.includes('/groups/group/merge_requests?'));
    assert.equal(search.options.headers.Authorization, 'Bearer tok', 'searched with the visitor\'s token');
  });
  assert.match(dashboardScript('/dashboard'), /var mb=e\.target\.closest\('button\[data-mr\]'\);if\(mb\)\{openDetail\(mb\)/);
  assert.match(DASHBOARD_CSS, /\.dmrrow\{[^}]*background:var\(--subtle\);border:1px solid var\(--line\)[^}]*\}[^']*\.dmrrow \.dmr\{[^}]*background:none;border:0/, 'a listed one has its link to GitLab inside the box, like a linked one');
  assert.match(DASHBOARD_CSS, /\.dmrrow \.mr-ext\{[^}]*opacity:1/, 'and the link is not dimmed');
});

test('the ticket panel header is compact: status with type and priority, people in one row, dates in one row', () => {
  const ctx = { avatars: {}, now: Date.parse('2026-11-25T10:00:00Z'), timeZone: 'UTC' };
  const html = issueDetail({ key: 'ABC-1', summary: 's', status: 'In Progress', statusCategory: 'indeterminate', issueType: 'Story', priority: 'High', assignee: 'Alice Example', reporter: 'Bob Example', created: '2026-11-20T10:00:00Z', updated: '2026-11-25T09:00:00Z', url: 'https://jira.example.com/browse/ABC-1' }, ctx).html;
  assert.match(html, /<dt>Status<\/dt><dd><span class="dstate"><span class="pill pill-run">In Progress<\/span><span class="note">Story<\/span><span class="note">High priority<\/span><\/span>/);
  assert.match(html, /<dt>Assignee<\/dt><dd><span class="dstate"><span class="who"><button[^>]*data-person="Alice Example"[\s\S]*?<span class="note">reported by<\/span><span class="who"><button[^>]*data-person="Bob Example"/);
  assert.match(html, /<dt>Created<\/dt><dd>[^<]*· updated [^<]+<\/dd>/);
  assert.doesNotMatch(html, /<dt>(Type|Priority|Reporter|Updated)<\/dt>/, 'no separate rows any more');
});

test('on a narrow screen the summary tiles sit two side by side', () => {
  assert.match(DASHBOARD_CSS, /@media \(max-width:68rem\)\{[^']*\.lrow:has\(\.box-st\):not\(:has\(\.box:not\(\.box-st\)\)\)\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
});

test('the sidebar animates like the other apps: a hop for the current view, a pop for badges, none with reduced motion', () => {
  assert.match(DASHBOARD_CSS, /\.side button\[aria-current=true\] \.di,\.tabbar button\[aria-current=true\] \.di\{animation:tl-nav-hop/);
  assert.match(DASHBOARD_CSS, /@keyframes tl-nav-hop\{0%\{transform:translateY\(0\) scale\(\.85\)\}45%\{transform:translateY\(-4px\) scale\(1\.12\)\}/);
  assert.match(DASHBOARD_CSS, /\.side \.badge:not\(\[hidden\]\)[^{]*\{animation:tl-badge-pop/);
  assert.match(DASHBOARD_CSS, /@media \(prefers-reduced-motion:reduce\)\{\.side button\[data-view-to\][^}]*\{transition:none!important;animation:none!important/);
});

test('every view has its own layout (falling back to the overview\'s) and can be edited; Meetings is now Calendar', () => {
  const script = dashboardScript('/dashboard');
  assert.match(script, /function lk\(v\)\{v=v\|\|d\.getAttribute\('data-view'\)\|\|'overview';return v==='overview'\?LK:LK\+':'\+v\}/, 'one saved layout per view, the overview keeps its key');
  assert.match(script, /var base=readOwn\('overview'\);return base\?\{rows:base\.rows,height:\{\},hidden:base\.hidden\|\|\[\],inherited:true\}/, 'a view without its own starts from the overview');
  assert.match(script, /d\.setAttribute\('data-view',v\);if\(L&&v!=='settings'&&L\.getAttribute\('data-layout-of'\)!==v\)applyL\(readL\(v\)\)/);
  assert.match(script, /if\(on&&d\.getAttribute\('data-view'\)==='settings'\)view\('overview'\)/, 'editing stays on the view');
  assert.doesNotMatch(DASHBOARD_CSS, /\.dash:not\(\[data-view=overview\]\) \.tools/);
  const body = dashboardBody({ data: { mrs: { items: [] }, sprint: { data: {} }, alerts: { data: { alerts: [] } }, meetings: { data: [] } }, ctx: { username: 'alice', name: 'Alice', host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' }, csrf: 'x', filter: 'human', updated: 'now' });
  assert.match(body, /data-view-to="meetings"[^>]*>[\s\S]*?<span>Calendar<\/span>/);
  assert.match(body, /<h2 id="h-meetings">[\s\S]*?Calendar<\/h2>/);
  assert.doesNotMatch(body, />Meetings</);
});

test('the Leave card merges a person\'s absences that follow each other over a weekend into one row', () => {
  const ctx = { avatars: {}, now: Date.parse('2026-11-25T10:00:00Z'), timeZone: 'Europe/Berlin' };
  const leave = { data: { team: ['Mark Example', 'Bob Example'], absences: [
    { name: 'Mark Example', category: 'Absent', startDate: '2026-11-27', endDate: '2026-11-27' },
    { name: 'Mark Example', category: 'Absent', startDate: '2026-11-30', endDate: '2026-12-18' },
    { name: 'Bob Example', category: 'Absent', startDate: '2026-11-26', endDate: '2026-11-26' },
    { name: 'Bob Example', category: 'Krankheit', startDate: '2026-11-27', endDate: '2026-11-27' },
  ] } };
  const html = leaveSection(leave, ctx);
  assert.equal((html.match(/data-key="leave:Mark Example@/g) || []).length, 1, 'one row for Mark');
  assert.match(html, /data-key="leave:Mark Example@2026-11-27"[\s\S]*?<small>Absent · Fri 27 Nov – Fri 18 Dec<\/small>/);
  assert.equal((html.match(/data-key="leave:Bob Example@/g) || []).length, 2, 'different kinds stay apart');
  assert.deepEqual(mergeAbsences([
    { name: 'A', category: 'L', startDate: '2026-11-23', endDate: '2026-11-24' },
    { name: 'A', category: 'L', startDate: '2026-11-26', endDate: '2026-11-26' },
  ]).length, 2, 'a working day between them keeps them apart');
});

test('on a phone the layout editor moves cards with arrow buttons instead of dragging', () => {
  const body = dashboardBody({ data: { mrs: { items: [] }, sprint: { data: {} }, alerts: { data: { alerts: [] } }, meetings: { data: [] } }, ctx: { username: 'alice', name: 'Alice', host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' }, csrf: 'x', filter: 'human', updated: 'now' });
  assert.match(body, /<span class="tools"><button type="button" class="tool tmv" data-move="-1" title="Move up" aria-label="Move Merge requests up">[\s\S]*?data-move="1"[\s\S]*?data-hide/);
  assert.match(body, /<span class="hint-narrow">Move a card with the arrows in its header, hide it with the eye\.<\/span>/);
  assert.match(DASHBOARD_CSS, /\.tmv,\.hint-narrow\{display:none\}@media \(max-width:68rem\)\{\.dash\.editing \.tmv\{display:grid\}/, 'the arrows show only on a narrow screen while editing');
  const script = dashboardScript('/dashboard');
  assert.match(script, /var mvb=e\.target\.closest\('\[data-move\]'\);if\(mvb\)\{moveCard\(/);
  assert.match(script, /function moveCard\(b,dir\)\{[\s\S]*?saveL\(\)/, 'a move is saved like any other layout change');
});

test('alerts can be acknowledged and closed from the dashboard: only those it shows, with a note naming the visitor', async () => {
  const acted = [];
  const sources = {
    alerts: async () => ({ alerts: [{ id: 'abc-123', tinyId: '42', message: 'Disk full', priority: 'P2', createdAt: new Date().toISOString() }], duty: [] }),
    alertAction: async (id, action, opts) => { acted.push({ id, action, ...opts }); return { status: 'done', text: '' }; },
  };
  await withDashboard({ sources }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    assert.match(html, /<input type="checkbox" data-asel="abc-123"/);
    assert.match(html, /<li class="al" [^>]*data-alert="abc-123"[\s\S]*?<span class="aright"><span class="aacts"><button[^>]*data-aact="acknowledge" data-aid="abc-123"[^>]*>[\s\S]*?<span class="bl">ACK<\/span><\/button><\/span><\/span><\/li>/, 'each alert row has ACK, Close only in the panel');
    assert.match(html, /data-abulk="acknowledge" title="Acknowledge"><svg[\s\S]*?<\/svg>ACK<\/button><button[^>]*data-abulk="close"><svg[\s\S]*?<\/svg>Close/);
    const csrf = /id="dash-csrf" value="([^"]+)"/.exec(html)[1];
    const post = (body) => fetch(`${base}/approve/dashboard/alert-action`, { method: 'POST', headers: { ...FORM, Accept: 'application/json', Cookie: cookie, Origin: ORIGIN }, body: new URLSearchParams(body).toString() });
    assert.equal((await post({ csrf, id: 'other-1', action: 'close' })).status, 404, 'not on the dashboard');
    assert.equal((await post({ csrf, id: 'abc-123', action: 'delete' })).status, 400);
    const ok = await (await post({ csrf, id: 'abc-123', action: 'acknowledge' })).json();
    assert.deepEqual(ok, { status: 'done', text: 'Acknowledged #42.' });
    assert.deepEqual(acted, [{ id: 'abc-123', action: 'acknowledge', user: 'Alice Example', note: 'Acknowledged from the teams-live dashboard by Alice Example.' }]);
  });
  const panel = alertDetail({ id: 'abc-123', message: 'm', status: 'open', acknowledged: false }, { avatars: {} }).html;
  assert.match(panel, /<dt>Status<\/dt><dd><span class="appr-line"><span class="dstate"><span class="pill pill-warn">Open<\/span><\/span><span class="aacts"><button[^>]*data-aact="acknowledge" data-aid="abc-123" title="Acknowledge"><svg[\s\S]*?<\/svg><span class="bl">ACK<\/span><\/button><button[^>]*data-aact="close"[^>]*><svg[\s\S]*?<\/svg><span class="bl">Close/, 'on the Status row, with icons');
  assert.doesNotMatch(alertDetail({ id: 'abc-123', message: 'm', status: 'closed' }, { avatars: {} }).html, /data-aact/, 'nothing to do on a closed alert');
});

test('no page of ours uses the browser\'s own dialogs: questions are the dashboard\'s dialog, notes are toasts', () => {
  const dir = new URL('../src/', import.meta.url);
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.mjs'))) {
    const src = fs.readFileSync(new URL(f, dir), 'utf8');
    assert.doesNotMatch(src, /\bwindow\.(alert|confirm|prompt)\(/, `${f} must not call window.alert, window.confirm or window.prompt`);
    assert.doesNotMatch(src, /(?<![.\w$`]|async )(?:confirm|prompt)\((?!target)/, `${f} must not call a bare confirm() or prompt()`);
    assert.doesNotMatch(src, /on(?:click|submit|change)="[^"]*\b(?:confirm|alert|prompt)\(/, `${f} must not use an inline confirm/alert/prompt handler`);
  }
});

test('an acknowledged alert offers Unacknowledge next to who acknowledged it, and asks first', () => {
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const html = alertsSection({ data: { alerts: [{ id: 'a1', message: 'x', priority: 'P3', queue: 'On-Call', acknowledged: true, acknowledgedBy: 'Alice Example' }] } }, ctx);
  assert.match(html, /<span class="aright"><span class="aack"[\s\S]*?<\/span><span class="aacts"><button[^>]*data-aact="unacknowledge" data-aid="a1"[^>]*title="Unacknowledge"[^>]*>[\s\S]*?<span class="bl">Unack<\/span>/);
  assert.doesNotMatch(html, /data-aact="acknowledge"/, 'acknowledged: no ACK button');
  assert.match(dashboardScript('/dashboard'), /action==='unacknowledge'&&!conf\)\{ask\(\{title:'Unacknowledge /);
});

test('when the label filter hides every alert, the card says so instead of looking empty', () => {
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC', alertsHiddenLabels: ['team-a'] };
  const all = alertsSection({ data: { alerts: [{ id: 'a1', message: 'x', priority: 'P3', queue: 'On-Call', labels: ['team-a'] }] } }, ctx);
  assert.match(all, /<p class="empty ok alnone" data-alnone>[\s\S]*?No open alerts outside the hidden ones/);
  assert.match(all, /1 hidden/);
  const some = alertsSection({ data: { alerts: [{ id: 'a1', message: 'x', priority: 'P3', labels: ['team-a'] }, { id: 'a2', message: 'y', priority: 'P3', labels: ['team-b'] }] } }, ctx);
  assert.match(some, /data-alnone hidden>/);
  assert.match(dashboardScript('/dashboard'), /an\.hidden=!!vis/);
});

test('the Alerts header carries the label chips and a Closed & archived toggle; the history list is muted and says Archived or Resolved', () => {
  const ctx = { host: GL, avatars: {}, now: Date.parse('2026-12-11T12:00:00Z'), timeZone: 'UTC' };
  const list = closedAlertsList([
    { id: 'a', message: 'Disk <full>', priority: 'P2', queue: 'On-Call', provider: 'allquiet', archived: true, updatedAt: '2026-12-11T11:00:00Z', url: 'https://alerts.example.com/a' },
    { id: 'b', message: 'CPU', priority: 'P3', queue: 'Support', provider: 'allquiet', updatedAt: '2026-12-11T10:00:00Z' },
  ], ctx);
  assert.match(list, /Closed &amp; archived/);
  assert.match(list, /Disk &lt;full&gt;[\s\S]*?>Archived<\/span>/);
  assert.match(list, /CPU[\s\S]*?>Resolved<\/span>/);
  assert.match(closedAlertsList([], ctx), /Nothing closed, resolved or archived lately/);
  const script = dashboardScript('/dashboard');
  assert.match(script, /B\+'\/alerts-closed'/);
  assert.match(script, /localStorage\.setItem\('tl-alc'/);
  // Hide ACK'd: a header toggle, kept in localStorage, that hides the acknowledged rows like a switched-off label.
  assert.match(script, /localStorage\.setItem\('tl-alack'/);
  assert.match(script, /var h=\(ALA&&r\.classList\.contains\('acked'\)\)\|\|/);
});

test('alert rows show the assignees as photos (names on hover, at most three), the panel names them', () => {
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const a = { id: 'a1', message: 'x', priority: 'P3', queue: 'On-Call', assignees: ['Alice Example', 'Bob Example', 'Carol Example', 'Dan Example'] };
  const html = alertsSection({ data: { alerts: [a] } }, ctx);
  assert.match(html, /<span class="aasg" title="Assigned: Alice Example, Bob Example, Carol Example, Dan Example">(<button type="button" class="pref" data-person="[^"]+"[^>]*><(?:img|span)[^>]*class="av[\s\S]*?<\/button>){3}<span class="aasg-more">\+1<\/span><\/span>/);
  assert.match(alertDetail(a, ctx).html, /Assignees[\s\S]*?data-person="Dan Example"/);
  assert.ok(dashboardPeople({ alerts: { data: { alerts: [a] } } }).has('Dan Example'));
});

test('toasts carry an icon for their kind, a close button and a countdown that pauses on hover', () => {
  const script = dashboardScript('/dashboard');
  assert.match(script, /function toast\(t,kind\)/);
  for (const k of ['ok', 'bad', 'warn', 'info']) assert.ok(DASHBOARD_CSS.includes(`.toast-${k}{`), k);
  assert.match(script, /class="tx" aria-label="Dismiss"/);
  assert.match(script, /mouseenter[\s\S]*?paused/);
  assert.match(script, /toast\(r\.text,r\.status==='moved'\?'ok':'bad'\)/);
});

test('confirmations are the dashboard\'s own dialog, and All Quiet resolves where OpsGenie closes', () => {
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const script = dashboardScript('/dashboard');
  assert.ok(!script.includes('window.confirm'), 'no native confirm box');
  assert.match(script, /function ask\(o\)\{return new Promise/);
  assert.match(script, /role="alertdialog"/);
  const aq = alertsSection({ data: { alerts: [{ id: 'a1', message: 'x', priority: 'P3', queue: 'On-Call', acknowledged: false, provider: 'allquiet' }] } }, ctx);
  assert.match(aq, /data-abulk="close">[^<]*<svg[\s\S]*?<\/svg>Resolve<\/button>/);
  assert.match(JSON.stringify(alertDetail({ id: 'a1', message: 'x', priority: 'P3', status: 'open', provider: 'allquiet' }, ctx)), /title=\\"Resolve\\"/, 'the drawer button says Resolve');
  const og = alertsSection({ data: { alerts: [{ id: 'a1', message: 'x', priority: 'P3', queue: 'On-Call', acknowledged: false }] } }, ctx);
  assert.match(og, /data-abulk="close">[^<]*<svg[\s\S]*?<\/svg>Close<\/button>/);
  assert.match(DASHBOARD_CSS, /\.ask-p\{/);
});

test('merge requests and sprint tickets can be selected for bulk actions (Shift+click for a range)', () => {
  const ctx = { username: 'alice', name: 'Alice', host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const mrs = mrsSection({ items: [normalizeMr(node())] }, ctx);
  assert.match(mrs, /<div class="mrbulk" data-bulk hidden>[\s\S]*data-bulk-approve[\s\S]*data-bulk-merge[\s\S]*data-bulk-clear/);
  assert.match(mrs, /<label class="mrsel"[^>]*><input type="checkbox" data-sel="group\/app!7"/);
  const sprint = sprintSection({ data: { todo: [{ key: 'ABC-1', summary: 's', assignee: 'Alice' }] } }, ctx);
  assert.match(sprint, /<div class="mrbulk" data-tbulk hidden>[\s\S]*data-tbulk-to="inProgress"/);
  const script = dashboardScript('/dashboard');
  assert.match(script, /function bulk\(kind,conf\)\{[\s\S]*?\(kind==='merge'\?merge:approve\)\(b,\{quiet:true\}\)/, 'one after the other through the single actions');
  assert.match(script, /if\(tsk&&\(e\.shiftKey\|\|e\.ctrlKey\|\|e\.metaKey\)\)\{e\.preventDefault\(\);tselClick\(tsk,e\.shiftKey\)/, 'Shift or Ctrl+click selects a ticket');
});

test('the page script runs through its start without throwing (a fake page answers everything)', () => {
  // Every property is a callable stand-in that answers with another stand-in, so the start-up code runs its real
  // paths; a variable used before it is set (as a bulk selection once did in mark()) throws here.
  const fake = () => new Proxy(function () {}, {
    get: (target, key) => (key === Symbol.toPrimitive ? () => '' : key === 'length' ? 0 : key === Symbol.iterator ? function* () {} : fake()),
    apply: () => fake(),
    construct: () => fake(),
    set: () => true,
  });
  const script = dashboardScript('/dashboard');
  const run = new Function('document', 'window', 'navigator', 'localStorage', 'sessionStorage', 'location', 'history', 'matchMedia', 'requestAnimationFrame', 'requestIdleCallback', 'setTimeout', 'setInterval', 'fetch', 'Notification', 'caches', 'CSS', 'URLSearchParams', script);
  assert.doesNotThrow(() => run(fake(), fake(), fake(), fake(), fake(), fake(), fake(), fake(), () => 0, () => 0, () => 0, () => 0, () => Promise.resolve(fake()), fake(), fake(), fake(), URLSearchParams));
});

test('ticket panels open from the cache and do not wait for their merge requests', async () => {
  let clock = Date.now();
  let reads = 0;
  let summary = 'First';
  let releaseLinks;
  const sources = {
    sprint: async () => ({ todo: [{ key: 'ABC-1', summary: 'Ticket', status: 'Open', assignee: 'Alice Example' }] }),
    issue: async (key) => { reads++; return { key, summary, status: 'Open', url: 'https://jira.example.com/browse/ABC-1' }; },
    issueLinks: () => new Promise((resolve) => { releaseLinks = resolve; }),
  };
  await withDashboard({ sources, now: () => clock }, async ({ base }) => {
    const { cookie } = await signIn(base);
    await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } });
    const get = async () => (await fetch(`${base}/approve/dashboard/issue?key=ABC-1`, { headers: { Cookie: cookie } })).json();
    const started = Date.now();
    const first = await get();
    assert.ok(Date.now() - started < 2_000, 'the merge requests are not waited for');
    assert.equal(first.pending, true);
    assert.match(first.html, /data-pending>Looking for merge requests…/);
    assert.match(first.title, /First/);
    summary = 'Second';
    clock += 120_000;
    const stale = await get();
    assert.match(stale.title, /First/, 'the last copy at once, refreshed in the background');
    await new Promise((r) => setTimeout(r, 20));
    assert.match((await get()).title, /Second/);
    assert.ok(reads >= 2);
    releaseLinks([]);
  });
});

test('Settings opens as a dialog over the current view instead of a view of its own', () => {
  const body = dashboardBody({ data: { mrs: { items: [] }, sprint: { data: {} }, alerts: { data: { alerts: [] } }, meetings: { data: [] } }, ctx: { username: 'alice', name: 'Alice', host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' }, csrf: 'x', filter: 'human', updated: 'now' });
  assert.match(body, /<dialog class="set-dlg" data-settings-dlg aria-labelledby="h-settings"><button type="button" class="tool set-close" data-settings-close[^>]*>[\s\S]*?<section class="settings" data-settings/);
  const script = dashboardScript('/dashboard');
  assert.match(script, /function view\(v\)\{if\(v==='settings'\)\{settingsOpen\(\);return\}/, 'the Settings links and #settings open the dialog');
  assert.match(script, /dl\.showModal\(\)/);
  assert.match(script, /if\(sv&&sv!=='settings'\)d\.setAttribute\('data-view',sv\)/, 'a remembered Settings view starts on the overview');
  assert.match(DASHBOARD_CSS, /\.set-dlg::backdrop\{/);
});

test('the dashboard header shows only the brand, without "/ Dashboard"', async () => {
  await withDashboard({}, async ({ base }) => {
    const gate = await (await fetch(`${base}/approve/dashboard`)).text();
    assert.doesNotMatch(gate, /class="kicker"/);
    const { cookie } = await signIn(base);
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    assert.match(html, /<span class="word">teams-live<\/span><\/a>/);
    assert.doesNotMatch(html, /<span class="sep" aria-hidden="true">\/<\/span><span class="kicker">/);
  });
});

test('Jira descriptions: wiki markup becomes HTML, everything else stays escaped text', () => {
  const html = jiraWikiToHtml('h2. Why\nRead it on [the docs|https://docs.example.com] in {{group/docs}}, *now*.\n* a <b>\n** b\n# one\n{code}\n<script>x</script>\n{code}\n[bad|javascript:alert(1)]');
  assert.match(html, /<h4>Why<\/h4>/);
  assert.match(html, /<a href="https:\/\/docs\.example\.com\/" target="_blank" rel="noopener noreferrer">the docs<\/a>/);
  assert.match(html, /<code>group\/docs<\/code>, <strong>now<\/strong>/);
  assert.match(html, /<ul><li>a &lt;b&gt;<ul><li>b<\/li><\/ul><\/li><\/ul><ol><li>one<\/li><\/ol>/);
  assert.match(html, /<pre>&lt;script&gt;x&lt;\/script&gt;<\/pre>/);
  assert.ok(!html.includes('href="javascript'), 'no script links');
  assert.ok(!/<script/i.test(html));
});

test('merge request details: only listed ones, read with the visitor\'s token, with GitLab\'s link', async () => {
  await withDashboard({}, async ({ base, seen }) => {
    const { cookie } = await signIn(base);
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    assert.match(html, /data-mr="group\/app!7"/);
    const get = (ref) => fetch(`${base}/approve/dashboard/mr?ref=${encodeURIComponent(ref)}`, { headers: { Cookie: cookie } });
    assert.equal((await get('group/app!8')).status, 404, 'not on the dashboard');
    assert.equal((await get('other/app!7')).status, 404);
    const res = await get('group/app!7');
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.ok(d.html.includes('Branches') && d.urlLabel === 'Open in GitLab');
    assert.match(d.html, /<dt>Status<\/dt><dd><span class="dstate"><span class="pill pill-ok">Open<\/span>/, 'the state is a row of its own');
    assert.match(d.html, /<dt>Approvals<\/dt><dd><span class="appr-line">[\s\S]*?<button[^>]*data-approve data-project="group\/app" data-iid="7"/, 'the Approve button sits on the Approvals row');
    const read = seen.filter((c) => c.url.endsWith('/merge_requests/7'));
    assert.ok(read.length && read.every((c) => c.options.headers.Authorization === 'Bearer tok'));
  });
});

test('an approval drops the cached detail panel, so it no longer shows the old count', async () => {
  await withDashboard({ nodes: [node({ approvalsRequired: 1, approvalsLeft: 1, approvedBy: { nodes: [] } })] }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    const csrf = /id="dash-csrf" value="([^"]+)"/.exec(html)[1];
    const mock = globalThis.fetch;
    let approved = false;
    globalThis.fetch = async (url, options = {}) => {
      const u = String(url);
      if (u.endsWith('/merge_requests/7/approvals')) {
        return Response.json(approved
          ? { approved: true, approvals_required: 1, approvals_left: 0, approved_by: [{ user: { id: 9, username: 'alice', name: 'Alice Example' } }], user_has_approved: true, user_can_approve: true }
          : { approved: false, approvals_required: 1, approvals_left: 1, approved_by: [], user_can_approve: true });
      }
      const res = await mock(url, options);
      if (u.endsWith('/merge_requests/7/approve') && options.method === 'POST') approved = true;
      return res;
    };
    const detail = async () => (await (await fetch(`${base}/approve/dashboard/mr?ref=${encodeURIComponent('group/app!7')}`, { headers: { Cookie: cookie } })).json()).html;
    assert.match(await detail(), /alt="0 of 1 approvals"/, 'cached before the approval');
    const ok = await fetch(`${base}/approve/dashboard/approve`, { method: 'POST', headers: { ...FORM, Accept: 'application/json', Cookie: cookie, Origin: ORIGIN }, body: new URLSearchParams({ csrf, project: 'group/app', iid: '7', sha: SHA }).toString() });
    assert.equal((await ok.json()).status, 'approved');
    const after = await detail();
    assert.match(after, /alt="Approved"/);
    assert.doesNotMatch(after, /0 of 1/);
  });
});

test('Merge buttons: only while merging is on and GitLab reports the merge request as mergeable for the visitor', () => {
  const ready = normalizeMr(node({ detailedMergeStatus: 'MERGEABLE', userPermissions: { canApprove: true, canMerge: true } }));
  assert.match(mergeButton(ready, { merge: true }), /data-merge data-project="group\/app" data-iid="7" data-sha="b{40}"/);
  assert.equal(mergeButton(ready, { merge: false }), '', 'merging off');
  assert.equal(mergeButton({ ...ready, canMerge: false }, { merge: true }), '', 'not allowed to merge');
  assert.equal(mergeButton({ ...ready, mergeStatus: 'not_approved' }, { merge: true }), '', 'not mergeable');
  assert.equal(mergeButton({ ...ready, draft: true }, { merge: true }), '');
  const ctx = { host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC', merge: true };
  const detail = (over) => mrDetail({ mr: { iid: 7, state: 'opened', sha: SHA, title: 'T', detailed_merge_status: 'mergeable', web_url: `https://${GL}/group/app/-/merge_requests/7`, references: { full: 'group/app!7' }, ...over }, approvals: { approved: true, approvals_required: 1, approved_by: [{ user: { username: 'alice', name: 'Alice' } }] } }, ctx).html;
  assert.match(detail(), /<dt>Approvals<\/dt><dd><span class="appr-line">[\s\S]*?<button[^>]*data-merge data-project="group\/app" data-iid="7"/, 'Merge sits on the Approvals row');
  assert.doesNotMatch(detail({ detailed_merge_status: 'ci_still_running' }), /data-merge/);
  assert.doesNotMatch(detail({ user: { can_merge: false } }), /data-merge/);
  assert.match(dashboardScript('/dashboard'), /B\+'\/merge'/);
});

test('a dashboard merge is one PUT as the visitor, pinned to the head, only when mergeable', async () => {
  await withDashboard({ mergeEnabled: true }, async ({ base, seen }) => {
    const { cookie } = await signIn(base);
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    const csrf = /id="dash-csrf" value="([^"]+)"/.exec(html)[1];
    const mock = globalThis.fetch;
    let mr = { state: 'opened', draft: false, sha: SHA, author: { username: 'bob' }, detailed_merge_status: 'not_approved', user: { can_merge: true } };
    globalThis.fetch = async (url, options = {}) => {
      const u = String(url);
      if (u.endsWith('/merge_requests/7/merge') && options.method === 'PUT') {
        seen.push({ url: u, options });
        mr = { ...mr, state: 'merged' };
        return Response.json(mr);
      }
      if (u.endsWith('/merge_requests/7')) return Response.json(mr);
      return mock(url, options);
    };
    const post = (body, headers = { Origin: ORIGIN }) =>
      fetch(`${base}/approve/dashboard/merge`, { method: 'POST', headers: { ...FORM, Accept: 'application/json', Cookie: cookie, ...headers }, body: new URLSearchParams(body).toString() });
    const writes = () => seen.filter((c) => c.url.endsWith('/merge') && c.options.method === 'PUT');
    assert.equal((await post({ csrf, project: 'group/app', iid: '7', sha: SHA }, { Origin: 'https://evil.example.com' })).status, 403);
    assert.equal((await post({ csrf: 'x', project: 'group/app', iid: '7', sha: SHA })).status, 403);
    const blocked = await (await post({ csrf, project: 'group/app', iid: '7', sha: SHA })).json();
    assert.equal(blocked.status, 'failed');
    assert.match(blocked.text, /not report it as mergeable/);
    mr = { ...mr, detailed_merge_status: 'mergeable' };
    assert.equal((await (await post({ csrf, project: 'group/app', iid: '7', sha: 'c'.repeat(40) })).json()).status, 'failed', 'a moved head is refused');
    assert.equal(writes().length, 0);
    const ok = await (await post({ csrf, project: 'group/app', iid: '7', sha: SHA })).json();
    assert.equal(ok.status, 'merged');
    assert.equal(writes().length, 1);
    assert.equal(writes()[0].options.headers.Authorization, 'Bearer tok');
    assert.deepEqual(JSON.parse(writes()[0].options.body), { sha: SHA });
    assert.equal((await (await post({ csrf, project: 'group/app', iid: '7', sha: SHA })).json()).status, 'already');
    assert.equal(writes().length, 1, 'never sent twice');
  });
  await withDashboard({}, async ({ base }) => {
    const { cookie } = await signIn(base);
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    const csrf = /id="dash-csrf" value="([^"]+)"/.exec(html)[1];
    const res = await fetch(`${base}/approve/dashboard/merge`, { method: 'POST', headers: { ...FORM, Accept: 'application/json', Cookie: cookie, Origin: ORIGIN }, body: new URLSearchParams({ csrf, project: 'group/app', iid: '7', sha: SHA }).toString() });
    assert.equal(res.status, 409, 'merging off');
  });
});

test('GitLab descriptions: Markdown becomes HTML, Renovate HTML is dropped, links are http(s) only', () => {
  const html = markdownToHtml('## Release notes\n<details><summary>v4.25.0</summary>\n\n- **fix** a [bug](https://example.com/b) in `x`\n  - nested\n1. one\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\n<script>no</script>\n```\n</details>\n<!-- hidden -->\n[bad](javascript:alert(1)) <img src=x onerror=alert(1)> <b>bold</b>');
  assert.match(html, /<h4>Release notes<\/h4>/);
  assert.match(html, /<li><strong>fix<\/strong> a <a href="https:\/\/example\.com\/b"[^>]*>bug<\/a> in <code>x<\/code><ul><li>nested<\/li><\/ul><\/li><\/ul><ol><li>one<\/li><\/ol>/);
  assert.match(html, /<table><tr><th>a<\/th><th>b<\/th><\/tr><tr><td>1<\/td><td>2<\/td><\/tr><\/table>/);
  assert.match(html, /<pre>&lt;script&gt;no&lt;\/script&gt;<\/pre>/);
  assert.ok(!/hidden|<img|<details|onerror|href="javascript/i.test(html));
});

test('without approval rules a merge request is approved only once someone approved it (as on the cards)', () => {
  const ctx = { username: 'alice', name: 'Alice', host: GL, avatars: {}, now: Date.now(), timeZone: 'UTC' };
  const none = normalizeMr(node({ approved: true, approvalsRequired: 0, approvalsLeft: 0, approvedBy: { nodes: [] } }));
  assert.match(mrsSection({ items: [none] }, ctx), /alt="Not approved yet"/, 'GitLab says approved, but nobody did (approval reset by a push)');
  const one = normalizeMr(node({ approved: true, approvalsRequired: 0, approvalsLeft: 0, approvedBy: { nodes: [{ username: 'carol', name: 'Carol' }] } }));
  assert.match(mrsSection({ items: [one] }, ctx), /alt="Approved \(by Carol\)"/);
});

test('on-duty responders show their picture (initials without one), and an empty queue reads Off-duty', () => {
  const photo = 'data:image/png;base64,AAAA';
  const ctx = { username: 'alice', name: 'Alice', host: GL, avatars: { 'Carol Example': photo }, now: Date.now(), timeZone: 'UTC' };
  const html = oncallSection({ data: { alerts: [], duty: [{ queue: 'On-call', people: [{ name: 'Carol Example', email: 'carol.example@example.com' }] }, { queue: 'Support', people: [{ name: 'Dave Example' }] }, { queue: 'Edge', people: [] }] } }, ctx);
  assert.ok(html.includes(`src="${photo}"`), 'the cached photo');
  assert.match(html, /<img class="av" src="data:image\/png;base64,[^"]+" alt="Dave Example"/, 'initials for the one without a photo');
  assert.match(html, /Off-duty<\/span><small>Edge<\/small>/);
  assert.ok(!html.includes('carol.example@'), 'no addresses on the page');
});

test('installable app: manifest, icons and service worker without a session; only signed-in pages are kept offline', async () => {
  const { serviceWorkerScript } = await import('../src/dashboard.mjs');
  assert.doesNotThrow(() => new Function(serviceWorkerScript('/dashboard')));
  await withDashboard({ path: '/dashboard' }, async ({ base }) => {
    const manifest = await fetch(`${base}/dashboard/manifest.webmanifest`);
    assert.equal(manifest.status, 200);
    assert.match(manifest.headers.get('content-type'), /manifest\+json/);
    const m = await manifest.json();
    assert.equal(m.start_url, '/dashboard');
    assert.equal(m.display, 'standalone');
    const icon = await fetch(`${base}/dashboard/icon-512.png`);
    assert.equal(icon.headers.get('content-type'), 'image/png');
    assert.equal((await icon.arrayBuffer()).byteLength > 1000, true);
    const sw = await fetch(`${base}/dashboard/sw.js`);
    assert.equal(sw.headers.get('service-worker-allowed'), '/dashboard');
    assert.match(await sw.text(), /X-TL-Offline/);

    const gate = await fetch(`${base}/dashboard`);
    assert.equal(gate.headers.get('x-tl-offline'), null, 'the sign-in page is never kept');
    const { cookie } = await signIn(base, '/dashboard');
    const page = await fetch(`${base}/dashboard`, { headers: { Cookie: cookie } });
    assert.equal(page.headers.get('x-tl-offline'), '1');
    assert.match(page.headers.get('content-security-policy'), /manifest-src 'self'; worker-src 'self'/);
    assert.match(page.headers.get('content-security-policy'), /img-src data: 'self';/, 'its own app icon, for the home screen and notifications');
    const html = await page.text();
    assert.match(html, /<link rel="manifest" href="\/dashboard\/manifest\.webmanifest">/);
    assert.match(html, /data-palette/);
    assert.match(html, /data-offline-bar hidden/);
    const data = await fetch(`${base}/dashboard/data`, { headers: { Cookie: cookie } });
    assert.equal(data.headers.get('x-tl-offline'), '1');
  });
});

test('theme: the tl_theme cookie picks light or dark for every page; the account menu switches it', async () => {
  await withDashboard({}, async ({ base }) => {
    const { cookie } = await signIn(base);
    const page = async (theme) => (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: `${cookie}; tl_theme=${theme}` } })).text();
    const dark = await page('dark');
    assert.match(dark, /<html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark">/);
    assert.match(dark, /data-theme-set="dark" aria-pressed="true"/);
    const odd = await page('%3Cx%3E');
    assert.match(odd, /<html lang="en"><head>/, 'anything else follows the system');
    assert.match(odd, /data-theme-set="auto" aria-pressed="true"/);
    const gate = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: 'tl_theme=light' } })).text();
    assert.match(gate, /<html lang="en" data-theme="light">/, 'other pages follow the choice too');
  });
});

test('notification events: review requests, own merge requests, own tickets, open alerts and the next meetings', () => {
  const now = Date.parse('2026-01-05T09:00:00Z');
  const mine = node({ iid: '8', author: { username: 'alice', name: 'Alice Example' }, reviewers: { nodes: [] }, detailedMergeStatus: 'MERGEABLE', headPipeline: { status: 'FAILED' }, approvedBy: { nodes: [{ username: 'carol', name: 'Carol Example' }, { username: 'alice', name: 'Alice Example' }] } });
  const data = {
    mrs: { items: [normalizeMr(node()), normalizeMr(mine)] },
    sprint: { data: { todo: [{ key: 'ABC-1', summary: 'Rotate keys', assignee: 'Alice Example' }, { key: 'ABC-2', summary: 'Other', assignee: 'Bob Example' }], inProgress: [], inReview: [] } },
    alerts: { data: { alerts: [{ id: 'a1', priority: 'P1', message: 'Disk full', queue: 'On-call' }, { id: 'a2', priority: 'P3', message: 'Seen', acknowledged: true }] } },
    meetings: { data: [{ subject: 'Standup', startTime: '2026-01-05T09:30:00Z', endTime: '2026-01-05T09:45:00Z', organizer: 'Bob Example' }, { subject: 'Past', startTime: '2026-01-05T08:00:00Z', endTime: '2026-01-05T08:30:00Z' }, { subject: 'Next week', startTime: '2026-01-12T09:00:00Z', endTime: '2026-01-12T10:00:00Z' }] },
  };
  const events = notifyEvents(data, { username: 'alice', name: 'Alice Example', now, timeZone: 'UTC' });
  const byId = Object.fromEntries(events.map((e) => [e.id, e]));
  assert.deepEqual(Object.keys(byId).sort(), ['alert:a1', 'approved:group/app!8:carol', 'assigned:ABC-1', 'meeting:Standup@2026-01-05T09:30:00Z', 'pipeline:group/app!8@' + SHA, 'ready:group/app!8', 'review:group/app!7'].sort());
  assert.deepEqual(byId['review:group/app!7'].o, ['mr', 'group/app!7']);
  assert.equal(byId['review:group/app!7'].v, 'mrs');
  assert.equal(byId['alert:a1'].p, 1);
  assert.equal(byId['meeting:Standup@2026-01-05T09:30:00Z'].at, Date.parse('2026-01-05T09:30:00Z'));
  assert.equal(byId['meeting:Standup@2026-01-05T09:30:00Z'].b, 'Starts at 09:30 · Bob Example');
  for (const e of events) assert.ok(NOTIFY_KINDS.some(([k]) => k === e.k), `${e.k} is a kind the settings offer`);
  const failed = notifyEvents({ mrs: { error: 'x' }, sprint: { error: 'x' }, alerts: { error: 'x' }, meetings: { error: 'x' } }, { username: 'alice', name: 'Alice Example', now, timeZone: 'UTC' });
  assert.deepEqual(failed, [], 'a failing source yields no events');
});

test('settings: one switch per event kind, the page carries the events, the data endpoint too', async () => {
  const html = settingsSection();
  for (const [k] of NOTIFY_KINDS) assert.match(html, new RegExp(`data-notify-kind="${k}"`));
  assert.match(html, /data-notify-on/);
  assert.match(html, /data-notify-prio/);
  assert.match(html, /data-notify-lead/);
  assert.match(serviceWorkerScript('/dashboard'), /notificationclick/);
  await withDashboard({}, async ({ base }) => {
    const { cookie } = await signIn(base);
    const page = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    assert.match(page, /data-events="\[\{&quot;id&quot;:&quot;review:group\/app!7&quot;/);
    assert.match(page, /data-settings/);
    assert.match(page, /href="\/approve\/dashboard#settings" data-view-to="settings"/, 'the account menu leads to the settings');
    const data = await (await fetch(`${base}/approve/dashboard/data`, { headers: { Cookie: cookie } })).json();
    assert.equal(data.events[0].id, 'review:group/app!7');
  });
});

/** Opens a push message as the browser would (RFC 8291): the payload the server sent, as JSON. */
function openPush(body, ua, auth) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
  const prkKey = hmac(auth, ua.computeSecret(asPublic));
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const decipher = crypto.createDecipheriv('aes-128-gcm', hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16), hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12));
  const data = body.subarray(21 + idlen);
  decipher.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
  assert.equal(plain[plain.length - 1], 2, 'one final record');
  return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'));
}

test('notification settings: unknown kinds and odd values fall back to the defaults', () => {
  assert.deepEqual(normalizeNotifySettings(null), { kinds: NOTIFY_DEFAULTS.kinds, prio: 'P2', lead: 5 });
  const s = normalizeNotifySettings({ kinds: { review: false, evil: true, alert: 'yes' }, prio: 'P9', lead: 7 });
  assert.equal(s.kinds.review, false);
  assert.equal(s.kinds.alert, true);
  assert.ok(!('evil' in s.kinds));
  assert.equal(s.prio, 'P2');
  assert.equal(s.lead, 5);
  assert.ok(wantsEvent({ k: 'alert', p: 2 }, s));
  assert.ok(!wantsEvent({ k: 'alert', p: 3 }, s), 'below the chosen priority');
  assert.ok(!wantsEvent({ k: 'review' }, s));
});

test('push: a browser subscribes with its settings, gets only what is new and asked for, and is forgotten on sign-out', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-push-'));
  const pushFile = path.join(dir, 'dashboard-push.json');
  const nodes = [node()];
  const alerts = [];
  const sources = { alerts: async () => ({ alerts, duty: [] }) };
  let firstKey = '';
  try {
    await withDashboard({ nodes, sources, pushFile }, async ({ base, server }) => {
      const { cookie } = await signIn(base);
      const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
      const key = /data-push-key="([A-Za-z0-9_-]+)"/.exec(html)[1];
      assert.equal(key, server.vapid.publicKey);
      firstKey = key;
      const csrf = /id="dash-csrf" value="([^"]+)"/.exec(html)[1];
      const ua = crypto.createECDH('prime256v1');
      ua.generateKeys();
      const auth = crypto.randomBytes(16);
      const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
      const post = (body, headers = { Origin: ORIGIN }) =>
        fetch(`${base}/approve/dashboard/push`, { method: 'POST', headers: { ...FORM, Accept: 'application/json', Cookie: cookie, ...headers }, body: new URLSearchParams(body).toString() });
      const settings = JSON.stringify({ kinds: { review: true, assigned: false }, prio: 'P1', lead: 5 });

      assert.equal((await post({ csrf: 'x', action: 'save', sub: JSON.stringify(sub), settings })).status, 403);
      assert.equal((await post({ csrf, action: 'save', sub: JSON.stringify(sub), settings }, { Origin: 'https://evil.example.com' })).status, 403);
      assert.equal((await post({ csrf, action: 'save', sub: JSON.stringify({ ...sub, endpoint: 'https://evil.example.com/x' }), settings })).status, 400, 'only real push services');
      assert.equal((await post({ csrf, action: 'save', sub: JSON.stringify(sub), settings })).status, 200);
      assert.equal(server.pushSubs.size, 1);

      const pushes = [];
      const mock = globalThis.fetch;
      globalThis.fetch = async (url, options = {}) => {
        if (String(url) !== sub.endpoint) return mock(url, options);
        pushes.push({ headers: options.headers, payload: openPush(options.body, ua, auth) });
        return new Response('', { status: 201 });
      };
      try {
        await server.pushTick();
        assert.equal(pushes.length, 0, 'the first round only records what is there');
        nodes.push(node({ iid: '9', title: 'New change', webUrl: `https://${GL}/group/app/-/merge_requests/9` }));
        alerts.push({ id: 'a1', priority: 'P1', message: 'Disk full', queue: 'On-call' }, { id: 'a2', priority: 'P3', message: 'Minor' });
        server.dashData.clear();
        server.dashSourceCache.clear();
        await server.pushTick();
        assert.deepEqual(pushes.map((p) => p.payload.id).sort(), ['alert:a1', 'review:group/app!9'], 'the P3 alert is below the chosen priority');
        const review = pushes.find((p) => p.payload.id === 'review:group/app!9');
        assert.deepEqual(review.payload.o, ['mr', 'group/app!9']);
        assert.equal(review.payload.v, 'mrs');
        assert.equal(pushes.find((p) => p.payload.id === 'alert:a1').headers.Urgency, 'high');
        await server.pushTick();
        assert.equal(pushes.length, 2, 'nothing twice');
      } finally {
        globalThis.fetch = mock;
      }

      const saved = fs.readFileSync(pushFile, 'utf8');
      assert.ok(!saved.includes('fcm.googleapis.com') && !saved.includes(server.vapid.privateKey), 'kept encrypted');
      assert.equal((fs.statSync(pushFile).mode & 0o777).toString(8), '600');

      const out = await fetch(`${base}/approve/dashboard/signout`, { method: 'POST', redirect: 'manual', headers: { ...FORM, Origin: ORIGIN, Cookie: cookie }, body: new URLSearchParams({ csrf: /name="csrf" value="([^"]+)" data-csrf/.exec(html)[1] }).toString() });
      assert.equal(out.status, 303);
      assert.equal(server.pushSubs.size, 0, 'the subscription ends with its session');
    });
    await withDashboard({ pushFile }, async ({ server }) => {
      assert.equal(server.vapid.publicKey, firstKey, 'the key pair survives a restart');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a replayed dashboard sign-in (Back through the GitLab consent page) continues to the dashboard', async () => {
  await withDashboard({}, async ({ base, seen }) => {
    const { location, cookie } = await signIn(base);
    const state = location.searchParams.get('state');
    assert.match(state, /^d\./, 'dashboard sign-ins are marked');
    const tokens = () => seen.filter((c) => c.url.endsWith('/oauth/token')).length;
    const before = tokens();
    const again = await fetch(`${base}/approve/oauth/callback?code=othercode&state=${encodeURIComponent(state)}`, { headers: { Cookie: cookie } });
    assert.equal(again.status, 200);
    assert.match(await again.text(), /http-equiv="refresh" content="0;url=\/approve\/dashboard"/);
    assert.equal(again.headers.get('set-cookie'), null, 'no session from a replay');
    assert.equal(tokens(), before, 'the replayed code is not redeemed');
    const unknown = await fetch(`${base}/approve/oauth/callback?code=x&state=unknown`);
    assert.equal(unknown.status, 400, 'any other unknown sign-in still fails');
    assert.match(await unknown.text(), /expired or was not started here/);
  });
});

test('every view is an address: views, the merge request filter and the detail panel go into the history', () => {
  const script = dashboardScript('/dashboard');
  assert.ok(script.includes('(overview|mrs|sprint|alerts|meetings|settings)'), 'all views, the settings too');
  assert.match(script, /history\.pushState/);
  assert.match(script, /addEventListener\('popstate',apply\)/);
  for (const k of ["'mr'", "'issue'", "'alert'", "q.set('f'"]) assert.ok(script.includes(k), k);
});

test('the Daily card: the HR WORKS team with who is away today, matched to the sprint assignees', () => {
  const ctx = { avatars: {}, now: Date.parse('2026-11-25T10:00:00Z'), timeZone: 'Europe/Berlin' };
  const leave = { data: {
    team: ['Alice Example', 'Bob Example', 'Jürgen Muster'],
    absences: [
      { name: 'Alice Example', category: 'Vacation', startDate: '2026-11-24', endDate: '2026-11-27' },
      { name: 'Bob Example', category: 'Sick', startDate: '2026-11-30', endDate: '2026-11-30' },
    ],
  } };
  const sprint = { data: { todo: [{ key: 'ABC-1', summary: 's', assignee: 'Muster, Juergen (extern)' }, { key: 'ABC-2', summary: 's', assignee: 'Jane Example' }], inProgress: [], inReview: [] } };
  const html = dailySection(leave, sprint, ctx);
  assert.match(html, /data-daily-to="Alice Example"[^>]*class="away away-leave"[\s\S]*?Vacation · until Fri 27 Nov/);
  assert.match(html, /data-daily-to="Bob Example" data-names="\[&quot;Bob Example&quot;\]"><img/, 'not away today, no tickets');
  assert.doesNotMatch(html, /Sick/, 'a later absence is not shown');
  assert.match(html, /data-daily-to="Jürgen Muster" data-names="\[&quot;Muster, Juergen \(extern\)&quot;\]"/);
  assert.doesNotMatch(html, /Jane Example/);
  assert.match(dailySection({ off: true }, sprint, ctx), /HR WORKS is not configured/);
  assert.match(dailySection({ pending: true }, sprint, ctx), /Reading HR WORKS/);
  assert.match(sprintSection(sprint, ctx), /data-assignee="Jane Example"/);
  assert.match(dashboardScript('/dashboard'), /function dailyApply/);
});

test('the Daily card sits above its neighbours, below the sticky header and its account menu', () => {
  assert.match(DASHBOARD_CSS, /\.box-daily\{overflow:visible!important;z-index:7\}/);
});

test('"Only mine" and picking yourself in the Daily card are one filter', () => {
  const ctx = { name: 'Alice Example', avatars: {}, now: Date.parse('2026-11-25T10:00:00Z'), timeZone: 'Europe/Berlin' };
  const sprint = { data: { todo: [{ key: 'ABC-1', summary: 's', assignee: 'Example, Alice' }], inProgress: [], inReview: [] } };
  const html = dailySection({ data: { team: ['Alice Example', 'Bob Example'], absences: [] } }, sprint, ctx);
  assert.match(html, /data-me data-daily-to="Alice Example"/);
  assert.equal((html.match(/data-me /g) || []).length, 1);
  assert.match(sprintSection(sprint, ctx), /<li class="tk mine"/, 'matched like the picker matches names');
  const script = dashboardScript('/dashboard');
  assert.match(script, /mine\?o\.hasAttribute\('data-me'\)/);
  assert.match(script, /sprintmine\(me\)/);
});

test('the details panel resizes, remembers its width and toggles between sidebar and dialog', () => {
  const script = dashboardScript('/dashboard');
  assert.match(script, /data-drawer-grip/, 'a grip to resize');
  assert.match(script, /tl-dw/, 'the width is remembered');
  assert.match(script, /tl-dmode/, 'the default mode is a stored preference');
  const settings = settingsSection();
  assert.match(settings, /data-drawer-pref/, 'the default is set in the settings');
  assert.match(settings, /<option value="dialog">/);
});

test('the on-call card runs shifts of one queue together when only a weekend lies between them', () => {
  const ctx = { name: 'Alice Example', now: Date.parse('2026-12-02T10:00:00Z'), timeZone: 'Europe/Berlin' };
  const sh = (start, end, name = 'Alice Example') => ({ name, email: '', start, end });
  const state = { data: { duty: [], shifts: [{ queue: 'Support', shifts: [
    sh('2026-11-30T08:00:00Z', '2026-12-04T16:00:00Z'),
    sh('2026-12-07T08:00:00Z', '2026-12-11T16:00:00Z'),
    sh('2026-12-21T08:00:00Z', '2026-12-25T16:00:00Z'),
  ] }] } };
  const html = oncallSection(state, ctx);
  assert.match(html, /<b>On duty<\/b> · Support until Fri 11 Dec/, 'the stretch ends after the second week');
  assert.match(html, /title="[^"]*Your next shift: Support, Mon 21 Dec/, 'the next shift is the one after it');
});

test('personal Jira and OpsGenie keys: used for that request only, cached apart from the shared account, never echoed', async () => {
  const seen = [];
  const sources = {
    sprint: async (keys) => {
      seen.push(keys ? { ...keys } : null);
      if (keys?.jira === 'bad-token-0000') throw Object.assign(new Error('Jira HTTP 401: nope'), { status: 401 });
      return { total: 1, todo: [{ key: 'ABC-1', summary: keys?.jira ? 'Seen with my key' : 'Seen with the shared account', assignee: 'Alice Example', status: 'To Do', url: '' }], inProgress: [], inReview: [] };
    },
  };
  await withDashboard({ sources }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const get = async (headers = {}) => {
      const r = await fetch(`${base}/approve/dashboard/data`, { headers: { Cookie: cookie, ...headers } });
      return { status: r.status, text: await r.text() };
    };
    const shared = await get();
    assert.match(shared.text, /Seen with the shared account/);
    assert.deepEqual(seen.at(-1), null, 'no keys without a header');
    const mine = await get({ 'X-TL-Jira-Key': 'my-personal-token-1234' });
    assert.match(mine.text, /Seen with my key/);
    assert.deepEqual(seen.at(-1), { jira: 'my-personal-token-1234' });
    assert.doesNotMatch(mine.text, /my-personal-token-1234/, 'the key is never sent back');
    const again = await get();
    assert.match(again.text, /Seen with the shared account/, 'the shared answer was not replaced by the personal one');
    const before = seen.length;
    await get({ 'X-TL-Jira-Key': 'my-personal-token-1234' });
    assert.equal(seen.length, before, 'the same key is answered from its own cache');
    const junk = await get({ 'X-TL-Jira-Key': 'no spaces allowed' });
    assert.match(junk.text, /Seen with the shared account/, 'a malformed key is ignored');
    const bad = await get({ 'X-TL-Jira-Key': 'bad-token-0000' });
    assert.match(bad.text, /your own Jira key was refused/);
  });
});

test('Settings: the personal key rows show the service logo and link to where a key is created', () => {
  const html = settingsSection({ jira: 'https://jira.example.com/secure/pats', opsgenie_oncall: 'javascript:alert(1)', opsgenie_support: 'https://og.example.com/teams/t2/integrations/create/api' });
  assert.equal((html.match(/class="byo-logo"/g) || []).length, 3, 'a logo per row: Jira and one OpsGenie key per team');
  assert.match(html, /data-byo="opsgenie_oncall"[\s\S]*?data-byo="opsgenie_support"[\s\S]*?https:\/\/og\.example\.com\/teams\/t2\/integrations\/create\/api/);
  assert.match(html, /<a class="byo-link" href="https:\/\/jira\.example\.com\/secure\/pats" target="_blank" rel="noopener noreferrer">Create a token/);
  assert.doesNotMatch(html, /javascript:/, 'only web links');
  assert.doesNotMatch(settingsSection(), /byo-link"/, 'no link without one configured');
});

test('Settings, Test button: the service is asked about the key the request brings, which is never kept or answered back', async () => {
  const asked = [];
  const sources = { testKey: async (service, keys) => { asked.push({ service, key: keys[service] }); return keys[service] === 'refused-key-000' ? { ok: false, text: 'Jira refused the key (HTTP 401).' } : { ok: true, text: 'Jira accepts the token.' }; } };
  await withDashboard({ sources }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    assert.equal((html.match(/<button[^>]*data-byo-test/g) || []).length, 3, 'a Test button per key row');
    const csrf = /id="dash-csrf" value="([^"]+)"/.exec(html)[1];
    const post = (service, key) => fetch(`${base}/approve/dashboard/test-key`, { method: 'POST', headers: { ...FORM, Accept: 'application/json', Cookie: cookie, Origin: ORIGIN, ...(key ? { 'X-TL-Jira-Key': key } : {}) }, body: new URLSearchParams({ csrf, service }).toString() });
    const ok = await post('jira', 'good-token-12345');
    assert.deepEqual(await ok.json(), { status: 'ok', text: 'Jira accepts the token.' });
    assert.deepEqual(asked, [{ service: 'jira', key: 'good-token-12345' }]);
    assert.equal((await (await post('jira', 'refused-key-000')).json()).status, 'failed');
    assert.equal((await post('jira', '')).status, 400, 'no key, no test');
    assert.equal((await post('other', 'good-token-12345')).status, 400, 'only known services');
    assert.equal(asked.length, 2);
  });
});

test('Jira descriptions render the brace form of bold and friends, and backtick code', () => {
  assert.equal(jiraWikiToHtml('{*}What happened{*}'), '<p><strong>What happened</strong></p>');
  // Monospace touching other text: Jira writes {{{}code{}}} (the braces of an empty pair), shown as <code>code</code>.
  assert.equal(jiraWikiToHtml('On {{{}host-1{}}}, {{plain}} and {{{}a.b/12{}}}.'), '<p>On <code>host-1</code>, <code>plain</code> and <code>a.b/12</code>.</p>');
  assert.equal(jiraWikiToHtml('{*}3. A change.\\{*}'), '<p><strong>3. A change.</strong></p>');
  assert.equal(jiraWikiToHtml('{_}it{_}alic and +under+ and `spec.x`'), '<p><em>it</em>alic and <ins>under</ins> and <code>spec.x</code></p>');
  assert.equal(jiraWikiToHtml('a - b - c, x*y*z, 2*3, C++'), '<p>a - b - c, x*y*z, 2*3, C++</p>');
});

test('ticket statuses get a colour by name, then by category', () => {
  const tones = Object.fromEntries(['Open', 'To Do', 'In Progress', 'In Review', 'Waiting for customer', 'Done', 'Solved', "Won't Fix", 'Reopened'].map((s) => [s, issueStatusTone(s)]));
  assert.deepEqual(tones, { Open: 'todo', 'To Do': 'todo', 'In Progress': 'run', 'In Review': 'review', 'Waiting for customer': 'warn', Done: 'ok', Solved: 'ok', "Won't Fix": 'bad', Reopened: 'todo' });
  assert.equal(issueStatusTone('Gamma', 'indeterminate'), 'run');
  assert.equal(issueStatusTone('Gamma', 'done'), 'ok');
  assert.equal(issueStatusTone('Gamma'), 'idle');
});

test('Settings: the YouTrack key row (logo, "Create a token" link) shows only with YouTrack configured', () => {
  const without = settingsSection({ jira: 'https://jira.example.com/secure/pats' });
  assert.doesNotMatch(without, /data-byo="youtrack"/, 'no YouTrack row without YouTrack');
  const html = settingsSection({ jira: 'https://jira.example.com/secure/pats', youtrack: 'https://yt.example.com/users/me?tab=account-security' });
  const row = /<div class="set-row" data-byo="youtrack">[\s\S]*?<\/div>/.exec(html)?.[0] || '';
  assert.match(row, /class="byo-logo" src="data:image\/png;base64,/, 'the YouTrack logo, embedded like the others');
  assert.match(row, /<a class="byo-link" href="https:\/\/yt\.example\.com\/users\/me\?tab=account-security" target="_blank" rel="noopener noreferrer">Create a token/);
  assert.match(row, /<b>YouTrack<\/b>/);
  assert.match(html, /reads Jira, YouTrack and OpsGenie with a shared account/);
  assert.match(dashboardScript('/approve/dashboard'), /youtrack:'X-TL-YouTrack-Key'/, 'the browser sends the key in its own header');
});

test('a visitor\'s own YouTrack key reaches the ticket panel and the Test button, and has its own cache', async () => {
  const reads = [];
  const sources = {
    sprint: async () => ({ total: 1, todo: [{ key: 'NEW-7', summary: 'S', assignee: 'Alice Example', status: 'Open' }], inProgress: [], inReview: [] }),
    issue: async (key, keys) => { reads.push(keys ? { ...keys } : null); return { key, summary: keys?.youtrack ? 'As me' : 'As the bot', status: 'Open', url: 'https://yt.example.com/issue/' + key }; },
    testKey: async (service, keys) => ({ ok: service === 'youtrack' && keys.youtrack === 'perm:good-token', text: 'YouTrack accepts the token.' }),
  };
  await withDashboard({ sources }, async ({ base }) => {
    const { cookie } = await signIn(base);
    const get = async (headers = {}) => (await fetch(`${base}/approve/dashboard/issue?key=NEW-7`, { headers: { Cookie: cookie, ...headers } })).json();
    assert.match((await get()).title, /As the bot/);
    assert.match((await get({ 'X-TL-YouTrack-Key': 'perm:good-token' })).title, /As me/, 'read with the visitor\'s key, not the bot\'s cached copy');
    assert.match((await get()).title, /As the bot/, 'the shared copy is not replaced by the personal one');
    assert.match((await get({ 'X-TL-YouTrack-Key': 'perm:other-token' })).title, /As me/);
    assert.deepEqual(reads, [null, { youtrack: 'perm:good-token' }, { youtrack: 'perm:other-token' }], 'two keys never share a cached answer');
    await get({ 'X-TL-YouTrack-Key': 'bad key with spaces' });
    assert.equal(reads.length, 3, 'a malformed key is ignored (the shared copy answers)');

    const html = await (await fetch(`${base}/approve/dashboard`, { headers: { Cookie: cookie } })).text();
    const csrf = /id="dash-csrf" value="([^"]+)"/.exec(html)[1];
    const post = (key) => fetch(`${base}/approve/dashboard/test-key`, { method: 'POST', headers: { ...FORM, Accept: 'application/json', Cookie: cookie, Origin: ORIGIN, ...(key ? { 'X-TL-YouTrack-Key': key } : {}) }, body: new URLSearchParams({ csrf, service: 'youtrack' }).toString() });
    assert.deepEqual(await (await post('perm:good-token')).json(), { status: 'ok', text: 'YouTrack accepts the token.' });
    assert.equal((await (await post('perm:other-token')).json()).status, 'failed');
    assert.equal((await post('')).status, 400, 'no key, no test');
  });
});
