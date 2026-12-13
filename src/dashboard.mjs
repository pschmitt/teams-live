// The dashboard: one signed-in page with the open merge requests of the configured GitLab group, the active
// sprint, the helpdesk tickets, the open alerts with who is on call, and the next meetings.
//
// Who may see it: a GitLab user who signs in (OAuth, the same application as the approval flow) and is an
// active member of the configured group (and, when `oauth.allowed_users` is set, on that list too). The merge
// requests are read with the visitor's own token, so nobody sees a merge request GitLab would hide from them.
// Sprint, alerts and meetings come from the bot's own accounts.
//
// Data in, HTML out, plus two small GitLab reads (membership and one GraphQL query). Every value that reaches
// the HTML goes through `escapeHtml`, every link through `safeLink` (GitLab host) or `webLink` (http(s) only).

import { GITHUB_MARK, avatarImg, escapeHtml, safeLink } from './approve-page.mjs';
import { approvalBadge } from './approval-badges.mjs';
import { SERVICE_ICONS } from './card-icons.mjs';
import { ciStatusIcon, ciStatusInfo } from './cards.mjs';

const GITLAB_TIMEOUT_MS = 20_000;
const MAX_MR_PAGES = 3;
const GUEST_ACCESS = 10;

/** http(s) links only (Jira, OpsGenie and Teams links come from the configuration, not from GitLab). */
export function webLink(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
  } catch {
    return '';
  }
}

/**
 * Plain text as HTML with its http(s) URLs as links (new tab, no referrer); everything else escaped. Trailing
 * punctuation that ends a sentence or closes a bracket stays outside the link.
 */
export function linkify(text) {
  const value = String(text ?? '');
  let out = '';
  let last = 0;
  for (const m of value.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    let raw = m[0];
    const count = (c) => raw.split(c).length - 1;
    while (/[.,;:!?\]}]$/.test(raw) || (raw.endsWith(')') && count(')') > count('('))) raw = raw.slice(0, -1);
    const href = webLink(raw);
    out += escapeHtml(value.slice(last, m.index));
    out += href ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(raw)}</a>` : escapeHtml(raw);
    last = m.index + raw.length;
  }
  return out + escapeHtml(value.slice(last));
}

async function gitlabRequest(host, token, path, { method = 'GET', body = null } = {}) {
  const response = await fetch(`https://${host}/api/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(GITLAB_TIMEOUT_MS),
  });
  if (!response.ok) {
    const error = new Error(`GitLab returned HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

/** Whether the user is an active member of the group (directly or through a parent group), asked with their token. */
export async function isGroupMember(host, token, group, userId) {
  if (!group || !userId) return false;
  try {
    const member = await gitlabRequest(host, token, `v4/groups/${encodeURIComponent(group)}/members/all/${encodeURIComponent(userId)}`);
    return member?.state === 'active' && Number(member?.access_level) >= GUEST_ACCESS;
  } catch {
    return false;
  }
}

const MRS_QUERY = `query($group: ID!, $after: String) {
  group(fullPath: $group) {
    mergeRequests(state: opened, includeSubgroups: true, first: 100, after: $after, sort: UPDATED_DESC) {
      pageInfo { hasNextPage endCursor }
      nodes {
        iid title webUrl draft updatedAt sourceBranch targetBranch diffHeadSha detailedMergeStatus
        approved approvalsRequired approvalsLeft
        project { fullPath }
        author { username name bot }
        reviewers { nodes { username } }
        approvedBy { nodes { username name } }
        headPipeline { status }
        userPermissions { canApprove canMerge }
      }
    }
  }
}`;

const lower = (value) => String(value ?? '').toLowerCase();

/** The open merge requests of the group as the user sees them, newest activity first. One query per 100. */
export async function fetchGroupMrs(host, token, group) {
  const mrs = [];
  let after = null;
  for (let page = 0; page < MAX_MR_PAGES; page++) {
    const answer = await gitlabRequest(host, token, 'graphql', { method: 'POST', body: { query: MRS_QUERY, variables: { group, after } } });
    if (Array.isArray(answer?.errors) && answer.errors.length) throw new Error('GitLab could not list the merge requests');
    const conn = answer?.data?.group?.mergeRequests;
    if (!conn) break;
    for (const n of conn.nodes || []) mrs.push(normalizeMr(n));
    if (!conn.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return mrs;
}

export function normalizeMr(n) {
  return {
    project: n.project?.fullPath || '',
    iid: Number(n.iid),
    title: String(n.title || ''),
    url: n.webUrl || '',
    draft: n.draft === true,
    updatedAt: n.updatedAt || '',
    source: n.sourceBranch || '',
    target: n.targetBranch || '',
    sha: n.diffHeadSha || '',
    mergeStatus: lower(n.detailedMergeStatus),
    approved: n.approved === true,
    required: Number.isFinite(n.approvalsRequired) ? n.approvalsRequired : null,
    left: Number.isFinite(n.approvalsLeft) ? n.approvalsLeft : null,
    author: { username: n.author?.username || '', name: n.author?.name || n.author?.username || '', bot: n.author?.bot === true },
    reviewers: (n.reviewers?.nodes || []).map((r) => lower(r.username)).filter(Boolean),
    approvedBy: (n.approvedBy?.nodes || []).map((u) => ({ username: lower(u.username), name: u.name || u.username })).filter((u) => u.username),
    pipeline: lower(n.headPipeline?.status),
    canApprove: n.userPermissions?.canApprove === true,
    canMerge: n.userPermissions?.canMerge === true,
  };
}

/**
 * The merge requests of the group that name a Jira ticket in their title or description, in any state, read with
 * the visitor's token: `{ref, project, iid, title, url, state, draft}`. GitLab's search is fuzzy, so only those that
 * really carry the key (as a word, in the title, description or branch) are kept.
 */
export async function searchIssueMrs(host, token, group, key) {
  const query = new URLSearchParams({ search: key, in: 'title,description', scope: 'all', state: 'all', per_page: '20', order_by: 'updated_at' });
  const found = await gitlabRequest(host, token, `v4/groups/${encodeURIComponent(group)}/merge_requests?${query}`);
  const word = new RegExp(`(^|[^A-Za-z0-9])${key.replace(/[^A-Za-z0-9-]/g, '')}(?![0-9])`, 'i');
  return (Array.isArray(found) ? found : [])
    .filter((mr) => word.test(`${mr.title || ''}\n${mr.description || ''}\n${mr.source_branch || ''}`))
    .map((mr) => {
      const ref = mr.references?.full || '';
      return { ref, project: ref.replace(/!\d+$/, ''), iid: mr.iid, title: mr.title || '', url: mr.web_url || '', state: mr.state || '', draft: Boolean(mr.draft || mr.work_in_progress) };
    });
}

/** One merge request for the detail panel, read with the visitor's token: itself, its approvals, its pipeline's jobs. */
export async function fetchMrDetail(host, token, project, iid) {
  const base = `v4/projects/${encodeURIComponent(project)}/merge_requests/${encodeURIComponent(iid)}`;
  const [mr, approvals, diffs] = await Promise.all([
    gitlabRequest(host, token, base),
    gitlabRequest(host, token, `${base}/approvals`).catch(() => null),
    // GitLab 15.7+ lists the file diffs page by page; older versions only have /changes.
    gitlabRequest(host, token, `${base}/diffs?per_page=${MAX_DIFF_FILES}`)
      .catch(() => gitlabRequest(host, token, `${base}/changes`).then((c) => c?.changes))
      .catch(() => null),
  ]);
  let jobs = [];
  if (mr?.head_pipeline?.id) {
    jobs = await gitlabRequest(host, token, `v4/projects/${encodeURIComponent(project)}/pipelines/${encodeURIComponent(mr.head_pipeline.id)}/jobs?per_page=100`).catch(() => []);
  }
  return { mr, approvals, jobs: Array.isArray(jobs) ? jobs : [], diffs: Array.isArray(diffs) ? diffs : null };
}

// The diff viewer of the merge request panel: at most this many files and lines, the rest is left to GitLab.
const MAX_DIFF_FILES = 100;
const MAX_DIFF_LINES_PER_FILE = 1500;
const MAX_DIFF_LINES = 8000;

/** One file's unified diff as rows with the old and new line numbers, like GitLab's inline view. */
function diffRows(lines) {
  let o = 0;
  let n = 0;
  return lines
    .map((l) => {
      const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
      if (h) {
        o = Number(h[1]);
        n = Number(h[2]);
        return `<tr class="dl-hunk"><td class="ln"></td><td class="ln"></td><td class="dc">${escapeHtml(l)}</td></tr>`;
      }
      if (l.startsWith('\\')) return `<tr class="dl-meta"><td class="ln"></td><td class="ln"></td><td class="dc">${escapeHtml(l)}</td></tr>`;
      const kind = l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : 'ctx';
      const ol = kind === 'add' ? '' : o++;
      const nl = kind === 'del' ? '' : n++;
      return `<tr class="dl-${kind}"><td class="ln">${ol}</td><td class="ln">${nl}</td><td class="dc"><span class="dm">${kind === 'add' ? '+' : kind === 'del' ? '−' : ' '}</span>${escapeHtml(l.slice(1)) || ' '}</td></tr>`;
    })
    .join('');
}

/**
 * The file diffs of a merge request: a file selector on top (with the totals, previous and next) and the diff of
 * the selected file below it. Everything escaped; '' when GitLab gave no diffs.
 */
export function diffsSection(diffs, url, { forge = 'GitLab', filesPath = '/diffs' } = {}) {
  if (!Array.isArray(diffs)) return '';
  if (!diffs.length) return '<h3 class="dsub">Changes</h3><p class="note">No changes.</p>';
  let budget = MAX_DIFF_LINES;
  let addAll = 0;
  let delAll = 0;
  const files = diffs.slice(0, MAX_DIFF_FILES).map((f) => {
    const path = f.renamed_file && f.old_path !== f.new_path ? `${f.old_path} → ${f.new_path}` : f.new_path || f.old_path || '';
    const lines = String(f.diff || '').replace(/\n$/, '').split('\n');
    let add = 0;
    let del = 0;
    for (const l of lines) {
      if (l.startsWith('+')) add++;
      else if (l.startsWith('-')) del++;
    }
    addAll += add;
    delAll += del;
    const tag = f.new_file ? 'added' : f.deleted_file ? 'deleted' : f.renamed_file ? 'renamed' : '';
    let body;
    if (f.too_large || f.collapsed || (!f.diff && !f.new_file && !f.deleted_file)) body = `<p class="note dnote">This diff is too large or binary. See it in ${forge}.</p>`;
    else if (!f.diff) body = '<p class="note dnote">Empty file.</p>';
    else if (lines.length > MAX_DIFF_LINES_PER_FILE || lines.length > budget) body = `<p class="note dnote">Too long to show here. See it in ${forge}.</p>`;
    else {
      budget -= lines.length;
      body = `<div class="diff-scroll"><table class="diff"><tbody>${diffRows(lines)}</tbody></table></div>`;
    }
    return { path, tag, add, del, body };
  });
  const label = (f) => `${f.path}${f.tag ? ` (${f.tag})` : ''}  +${f.add} −${f.del}`;
  // The file picker: a list in the dashboard's style (folder muted, file name bold, the change counts in colour);
  // the hidden select underneath keeps the chosen file for the arrows and a refresh.
  const select = `<select class="dsel" data-diff-sel aria-label="File" hidden>${files.map((f, i) => `<option value="${i}">${escapeHtml(label(f))}</option>`).join('')}</select>`;
  const fileHtml = (f) => {
    const cut = f.path.lastIndexOf('/');
    return `<span class="fn">${cut >= 0 ? `<i>${escapeHtml(f.path.slice(0, cut + 1))}</i>` : ''}<b>${escapeHtml(f.path.slice(cut + 1))}</b></span>${f.tag ? `<span class="dtag">${escapeHtml(f.tag)}</span>` : ''}<span class="dstat"><span class="dadd">+${f.add}</span> <span class="ddel">−${f.del}</span></span>`;
  };
  const picker = `<div class="dpick" data-diff-pick><button type="button" class="dpick-btn" data-diff-open aria-haspopup="listbox" aria-expanded="false" aria-label="File"><span class="dpick-cur" data-diff-cur>${fileHtml(files[0])}</span>${ICONS.down}</button><ul class="dpick-list" role="listbox" data-diff-list hidden>${files.map((f, i) => `<li role="option" tabindex="-1" data-diff-to="${i}" aria-selected="${i === 0}">${fileHtml(f)}</li>`).join('')}</ul></div>`;
  const nav = files.length > 1 ? `<button type="button" class="tool" data-diff-step="-1" aria-label="Previous file" title="Previous file">‹</button><button type="button" class="tool" data-diff-step="1" aria-label="Next file" title="Next file">›</button>` : '';
  const panes = files
    .map((f, i) => `<div class="dpane" data-diff-pane="${i}"${i ? ' hidden' : ''}>${f.body}</div>`)
    .join('');
  const more = diffs.length > MAX_DIFF_FILES ? `<p class="note">${diffs.length - MAX_DIFF_FILES} more file(s)${url ? ` in <a href="${escapeHtml(url)}${filesPath}" target="_blank" rel="noopener noreferrer">${forge}</a>` : ''}.</p>` : '';
  const head = `<h3 class="dsub">Changes <span class="dsum">${diffs.length} file${diffs.length === 1 ? '' : 's'} · <span class="dadd">+${addAll}</span> <span class="ddel">−${delAll}</span></span></h3>`;
  return `${head}<div class="diffs" data-diffs><div class="dbar">${select}${picker}${nav}</div>${panes}</div>${more}`;
}

/** Bot-made merge requests (Renovate, service accounts, dependency updates): the same rules as `/mrs`. */
export function isBotMr(mr) {
  const username = lower(mr.author?.username);
  const name = lower(mr.author?.name);
  const title = lower(mr.title);
  return (
    mr.author?.bot === true ||
    ['renovate', 'bot', 'service'].some((w) => username.includes(w) || name.includes(w)) ||
    username.startsWith('sa_') ||
    ['chore(deps', 'update dependency', 'update module', 'pin dependency', 'lock file maintenance'].some((p) => title.startsWith(p))
  );
}

/** Which filters a merge request belongs to, for the signed-in user. */
export function mrFilters(mr, username) {
  const me = lower(username);
  const mine = lower(mr.author.username) === me;
  const approvedByMe = mr.approvedBy.some((u) => u.username === me);
  const f = [isBotMr(mr) ? 'bots' : 'human'];
  if (mine) f.push('mine');
  if (!mine && !mr.draft && !approvedByMe && mr.reviewers.includes(me)) f.push('review');
  if (mr.draft) f.push('draft');
  return f;
}

/** "5 min", "3 h", "2 d": how long ago, short. */
export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

// --- pictures (inline: the CSP allows no images from elsewhere) ---

const svg = (d, cls = 'di') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${d}</svg>`;
/** GitLab's own icons (@gitlab/svgs, MIT): 16px, one filled path in the current colour. */
const glIcon = (d) => `<svg class="gli" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="${d}"/></svg>`;
/** The state of a merge request as GitLab draws it. */
export const MR_STATE_ICONS = {
  open: glIcon('M10.34 1.22a.75.75 0 00-1.06 0L7.53 2.97 7 3.5l.53.53 1.75 1.75a.75.75 0 101.06-1.06l-.47-.47h.63c.69 0 1.25.56 1.25 1.25v4.614a2.501 2.501 0 101.5 0V5.5a2.75 2.75 0 00-2.75-2.75h-.63l.47-.47a.75.75 0 000-1.06zM13.5 12.5a1 1 0 11-2 0 1 1 0 012 0zm-9 0a1 1 0 11-2 0 1 1 0 012 0zm1.5 0a2.5 2.5 0 11-3.25-2.386V5.886a2.501 2.501 0 111.5 0v4.228A2.501 2.501 0 016 12.5zm-1.5-9a1 1 0 11-2 0 1 1 0 012 0z'),
  merged: glIcon('M5.5 3.5a1 1 0 11-2 0 1 1 0 012 0zm-.044 2.31a2.5 2.5 0 10-1.706.076v4.228a2.501 2.501 0 101.5 0V8.373a5.735 5.735 0 003.86 1.864 2.501 2.501 0 10.01-1.504 4.254 4.254 0 01-3.664-2.922zM11.5 10.5a1 1 0 100-2 1 1 0 000 2zm-6 2a1 1 0 11-2 0 1 1 0 012 0z'),
  closed: glIcon('M1.22 1.22a.75.75 0 011.06 0L3.5 2.44l1.22-1.22a.75.75 0 011.06 1.06L4.56 3.5l1.22 1.22a.75.75 0 01-1.06 1.06L3.5 4.56 2.28 5.78a.75.75 0 01-1.06-1.06L2.44 3.5 1.22 2.28a.75.75 0 010-1.06zM7.5 3.5a.75.75 0 01.75-.75h2.25a2.75 2.75 0 012.75 2.75v4.614a2.501 2.501 0 11-1.5 0V5.5c0-.69-.56-1.25-1.25-1.25H8.25a.75.75 0 01-.75-.75zm5 10a1 1 0 100-2 1 1 0 000 2zm-8-1a1 1 0 11-2 0 1 1 0 012 0zm1.5 0a2.5 2.5 0 11-3.25-2.386V7.75a.75.75 0 011.5 0v2.364A2.501 2.501 0 016 12.5z'),
  draft: glIcon('M14.287.303a1 1 0 111.415 1.414l-.707.708L13.58 1.01l.707-.707zm0 2.829l-6.873 6.873H6V8.59l6.873-6.874 1.415 1.415zM3 13.5a.5.5 0 01-.5-.5V3a.5.5 0 01.5-.5h6.25a.75.75 0 000-1.5H3a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2V6.75a.75.75 0 00-1.5 0V13a.5.5 0 01-.5.5H3z'),
  locked: glIcon('M4 5a4 4 0 118 0v1h1a1 1 0 011 1v7a1 1 0 01-1 1H3a1 1 0 01-1-1V7a1 1 0 011-1h1V5zm6.5 0v1h-5V5a2.5 2.5 0 015 0zm-7 2.5v6h9v-6h-9zM9 12V9H7v3h2z'),
};

export const ICONS = {
  overview: svg('<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>'),
  mrs: svg('<circle cx="6" cy="5" r="2.2"/><circle cx="6" cy="19" r="2.2"/><circle cx="18" cy="19" r="2.2"/><path d="M6 7.2v9.6M18 16.8V9a3 3 0 0 0-3-3h-4"/><path d="M13 3.8L10.8 6 13 8.2"/>'),
  sprint: svg('<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9.5 4v16M14.5 4v16"/>'),
  daily: svg('<circle cx="9" cy="8" r="3.5"/><path d="M3 20c0-3.5 2.7-5.5 6-5.5s6 2 6 5.5M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14.8c1.8.8 3 2.5 3 5.2"/>'),
  helpdesk: svg('<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.5"/><path d="M6 6l3.5 3.5M18 6l-3.5 3.5M6 18l3.5-3.5M18 18l-3.5-3.5"/>'),
  alerts: svg('<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/>'),
  meetings: svg('<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  cross: svg('<path d="M7 7l10 10M17 7L7 17"/>'),
  run: svg('<path d="M12 3a9 9 0 1 0 9 9"/>', 'di spin'),
  clock: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
  oncall: svg('<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a1 1 0 0 1-1 1A16 16 0 0 1 4 5a1 1 0 0 1 1-1z"/>'),
  teamleave: svg('<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4M8 14h3M13 14h3M8 17h3"/>'),
  leave: svg('<path d="M12 3v18M12 3a8 8 0 0 0-8 8h16a8 8 0 0 0-8-8z"/><path d="M8 21h8"/>'),
  up: svg('<path d="M6 14l6-6 6 6"/>'),
  prev: svg('<path d="M14 6l-6 6 6 6"/>'),
  person: svg('<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>'),
  next: svg('<path d="M10 6l6 6-6 6"/>'),
  down: svg('<path d="M6 10l6 6 6-6"/>'),
  merge: svg('<circle cx="6" cy="5" r="2.2"/><circle cx="6" cy="19" r="2.2"/><circle cx="18" cy="12" r="2.2"/><path d="M6 7.2v9.6M6 7.2c0 3 2.5 4.8 9.8 4.8"/>'),
  thumb: svg('<path d="M7 11v9H4v-9zM7 11l4-8a2 2 0 0 1 2 2v4h5.5a2 2 0 0 1 2 2.3l-1.2 7A2 2 0 0 1 17.3 20H7"/>'),
  video: svg('<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3"/>'),
  ext: svg('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
  ticket: svg('<path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  todialog: svg('<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><rect x="7.5" y="8.5" width="9" height="7" rx="1"/>', 'di ic-todlg'),
  tosidebar: svg('<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M14.5 4.5v15"/>', 'di ic-tosb'),
  undo: svg('<path d="M4 9h11a5 5 0 0 1 0 10h-4"/><path d="M8 5L4 9l4 4"/>'),
  bolt: svg('<path d="M13 3L5 13.5h6L10 21l8-10.5h-6z"/>'),
  hide: svg('<path d="M3 3l18 18M10.6 6.1A9.8 9.8 0 0 1 12 6c5 0 8.5 4.4 9.5 6-.5.8-1.4 2-2.7 3.2M6.6 6.6C4.6 7.9 3.2 9.8 2.5 12c1 1.6 4.5 6 9.5 6 1.6 0 3-.4 4.3-1.1M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'),
  edit: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>'),
  grip: svg('<circle cx="9" cy="6" r="1.2"/><circle cx="15" cy="6" r="1.2"/><circle cx="9" cy="12" r="1.2"/><circle cx="15" cy="12" r="1.2"/><circle cx="9" cy="18" r="1.2"/><circle cx="15" cy="18" r="1.2"/>'),
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>'),
  offline: svg('<path d="M3 3l18 18M8.5 16.5a5 5 0 0 1 7 0M5 13a10 10 0 0 1 5-2.7M19 13a10 10 0 0 0-2.4-1.6M2 9.5a15 15 0 0 1 6-3.3M22 9.5A15 15 0 0 0 12 5.5"/><circle cx="12" cy="20" r=".8"/>'),
  refresh: svg('<path d="M20 11a8 8 0 0 0-14.6-4.5M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5M20 20v-4h-4"/>'),
  collapse: svg('<path d="M11 7l-5 5 5 5M18 7l-5 5 5 5"/>'),
  signout: svg('<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10"/>'),
  phone: svg('<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a1 1 0 0 1-1 1A16 16 0 0 1 4 5a1 1 0 0 1 1-1z"/>'),
  bell: svg('<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/><path d="M3 7a9 9 0 0 1 2.5-3.5M21 7a9 9 0 0 0-2.5-3.5"/>'),
  settings: svg('<circle cx="12" cy="12" r="3"/><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7"/><circle cx="12" cy="12" r="6.5"/>'),
};


/** An embedded picture descriptor (`{url}`) as an <img>, or ''. Only data: images (the CSP allows nothing else). */
function img(desc, label, height, cls) {
  const url = desc?.url;
  if (typeof url !== 'string' || !/^data:image\/(png|jpeg|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(url)) return '';
  const width = desc.width && desc.height ? Math.round((desc.width * height) / desc.height) : height;
  return `<img class="${cls}" src="${escapeHtml(url)}" width="${width}" height="${height}" alt="${escapeHtml(label)}" title="${escapeHtml(label)}">`;
}

/** The pipeline as GitLab's own status icon (the one on the Teams card), with its state as the tooltip. */
function pipelineIcon(status) {
  if (!status) return '<span class="ci-none" title="No pipeline"></span>';
  return img(ciStatusIcon(status), `Pipeline: ${ciStatusInfo(status).label}`, 16, 'ci-ic') || `<span class="ci-none" title="Pipeline: ${escapeHtml(status)}"></span>`;
}

// --- sections ---

const FILTERS = [
  ['review', 'Needs my review'],
  ['mine', 'Mine'],
  ['human', 'Human'],
  ['bots', 'Bots'],
];

/** The default filter: what waits for the user when anything does, else everything made by people. */
export function defaultFilter(mrs, username) {
  return mrs.some((mr) => mrFilters(mr, username).includes('review')) ? 'review' : 'human';
}

/** The inline Approve button for a listed merge request, or '' (approved already, not allowed, draft, failed pipeline). */
export function approveButton(mr, username) {
  const me = lower(username);
  const filters = mrFilters(mr, username);
  if (mr.approvedBy.some((u) => u.username === me)) return '';
  if (!(filters.includes('review') || (mr.canApprove && !filters.includes('mine') && !mr.draft))) return '';
  if (!(mr.canApprove && mr.sha && mr.pipeline !== 'failed')) return '';
  return `<button class="btn btn-secondary btn-sm" type="button" data-approve data-project="${escapeHtml(mr.project)}" data-iid="${escapeHtml(mr.iid)}" data-sha="${escapeHtml(mr.sha)}" aria-label="Approve ${escapeHtml(mr.project)}!${escapeHtml(mr.iid)}">${ICONS.thumb}Approve</button>`;
}

/**
 * Why the dashboard cannot approve a listed merge request or pull request although it waits for an approval, as a
 * sentence for the visitor; '' when it can, or when no approval is theirs to give (own, draft, approved by them).
 */
export function approveBlockedReason(mr, username) {
  const me = lower(username);
  if (mr.draft || lower(mr.author?.username) === me || mr.approvedBy.some((u) => u.username === me)) return '';
  if (mr.provider === 'github') return 'The dashboard has read-only access to GitHub: approve this pull request on GitHub.';
  if (!mr.canApprove) return 'GitLab does not allow you to approve this merge request.';
  if (mr.pipeline === 'failed') return 'The pipeline failed: approving is off until it passes. GitLab itself may still let you approve.';
  if (!mr.sha) return 'GitLab did not report the head commit: approve this merge request in GitLab.';
  return '';
}

/** The Approve button greyed out, for a row that cannot be approved here (the reason is its tooltip). */
function blockedApproveButton(reason) {
  return `<span class="appr-off" title="${escapeHtml(reason)}"><button class="btn btn-secondary btn-sm" type="button" disabled aria-label="${escapeHtml(`Approve (unavailable): ${reason}`)}">${ICONS.thumb}Approve</button></span>`;
}

/**
 * The approval control of a listed row: `button` (Approve, greyed out when it cannot be done here, or '') and
 * `warning`, the reason in words for the detail panel.
 */
export function approveControl(mr, username) {
  const reason = approveBlockedReason(mr, username);
  if (!reason) return { button: approveButton(mr, username), warning: '' };
  return { button: blockedApproveButton(reason), warning: `<span class="appr-why">⚠️ ${escapeHtml(reason)}</span>` };
}

/**
 * The inline Merge button of a listed merge request, or '' unless merging is on (`merge`) and GitLab reports
 * it as mergeable for the visitor right now. The head commit is bound to the button; the server checks again.
 */
export function mergeButton(mr, { merge = false } = {}) {
  if (!merge || mr.draft || !mr.canMerge || !mr.sha || mr.mergeStatus !== 'mergeable') return '';
  return mergeButtonHtml(mr.project, mr.iid, mr.sha);
}

function mergeButtonHtml(project, iid, sha) {
  return `<button class="btn btn-sm" type="button" data-merge data-project="${escapeHtml(project)}" data-iid="${escapeHtml(iid)}" data-sha="${escapeHtml(sha)}" aria-label="Merge ${escapeHtml(project)}!${escapeHtml(iid)}">${ICONS.merge}Merge</button>`;
}

/** The identity of a listed merge request or pull request: `group/app!12`, on GitHub `owner/repo#12`. */
const mrKey = (mr) => `${mr.project}${mr.provider === 'github' ? '#' : '!'}${mr.iid}`;

/** The GitHub icon in front of a pull request's reference; GitLab is the usual forge and goes unmarked. */
const GITHUB_BADGE = `<span class="forge" role="img" aria-label="GitHub pull request" title="GitHub pull request">${GITHUB_MARK.replace('width="16" height="16"', 'width="13" height="13"')}</span>`;

function mrRow(mr, { username, host, avatars, now, merge }) {
  const github = mr.provider === 'github';
  const noun = github ? 'GitHub' : 'GitLab';
  const key = mrKey(mr);
  const me = lower(username);
  const filters = mrFilters(mr, username);
  const url = github ? webLink(mr.url) : safeLink(mr.url, host);
  const projectUrl = url ? url.replace(github ? /\/pull\/\d+.*$/ : /\/-\/merge_requests\/\d+.*$/, '') : '';
  const approvedByMe = mr.approvedBy.some((u) => u.username === me);
  const given = mr.approvedBy.length;
  const required = mr.required ?? 0;
  // The approval badge of the Teams card ("Approved", "1 of 2 Approvals", "Not approved yet"); who approved in its tooltip.
  const names = mr.approvedBy.map((u) => (u.username === me ? 'you' : u.name));
  // Without approval rules GitLab calls every merge request approved; like the cards, it then takes one approver.
  const state = required > 0 ? mr.approved || given >= required : given > 0;
  const badgeLabel = `${state ? 'Approved' : required > 0 ? `${given} of ${required} approvals` : 'Not approved yet'}${names.length ? ` (by ${names.join(', ')})` : ''}`;
  const badge = img(approvalBadge({ approved: state, approvalsGiven: given, approvalsRequired: required }), badgeLabel, 18, 'appr-badge');
  // A row only greys the button out (the reason is its tooltip); the detail panel says it in words.
  const { button } = approveControl(mr, username);
  const action = button + (github ? '' : mergeButton(mr, { merge }));
  // The title opens the detail panel (the row's click); the small icon next to it goes straight to GitLab.
  const open = url ? `<a class="mr-ext" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="Open in ${noun}" aria-label="Open ${escapeHtml(key)} in ${noun}">${ICONS.ext}</a>` : '';
  const title = `${mr.draft ? '<span class="pill pill-draft">Draft</span>' : ''}<span class="tt">${escapeHtml(mr.title)}</span>${open}`;
  const number = `${github ? '#' : '!'}${escapeHtml(mr.iid)}`;
  const ref = projectUrl ? `<a class="muted-link" href="${escapeHtml(projectUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(mr.project)}</a>${number}` : `${escapeHtml(mr.project)}${number}`;
  // Pull requests cannot be selected: the bulk actions are GitLab's. Their box is there, greyed out.
  const select = github
    ? `<label class="mrsel mrsel-off" title="Pull requests cannot be selected: the bulk actions are for GitLab merge requests."><input type="checkbox" disabled aria-label="${escapeHtml(`Select ${key} (unavailable)`)}"></label>`
    : `<label class="mrsel" title="Select (Shift+click: a range)"><input type="checkbox" data-sel="${escapeHtml(key)}" aria-label="${escapeHtml(`Select ${key}`)}"></label>`;
  const attrs = `<li class="mrrow${github ? ' mrrow-github' : ''}" data-f="${filters.join(' ')}" data-key="${escapeHtml(key)}" data-mr="${escapeHtml(key)}" tabindex="0" aria-label="${escapeHtml(`Details of ${key}: ${mr.title}`)}">${select}`;
  return (
    attrs +
    `${avatarImg(mr.author.name, avatars)}` +
    `<div class="mrmain"><span class="t">${title}</span><span class="m">${(mr.issues || []).map((k) => `<button type="button" class="tchip" data-issue="${escapeHtml(k)}" title="Preview ${escapeHtml(k)}">${ICONS.ticket}${escapeHtml(k)}</button>`).join('')}${github ? GITHUB_BADGE : ''}<span>${ref}</span><span>· ${personRef(mr.author.name, avatars, { avatar: false })}</span><span>· ${escapeHtml(ago(mr.updatedAt, now))}</span></span></div>` +
    `<div class="mrside">${pipelineIcon(mr.pipeline)}${badge}${action}</div>` +
    '</li>'
  );
}

export function mrsSection(state, ctx) {
  if (state.error) return `<p class="empty">${escapeHtml(state.error)}</p>`;
  const mrs = state.items || [];
  const rows = mrs.map((mr) => mrRow(mr, ctx)).join('');
  const empties = FILTERS.map(([k]) => `<li class="empty only-${k}">${k === 'review' ? 'Nothing waits for your review.' : k === 'mine' ? 'You have no open merge requests.' : 'No open merge requests.'}</li>`).join('');
  const bulkBar = `<div class="mrbulk" data-bulk hidden><b data-bulk-n></b><span class="sp"></span><button type="button" class="btn btn-secondary btn-sm" data-bulk-approve>${ICONS.thumb}Approve <span class="n" data-bulk-c></span></button><button type="button" class="btn btn-sm" data-bulk-merge>${ICONS.merge}Merge <span class="n" data-bulk-c></span></button><button type="button" class="btn btn-secondary btn-sm" data-bulk-clear>Clear</button></div>`;
  const warning = state.warning ? `<p class="empty">${escapeHtml(state.warning)}</p>` : '';
  return `${bulkBar}${warning}<ul class="mrlist">${rows}${empties}</ul>`;
}

const SPRINT_COLUMNS = [
  ['todo', 'To do'],
  ['inProgress', 'In progress'],
  ['inReview', 'In review'],
];

export function sprintSection(state, ctx) {
  if (state.error) return `<p class="empty">${escapeHtml(state.error)}</p>`;
  const sprint = state.data || {};
  const all = SPRINT_COLUMNS.flatMap(([k]) => sprint[k] || []);
  if (!all.length) return '<p class="empty">No open tickets in the active sprint.</p>';
  const me = lower(ctx.name);
  const counts = SPRINT_COLUMNS.map(([k]) => (sprint[k] || []).length);
  const cols = SPRINT_COLUMNS.map(([k, label]) => {
    const tickets = (sprint[k] || []).map((t) => {
      const url = webLink(t.url);
      const mine = me && sameName(t.assignee, ctx.name);
      const key = escapeHtml(t.key);
      return `<li class="tk${mine ? ' mine' : ''}" data-key="${escapeHtml(t.key)}" data-issue="${escapeHtml(t.key)}" role="button" tabindex="0" aria-label="${escapeHtml(`${t.key}: ${t.summary}`)}" data-assignee="${escapeHtml(t.assignee || '')}"><span class="key">${key}<span>${escapeHtml(t.status || '')}</span></span><span class="sum">${escapeHtml(t.summary)}</span><span class="who">${personRef(t.assignee || 'Unassigned', ctx.avatars)}</span></li>`;
    });
    const mine = (sprint[k] || []).filter((t) => me && sameName(t.assignee, ctx.name)).length;
    return `<div class="col" data-col="${k}"><h4>${label}<span data-col-count><span class="n-all">${tickets.length}</span><span class="n-mine">${mine}</span><span class="n-daily"></span></span></h4><ul>${tickets.join('') || '<li class="none">Nothing here</li>'}</ul></div>`;
  }).join('');
  const bulkBar = `<div class="mrbulk" data-tbulk hidden><b data-tbulk-n></b><span class="sp"></span><span class="note">Move to</span>${SPRINT_COLUMNS.map(([k, label]) => `<button type="button" class="btn btn-secondary btn-sm" data-tbulk-to="${k}">${escapeHtml(label)}</button>`).join('')}<button type="button" class="btn btn-secondary btn-sm" data-tbulk-clear>Clear</button></div>`;
  return `${bulkBar}<div class="board">${cols}</div>`;
}

/**
 * The colour of a Jira or YouTrack status, by its name first (the trackers' workflows differ), then by Jira's
 * status category: to do teal, in progress blue, in review purple, waiting amber, done green, dropped red.
 */
export function issueStatusTone(status, category = '') {
  const s = lower(status);
  if (/won.?t|reject|cancel|duplicate|obsolete|invalid|declin/.test(s)) return 'bad';
  if (/done|closed|resolved|fixed|solved|complete|verified|released|deployed/.test(s)) return 'ok';
  if (/review|test|\bqa\b|verif|approv/.test(s)) return 'review';
  if (/block|wait|hold|pending|feedback|paused|stuck|need/.test(s)) return 'warn';
  if (/progress|doing|develop|working|implement|active/.test(s)) return 'run';
  if (/open|to ?do|new|backlog|reopen|submitted|selected|ready|triage/.test(s)) return 'todo';
  if (category === 'done') return 'ok';
  if (category === 'indeterminate') return 'run';
  return category === 'new' ? 'todo' : 'idle';
}

/** The Helpdesk card: the tickets of the configured query, in its order; a row opens the ticket panel. */
export function helpdeskSection(state, ctx) {
  if (!state || state.off) return '<p class="empty">The helpdesk query is not configured.</p>';
  if (state.error) return `<p class="empty">${escapeHtml(state.error)}</p>`;
  const tickets = state.data?.tickets || [];
  if (!tickets.length) return `<p class="empty ok">${ICONS.check}No open helpdesk tickets.</p>`;
  const me = lower(ctx.name);
  const rows = tickets.map((t) => {
    const tone = issueStatusTone(t.status, t.statusCategory);
    const mine = me && lower(t.assignee) === me;
    return (
      `<li class="hd${mine ? ' mine' : ''}" data-key="${escapeHtml(t.key)}" data-issue="${escapeHtml(t.key)}" role="button" tabindex="0" aria-label="${escapeHtml(`${t.key}: ${t.summary}`)}">` +
      `<div class="hdmain"><b class="sum">${escapeHtml(t.summary)}</b><small><span class="key">${escapeHtml(t.key)}</span>${t.priority ? `<span>· ${escapeHtml(t.priority)}</span>` : ''}<span>· ${personRef(t.assignee || 'Unassigned', ctx.avatars)}</span>${t.updated ? `<span>· updated ${escapeHtml(ago(t.updated, ctx.now))}</span>` : ''}</small></div>` +
      `<span class="pill pill-${tone}">${escapeHtml(t.status)}</span></li>`
    );
  });
  const rest = Number(state.data?.total) - tickets.length;
  return `<ul class="hdlist">${rows.join('')}${rest > 0 ? `<li class="none">${rest} more in Jira</li>` : ''}</ul>`;
}

const PRIORITY_ORDER = { P1: 1, P2: 2, P3: 3, P4: 4, P5: 5 };

/** "ACK'd by Name" where the ACK button was, for an alert somebody acknowledged (without a name when it is not known). */
/** The people an alert is with (All Quiet's assignees, OpsGenie's owner) as a row of photos; names on hover. */
function alertAssignees(a, avatars = {}) {
  const names = (Array.isArray(a.assignees) && a.assignees.length ? a.assignees : [a.owner]).map((n) => String(n || '').trim()).filter(Boolean);
  if (!names.length) return '';
  const shown = names.slice(0, 3).map((n) => personRef(n, avatars, { nameless: true })).join('');
  const more = names.length > 3 ? `<span class="aasg-more">+${names.length - 3}</span>` : '';
  return `<span class="aasg" title="${escapeHtml(`Assigned: ${names.join(', ')}`)}">${shown}${more}</span>`;
}

function ackedBy(a, avatars = {}) {
  if (!a.acknowledged || String(a.status || 'open') === 'closed') return '';
  const who = a.acknowledgedBy ? String(a.acknowledgedBy) : '';
  const text = who ? `ACK'd by ${who}` : "ACK'd";
  // The list row: "ACK'd" and the acknowledger's photo; the name is in the tooltip and the person panel.
  const label = who ? `<span class="aack-l">ACK&#39;d</span><span class="aack-n">${personRef(who, avatars, { nameless: true })}</span>` : `<span class="aack-l">ACK&#39;d</span>`;
  return `<span class="aack" title="${escapeHtml(text)}">${ICONS.check}<span class="aack-t">${label}</span></span>`;
}

/** The labels of an alert (All Quiet: its own and its integration's, like "edge") as chips under its title; they wrap. */
function alertLabels(a) {
  const labels = (Array.isArray(a.labels) ? a.labels : []).map(String).filter(Boolean);
  if (!labels.length) return '';
  const more = labels.length > 6 ? `<span class="lbl" title="${escapeHtml(labels.slice(6).join(', '))}">+${labels.length - 6}</span>` : '';
  return `<div class="albl">${labels.slice(0, 6).map((l) => `<span class="lbl">${escapeHtml(l)}</span>`).join('')}${more}</div>`;
}

/** How many alert rows show before "Show N more" (the rest are in the list, behind the button). */
const ALERT_ROWS_SHOWN = 12;

/** The labels of an alert as a clean list of strings. */
const alertLabelList = (a) => (Array.isArray(a.labels) ? a.labels : []).map(String).filter(Boolean);

/**
 * The label filter of the Alerts card: one toggle per distinct label in the current alerts (and "No label" when some
 * alert has none). Rule: an alert is hidden when ANY of its labels is switched off; an alert without labels is
 * hidden only when "No label" is off. The labels in `hidden` (dashboard.alerts_hidden_labels) start switched off
 * until the visitor makes their own choice, which the page keeps in localStorage and re-applies after each refresh.
 */
function alertFilterBar(alerts, hidden) {
  const counts = new Map();
  let none = 0;
  for (const a of alerts) {
    const ls = alertLabelList(a);
    if (!ls.length) none += 1;
    for (const l of new Set(ls)) counts.set(l, (counts.get(l) || 0) + 1);
  }
  // No labels: an empty bar all the same, so the header's copy is replaced on every refresh.
  if (!counts.size) return `<div class="albar" data-albar data-def="${escapeHtml(JSON.stringify([...hidden]))}"></div>`;
  const chip = (key, label, n) => `<button type="button" class="toggle albf" data-albf="${escapeHtml(key)}" aria-pressed="${hidden.has(key) ? 'false' : 'true'}" title="Show or hide the alerts labelled ${escapeHtml(label)}">${escapeHtml(label)}<span class="n">${n}</span></button>`;
  const chips = [...counts.keys()].sort((x, y) => x.localeCompare(y)).map((l) => chip(l, l, counts.get(l)));
  if (none) chips.push(chip('', 'No label', none));
  return `<div class="albar" data-albar data-def="${escapeHtml(JSON.stringify([...hidden]))}"><div class="chips albchips" role="group" aria-label="Filter alerts by label">${chips.join('')}</div><span class="albh" data-albh role="status" hidden><span data-albh-n></span> <button type="button" class="linkbtn" data-albf-all>Show all</button></span></div>`;
}

export function alertsSection(state, ctx) {
  if (state.error) return `<p class="empty">${escapeHtml(state.error)}</p>`;
  const data = state.data || {};
  const alerts = [...(data.alerts || [])].sort((a, b) => (PRIORITY_ORDER[a.priority] || 9) - (PRIORITY_ORDER[b.priority] || 9));
  const hiddenLabels = new Set((Array.isArray(ctx.alertsHiddenLabels) ? ctx.alertsHiddenLabels : []).map(String).filter(Boolean));
  let hiddenN = 0;
  let shown = 0;
  let extra = 0;
  const rows = alerts.map((a) => {
    const url = webLink(a.url);
    const prio = /^P[1-5]$/.test(a.priority) ? a.priority : 'P?';
    const msg = escapeHtml(a.message || 'Alert');
    const acked = a.acknowledged && !a.acknowledgedBy ? ' · acknowledged' : '';
    const open = /^[A-Za-z0-9-]{1,80}$/.test(String(a.id || '')) ? ` data-alert="${escapeHtml(a.id)}" role="button" tabindex="0" aria-label="${escapeHtml(`${prio} alert: ${a.message || ''}`)}"` : '';
    const sel = open ? `<label class="mrsel" title="Select (Shift+click: a range)"><input type="checkbox" data-asel="${escapeHtml(a.id)}" aria-label="${escapeHtml(`Select alert ${a.tinyId || a.id}`)}"></label>` : '<span></span>';
    const ls = alertLabelList(a);
    const off = ls.some((l) => hiddenLabels.has(l));
    let cls = '';
    if (off) { cls = ' lf-hide'; hiddenN += 1; } else { shown += 1; if (shown > ALERT_ROWS_SHOWN) { cls = ' al-more'; extra += 1; } }
    return `<li class="al${a.acknowledged ? ' acked' : ''}${cls}"${a.provider === 'allquiet' ? ' data-prov="allquiet"' : ''} data-key="${escapeHtml(a.tinyId || a.id || a.message || '')}" data-lbls="${escapeHtml(JSON.stringify(ls))}"${open}>${sel}<span class="prio prio-${prio.toLowerCase()}">${prio}</span><div><b>${msg}</b><small>${escapeHtml(a.queue || '')}${a.count > 1 ? ` · ${escapeHtml(a.count)}×` : ''} · ${escapeHtml(ago(a.createdAt, ctx.now))}${acked}</small>${alertLabels(a)}</div><span class="aright">${alertAssignees(a, ctx.avatars)}${ackedBy(a, ctx.avatars)}${alertActions(a, { close: false })}</span></li>`;
  });
  const alertBar = '<div class="mrbulk" data-abulk hidden><b data-abulk-n></b><span class="sp"></span><button type="button" class="btn btn-secondary btn-sm" data-abulk="acknowledge" title="Acknowledge">' + ICONS.check + 'ACK</button><button type="button" class="btn btn-secondary btn-sm" data-abulk="close">' + ICONS.cross + (alerts.some((a) => a.provider === 'allquiet') ? 'Resolve' : 'Close') + '</button><button type="button" class="btn btn-secondary btn-sm" data-abulk-clear>Clear</button></div>';
  const filter = alertFilterBar(alerts, hiddenLabels).replace('data-albh role="status" hidden><span data-albh-n></span>', hiddenN ? `data-albh role="status"><span data-albh-n>${hiddenN} hidden</span>` : 'data-albh role="status" hidden><span data-albh-n></span>');
  const moreBtn = `<div class="albmore"><button type="button" class="btn btn-secondary btn-sm" data-amore aria-expanded="false"${extra ? '' : ' hidden'}>Show ${extra} more</button></div>`;
  // Every alert filtered out: say so (the filter bar above shows how many are hidden and how to show them).
  const none = `<p class="empty ok alnone" data-alnone${shown ? ' hidden' : ''}>${ICONS.check}No open alerts outside the hidden ones.</p>`;
  // The history (closed, resolved, archived) is read when the header's toggle asks for it.
  const history = '<div class="alcbox" data-alcbox hidden></div>';
  return rows.length
    ? `${filter}${alertBar}${none}<ul class="alist">${rows.join('')}</ul>${moreBtn}${history}`
    : `${alertFilterBar([], hiddenLabels)}<p class="empty ok">${ICONS.check}No open alerts.</p>${history}`;
}

/** The Alerts card's history: the latest closed or resolved (and archived) alerts, muted, each linking to its tool. */
export function closedAlertsList(alerts, ctx) {
  if (!alerts.length) return '<p class="empty">Nothing closed, resolved or archived lately.</p>';
  const rows = alerts.map((a) => {
    const url = webLink(a.url);
    const prio = /^P[1-5]$/.test(a.priority) ? a.priority : 'P?';
    const msg = escapeHtml(a.message || 'Alert');
    const title = url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${msg}</a>` : msg;
    const state = a.archived ? 'Archived' : a.provider === 'allquiet' ? 'Resolved' : 'Closed';
    return `<li class="alc"><span class="prio prio-${prio.toLowerCase()}">${prio}</span><div><b>${title}</b><small>${escapeHtml(a.queue || '')}${a.queue ? ' · ' : ''}${escapeHtml(ago(a.updatedAt || a.createdAt, ctx.now))}</small>${alertLabels(a)}</div><span class="pill ${a.archived ? 'pill-draft' : 'pill-ok'}">${state}</span></li>`;
  });
  return `<div class="alc-h">Closed &amp; archived</div><ul class="alc-list">${rows.join('')}</ul>`;
}

/**
 * A list of people, the same everywhere (the On-call look): a row per entry with an icon, then the people
 * (photo, name in bold, a button for the person panel) and a muted note. Rows: `{names, icon, note, key, cls}`.
 */
export function peopleList(rows, ctx, cls = '') {
  const items = rows.map((r) => {
    const names = (r.names || []).filter(Boolean);
    const who = names.length ? names.map((n) => `<span class="duty-p">${personRef(n, ctx.avatars, { bold: true })}</span>`).join('') : `<span class="note">${escapeHtml(r.empty || 'Nobody')}</span>`;
    return `<li${r.cls ? ` class="${escapeHtml(r.cls)}"` : ''}${r.key ? ` data-key="${escapeHtml(r.key)}"` : ''}>${ICONS[r.icon] || ''}<span class="duty-who">${who}${r.note ? `<small>${escapeHtml(r.note)}</small>` : ''}</span></li>`;
  });
  return `<ul class="plist${cls ? ` ${cls}` : ''}">${items.join('')}</ul>`;
}

/** A YYYY-MM-DD day as "Fri 28 Nov". */
function shortDay(day) {
  const d = new Date(`${day}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** The working day after a YYYY-MM-DD day (Saturday and Sunday skipped). */
function nextWorkday(day) {
  const d = new Date(`${day}T12:00:00Z`);
  do d.setUTCDate(d.getUTCDate() + 1); while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

/**
 * One entry per stretch of leave: a person's absences of the same kind that overlap or follow each other with only
 * a weekend between them (HR WORKS can hold one leave as two entries) are merged.
 */
export function mergeAbsences(absences) {
  const sorted = [...absences].sort((a, b) => a.name.localeCompare(b.name) || String(a.category).localeCompare(String(b.category)) || a.startDate.localeCompare(b.startDate));
  const out = [];
  for (const ab of sorted) {
    const last = out.at(-1);
    if (last && last.name === ab.name && last.category === ab.category && ab.startDate <= nextWorkday(last.endDate)) {
      if (ab.endDate > last.endDate) last.endDate = ab.endDate;
      if (last.status !== ab.status) last.status = '';
    } else out.push({ ...ab });
  }
  return out.sort((a, b) => a.startDate.localeCompare(b.startDate) || a.name.localeCompare(b.name));
}

/** Who of the HR WORKS team is on leave from today for a week (the Leave card); a note while HR WORKS loads. */
export function leaveSection(leave, ctx) {
  if (!leave || leave.off) return '<p class="empty">HR WORKS is not configured.</p>';
  const wrap = (inner) => `<div class="leave">${inner}</div>`;
  if (leave.pending) return wrap('<p class="note">Reading HR WORKS…</p>');
  if (leave.error) return wrap(`<p class="note">${escapeHtml(leave.error)}</p>`);
  const today = new Date(ctx.now).toLocaleDateString('en-CA', { timeZone: ctx.timeZone || 'Europe/Berlin' });
  const week = new Date(ctx.now + 7 * 86_400_000).toLocaleDateString('en-CA', { timeZone: ctx.timeZone || 'Europe/Berlin' });
  // This week only (the source reads weeks back and ahead for the Team leave card); an older answer is a plain list.
  const all = mergeAbsences((Array.isArray(leave.data) ? leave.data : leave.data?.absences || []).filter((ab) => !isPublicHoliday(ab.category))).filter((ab) => ab.startDate <= week && ab.endDate >= today);
  const items = all.slice(0, 20);
  leave = { ...leave, data: all };
  if (!items.length) return wrap('<p class="note">Nobody on leave this week.</p>');
  const rows = items.map((ab) => {
    const range = ab.startDate <= today
      ? (ab.endDate === today ? 'today' : `until ${shortDay(ab.endDate)}`)
      : ab.endDate && ab.endDate !== ab.startDate ? `${shortDay(ab.startDate)} – ${shortDay(ab.endDate)}` : shortDay(ab.startDate);
    return { names: [ab.name], icon: 'leave', note: `${ab.category || 'Leave'} · ${range}`, key: `leave:${ab.name}@${ab.startDate}`, cls: ab.startDate <= today ? 'now' : '' };
  });
  return `${peopleList(rows, ctx)}${leave.data.length > items.length ? `<p class="note leave">${leave.data.length - items.length} more</p>` : ''}`;
}

/** Folds a name for comparing people across services: case, accents and German umlaut spellings. */
function foldName(name) {
  return String(name || '').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').normalize('NFD').replace(/[^a-z]/g, '');
}

/** The words of a name, folded: "Müller, Anna (extern)" and "Anna Mueller" give the same two. */
function nameWords(name) {
  return String(name || '').replace(/\([^)]*\)/g, ' ').split(/[\s,.-]+/).map(foldName).filter(Boolean);
}

/** Whether HR WORKS and Jira mean the same person: all words of the shorter name (at least two) are in the longer. */
function sameName(a, b) {
  const [short, long] = [nameWords(a), nameWords(b)].sort((x, y) => x.length - y.length);
  if (!short.length) return false;
  return (short.length > 1 || long.length === 1) && short.every((w) => long.includes(w));
}

/**
 * The Daily card: a picker of the HR WORKS team (photo, name, whether they are away today). Picking someone filters
 * the Active sprint board to their tickets (the page script, by the assignee names listed on the option).
 */
export function dailySection(leave, sprint, ctx) {
  if (!leave || leave.off) return '<p class="empty">HR WORKS is not configured.</p>';
  if (leave.pending) return '<p class="empty">Reading HR WORKS…</p>';
  if (leave.error) return `<p class="empty">${escapeHtml(leave.error)}</p>`;
  const team = leave.data?.team || [];
  if (!team.length) return '<p class="empty">No team in HR WORKS.</p>';
  const today = new Date(ctx.now).toLocaleDateString('en-CA', { timeZone: ctx.timeZone || 'Europe/Berlin' });
  const absences = mergeAbsences(leave.data.absences || []).filter((ab) => ab.startDate <= today && ab.endDate >= today);
  const assignees = [...new Set(SPRINT_COLUMNS.flatMap(([k]) => (sprint?.data?.[k] || []).map((t) => t.assignee)).filter(Boolean))];
  const options = team.map((name) => {
    const names = assignees.filter((a) => sameName(a, name));
    const away = absences.find((ab) => ab.name === name);
    const note = away ? `${away.category || 'Leave'} · ${away.endDate === today ? 'today' : `until ${shortDay(away.endDate)}`}` : '';
    const kind = away ? absenceKind(away.category) : '';
    const photo = ctx.avatars?.[name] ? name : names.find((n) => ctx.avatars?.[n]) || name;
    return `<li role="option" tabindex="-1" aria-selected="false"${ctx.name && sameName(name, ctx.name) ? ' data-me' : ''} data-daily-to="${escapeHtml(name)}" data-names="${escapeHtml(JSON.stringify(names.length ? names : [name]))}"${kind ? ` class="away away-${kind}"` : ''}>${avatarImg(photo, ctx.avatars)}<span class="dy-name">${escapeHtml(name)}</span>${away ? `<span class="dy-away ab-${kind}">${escapeHtml(note)}</span>` : ''}</li>`;
  }).join('');
  const everyone = `<li role="option" tabindex="-1" aria-selected="true" data-daily-to="">${ICONS.daily}<span class="dy-name">Everyone</span></li>`;
  return `<div class="daily" data-daily-pick><button type="button" class="dy-btn" data-daily-open aria-haspopup="listbox" aria-expanded="false" aria-label="Team member"><span class="dy-cur" data-daily-cur>${ICONS.daily}<span class="dy-name">Everyone</span></span>${ICONS.down}</button><ul class="dy-list" role="listbox" aria-label="Team" data-daily-list hidden>${everyone}${options}</ul></div>`;
}

/** A time as "Mon 1 Dec 09:00" in the dashboard's time zone. */
function shiftTime(at, tz) {
  const d = new Date(at);
  return `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz })} ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz })}`;
}

/**
 * Who is on duty per OpsGenie queue (the people open the person panel) and the visitor's own current or next
 * shift from the schedules' timelines (twelve weeks ahead). Matched by name, since OpsGenie knows the address.
 */
export function oncallSection(state, ctx) {
  if (state.error) return `<p class="empty">${escapeHtml(state.error)}</p>`;
  const data = state.data || {};
  const tz = ctx.timeZone;
  const known = (data.shifts || []).filter((q) => Array.isArray(q.shifts));
  // A queue with nobody on duty (a weekend, a night) names who takes over next and when, from its shifts.
  const upNext = (queue) => {
    const ahead = (known.find((q) => q.queue === queue)?.shifts || []).filter((sh) => sh?.name && Date.parse(sh.start) > ctx.now).sort((x, y) => Date.parse(x.start) - Date.parse(y.start));
    if (!ahead.length) return null;
    const start = ahead[0].start;
    return { start, names: [...new Set(ahead.filter((sh) => sh.start === start).map((sh) => sh.name))] };
  };
  const dutyRows = (data.duty || [])
    .filter(Boolean)
    .map((d) => {
      const names = (Array.isArray(d.people) ? d.people.filter((p) => p?.name) : d.who ? [{ name: d.who }] : []).map((p) => p.name);
      const next = names.length ? null : upNext(d.queue);
      if (next) return { names: next.names, icon: 'phone', note: `${d.queue} · off-duty, next from ${shiftTime(next.start, tz)}`, cls: 'duty-next' };
      return { names, icon: 'phone', note: d.queue, empty: 'Off-duty' };
    });
  const me = foldName(ctx.name);
  let mine = '';
  if (me && known.length) {
    const shifts = known
      .flatMap((q) => q.shifts.map((sh) => ({ ...sh, queue: q.queue })))
      .filter((sh) => foldName(sh.name) === me && Date.parse(sh.end) > ctx.now)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
      // One stretch of duty: shifts of the same queue up to three days apart (a weekend between two weeks) run together.
      .reduce((acc, sh) => {
        const last = acc.findLast((x) => x.queue === sh.queue);
        if (last && Date.parse(sh.start) - Date.parse(last.end) <= 3 * 86_400_000) last.end = Date.parse(sh.end) > Date.parse(last.end) ? sh.end : last.end;
        else acc.push({ ...sh });
        return acc;
      }, []);
    const now = shifts.find((sh) => Date.parse(sh.start) <= ctx.now);
    const next = shifts.find((sh) => Date.parse(sh.start) > ctx.now);
    // One short line, moved into the card's header by the page script; the rest is its tooltip.
    const nextText = next ? `Your next shift: ${next.queue}, ${shiftTime(next.start, tz)} – ${shiftTime(next.end, tz)}` : `${now ? 'No further shift' : 'No shift for you'} in the next 12 weeks.`;
    let line = '';
    if (now) line = `<b>On duty</b> · ${escapeHtml(now.queue)} until ${escapeHtml(shiftTime(now.end, tz))}`;
    else if (next) line = `<b>Next shift</b> · ${escapeHtml(next.queue)} · ${escapeHtml(shiftTime(next.start, tz))}`;
    else line = '<span class="note">No shift for you in the next 12 weeks</span>';
    mine = `<div class="myshift${now ? ' now' : ''}" data-tohead title="${escapeHtml(now ? `You are on duty now (${now.queue}). ${nextText}` : nextText)}">${ICONS.clock}<span>${line}</span></div>`;
  }
  if (!dutyRows.length && !mine) return '<p class="empty">No on-call schedules.</p>';
  return `${mine}${dutyRows.length ? peopleList(dutyRows, ctx, 'duty') : ''}`;
}

/** Whether an HR WORKS absence category is a public (bank) holiday: HR WORKS books one for every employee. */
export function isPublicHoliday(category) {
  return /public holiday|bank holiday|feiertag/i.test(String(category || ''));
}

/**
 * The team's leave as one calendar: a row per team member (HR WORKS team), Monday to Friday for four weeks from
 * this week's Monday, absence days coloured by kind, today marked. The arrows in the card's header page through
 * four weeks at a time, from eight weeks back to twelve ahead (TEAM_LEAVE_PAGES, all rendered, one shown). People open the person panel. Public holidays
 * are no leave: their column is hatched (for whoever has the holiday, over a leave bar too) and the header names
 * it, with the name HR WORKS gives it. Consecutive days of the same kind are one bar within a week, however many
 * HR WORKS entries they come from.
 */
export function teamLeaveSection(leave, ctx) {
  if (!leave || leave.off) return '<p class="empty">HR WORKS is not configured.</p>';
  if (leave.pending) return '<p class="empty">Reading HR WORKS…</p>';
  if (leave.error) return `<p class="empty">${escapeHtml(leave.error)}</p>`;
  const absences = Array.isArray(leave.data) ? leave.data : leave.data?.absences || [];
  const team = Array.isArray(leave.data?.team) && leave.data.team.length ? leave.data.team : [...new Set(absences.map((a) => a.name))].sort((a, b) => a.localeCompare(b));
  if (!team.length) return '<p class="empty">No team in HR WORKS.</p>';
  return leavePages(team, absences, ctx);
}

/**
 * The pages of a leave calendar (the Team leave card, or one person's in the person panel with `solo`), four weeks
 * each. The card's arrows sit in its header and page the dashboard; a solo calendar carries its own arrows and pages
 * only itself (`data-tlp-box`).
 */
function leavePages(team, absences, ctx, { solo = false } = {}) {
  const tz = ctx.timeZone || 'Europe/Berlin';
  const today = new Date(ctx.now).toLocaleDateString('en-CA', { timeZone: tz });
  const monday = new Date(`${today}T12:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const pages = [];
  for (let p = TEAM_LEAVE_PAGES[0]; p <= TEAM_LEAVE_PAGES[1]; p++) {
    const days = [];
    for (let i = 0; i < 28; i++) {
      const d = new Date(monday.getTime() + (p * 28 + i) * 86_400_000);
      if (d.getUTCDay() % 6 !== 0) days.push(d.toISOString().slice(0, 10));
    }
    const first = new Date(`${days[0]}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    const last = new Date(`${days.at(-1)}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    pages.push(`<div class="tl-p" data-tlp-page="${p}" aria-label="${escapeHtml(`${first} – ${last}`)}">${teamLeavePage(team, absences, days, today, ctx, p, solo)}</div>`);
  }
  if (!solo) return `<div class="tl">${pages.join('')}</div>`;
  const range = (pages[-TEAM_LEAVE_PAGES[0]].match(/aria-label="([^"]*)"/) || [])[1] || '';
  return `<div class="tl tl-solo" data-tlp-box><div class="tlnav tl-bar"><small class="tlr" data-tlp-label>${range}</small>${tlNavButtons(true)}</div>${pages.join('')}</div>`;
}

/** The arrows that page a leave calendar (`today`: the Today button starts disabled, on this week's page). */
function tlNavButtons(today = false) {
  return `<button type="button" class="chip-h" data-tlp-step="-1" title="Four weeks earlier" aria-label="Four weeks earlier">${ICONS.prev}</button><button type="button" class="chip-h" data-tlp-step="0" title="Back to this week"${today ? ' disabled' : ''}>Today</button><button type="button" class="chip-h" data-tlp-step="1" title="Four weeks later" aria-label="Four weeks later">${ICONS.next}</button>`;
}

/** The first and last page of the Team leave card, in four-week steps from this week (0). */
export const TEAM_LEAVE_PAGES = [-2, 2];

/** One four-week page of the Team leave card (`days`: its weekdays). */
function teamLeavePage(team, absences, days, today, ctx, page, solo = false) {
  const byName = new Map();
  const holidaysOf = new Map();
  const names = new Map();
  const covers = (a, d) => a.startDate <= d && a.endDate >= d;
  for (const a of absences) {
    if (isPublicHoliday(a.category)) {
      if (!holidaysOf.has(a.name)) holidaysOf.set(a.name, new Set());
      for (const d of days) {
        if (!covers(a, d)) continue;
        holidaysOf.get(a.name).add(d);
        if (a.holiday && !names.has(d)) names.set(d, a.holiday);
      }
      continue;
    }
    if (!byName.has(a.name)) byName.set(a.name, []);
    byName.get(a.name).push(a);
  }
  const holidays = new Set(team.flatMap((n) => [...(holidaysOf.get(n) || [])]));
  const holidayName = (d) => names.get(d) || 'Public holiday';
  const head = days.map((d, i) => {
    const date = new Date(`${d}T12:00:00Z`);
    const label = date.toLocaleDateString('en-GB', { day: 'numeric', timeZone: 'UTC' });
    const gap = i > 0 && i % 5 === 0 ? '<span class="tl-gap"></span>' : '';
    const weekday = date.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
    const cls = `${d === today ? ' today' : ''}${holidays.has(d) ? ' hol' : ''}`;
    return `${gap}<span class="tl-d${cls}" title="${escapeHtml(holidays.has(d) ? `${weekday} · ${holidayName(d)}` : weekday)}">${i % 5 === 0 ? `<small>${escapeHtml(date.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }))}</small>` : ''}${label}</span>`;
  }).join('');
  const rows = team.slice(0, 40).map((name) => {
    const own = byName.get(name) || [];
    const hol = holidaysOf.get(name) || new Set();
    const kindOn = (d) => {
      const a = own.find((x) => covers(x, d));
      return a ? absenceKind(a.category) : '';
    };
    // A run of days of the same kind is one bar, within a week (HR WORKS can split one leave into several entries,
    // a half day for example): a leave over a weekend is a bar per week.
    let cells = '';
    for (let i = 0; i < days.length; ) {
      const gap = i > 0 && i % 5 === 0 ? '<span class="tl-gap"></span>' : '';
      const kind = kindOn(days[i]);
      if (!kind) {
        cells += hol.has(days[i]) ? `${gap}<span class="tl-c hol" title="${escapeHtml(holidayName(days[i]))}"></span>` : `${gap}<span class="tl-c"></span>`;
        i += 1;
        continue;
      }
      let j = i + 1;
      while (j < days.length && j % 5 !== 0 && kindOn(days[j]) === kind) j += 1;
      const columns = j - i;
      const parts = own.filter((x) => days.slice(i, j).some((d) => covers(x, d)));
      const from = parts.reduce((m, x) => (x.startDate < m ? x.startDate : m), parts[0].startDate);
      const until = parts.reduce((m, x) => (x.endDate > m ? x.endDate : m), parts[0].endDate);
      const what = [...new Set(parts.map((x) => `${x.category}${x.status ? `, ${x.status}` : ''}`))].join(' · ');
      const title = `${name}: ${what} (${from === until ? from : `${from} – ${until}`})`;
      // A holiday inside a leave keeps its hatching, drawn over the bar (one slot per day, as wide as a column).
      const slots = days.slice(i, j).map((d) => (hol.has(d) ? `<i class="hol" title="${escapeHtml(holidayName(d))}"></i>` : '<i></i>')).join('');
      const overlay = days.slice(i, j).some((d) => hol.has(d)) ? slots : '';
      cells += `${gap}<span class="tl-c ab ab-${kind}${overlay ? ' tl-o' : ''}"${columns > 1 ? ` style="grid-column:span ${columns}"` : ''} title="${escapeHtml(title)}">${overlay}</span>`;
      i = j;
    }
    return `<div class="tl-row${own.length ? '' : ' tl-here'}" data-key="${escapeHtml(`tl:${name}`)}"><span class="tl-n">${personRef(name, ctx.avatars)}</span>${cells}</div>`;
  }).join('');
  const kinds = [...new Set(absences.filter((a) => !isPublicHoliday(a.category) && a.startDate <= days.at(-1) && a.endDate >= days[0]).map((a) => absenceKind(a.category)))];
  const legend =
    kinds.map((k) => `<span><i class="ab-${k}"></i>${{ sick: 'Sick', home: 'Mobile work', leave: 'Leave' }[k]}</span>`).join('') +
    (holidays.size ? '<span><i class="hol"></i>Public holiday</span>' : '');
  const columns = days.map((d, i) => `${i > 0 && i % 5 === 0 ? '4px ' : ''}minmax(1.35rem,1fr)`).join(' ');
  const none = solo ? 'No absences in these four weeks.' : page === 0 ? 'Nobody in the team is on leave in the next four weeks.' : 'Nobody in the team is on leave in these four weeks.';
  return `<div class="tl-grid" style="--day-cols:${columns}"><div class="tl-row tl-head"><span class="tl-n"></span>${head}</div>${rows}</div>${legend ? `<p class="cal-legend">${legend}</p>` : `<p class="note">${none}</p>`}`;
}

export function meetingsSection(state, ctx) {
  if (state.error) return `<p class="empty">${escapeHtml(state.error)}</p>`;
  const tz = ctx.timeZone;
  const dayKey = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: tz });
  const today = dayKey(ctx.now);
  const tomorrow = dayKey(ctx.now + 86_400_000);
  const yesterday = dayKey(ctx.now - 86_400_000);
  const all = state.data || [];
  // Every meeting of today and tomorrow (the Today and Tomorrow pills filter to them), the later ones up to eight.
  const meetings = all
    .filter((m) => Date.parse(m.endTime) > ctx.now)
    .filter((m, i) => i < 8 || [today, tomorrow].includes(dayKey(m.startTime)));
  // The meetings that are over (earlier today and the days before), newest first; the Earlier toggle shows them.
  const past = all
    .filter((m) => Date.parse(m.endTime) <= ctx.now)
    .sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime));
  if (!meetings.length && !past.length) return '<p class="empty">No more meetings this week.</p>';
  const mark = (day) => (day === today ? 'today' : day === tomorrow ? 'tomorrow' : 'later');
  const time = (d) => new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz });
  const weekday = (d) => new Date(d).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: tz });
  const rowsOf = (list, isPast) => {
    let lastDay = '';
    return list.map((m) => {
      const day = dayKey(m.startTime);
      const label = isPast
        ? day === today ? 'Earlier today' : day === yesterday ? 'Yesterday' : weekday(m.startTime)
        : day === today ? 'Today' : day === tomorrow ? 'Tomorrow' : weekday(m.startTime);
      const cls = isPast ? ' past' : '';
      const head = day !== lastDay ? `<li class="day${cls}" data-md="${mark(day)}">${escapeHtml(label)}</li>` : '';
      lastDay = day;
      const now = !isPast && Date.parse(m.startTime) <= ctx.now && Date.parse(m.endTime) > ctx.now;
      const join = isPast ? '' : webLink(m.joinUrl);
      const button = join ? `<a class="btn ${now ? '' : 'btn-secondary '}btn-sm" href="${escapeHtml(join)}" target="_blank" rel="noopener noreferrer">${ICONS.video}${now ? 'Join' : '<span class="sr">Join</span>'}</a>` : '';
      return `${head}<li class="mt${now ? ' now' : ''}${cls}" data-md="${mark(day)}" data-key="${escapeHtml(`${m.subject}@${m.startTime}`)}"><time>${escapeHtml(time(m.startTime))}</time><div><b>${escapeHtml(m.subject || 'Meeting')}</b><small>${now ? 'Now · ' : ''}${escapeHtml(time(m.startTime))}–${escapeHtml(time(m.endTime))}${m.organizer ? ` · ${personRef(m.organizer, ctx.avatars, { avatar: false })}` : ''}</small></div>${button}</li>`;
    });
  };
  const rows = rowsOf(meetings, false);
  if (!meetings.length) rows.push('<li class="none-up">No more meetings this week.</li>');
  const earlier = past.length ? `<li class="eh past" data-md="later">Earlier</li>${rowsOf(past, true).join('')}` : '';
  return `<ul class="mlist">${rows.join('')}<li class="none only-today">No more meetings today.</li><li class="none only-tomorrow">No meetings tomorrow.</li>${earlier}</ul>`;
}

const clip = (text, max) => {
  const t = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t;
};
const when = (iso, ctx) => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return `${new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: ctx.timeZone })} (${ago(iso, ctx.now)})`;
};
/** The "Open in …" row of a detail panel: the service's logo and the external link, or nothing without a safe link. */
const openRow = (url, label, service) => [
  label.replace(/^Open in /, ''),
  url ? `<a class="dlink" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${SERVICE_ICONS[service] ? `<img class="dlogo" src="${escapeHtml(SERVICE_ICONS[service])}" width="16" height="16" alt="">` : ''}${escapeHtml(label)}${ICONS.ext}</a>` : '',
];

const facts = (rows) => `<dl class="dfacts">${rows.filter(([, v]) => v).map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${v}</dd>`).join('')}</dl>`;

/**
 * Jira wiki markup (what the REST API v2 returns for a description) as safe HTML. Everything is escaped first;
 * only known markup becomes tags: headings (h1.-h6.), bulleted and numbered lists (nested), {code}/{noformat}
 * blocks, quotes (bq. and {quote}), tables, *bold*, _italic_, -strike-, +underline+ (also in the brace form Jira
 * writes where the mark touches other text, {*}bold{*}), {{monospace}}, `code` (common in pasted Markdown) and
 * [text|url] links (http(s) only). Anything else stays visible as text.
 */
export function jiraWikiToHtml(src) {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let para = [];
  let list = [];
  const inline = (text) => {
    const codes = [];
    let t = escapeHtml(text)
      // Also Jira's form where the mark touches other text: {{{}code{}}} (an empty brace pair as the separator).
      .replace(/\{\{(?:\{\})?(.+?)(?:\{\})?\}\}/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`)
      .replace(/`([^`\n]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
    // Jira's brace form ({*}bold{*}), also with an escaped brace (\{*}) as some editors write it.
    const BRACE = { '*': 'strong', _: 'em', '-': 'del', '+': 'ins' };
    t = t.replace(/\\?\{([*_+-])\}(.+?)\\?\{\1\}/g, (_, mark, body) => `<${BRACE[mark]}>${body}</${BRACE[mark]}>`);
    t = t.replace(/\[([^\]|]*?)\|?([^\]|]+)\]/g, (whole, label, target) => {
      const raw = target.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
      const href = webLink(raw.trim());
      if (!href) return whole;
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label || escapeHtml(raw)}</a>`;
    });
    t = t
      .replace(/(^|[\s(>])\*(?=\S)([^*\n]*?\S)\*(?=$|[\s.,;:!?)<])/g, '$1<strong>$2</strong>')
      .replace(/(^|[\s(>])_(?=\S)([^_\n]*?\S)_(?=$|[\s.,;:!?)<])/g, '$1<em>$2</em>')
      .replace(/(^|[\s(>])-(?=\S)([^-\n]*?\S)-(?=$|[\s.,;:!?)<])/g, '$1<del>$2</del>')
      .replace(/(^|[\s(>])\+(?=\S)([^+\n]*?\S)\+(?=$|[\s.,;:!?)<])/g, '$1<ins>$2</ins>');
    return t.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  };
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (!list.length) return;
    // Nested lists from the marker depth ("**" is level 2); the marker's last char picks ul or ol.
    let html = '';
    const open = [];
    for (const { depth, kind, text } of list) {
      while (open.length > depth) html += `</li></${open.pop()}>`;
      // Same level, other kind (bullets, then numbers): close the list and open the other one.
      if (open.length === depth && open[depth - 1] !== kind) html += `</li></${open.pop()}>`;
      else if (open.length === depth && depth > 0) html += '</li>';
      while (open.length < depth) {
        open.push(kind);
        html += `<${kind}>`;
      }
      html += `<li>${inline(text)}`;
    }
    while (open.length) html += `</li></${open.pop()}>`;
    out.push(html);
    list = [];
  };
  const flush = () => {
    flushPara();
    flushList();
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const block = /^\s*\{(code|noformat)(?::[^}]*)?\}(.*)$/.exec(line);
    if (block) {
      flush();
      const body = [];
      let rest = block[2];
      const close = new RegExp(`\\{${block[1]}\\}`);
      while (!close.test(rest) && i + 1 < lines.length) {
        if (rest) body.push(rest);
        rest = lines[++i];
      }
      const before = rest.split(close)[0];
      if (before) body.push(before);
      out.push(`<pre>${escapeHtml(body.join('\n'))}</pre>`);
      continue;
    }
    if (/^\s*\{quote\}\s*$/.test(line)) {
      flush();
      const body = [];
      while (i + 1 < lines.length && !/^\s*\{quote\}\s*$/.test(lines[i + 1])) body.push(lines[++i]);
      i++;
      out.push(`<blockquote>${body.map(inline).join('<br>')}</blockquote>`);
      continue;
    }
    const h = /^\s*h([1-6])\.\s+(.*)$/.exec(line);
    if (h) {
      flush();
      out.push(`<h${Math.min(6, Number(h[1]) + 2)}>${inline(h[2])}</h${Math.min(6, Number(h[1]) + 2)}>`);
      continue;
    }
    const bq = /^\s*bq\.\s+(.*)$/.exec(line);
    if (bq) {
      flush();
      out.push(`<blockquote>${inline(bq[1])}</blockquote>`);
      continue;
    }
    const li = /^\s*([*#-]+)\s+(.*)$/.exec(line);
    if (li && (li[1][0] !== '-' || li[1].length === 1)) {
      flushPara();
      list.push({ depth: li[1].length, kind: li[1].endsWith('#') ? 'ol' : 'ul', text: li[2] });
      continue;
    }
    if (/^\s*\|/.test(line)) {
      flush();
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++].trim());
      i--;
      const cells = (row) => {
        const head = row.startsWith('||');
        // Keep the "|" of [label|url] links out of the cell split.
        const links = [];
        const safe = row.replace(/\[[^\]]*\]/g, (l) => `\u0001${links.push(l) - 1}\u0001`);
        const parts = safe.replace(/^\|\|?|\|\|?$/g, '').split(head ? '||' : '|');
        return { head, cells: parts.map((x) => x.replace(/\u0001(\d+)\u0001/g, (_, k) => links[Number(k)])) };
      };
      out.push(`<div class="tbl"><table>${rows.map((r) => { const c = cells(r); return `<tr>${c.cells.map((x) => (c.head ? `<th>${inline(x.trim())}</th>` : `<td>${inline(x.trim())}</td>`)).join('')}</tr>`; }).join('')}</table></div>`);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (list.length) flushList();
    para.push(line);
  }
  flush();
  return out.join('');
}

/**
 * GitLab Markdown (a merge request description) as safe HTML. HTML comments, images and wrapper tags (details,
 * summary, div, p, br, …, which Renovate uses) are dropped first; the rest is escaped, and only known Markdown
 * becomes tags: headings, lists (nested by indent), fenced code, quotes, tables, rules, **bold**, *italic*,
 * ~~strike~~, `code` and [text](url) links (http(s) only).
 */
export function markdownToHtml(src) {
  const text = String(src ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/<\/?(details|summary|div|p|span|sup|sub|small|center|b|strong|i|em|code|br|hr|table|thead|tbody|tr|td|th|a)\b[^>]*>/gi, (t) => (/^<br|^<\/?(p|div|summary|tr)\b/i.test(t) ? '\n' : ''));
  const lines = text.split('\n');
  const out = [];
  let para = [];
  let list = [];
  const inline = (raw) => {
    const codes = [];
    let t = escapeHtml(raw).replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
    t = t.replace(/!?\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^)]*&quot;)?\)/g, (whole, label, target) => {
      const href = webLink(target.replace(/&amp;/g, '&'));
      return href ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label || escapeHtml(href)}</a>` : label || whole;
    });
    t = t
      .replace(/\*\*(?=\S)([^*]*?\S)\*\*|__(?=\S)([^_]*?\S)__/g, (_, a, b) => `<strong>${a ?? b}</strong>`)
      .replace(/(^|[\s(>])[*_](?=\S)([^*_\n]*?\S)[*_](?=$|[\s.,;:!?)<])/g, '$1<em>$2</em>')
      .replace(/~~(?=\S)([^~]*?\S)~~/g, '<del>$1</del>');
    return t.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  };
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (!list.length) return;
    let html = '';
    const open = [];
    for (const { depth, kind, text: item } of list) {
      while (open.length > depth) html += `</li></${open.pop()}>`;
      if (open.length === depth && open[depth - 1] !== kind) html += `</li></${open.pop()}>`;
      else if (open.length === depth && depth > 0) html += '</li>';
      while (open.length < depth) {
        open.push(kind);
        html += `<${kind}>`;
      }
      html += `<li>${inline(item)}`;
    }
    while (open.length) html += `</li></${open.pop()}>`;
    out.push(html);
    list = [];
  };
  const flush = () => {
    flushPara();
    flushList();
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      flush();
      const body = [];
      while (i + 1 < lines.length && !lines[i + 1].trim().startsWith(fence[1])) body.push(lines[++i]);
      i++;
      out.push(`<pre>${escapeHtml(body.join('\n'))}</pre>`);
      continue;
    }
    const h = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      const level = Math.min(6, h[1].length + 2);
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push('<hr>');
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const body = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      i--;
      out.push(`<blockquote>${body.map(inline).join('<br>')}</blockquote>`);
      continue;
    }
    if (/^\s*\|/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
      flush();
      const split = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = split(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(split(lines[i++]));
      i--;
      out.push(`<div class="tbl"><table><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</table></div>`);
      continue;
    }
    const li = /^(\s*)([-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
    if (li) {
      flushPara();
      list.push({ depth: Math.floor(li[1].replace(/\t/g, '  ').length / 2) + 1, kind: /\d/.test(li[2]) ? 'ol' : 'ul', text: li[3] });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (list.length) flushList();
    para.push(line.trim());
  }
  flush();
  return out.join('');
}

const MR_STATE = { opened: ['ok', 'Open'], merged: ['merged', 'Merged'], closed: ['bad', 'Closed'], locked: ['idle', 'Locked'] };
const MERGE_TEXT = { mergeable: 'Ready to merge', not_approved: 'Approval required', ci_still_running: 'Pipeline running', ci_must_pass: 'Pipeline must succeed', conflict: 'Merge conflicts', need_rebase: 'Needs a rebase', draft_status: 'Draft', discussions_not_resolved: 'Unresolved threads', checking: 'Checking', not_open: 'Not open', blocked_status: 'Blocked by another merge request', requested_changes: 'Changes requested' };

/** A ticket as a chip that opens its panel. */
const ticketChip = (key) => `<button type="button" class="tchip" data-issue="${escapeHtml(key)}" title="Preview ${escapeHtml(key)}">${ICONS.ticket}${escapeHtml(key)}</button>`;

/**
 * Rendered (already escaped) HTML with the given ticket keys in its text as buttons that open the ticket panel.
 * Tags, links and code stay as they are.
 */
export function linkTickets(html, keys = []) {
  const known = new Set(keys);
  if (!known.size) return html;
  let skip = 0;
  return html
    .split(/(<[^>]*>)/)
    .map((part) => {
      if (part.startsWith('<')) {
        const tag = /^<(\/?)(a|code|pre|button)\b/i.exec(part);
        if (tag) skip = Math.max(0, skip + (tag[1] ? -1 : 1));
        return part;
      }
      if (skip) return part;
      return part.replace(/(?<![A-Za-z0-9_])[A-Z][A-Z0-9]{0,15}-[1-9]\d{0,8}(?![A-Za-z0-9_])/g, (key) =>
        known.has(key) ? `<button type="button" class="tref" data-issue="${escapeHtml(key)}" title="Preview ${escapeHtml(key)}">${escapeHtml(key)}</button>` : key);
    })
    .join('');
}

/**
 * A merge request, or with `github` a pull request in the same shape (see toDetail in github.mjs), for the detail
 * panel: `{title, html, url}`; `approve` is the row's Approve button, if any.
 */
export function mrDetail({ mr, approvals, jobs, diffs }, ctx, approve = '', { github = false, tickets = [] } = {}) {
  const forge = github ? 'GitHub' : 'GitLab';
  const link = (value) => (github ? webLink(value) : safeLink(value, ctx.host));
  const tail = github ? /\/pull\/\d+.*$/ : /\/-\/merge_requests\/.*$/;
  const url = link(mr.web_url);
  const project = mr.references?.full ? mr.references.full.replace(/[!#]\d+$/, '') : String(mr.web_url || '').replace(/^https?:\/\/[^/]+\//, '').replace(tail, '');
  const projectUrl = link(String(mr.web_url || '').replace(tail, ''));
  const draft = mr.draft || mr.work_in_progress;
  const [tone, stateText] = MR_STATE[mr.state] || ['idle', mr.state || 'Unknown'];
  const person = (u) => (u ? `<span class="who">${personRef(u.name || u.username, ctx.avatars)}</span>` : '');
  const approvedBy = (approvals?.approved_by || []).map((a) => a.user).filter(Boolean);
  const required = Number(approvals?.approvals_required) || 0;
  const given = approvedBy.length;
  const ok = required > 0 ? approvals?.approved === true || given >= required : given > 0;
  const badge = img(approvalBadge({ approved: ok, approvalsGiven: given, approvalsRequired: required }), ok ? 'Approved' : `${given} of ${required} approvals`, 18, 'appr-badge');
  // Merge sits on the Approvals row next to Approve, read from this fresh answer (not the minute-old list).
  const sha = mr.sha || mr.diff_refs?.head_sha || '';
  const merge = !github && ctx.merge && mr.state === 'opened' && !draft && sha && mr.user?.can_merge !== false && String(mr.detailed_merge_status || '').toLowerCase() === 'mergeable' && project
    ? mergeButtonHtml(project, mr.iid, sha) : '';
  const pipe = mr.head_pipeline;
  const pipeUrl = link(pipe?.web_url);
  const stages = [];
  for (const j of jobs || []) {
    let st = stages.find((x) => x.name === j.stage);
    if (!st) stages.push((st = { name: j.stage, jobs: [] }));
    st.jobs.push(j);
  }
  const stageStatus = (st) => {
    const ss = st.jobs.map((j) => j.status);
    for (const k of ['failed', 'running', 'pending', 'created', 'manual', 'canceled', 'skipped']) if (ss.includes(k) && !(k === 'failed' && st.jobs.every((j) => j.status !== 'failed' || j.allow_failure))) return k;
    return ss.every((x) => x === 'success' || x === 'skipped') ? 'success' : ss[0] || 'created';
  };
  const pipeline = pipe?.status
    ? `<span class="pipe-row"><span class="pipe">${img(ciStatusIcon(pipe.status), `Pipeline: ${ciStatusInfo(pipe.status).label}`, 16, 'ci-ic')}${pipeUrl ? `<a href="${escapeHtml(pipeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(ciStatusInfo(pipe.status).label)}${pipe.id ? ` #${escapeHtml(pipe.id)}` : ''}</a>` : escapeHtml(ciStatusInfo(pipe.status).label)}</span>` +
      (stages.length ? `<span class="stages">${stages.map((st) => `<span class="stage" title="${escapeHtml(`${st.name}: ${st.jobs.map((j) => `${j.name} (${j.status})`).join(', ')}`)}">${img(ciStatusIcon(stageStatus(st)), '', 14, 'ci-ic')}${escapeHtml(st.name)}</span>`).join('')}</span>` : '') +
      '</span>'
    : '<span class="note">No pipeline</span>';
  const branch = (b) => `<code>${escapeHtml(b)}</code>`;
  const mergeText = MERGE_TEXT[String(mr.detailed_merge_status || '').toLowerCase()] || String(mr.detailed_merge_status || '').replace(/_/g, ' ');
  const html =
    '<div class="dmeta">' +
    facts([
      ['Status', `<span class="dstate"><span class="pill pill-${tone === 'merged' ? 'merged' : tone}">${escapeHtml(stateText)}</span>${draft ? '<span class="pill pill-draft">Draft</span>' : ''}${mergeText && mr.state === 'opened' ? `<span class="note">${escapeHtml(mergeText)}</span>` : ''}</span>`],
      ['Repo', !project ? '' : projectUrl ? `<a class="dref" href="${escapeHtml(projectUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(project)}</a>` : `<span class="dref">${escapeHtml(project)}</span>`],
      ['Branches', `${branch(mr.source_branch)} → ${branch(mr.target_branch)}`],
      ['Author', person(mr.author)],
      [tickets.length > 1 ? 'Tickets' : 'Ticket', tickets.length ? `<span class="dstate">${tickets.map(ticketChip).join('')}</span>` : ''],
      ['Approvals', `<span class="appr-line">${badge}${approvedBy.length ? `<span class="note">by ${approvedBy.map((u) => personRef(u.name || u.username, ctx.avatars, { avatar: false })).join(', ')}</span>` : ''}${approve}${merge}</span>`],
      ['Pipeline', pipeline],
      ['Created', escapeHtml(`${when(mr.created_at, ctx)}${mr.updated_at && mr.updated_at !== mr.created_at ? ` · updated ${ago(mr.updated_at, ctx.now)}` : ''}`)],
      openRow(url, `Open in ${forge}`, github ? '' : 'gitlab'),
    ]) +
    '</div>' +
    (mr.description && mr.description.trim() ? `<div class="dclamp" data-clamp><div class="dtext rich">${linkTickets(markdownToHtml(clip(mr.description, 20000)), tickets)}</div></div>` : '<p class="note">No description.</p>') +
    diffsSection(diffs, url, github ? { forge, filesPath: '/files' } : {});
  return { title: mr.title || `${github ? 'Pull request #' : 'Merge request !'}${mr.iid}`, html, url, urlLabel: `Open in ${forge}` };
}

/** A Jira ticket for the preview drawer: `{title, html}`, everything escaped, the link to Jira at the end. */
/** The merge requests of a ticket for its panel: state, reference and title; those on the dashboard open their panel. */
function issueMrsSection(mrs, ctx, pending = false) {
  if (pending) return '<h3 class="dsub">Merge requests</h3><p class="note" data-pending>Looking for merge requests…</p>';
  if (!Array.isArray(mrs) || !mrs.length) return '';
  const STATE = { opened: ['ok', 'Open'], merged: ['merged', 'Merged'], closed: ['bad', 'Closed'], locked: ['idle', 'Locked'] };
  const rows = mrs.map((mr) => {
    const [tone, text] = mr.draft && mr.state === 'opened' ? ['draft', 'Draft'] : STATE[mr.state] || ['idle', 'Linked'];
    // GitLab's icon of the state; a merge request of unknown state (only linked from the ticket) gets the plain one.
    const icon = MR_STATE_ICONS[mr.draft && mr.state === 'opened' ? 'draft' : mr.state === 'opened' ? 'open' : mr.state] || MR_STATE_ICONS.open;
    const state = `<span class="mrst mrst-${tone}" role="img" title="${escapeHtml(text)}" aria-label="${escapeHtml(text)}">${icon}</span>`;
    // The title only: the reference is in the tooltip and the link.
    const label = `${state}<span class="t" title="${escapeHtml(mr.ref || mr.url)}">${escapeHtml(mr.title || mr.ref || mr.url || '')}</span>`;
    const url = mr.provider === 'github' ? webLink(mr.url) : safeLink(mr.url, ctx.host);
    if (mr.listed) {
      const ext = url ? `<a class="mr-ext" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="Open in ${mr.provider === 'github' ? 'GitHub' : 'GitLab'}" aria-label="Open ${escapeHtml(mr.ref)} in ${mr.provider === 'github' ? 'GitHub' : 'GitLab'}">${ICONS.ext}</a>` : '';
      return `<li class="dmrrow"><button type="button" class="dmr" data-mr="${escapeHtml(mr.ref)}" title="Details of ${escapeHtml(mr.ref)}">${label}</button>${ext}</li>`;
    }
    return url ? `<li><a class="dmr" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}${ICONS.ext}</a></li>` : `<li><span class="dmr">${label}</span></li>`;
  }).join('');
  return `<h3 class="dsub">Merge requests</h3><ul class="dmrs">${rows}</ul>`;
}

export function issueDetail(i, ctx, mrs = [], { mrsPending = false } = {}) {
  const url = webLink(i.url);
  const html =
    '<div class="dmeta">' +
    facts([
      // Compact, like the merge request panel: one row each for the state, the people and the dates.
      ['Status', `<span class="dstate"><span class="pill pill-${issueStatusTone(i.status, i.statusCategory)}">${escapeHtml(i.status)}</span>${[i.issueType, i.priority && `${i.priority} priority`].filter(Boolean).map((x) => `<span class="note">${escapeHtml(x)}</span>`).join('')}</span>`],
      ['Assignee', `<span class="dstate"><span class="who">${personRef(i.assignee || 'Unassigned', ctx.avatars)}</span>${i.reporter && i.reporter !== i.assignee ? `<span class="note">reported by</span><span class="who">${personRef(i.reporter, ctx.avatars)}</span>` : ''}</span>`],
      ['Labels', (i.labels || []).map((l) => `<span class="lbl">${escapeHtml(l)}</span>`).join(' ')],
      ['Created', escapeHtml(`${when(i.created, ctx)}${i.updated && i.updated !== i.created ? ` · updated ${ago(i.updated, ctx.now)}` : ''}`)],
      openRow(url, 'Open in Jira', 'jira'),
    ]) +
    '</div>' +
    issueMrsSection(mrs, ctx, mrsPending) +
    (i.description ? `<div class="dtext rich">${jiraWikiToHtml(clip(i.description, 20000))}</div>` : '<p class="note">No description.</p>');
  return { title: `${i.key} · ${i.summary}`, html, url, urlLabel: 'Open in Jira' };
}

/** An OpsGenie alert for the drawer: `{title, html}`. */
/**
 * A person as a button that opens the person panel (`data-person` carries the display name). `avatar` puts the
 * photo (initials without one) in front, `bold` sets the name in bold. A placeholder name stays plain text.
 */
export function personRef(name, avatars = {}, { avatar = true, bold = false, truncate = false, nameless = false } = {}) {
  const n = String(name || '').trim();
  if (!n) return '';
  let label = bold ? `<b>${escapeHtml(n)}</b>` : escapeHtml(n);
  // In a space-limited pill the name is its own element, so it can end in an ellipsis.
  if (truncate) label = `<span class="pn">${label}</span>`;
  // Only the photo (the name is its tooltip), where the row has no room for it.
  if (nameless && avatar) label = '';
  if (/^unassigned$/i.test(n)) return `${avatar ? avatarImg(n, avatars) : ''}${label}`;
  return `<button type="button" class="pref" data-person="${escapeHtml(n)}" title="About ${escapeHtml(n)}">${avatar ? avatarImg(n, avatars) : ''}${label}</button>`;
}

/** Every person the dashboard data names: authors, approvers, assignees, people on duty, meeting organizers. */
/**
 * The people of the dashboard for the palette (its People group and `whereis`), hidden in the page: each with where
 * HR WORKS has them today, as far as the Team leave data knows (the team; others show no note until opened).
 */
export function peopleSection(data, ctx) {
  const tz = ctx.timeZone || 'Europe/Berlin';
  const today = new Date(ctx.now).toLocaleDateString('en-CA', { timeZone: tz });
  const leave = data?.leave?.data;
  const absences = Array.isArray(leave) ? leave : leave?.absences || [];
  const team = new Set(Array.isArray(leave?.team) ? leave.team : []);
  const items = [...dashboardPeople(data)].sort((a, b) => a.localeCompare(b)).slice(0, 300).map((name) => {
    const own = absences.filter((a) => a.name === name && a.endDate >= today);
    const now = own.find((a) => !isPublicHoliday(a.category) && a.startDate <= today);
    const hol = own.find((a) => isPublicHoliday(a.category) && a.startDate <= today);
    const next = own.filter((a) => !isPublicHoliday(a.category) && a.startDate > today).sort((a, b) => a.startDate.localeCompare(b.startDate))[0];
    const span = (a) => (a.startDate === a.endDate ? shortDay(a.startDate) : `${shortDay(a.startDate)} – ${shortDay(a.endDate)}`);
    const where = now
      ? `${now.category || 'Leave'} ${now.endDate === today ? 'today' : `until ${shortDay(now.endDate)}`}`
      : hol
        ? hol.holiday || 'Public holiday'
        : team.has(name) || own.length
          ? `Present${next ? ` · next: ${next.category || 'Leave'} ${span(next)}` : ''}`
          : '';
    return `<li data-pp="${escapeHtml(name)}" data-where="${escapeHtml(where)}"${now || hol ? ' data-away="1"' : ''}></li>`;
  });
  return `<ul>${items.join('')}</ul>`;
}

export function dashboardPeople(data) {
  const names = new Set();
  const add = (n) => { const v = String(n || '').trim(); if (v && v.length <= 120) names.add(v); };
  for (const mr of data?.mrs?.items || []) { add(mr.author?.name); for (const u of mr.approvedBy || []) add(u.name); }
  for (const k of ['todo', 'inProgress', 'inReview']) for (const t of data?.sprint?.data?.[k] || []) { add(t.assignee); add(t.reporter); }
  for (const t of data?.helpdesk?.data?.tickets || []) { add(t.assignee); add(t.reporter); }
  for (const d of data?.alerts?.data?.duty || []) { if (d?.who) add(d.who); for (const p of d?.people || []) add(p?.name); }
  for (const a of data?.alerts?.data?.alerts || []) { if (a?.acknowledged) add(a.acknowledgedBy); add(a?.owner); for (const n of a?.assignees || []) add(n); }
  for (const m of Array.isArray(data?.meetings?.data) ? data.meetings.data : []) add(m.organizer);
  const leave = data?.leave?.data;
  for (const ab of Array.isArray(leave) ? leave : leave?.absences || []) add(ab.name);
  for (const n of Array.isArray(leave?.team) ? leave.team : []) add(n);
  return names;
}

const PRESENCE = {
  Available: ['ok', 'Available'],
  AvailableIdle: ['ok', 'Available'],
  Busy: ['bad', 'Busy'],
  BusyIdle: ['bad', 'Busy'],
  DoNotDisturb: ['bad', 'Do not disturb'],
  BeRightBack: ['idle', 'Be right back'],
  Away: ['idle', 'Away'],
  Offline: ['idle', 'Offline'],
};
const ACTIVITY = { InAMeeting: 'In a meeting', InACall: 'In a call', Presenting: 'Presenting', OffWork: 'Off work', InAConferenceCall: 'In a call' };

/** The kind of an HR WORKS absence category, for its colour: sick, mobile work or leave. */
function absenceKind(category) {
  const c = String(category || '').toLowerCase();
  if (/krank|sick|ill/.test(c)) return 'sick';
  if (/home|mobil|remote/.test(c)) return 'home';
  return 'leave';
}

function absenceText(ab) {
  if (!ab) return '';
  const range = ab.startDate ? (ab.endDate && ab.endDate !== ab.startDate ? `${ab.startDate} – ${ab.endDate}` : ab.startDate) : '';
  return `${ab.category || 'Leave'}${range ? ` (${range})` : ''}${ab.status ? `, ${ab.status}` : ''}`;
}

/**
 * The person panel: who they are (Teams directory), whether they are around (Teams presence, HR WORKS absence)
 * and how to reach them (Teams chat and call, email). `p` is what the watcher's person lookup returned.
 */
export function personDetail(p, ctx) {
  const name = p?.name || 'Person';
  if (!p?.found) {
    return { title: name, html: `<div class="dmeta">${facts([['Name', `<span class="who">${avatarImg(name, ctx.avatars)}${escapeHtml(name)}</span>`]])}</div><p class="note">${escapeHtml(p?.reason || 'This person was not found in the Teams directory.')}</p>` };
  }
  const email = /^[^\s@<>"]+@[^\s@<>"]+$/.test(p.email || '') ? p.email : '';
  const target = email || (/^8:orgid:[0-9a-f-]{36}$/i.test(p.mri || '') ? p.mri : '');
  const pr = p.presence || {};
  let status = '';
  if (pr.outOfOffice) status = '<span class="pill pill-idle">Out of office</span>';
  else if (pr.availability) {
    const [tone, text] = PRESENCE[pr.availability] || ['idle', pr.availability];
    status = `<span class="pill pill-${tone}">${escapeHtml(text)}</span>${ACTIVITY[pr.activity] ? `<span class="note">${escapeHtml(ACTIVITY[pr.activity])}</span>` : ''}`;
  }
  const ab = p.absence || null;
  let hr = '';
  if (ab?.state === 'away') hr = `<span class="pill pill-bad">Away</span><span class="note">${escapeHtml(absenceText(ab.current))}</span>`;
  else if (ab?.state === 'present') hr = `<span class="pill pill-ok">Present</span>${ab.upcoming ? `<span class="note">Next: ${escapeHtml(absenceText(ab.upcoming))}</span>` : ''}`;
  else if (ab?.state === 'not_found') hr = '<span class="note">Not in the HR WORKS calendar</span>';
  else if (ab?.state === 'unavailable') hr = '<span class="note">HR WORKS is unavailable right now</span>';
  else if (ab?.state === 'pending') hr = '<span class="note" data-pending>Checking HR WORKS…</span>';
  const teams = (kind) => `https://teams.microsoft.com/l/${kind}/0/0?users=${encodeURIComponent(target)}`;
  const reach = [
    target ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(teams('chat'))}" target="_blank" rel="noopener noreferrer">Chat in Teams</a>` : '',
    target ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(teams('call'))}" target="_blank" rel="noopener noreferrer">${ICONS.phone}Call</a>` : '',
    email ? `<a class="btn btn-secondary btn-sm" href="mailto:${escapeHtml(email)}">Email</a>` : '',
  ].filter(Boolean).join('');
  const html =
    `<div class="pcard">${avatarImg(name, ctx.avatars)}<div><b>${escapeHtml(name)}</b>${p.jobTitle ? `<span>${escapeHtml(p.jobTitle)}</span>` : ''}</div></div>` +
    (reach ? `<div class="dactions preach">${reach}</div>` : '') +
    '<div class="dmeta">' +
    facts([
      ['Teams', status ? `<span class="dstate">${status}</span>` : ''],
      ['HR WORKS', hr ? `<span class="dstate">${hr}</span>` : ''],
      ['Email', email ? `<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>` : ''],
      ['Department', escapeHtml(p.department || '')],
      ['Company', escapeHtml(p.company || '')],
    ]) +
    '</div>' +
    (Array.isArray(ab?.days) ? `<h3 class="dsub">Absences</h3>${leavePages([name], ab.days.map((a) => ({ ...a, name })), { ...ctx, now: ctx.now ?? Date.now() }, { solo: true })}` : '');
  return { title: name, html };
}

/** The status of an alert as chips: Open (attention), Acknowledged by Name (green, with a check), Snoozed, or Closed. */
function alertStateChips(a, avatars = {}) {
  const status = String(a.status || 'open').toLowerCase();
  const chips = [];
  if (status === 'closed') chips.push(`<span class="pill pill-ok">${a.provider === 'allquiet' ? 'Resolved' : 'Closed'}</span>`);
  else if (status === 'open') chips.push('<span class="pill pill-warn">Open</span>');
  else chips.push(`<span class="pill pill-draft">${escapeHtml(status.charAt(0).toUpperCase() + status.slice(1))}</span>`);
  if (a.acknowledged && status !== 'closed') chips.push(`<span class="pill pill-ok pill-ack">${ICONS.check}<span>${a.acknowledgedBy ? `Acknowledged by ${personRef(a.acknowledgedBy, avatars)}` : 'Acknowledged'}</span></span>`);
  if (a.snoozed && status !== 'closed') chips.push('<span class="pill pill-draft">Snoozed</span>');
  return `<span class="dstate">${chips.join('')}</span>`;
}

/** Acknowledge and Close for an open alert, on its Status row (like Approve on the merge request's Approvals row). */
function alertActions(a, { close = true } = {}) {
  const id = /^[A-Za-z0-9-]{1,80}$/.test(String(a.id || '')) ? a.id : '';
  if (!id || String(a.status || 'open') === 'closed') return '';
  const ack = a.acknowledged
    ? `<button type="button" class="btn btn-secondary btn-sm btn-unack" data-aact="unacknowledge" data-aid="${escapeHtml(id)}" title="Unacknowledge">${ICONS.undo}<span class="bl">Unack</span></button>`
    : `<button type="button" class="btn btn-secondary btn-sm btn-ack" data-aact="acknowledge" data-aid="${escapeHtml(id)}" title="Acknowledge">${ICONS.check}<span class="bl">ACK</span></button>`;
  const term = a.provider === 'allquiet' ? 'Resolve' : 'Close';
  const shut = close ? `<button type="button" class="btn btn-secondary btn-sm" data-aact="close" data-aid="${escapeHtml(id)}" title="${term}">${ICONS.cross}<span class="bl">${term}</span></button>` : '';
  return ack || shut ? `<span class="aacts">${ack}${shut}</span>` : '';
}

export function alertDetail(a, ctx) {
  const url = webLink(a.url);
  const prio = /^P[1-5]$/.test(a.priority) ? a.priority : 'P?';
  const details = a.details && typeof a.details === 'object' ? Object.entries(a.details).slice(0, 24) : [];
  const html =
    '<div class="dmeta">' +
    facts([
      ['Priority', `<span class="prio prio-${prio.toLowerCase()}">${prio}</span>`],
      ['Status', `<span class="appr-line">${alertStateChips(a, ctx.avatars)}${alertActions(a)}</span>`],
      [Array.isArray(a.assignees) && a.assignees.length > 1 ? 'Assignees' : 'Assignee', (Array.isArray(a.assignees) && a.assignees.length ? a.assignees : [a.owner]).filter(Boolean).map((n) => `<span class="who">${personRef(n, ctx.avatars)}</span>`).join(' ')],
      ['Count', a.count > 1 ? escapeHtml(`${a.count}×`) : ''],
      ['Source', linkify(a.source || '')],
      ['Entity', linkify(a.entity || '')],
      ['Created', escapeHtml(when(a.createdAt, ctx))],
      ['Last seen', escapeHtml(when(a.lastOccurredAt || a.updatedAt, ctx))],
      ['Tags', (a.tags || []).slice(0, 30).map((t) => `<span class="lbl">${escapeHtml(t)}</span>`).join(' ')],
      openRow(url, `Open in ${a.providerLabel || 'OpsGenie'}`, a.provider === 'allquiet' ? 'allquiet' : 'opsgenie'),
    ]) +
    '</div>' +
    (a.description ? `<div class="dtext">${linkify(clip(a.description, 4000))}</div>` : '') +
    (details.length ? `<h3 class="dsub">Details</h3>${facts(details.map(([k, v]) => [k, linkify(clip(typeof v === 'string' ? v : JSON.stringify(v), 400))]))}` : '');
  return { title: a.message || 'Alert', html, url, urlLabel: `Open in ${a.providerLabel || 'OpsGenie'}` };
}

/** The numbers at the top: what waits for the user, their own merge requests, their sprint tickets, open alerts. */
/** The summary tiles: each one is a small card of its own (`st-…`), hidden and moved like the other cards. */
export const STAT_CARDS = [
  ['st-review', 'Review requested', 'mrs'],
  ['st-mine', 'Your merge requests', 'mrs'],
  ['st-sprint', 'Your sprint tickets', 'sprint'],
  ['st-alerts', 'Open alerts', 'alerts'],
];

/** The summary tiles' bodies by card: the number and its line, a button that opens the matching view. */
export function statsSection(data, ctx) {
  const mrs = data.mrs.items || [];
  const review = mrs.filter((mr) => mrFilters(mr, ctx.username).includes('review')).length;
  const mine = mrs.filter((mr) => mrFilters(mr, ctx.username).includes('mine'));
  const mineReady = mine.filter((mr) => mr.mergeStatus === 'mergeable').length;
  const me = lower(ctx.name);
  const sprint = data.sprint.data || {};
  const myTickets = [...(sprint.todo || []), ...(sprint.inProgress || [])].filter((t) => me && lower(t.assignee) === me).length;
  const alerts = data.alerts.data?.alerts || [];
  const urgent = alerts.filter((a) => a.priority === 'P1' || a.priority === 'P2').length;
  const tile = (view, label, value, sub, tone = '', filter = '') =>
    `<button type="button" class="stat${tone ? ` stat-${tone}` : ''}" data-view-to="${view}"${filter ? ` data-mrf-set="${filter}"` : ''} aria-label="${escapeHtml(`${label}: ${value}, ${sub}`)}"><span class="v">${value}</span><span class="s">${sub}</span></button>`;
  return {
    'st-review': tile('mrs', 'Review requested', data.mrs.error ? '–' : review, review === 1 ? 'merge request waits for you' : 'merge requests wait for you', review ? 'accent' : '', 'review'),
    'st-mine': tile('mrs', 'Your merge requests', data.mrs.error ? '–' : mine.length, `${mineReady} ready to merge`, '', 'mine'),
    'st-sprint': tile('sprint', 'Your sprint tickets', data.sprint.error ? '–' : myTickets, 'to do or in progress'),
    'st-alerts': tile('alerts', 'Open alerts', data.alerts.error ? '–' : alerts.length, urgent ? `${urgent} with P1 or P2` : 'none urgent', urgent ? 'bad' : ''),
  };
}

/** All sections as HTML by name: the page and its refreshes are drawn by the same code. */
export function renderSections(data, ctx) {
  return {
    ...statsSection(data, ctx),
    mrs: mrsSection(data.mrs, ctx),
    daily: dailySection(data.leave, data.sprint, ctx),
    sprint: sprintSection(data.sprint, ctx),
    helpdesk: helpdeskSection(data.helpdesk, ctx),
    alerts: alertsSection(data.alerts, ctx),
    oncall: oncallSection(data.alerts, ctx),
    meetings: meetingsSection(data.meetings, ctx),
    leave: leaveSection(data.leave, ctx),
    teamleave: teamLeaveSection(data.leave, ctx),
    people: peopleSection(data, ctx),
  };
}

/** Counters for the navigation, by section. */
export function navCounts(data, ctx) {
  const mrs = data.mrs.items || [];
  return {
    mrs: mrs.filter((mr) => mrFilters(mr, ctx.username).includes('review')).length,
    alerts: (data.alerts.data?.alerts || []).length,
  };
}

// --- desktop notifications ---

// The events a visitor can be notified about: key, label and description for the settings page.
export const NOTIFY_KINDS = [
  ['review', 'Review requested', 'A merge request asks for your review.'],
  ['approved', 'Approval on your merge request', 'Somebody approves one of your merge requests.'],
  ['ready', 'Ready to merge', 'One of your merge requests can be merged.'],
  ['pipeline', 'Pipeline failed', 'The pipeline of one of your merge requests fails.'],
  ['assigned', 'Sprint ticket assigned', 'A ticket of the active sprint is assigned to you.'],
  ['alert', 'New alert', 'An OpsGenie alert opens, at the priority you choose or higher.'],
  ['meeting', 'Meeting starts soon', 'One of the next meetings starts in a few minutes.'],
];

// The settings of a browser that has not chosen yet: notifications off, every event on once they are switched on.
export const NOTIFY_DEFAULTS = { on: false, kinds: Object.fromEntries(NOTIFY_KINDS.map(([k]) => [k, true])), prio: 'P2', lead: 5 };
export const NOTIFY_LEADS = [1, 5, 10, 15, 30];

const MEETING_HORIZON_MS = 86_400_000;

/** Settings as a browser sends them, made safe: known kinds only, a priority P1-P5, a lead time from the list. */
export function normalizeNotifySettings(s) {
  const src = s && typeof s === 'object' ? s : {};
  const kinds = Object.fromEntries(NOTIFY_KINDS.map(([k]) => [k, typeof src.kinds?.[k] === 'boolean' ? src.kinds[k] : NOTIFY_DEFAULTS.kinds[k]]));
  return { kinds, prio: /^P[1-5]$/.test(src.prio) ? src.prio : NOTIFY_DEFAULTS.prio, lead: NOTIFY_LEADS.includes(src.lead) ? src.lead : NOTIFY_DEFAULTS.lead };
}

/** Whether these settings ask for this event (its kind is on; an alert at the chosen priority or higher). */
export function wantsEvent(ev, settings) {
  return settings.kinds[ev.k] === true && (ev.k !== 'alert' || (ev.p || 5) <= Number(settings.prio.slice(1)));
}

/**
 * What can cause a notification now, from the same data the page shows: `{id, k, t, b, v, o?, p?, at?}` with a
 * stable id, the kind, the title and body (plain text), the view to open, the item to open (`['mr'|'issue'|'alert',
 * key]`), the alert priority (1-5) and a meeting's start (ms). The browser compares the ids with what it saw before
 * and decides, with the visitor's settings, what to show; the server keeps no notification state.
 */
export function notifyEvents(data, ctx) {
  const me = lower(ctx.username);
  const events = [];
  for (const mr of data.mrs.items || []) {
    const key = mrKey(mr);
    const filters = mrFilters(mr, ctx.username);
    const ref = `${key} · ${mr.title}`;
    if (filters.includes('review')) events.push({ id: `review:${key}`, k: 'review', t: `Review requested by ${mr.author.name}`, b: ref, v: 'mrs', o: ['mr', key] });
    if (!filters.includes('mine')) continue;
    for (const u of mr.approvedBy) {
      if (u.username !== me) events.push({ id: `approved:${key}:${u.username}`, k: 'approved', t: `${u.name} approved your merge request`, b: ref, v: 'mrs', o: ['mr', key] });
    }
    if (mr.mergeStatus === 'mergeable') events.push({ id: `ready:${key}`, k: 'ready', t: 'Ready to merge', b: ref, v: 'mrs', o: ['mr', key] });
    if (mr.pipeline === 'failed') events.push({ id: `pipeline:${key}@${mr.sha}`, k: 'pipeline', t: 'Pipeline failed', b: ref, v: 'mrs', o: ['mr', key] });
  }
  const name = lower(ctx.name);
  for (const [col] of SPRINT_COLUMNS) {
    for (const t of data.sprint.data?.[col] || []) {
      if (name && t.key && lower(t.assignee) === name) events.push({ id: `assigned:${t.key}`, k: 'assigned', t: `${t.key} is assigned to you`, b: String(t.summary || ''), v: 'sprint', o: ['issue', t.key] });
    }
  }
  for (const a of data.alerts.data?.alerts || []) {
    const id = String(a.id || a.tinyId || '');
    if (!id || a.acknowledged) continue;
    const p = /^P[1-5]$/.test(a.priority) ? Number(a.priority[1]) : 5;
    events.push({ id: `alert:${id}`, k: 'alert', t: `P${p} alert${a.queue ? ` · ${a.queue}` : ''}`, b: String(a.message || 'Alert'), v: 'alerts', o: ['alert', id], p });
  }
  const time = (d) => new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: ctx.timeZone });
  for (const m of data.meetings.data || []) {
    const at = Date.parse(m.startTime);
    if (!Number.isFinite(at) || at <= ctx.now || at > ctx.now + MEETING_HORIZON_MS) continue;
    events.push({ id: `meeting:${m.subject}@${m.startTime}`, k: 'meeting', t: String(m.subject || 'Meeting'), b: `Starts at ${time(at)}${m.organizer ? ` · ${m.organizer}` : ''}`, v: 'meetings', at });
  }
  return events;
}

const BYO_ROWS = [['jira', 'Jira', 'Personal access token'], ['youtrack', 'YouTrack', 'Permanent token (perm:…)'], ['opsgenie_oncall', 'OpsGenie, on-call team', 'API key of the on-call team'], ['opsgenie_support', 'OpsGenie, support team', 'API key of the support team']];

/**
 * The rows of "Your own keys". All Quiet has one token for all teams (a personal access token), so its row is
 * one, under the name and the link of All Quiet; OpsGenie has a key per team.
 */
function byoRows(keyLinks = {}) {
  const allquiet = keyLinks?.alerting === 'allquiet';
  return BYO_ROWS.filter(([k]) => (k !== 'youtrack' || webLink(keyLinks?.youtrack)) && !(allquiet && k === 'opsgenie_support')).map(([k, label, hint]) =>
    allquiet && k === 'opsgenie_oncall' ? [k, 'All Quiet', 'Personal access token', 'Needs read access to incidents and on-call, and update access to acknowledge.'] : [k, label, hint, ''],
  );
}

/** The settings view: which events notify this browser. Drawn once; the script fills in the stored choices. */
export function settingsSection(keyLinks = {}) {
  const prio = [1, 2, 3, 4, 5].map((n) => `<option value="P${n}"${`P${n}` === NOTIFY_DEFAULTS.prio ? ' selected' : ''}>${n === 1 ? 'P1 only' : n === 5 ? 'Any priority' : `P1 to P${n}`}</option>`).join('');
  const lead = NOTIFY_LEADS.map((n) => `<option value="${n}"${n === NOTIFY_DEFAULTS.lead ? ' selected' : ''}>${n} min before</option>`).join('');
  const extra = { alert: `<select class="set-sel" data-notify-prio aria-label="Lowest alert priority that notifies">${prio}</select>`, meeting: `<select class="set-sel" data-notify-lead aria-label="How long before a meeting">${lead}</select>` };
  const rows = NOTIFY_KINDS.map(([k, label, desc]) =>
    `<div class="set-row"><label class="set-lab" for="nk-${k}"><b>${escapeHtml(label)}</b><small>${escapeHtml(desc)}</small></label>${extra[k] || ''}<input type="checkbox" class="switch" role="switch" id="nk-${k}" data-notify-kind="${k}"${NOTIFY_DEFAULTS.kinds[k] ? ' checked' : ''}></div>`).join('');
  return (
    '<section class="settings" data-settings aria-labelledby="h-settings"><h2 class="set-title" id="h-settings">Settings</h2>' +
    `<div class="set-card"><header><h3>${ICONS.bell}Desktop notifications</h3></header>` +
    '<p class="set-note">The dashboard notifies you about new events, also when it is closed if the browser supports push messages. Each browser keeps its own choices.</p>' +
    `<div class="set-row set-master"><label class="set-lab" for="nk-on"><b>Notifications</b><small data-notify-state>Off.</small></label><button type="button" class="btn btn-secondary btn-sm" data-notify-test disabled>Send a test</button><input type="checkbox" class="switch" role="switch" id="nk-on" data-notify-on></div>` +
    `<details class="set-kinds" data-notify-kinds><summary>Notify me when<span class="set-sum" data-notify-sum></span>${ICONS.down}</summary>${rows}</details></div>` +
    `<div class="set-card"><header><h3>${ICONS.todialog}Details panel</h3></header>` +
    '<p class="set-note">Tickets, merge requests, alerts and people open in a details panel. Drag its left edge to resize it; the width is remembered. The button in its header switches between the two for the current panel.</p>' +
    '<div class="set-row"><label class="set-lab" for="dp-mode"><b>Open details as</b><small>Each browser keeps its own choice.</small></label><select class="set-sel" id="dp-mode" data-drawer-pref aria-label="Open details as"><option value="side">Sidebar</option><option value="dialog">Dialog</option></select></div></div>' +
    '<div class="set-card"><header><h3>' + ICONS.settings + 'Your own keys</h3></header>' +
    '<p class="set-note">The dashboard reads Jira, YouTrack and ' + (keyLinks?.alerting === 'allquiet' ? 'All Quiet' : 'OpsGenie') + ' with a shared account. Add your own key and it is used instead: you see what you may see, and tickets you move and alerts you acknowledge are done as you. A key stays in this browser. It is sent with each request, used for that request, and never stored on the server.</p>' +
    // YouTrack's row only on a server that has YouTrack (its token page link is set then).
    byoRows(keyLinks).map(([k, label, hint, note]) => `<div class="set-row" data-byo="${k}">${SERVICE_ICONS[keyLinks?.alerting === 'allquiet' && k === 'opsgenie_oncall' ? 'allquiet' : k.split('_')[0]] ? `<img class="byo-logo" src="${escapeHtml(SERVICE_ICONS[keyLinks?.alerting === 'allquiet' && k === 'opsgenie_oncall' ? 'allquiet' : k.split('_')[0]])}" width="24" height="24" alt="">` : ''}<label class="set-lab" for="byo-${k}"><b>${label}</b><small data-byo-state>Using the shared account.</small>${webLink(keyLinks?.[k]) ? `<a class="byo-link" href="${escapeHtml(webLink(keyLinks[k]))}" target="_blank" rel="noopener noreferrer">${k === 'jira' || k === 'youtrack' || keyLinks?.alerting === 'allquiet' ? 'Create a token' : 'Create an API key'}${ICONS.ext}</a>` : ''}<small class="byo-msg" data-byo-msg role="status" aria-live="polite"></small></label><input type="password" class="set-in" id="byo-${k}" data-byo-input autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${hint}"${note ? ` title="${escapeHtml(note)}"` : ''}><button type="button" class="btn btn-secondary btn-sm" data-byo-test>Test</button><button type="button" class="btn btn-secondary btn-sm" data-byo-save>Save</button><button type="button" class="btn btn-secondary btn-sm" data-byo-clear hidden>Remove</button></div>`).join('') +
    '</div></section>'
  );
}

const NAV = [
  ['overview', 'Overview', 'Overview'],
  ['mrs', 'Merge requests', 'MRs'],
  ['sprint', 'Ticketing', 'Tickets'],
  ['alerts', 'Alerts', 'Alerts'],
  ['meetings', 'Calendar', 'Calendar'],
];

// The cards in their default order, with their default width in columns of a 12-column grid. Each visitor can
// move and resize them; the layout is kept in their browser (localStorage), never on the server.
const SECTIONS = [
  ...STAT_CARDS.map(([k, title]) => [k, title]),
  ['mrs', 'Merge requests'],
  ['alerts', 'Alerts'],
  ['oncall', 'On-call'],
  ['daily', 'Daily'],
  ['sprint', 'Active sprint'],
  ['helpdesk', 'Helpdesk'],
  ['meetings', 'Calendar'],
  ['leave', 'Leave'],
  ['teamleave', 'Team leave'],
];

// The default layout: rows of columns (relative widths) holding stacks of cards. Each visitor can rearrange it.
export const DEFAULT_LAYOUT = { rows: [{ cols: STAT_CARDS.map(([k]) => ({ w: 3, cards: [k] })) }, { cols: [{ w: 8, cards: ['mrs', 'daily', 'sprint', 'helpdesk'] }, { w: 4, cards: ['alerts', 'oncall', 'meetings', 'leave'] }] }, { cols: [{ w: 12, cards: ['teamleave'] }] }] };

/** The body of the dashboard page (inside the common header). */
export function dashboardBody({ data, ctx, csrf, filter, updated, pushKey = '' }) {
  const s = renderSections(data, ctx);
  const counts = navCounts(data, ctx);
  const events = notifyEvents(data, ctx);
  const badge = (k) => (counts[k] ? `<span class="badge${k === 'alerts' ? ' badge-bad' : ''}" data-count="${k}">${counts[k]}</span>` : `<span class="badge" data-count="${k}" hidden></span>`);
  const nav = (short) => NAV.map(([k, label, brief]) => `<button type="button" data-view-to="${k}"${short && brief !== label ? ` aria-label="${label}"` : ''}${short ? '' : ` title="${label}"`}>${ICONS[k]}<span>${short ? brief : label}</span>${k === 'mrs' || k === 'alerts' ? badge(k) : ''}</button>`).join('');
  // The sprint card's filter sits in its header; the page script keeps its count in step with the board.
  // The Team leave card pages through four weeks at a time (the range of the page shown beside the arrows).
  const TL_NAV = `<span class="mpills tlnav"><small class="tlr" data-tlp-label></small>${tlNavButtons()}</span>`;
  const MEET_PREV = '<button type="button" class="toggle chip-h" data-mprev-toggle aria-pressed="false" title="Also show the meetings of the last seven days">Earlier</button>';
  const MEET_PILLS = ['today', 'tomorrow'].map((k) => `<button type="button" class="toggle chip-h" data-mtf-to="${k}" aria-pressed="false" title="Show only ${k}'s meetings">${k === 'today' ? 'Today' : 'Tomorrow'}<span class="n" data-mtf-n="${k}"></span></button>`).join('');
  // The Alerts card's label filter (moved here from the card body by the page script on every refresh) and its
  // history toggle.
  const ALERT_HEAD = '<span class="alhead" data-alhead></span><button type="button" class="toggle chip-h" data-alclosed aria-pressed="false" title="Also show the latest closed, resolved and archived alerts">Closed &amp; archived</button><button type="button" class="toggle chip-h" data-alack aria-pressed="false" title="Hide the alerts someone has acknowledged">Hide ACK\'d</button>';
  const SPRINT_MINE_TOGGLE = '<button type="button" class="toggle chip-h" data-sprintmine-toggle aria-pressed="false" title="Show only the tickets assigned to you">Only mine<span class="n" data-sprintmine-n></span></button>';
  // The merge request card's filters sit in its header, next to the title; the page script counts the rows.
  const MR_CHIPS = `<div class="chips hchips" role="group" aria-label="Filter merge requests">${FILTERS.map(([k, label]) => `<button type="button" data-mrf-to="${k}">${label}<span class="n" data-mrf-n="${k}"></span></button>`).join('')}<span class="chips-sep"></span><button type="button" class="toggle" data-nodraft-toggle aria-pressed="false" title="Show draft merge requests">Drafts<span class="n" data-mrf-n="draft"></span></button></div>`;
  const box = ([k, title]) =>
    `<section class="box box-${k}${k.startsWith('st-') ? ' box-st' : ''}" data-sec="${k}" aria-labelledby="h-${k}">` +
    `<header><h2 id="h-${k}">${ICONS[STAT_ICONS[k] || k]}${title}</h2>${k === 'mrs' ? MR_CHIPS : k === 'sprint' ? SPRINT_MINE_TOGGLE : k === 'meetings' ? `<span class="mpills">${MEET_PILLS}${MEET_PREV}</span>` : k === 'teamleave' ? TL_NAV : k === 'alerts' ? ALERT_HEAD : k === 'oncall' ? '<span class="hslot" data-hslot></span>' : ''}<span class="tools"><button type="button" class="tool tmv" data-move="-1" title="Move up" aria-label="Move ${title} up">${ICONS.up}</button><button type="button" class="tool tmv" data-move="1" title="Move down" aria-label="Move ${title} down">${ICONS.down}</button><button type="button" class="tool" data-hide title="Hide this card" aria-label="Hide ${title}">${ICONS.hide}</button><button type="button" class="tool grip" data-grip title="Move with the arrow keys" aria-label="Move ${title}: arrow keys">${ICONS.grip}</button></span></header>` +
    `<div class="box-body" data-sec-body="${k}">${s[k]}</div><span class="rs" data-resize title="Drag to resize (height, and the width against the next column); double-click to reset the height" aria-hidden="true"></span></section>`;
  const STAT_ICONS = Object.fromEntries(STAT_CARDS.map(([k, , icon]) => [k, icon]));
  const byKey = Object.fromEntries(SECTIONS.map((sec) => [sec[0], sec]));
  const layout = DEFAULT_LAYOUT.rows
    .map((r) => `<div class="lrow">${r.cols.map((c) => `<div class="lcol" style="--w:${c.w}">${c.cards.map((k) => box(byKey[k])).join('')}</div>`).join('')}</div>`)
    .join('');
  return (
    `<div class="dash" id="dash" data-view="overview" data-nodraft="1" data-mrf="${escapeHtml(filter)}" data-events="${escapeHtml(JSON.stringify(events))}" data-notify-defaults="${escapeHtml(JSON.stringify(NOTIFY_DEFAULTS))}"${pushKey ? ` data-push-key="${escapeHtml(pushKey)}"` : ''}>` +
    `<nav class="side" aria-label="Dashboard">${nav(false)}<div class="side-foot"><button type="button" class="sync" data-refresh title="Updated ${escapeHtml(updated)}, refreshes every minute. Click to refresh now.">${ICONS.refresh}<span id="dash-updated">${escapeHtml(updated)}</span></button><a class="side-gh" href="https://github.com/pschmitt/teams-live" target="_blank" rel="noopener noreferrer" title="teams-live on GitHub" aria-label="teams-live on GitHub">${GITHUB_MARK}</a><button type="button" class="side-toggle" data-collapse aria-expanded="true" title="Collapse sidebar" aria-label="Collapse sidebar">${ICONS.collapse}</button></div></nav>` +
    `<div class="dmain"><h1 class="sr">Dashboard</h1><div class="offline-bar" data-offline-bar hidden>${ICONS.offline}<span>The dashboard server cannot be reached (you are offline, or it is restarting). This is the dashboard as last loaded; approving and moving tickets wait until it is back.</span></div>` +
    `<div class="editbar" data-editbar><span class="hint">${ICONS.edit}<span class="hint-wide">Drag a card by its header: onto a card to stack it, to a card's side for a new column, onto a "New row" strip for a row of its own. Drag a card's corner or the column gaps to resize.</span><span class="hint-narrow">Move a card with the arrows in its header, hide it with the eye.</span></span><span class="hidden-bar" data-hidden-bar hidden></span><span class="sp"></span><button type="button" class="btn btn-secondary btn-sm" data-layout-reset disabled>Reset layout</button><button type="button" class="btn btn-sm" data-edit-done>Done</button></div>` +
    `<div class="layout" data-layout data-default="${escapeHtml(JSON.stringify(DEFAULT_LAYOUT))}">${layout}</div><dialog class="set-dlg" data-settings-dlg aria-labelledby="h-settings"><button type="button" class="tool set-close" data-settings-close aria-label="Close the settings" title="Close">${ICONS.close}</button>${settingsSection(ctx.keyLinks)}</dialog></div>` +
    `<nav class="tabbar" aria-label="Dashboard sections">${nav(true)}</nav>` +
    `<div hidden data-sec-body="people">${s.people}</div>` +
    `<div class="palette" data-palette hidden><div class="pal-bg" data-pal-close></div><div class="pal-box" role="dialog" aria-modal="true" aria-label="Search and commands"><div class="pal-top">${ICONS.search}<input class="pal-in" data-pal-in type="text" placeholder="Search merge requests, tickets, alerts and people, or type a command (whereis, mrs, alerts, sprint, go)" autocomplete="off" spellcheck="false" aria-controls="pal-list"></div><ul class="pal-list" id="pal-list" data-pal-list role="listbox"></ul><div hidden data-pal-icons>${['gitlab', 'jira', 'opsgenie', 'allquiet'].map((k) => `<img data-ico="${k}" src="${escapeHtml(SERVICE_ICONS[k])}" width="16" height="16" alt="">`).join('')}${['overview', 'mrs', 'sprint', 'alerts', 'meetings', 'bolt', 'refresh', 'edit', 'collapse', 'hide', 'undo', 'settings', 'bell', 'person'].map((k) => `<span data-ico="${k}">${ICONS[k]}</span>`).join('')}</div><div class="pal-foot"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>Enter</kbd> open</span><span><kbd>Esc</kbd> close</span></div></div></div>` +
    `<div class="drawer" data-drawer hidden><div class="drawer-bg" data-drawer-close></div><aside class="drawer-panel" role="dialog" aria-modal="true" aria-labelledby="drawer-title"><div class="drawer-grip" data-drawer-grip role="separator" aria-orientation="vertical" aria-label="Resize the details panel" tabindex="0" title="Drag to resize, double-click to reset"></div><header><h2 id="drawer-title"></h2><button type="button" class="tool" data-drawer-mode aria-label="Show as dialog" title="Show as dialog">${ICONS.todialog}${ICONS.tosidebar}</button><button type="button" class="tool" data-drawer-close aria-label="Close">${ICONS.close}</button></header><div class="drawer-body" data-drawer-body></div></aside></div>` +
    `<input type="hidden" id="dash-csrf" value="${escapeHtml(csrf)}"><div class="toasts" id="toasts" role="status" aria-live="polite"></div></div>`
  );
}


/** The web app manifest: the dashboard installs as an app (standalone window, the cap as its icon). */
export function webManifest(dashPath) {
  return {
    name: 'teams-live dashboard',
    short_name: 'teams-live',
    description: 'Merge requests, the active sprint, alerts and meetings.',
    id: dashPath,
    start_url: dashPath,
    scope: dashPath,
    display: 'standalone',
    background_color: '#18171d',
    theme_color: '#1f1e24',
    icons: [
      { src: `${dashPath}/icon-192.png`, sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
      { src: `${dashPath}/icon-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ],
  };
}

/**
 * The service worker: the offline mode. It keeps the last signed-in dashboard page and its data (only responses
 * the server marks with X-TL-Offline, never the sign-in page) and the app icons; when the network fails it answers
 * from that copy, marked X-TL-From-Cache so the page shows that it is offline. Writes (approve, move) always go to
 * the network. A sign-out (or a 401) clears the copy. A click on a desktop notification focuses an open dashboard
 * (which then opens the event) or opens a new one on the event's view; a push message from the server becomes such
 * a notification, also when no dashboard is open.
 */
export function serviceWorkerScript(dashPath) {
  const root = JSON.stringify(dashPath);
  return `const CACHE='tl-dashboard',ROOT=${root};
const KEEP=[ROOT,ROOT+'/data'],ASSETS=[ROOT+'/manifest.webmanifest',ROOT+'/icon-192.png',ROOT+'/icon-512.png'];
self.addEventListener('install',function(){self.skipWaiting()});
self.addEventListener('activate',function(e){e.waitUntil(self.clients.claim())});
self.addEventListener('push',function(e){var x={};try{x=e.data?e.data.json():{}}catch(err){}var v=/^(overview|mrs|sprint|alerts|meetings|settings)$/.test(x.v)?x.v:'overview';e.waitUntil(self.registration.showNotification(typeof x.t==='string'?x.t:'teams-live',{body:typeof x.b==='string'?x.b:'',tag:typeof x.id==='string'?x.id:'tl',icon:ROOT+'/icon-192.png',badge:ROOT+'/icon-192.png',data:{v:v,o:Array.isArray(x.o)?x.o:null,url:ROOT+'#'+v}}))});
self.addEventListener('notificationclick',function(e){e.notification.close();var x=e.notification.data||{},url=typeof x.url==='string'&&x.url.indexOf(ROOT+'#')===0?x.url:ROOT;e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(function(cs){for(var i=0;i<cs.length;i++){var c=cs[i];if(new URL(c.url).pathname===ROOT&&'focus' in c){c.postMessage({tl:'open',v:x.v,o:x.o});return c.focus()}}return self.clients.openWindow(url)}))});
self.addEventListener('message',function(e){if(e.data==='forget')e.waitUntil?e.waitUntil(caches.delete(CACHE)):caches.delete(CACHE)});
function cached(path){return caches.open(CACHE).then(function(c){return c.match(path)}).then(function(m){if(!m)return new Response('offline',{status:503,headers:{'Content-Type':'text/plain'}});var h=new Headers(m.headers);h.set('X-TL-From-Cache','1');return new Response(m.body,{status:m.status,headers:h})})}
self.addEventListener('fetch',function(e){var r=e.request;if(r.method!=='GET')return;var u=new URL(r.url);if(u.origin!==self.location.origin)return;var p=u.pathname,page=KEEP.indexOf(p)>=0,asset=ASSETS.indexOf(p)>=0;if(!page&&!asset)return;
e.respondWith(fetch(r).then(function(res){if(res.ok&&(asset||res.headers.get('X-TL-Offline')==='1')){var copy=res.clone();e.waitUntil(caches.open(CACHE).then(function(c){return c.put(p,copy)}))}if(res.status===401&&page)e.waitUntil(caches.delete(CACHE));if(page&&res.status>=500)return cached(p).then(function(c){return c.headers.get('X-TL-From-Cache')?c:res});return res}).catch(function(){return cached(p)}))});
`;
}

/** The page action in the top bar, next to the account: switches the layout edit mode. */
export const CUSTOMIZE_BUTTON = `<button type="button" class="hdr-btn hdr-search" data-pal-open title="Search and commands (Ctrl+K)" aria-label="Search and commands">${ICONS.search}<span>Search</span><kbd>Ctrl K</kbd></button><button type="button" class="hdr-btn" data-edit-toggle aria-pressed="false" title="Customize the dashboard: move, resize and hide cards" aria-label="Customize the dashboard">${ICONS.edit}</button>`;

export const DASHBOARD_CSS = [
  '.hdr-search{width:auto!important;gap:.45rem;padding:0 .6rem!important;font:inherit;font-size:.85rem;display:inline-flex!important;align-items:center}.hdr-search kbd{font:600 .68rem var(--mono);border:1px solid rgba(255,255,255,.25);border-radius:4px;padding:0 .3rem;opacity:.75}.hdr-search+.hdr-btn{margin-left:.35rem}',
  '.palette{position:fixed;inset:0;z-index:50}.palette[hidden]{display:none}.pal-bg{position:absolute;inset:0;background:rgba(0,0,0,.4);animation:tl-fade .15s var(--ease)}',
  '.pal-box{position:relative;margin:12vh auto 0;width:min(40rem,calc(100vw - 2rem));background:var(--panel);border:1px solid var(--line);border-radius:10px;box-shadow:var(--shadow-lg);overflow:hidden;animation:tl-menu .16s var(--ease)}',
  '.pal-top{display:flex;align-items:center;gap:.6rem;padding:.75rem 1rem;border-bottom:1px solid var(--line)}.pal-top .di{width:18px;height:18px;color:var(--muted)}.pal-in{flex:1;border:0;outline:0;background:none;color:var(--text);font:inherit;font-size:1rem}',
  '.pal-list{list-style:none;margin:0;padding:.35rem;max-height:min(55vh,28rem);overflow:auto;scrollbar-width:thin}.pal-list .grp{font-size:.7rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);padding:.55rem .6rem .25rem}',
  '.pal-list .ico{flex:none;width:16px;height:16px;display:grid;place-items:center;align-self:center;color:var(--muted)}.pal-list .ico .di{width:15px;height:15px}.pal-list .it[aria-selected=true] .ico{color:inherit}',
  '.pal-list .it{display:flex;gap:.6rem;align-items:baseline;padding:.45rem .6rem;border-radius:6px;cursor:pointer}.pal-list .it .t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.pal-list .it .s{font:.75rem var(--mono);color:var(--muted);white-space:nowrap}.pal-list .it[aria-selected=true]{background:var(--run-bg);color:var(--run)}.pal-list .none{color:var(--muted);padding:.75rem .6rem}',
  '.pal-foot{display:flex;gap:1rem;padding:.45rem 1rem;border-top:1px solid var(--line);font-size:.75rem;color:var(--muted);background:var(--subtle)}.pal-foot kbd{font:600 .7rem var(--mono);border:1px solid var(--line-strong);border-bottom-width:2px;border-radius:4px;padding:0 .3rem;margin-right:.2rem;background:var(--panel)}',
  '.offline-bar{display:flex;gap:.6rem;align-items:center;padding:.6rem .85rem;border-radius:8px;background:var(--warn-bg);color:var(--warn);font-size:.88rem;font-weight:600}.offline-bar[hidden]{display:none}.offline-bar .di{width:18px;height:18px;flex:none}.dash.is-offline .side .sync{color:var(--warn)}',
  '@media (max-width:48rem){.hdr-search span,.hdr-search kbd{display:none}}',
  '.hdr-btn{margin-left:auto;display:grid;place-items:center;width:32px;height:32px;border:0;border-radius:6px;background:none;color:var(--bar-text);opacity:.8;cursor:pointer;transition:background .15s,opacity .15s}.hdr-btn:hover{background:rgba(255,255,255,.1);opacity:1}.hdr-btn[aria-pressed=true]{background:var(--btn);opacity:1}.hdr-btn .di{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}.hdr-btn+.header-account{margin-left:.5rem}',
  '.shell.dashboard{max-width:none;padding:0}body:has(.dash) .brand{margin-bottom:0}',
  '.dash{--sw:13.5rem;background:linear-gradient(90deg,var(--subtle) 0 calc(var(--sw) - 1px),var(--line) calc(var(--sw) - 1px) var(--sw),transparent var(--sw));display:grid;grid-template-columns:13.5rem minmax(0,1fr);gap:0;min-height:calc(100vh - 49px);min-height:calc(100dvh - 49px);transition:grid-template-columns .3s var(--ease)}',
  '.side span{white-space:nowrap;overflow:hidden;transition:opacity .2s}.side button{position:relative;min-height:36px}',
  '.dash.collapsed{--sw:3.75rem;grid-template-columns:3.75rem minmax(0,1fr)}.dash.collapsed .side span{opacity:0;width:0}.dash.collapsed .side button{justify-content:center;gap:0;padding-inline:0}',
  '.side-foot{margin-top:auto;display:flex;align-items:center;gap:.25rem;padding-top:.5rem;border-top:1px solid var(--line)}',
  '.side .side-foot button{min-height:30px;border-radius:6px;color:var(--muted)}.side .sync{flex:1;gap:.4rem;padding:.25rem .5rem;font-size:.75rem;font-variant-numeric:tabular-nums}.side .sync .di{width:13px;height:13px}.side .sync.busy .di{animation:tl-spin .8s linear infinite}',
  '.side-gh{flex:none;width:30px;height:30px;display:grid;place-items:center;border-radius:6px;color:var(--muted);transition:background .15s,color .15s}.side-gh:hover{background:var(--panel);color:var(--text);text-decoration:none}.side-gh svg{width:15px;height:15px}.dash.collapsed .side-gh{width:auto}',
  '.side .side-toggle{flex:none;width:30px;justify-content:center;padding:0}.side .side-foot button:hover{background:var(--panel);color:var(--text)}.side-toggle .di{transition:transform .3s var(--ease)}',
  '.dash.collapsed .side-foot{flex-direction:column;align-items:stretch}.dash.collapsed .side .sync{flex:none;padding:.25rem 0}.dash.collapsed .side-toggle{width:auto}.dash.collapsed .side-toggle .di{transform:rotate(180deg)}',
  '.dash.collapsed .side .badge{position:absolute;top:1px;right:2px;margin:0;font-size:.6rem;padding:0 .3rem;opacity:1;width:auto}',
  '.dash .di{width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}.dash .di.spin{animation:tl-spin 1.6s linear infinite}',
  '.side{position:sticky;top:49px;align-self:start;height:calc(100vh - 49px);overflow-y:auto;display:flex;flex-direction:column;gap:.15rem;padding:.75rem .6rem 1rem max(.6rem,env(safe-area-inset-left,0px));background:var(--subtle);border-right:1px solid var(--line)}',
  '.side button,.tabbar button{display:flex;align-items:center;gap:.6rem;border:0;background:none;font:inherit;color:var(--text);padding:.45rem .6rem;border-radius:6px;cursor:pointer;text-align:left;transition:background .15s}',
  '.side button:hover{background:var(--subtle)}.side button[aria-current=true]{background:var(--panel);box-shadow:inset 0 0 0 1px var(--line);font-weight:600}.side nav>button,.side>button[data-view-to],.tabbar button{transition:background-color .15s,color .15s,box-shadow .15s,transform .16s cubic-bezier(.3,1.6,.5,1)}.side button[data-view-to] .di,.tabbar button .di{transition:transform .25s cubic-bezier(.3,1.6,.5,1)}@media (hover:hover){.side button[data-view-to]:hover .di{transform:rotate(-8deg) scale(1.1)}}.side button[data-view-to]:active,.tabbar button:active{transform:scale(.96);transition-duration:.06s}.side button[aria-current=true] .di,.tabbar button[aria-current=true] .di{animation:tl-nav-hop .46s cubic-bezier(.3,1.6,.5,1)}@keyframes tl-nav-hop{0%{transform:translateY(0) scale(.85)}45%{transform:translateY(-4px) scale(1.12)}100%{transform:translateY(0) scale(1)}}.side .badge:not([hidden]),.tabbar .badge:not([hidden]){animation:tl-badge-pop .35s cubic-bezier(.3,1.6,.5,1)}@keyframes tl-badge-pop{0%{transform:scale(.4);opacity:0}100%{transform:scale(1);opacity:1}}@media (prefers-reduced-motion:reduce){.side button[data-view-to],.side button[data-view-to] .di,.tabbar button,.tabbar button .di,.side .badge,.tabbar .badge{transition:none!important;animation:none!important;transform:none!important}}',
  '.badge{margin-left:auto;background:var(--run-bg);color:var(--run);border-radius:999px;font-size:.72rem;padding:0 .45rem;font-weight:700;font-variant-numeric:tabular-nums}.badge-bad{background:var(--closed-bg);color:var(--closed)}.badge[hidden]{display:none}',
    '.dmain{padding:1.25rem max(1.5rem,env(safe-area-inset-right,0px)) 0 1.5rem;display:flex;flex-direction:column;gap:1.1rem;align-content:start;min-width:0}',
    '.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.75rem}',
  '.stat{font:inherit;color:inherit;text-align:left;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:.8rem .95rem;display:grid;gap:.1rem;cursor:pointer;transition:transform .15s,box-shadow .15s,border-color .15s;animation:tl-rise .4s var(--ease) both}',
  '.stat:nth-child(2){animation-delay:.05s}.stat:nth-child(3){animation-delay:.1s}.stat:nth-child(4){animation-delay:.15s}',
  '.stat:hover{transform:translateY(-2px);box-shadow:var(--shadow);border-color:var(--line-strong)}.stat .k{font-size:.78rem;color:var(--muted);display:flex;gap:.4rem;align-items:center}',
  '.stat .v{font-size:1.7rem;font-weight:700;line-height:1.2;font-variant-numeric:tabular-nums}.stat .s{font-size:.78rem;color:var(--muted)}.stat-accent .v{color:var(--run)}.stat-bad .v{color:var(--closed)}',
  '.layout{display:flex;flex-direction:column;gap:1.1rem;flex:1 1 auto}.dash[data-view=overview] .lrow.lrow-last{flex:1 1 auto}.dmain{padding-bottom:1.25rem!important}.lrow{display:flex;gap:1.1rem;align-items:stretch;min-width:0}.lcol{flex:var(--w,4) 1 0;min-width:0;display:flex;flex-direction:column;gap:1.1rem;position:relative}.lcol>.box{flex:none}.dash[data-view=overview] .lcol>.box.fill{flex:1 1 auto}.lcol-empty{display:none!important}',
  '.box{display:flex;flex-direction:column;position:relative;min-width:0;transition:box-shadow .2s,opacity .2s,transform .2s}.box-body{flex:1;min-height:0;overflow:auto}',
  '.box>header .tools{margin-left:auto;display:flex;gap:.1rem}.dash:not(.editing) .tools,.dash:not(.editing) .rs,.dash:not(.editing) .editbar{display:none}',
  '.dash.editing .box{outline:1.5px dashed var(--line-strong);outline-offset:3px}.dash.editing .box>header{cursor:grab;user-select:none;-webkit-user-select:none;touch-action:none}.dash.editing .box-body{pointer-events:none}.dash.editing .rs{opacity:1}',
  '.box.lifted{position:fixed;z-index:35;margin:0;pointer-events:none;box-shadow:var(--shadow-lg);transform:rotate(.6deg) scale(1.015);outline-color:var(--btn)!important;animation:none!important}.box.lifted>header{cursor:grabbing}',
  '.lcol-rs{position:absolute;top:0;bottom:0;right:calc(-.55rem - 5px);width:10px;cursor:col-resize;z-index:6;display:none}.dash.editing .lcol-rs{display:block}.lcol-rs::after{content:"";position:absolute;left:4px;top:15%;bottom:15%;width:2px;border-radius:1px;background:var(--line-strong);transition:background .15s}.lcol-rs:hover::after,.resizing-col>.lcol-rs::after{background:var(--btn)}',
  '.dash[data-view=overview] .lcol:not(:has(>.box:not(.is-hidden))):not(:has(>.box-ph)),.dash[data-view=overview] .lrow:not(:has(.box:not(.is-hidden))):not(:has(.box-ph)){display:none}',
  '.dash[data-view=overview] .box[data-sec=daily]{display:none}.box-daily{overflow:visible!important;z-index:7}.box-daily .box-body{overflow:visible!important}',
  '.dash[data-view=mrs] .lcol:not(:has([data-sec=mrs])),.dash[data-view=mrs] .lrow:not(:has([data-sec=mrs])),.dash[data-view=sprint] .lcol:not(:has([data-sec=sprint],[data-sec=helpdesk])),.dash[data-view=sprint] .lrow:not(:has([data-sec=sprint],[data-sec=helpdesk])),.dash[data-view=alerts] .lcol:not(:has([data-sec=alerts],[data-sec=oncall])),.dash[data-view=alerts] .lrow:not(:has([data-sec=alerts],[data-sec=oncall])),.dash[data-view=meetings] .lcol:not(:has([data-sec=meetings],[data-sec=leave],[data-sec=teamleave])),.dash[data-view=meetings] .lrow:not(:has([data-sec=meetings],[data-sec=leave],[data-sec=teamleave])){display:none}',
  '.hidden-bar button.wiggle{animation:tl-wiggle .7s var(--ease),tl-chip 1.6s var(--ease)}@keyframes tl-wiggle{0%{transform:scale(.6)}25%{transform:scale(1.12) rotate(-6deg)}45%{transform:rotate(5deg)}65%{transform:rotate(-3deg)}85%{transform:rotate(1.5deg)}100%{transform:none}}@keyframes tl-chip{0%,40%{background:var(--run-bg);color:var(--run);border-color:var(--run)}}',
  '.lstrip{flex:none;height:44px;border:2px dashed var(--line-strong);border-radius:8px;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:.8rem;animation:tl-fade .2s var(--ease);transition:background .15s,border-color .15s,color .15s}.lstrip.hot{border-color:var(--btn);background:var(--run-bg);color:var(--run)}',
  '.box-ph{flex:none;border:2px dashed var(--btn);border-radius:8px;background:var(--run-bg);opacity:.55}.tk-ph{list-style:none;border:2px dashed var(--btn);border-radius:6px;background:var(--run-bg);opacity:.6}.tk.lifted-tk{position:fixed;z-index:35;pointer-events:none;box-shadow:var(--shadow-lg);transform:rotate(1.5deg) scale(1.03);cursor:grabbing}',
  '.editbar{display:flex;flex-wrap:wrap;gap:.5rem .75rem;align-items:center;padding:.55rem .75rem;border:1px solid var(--line);border-radius:8px;background:var(--subtle);font-size:.85rem;animation:tl-rise .25s var(--ease)}.editbar .hint{display:inline-flex;gap:.4rem;align-items:center;color:var(--muted)}.editbar .sp{flex:1}.mrsel{display:grid;place-items:center;width:18px;cursor:pointer}.mrsel input{width:16px;height:16px;margin:0;accent-color:var(--accent);cursor:pointer}.mrrow.selected,.al.selected{background:var(--run-bg)}.tk.selected{outline:2px solid var(--focus);outline-offset:-1px;background:var(--run-bg)}.mrbulk{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;padding:.5rem 1rem;border-top:1px solid var(--line);background:var(--subtle);position:sticky;top:0;z-index:2;animation:tl-rise .2s var(--ease)}.mrbulk[hidden]{display:none}.mrbulk .sp{flex:1}.mrbulk .n{font-variant-numeric:tabular-nums}.tmv,.hint-narrow{display:none}@media (max-width:68rem){.dash.editing .tmv{display:grid}.hint-narrow{display:inline}.hint-wide{display:none}}.editbar .hidden-bar{margin:0}',
  '.tool{border:0;background:none;color:var(--muted);cursor:pointer;padding:.2rem;border-radius:4px;display:grid;place-items:center;transition:background .15s,color .15s}.tool:hover{background:var(--subtle);color:var(--text)}.grip{cursor:grab}.grip:active{cursor:grabbing}',
  '.dash[data-view=overview] .box.is-hidden{display:none}.dash[data-view=settings] .hidden-bar{display:none}',
  '.hidden-bar{display:flex;flex-wrap:wrap;gap:.35rem;align-items:center;font-size:.78rem;color:var(--muted);margin-bottom:-.35rem}.hidden-bar[hidden]{display:none}.hidden-bar button{font:inherit;color:var(--muted);background:none;border:1px dashed var(--line-strong);border-radius:999px;padding:.05rem .6rem;cursor:pointer;transition:color .15s,border-color .15s}.hidden-bar button:hover{color:var(--text);border-color:var(--text)}',
  '.box.moving{opacity:.45;transform:scale(.98)}.box.drop-before{box-shadow:-4px 0 0 0 var(--btn)}.box.drop-after{box-shadow:4px 0 0 0 var(--btn)}',
  '.rs{position:absolute;right:0;bottom:0;width:18px;height:18px;cursor:nwse-resize;z-index:4;background:linear-gradient(135deg,transparent 0 50%,var(--line-strong) 50% 58%,transparent 58% 68%,var(--line-strong) 68% 76%,transparent 76% 86%,var(--line-strong) 86% 94%,transparent 94%);border-bottom-right-radius:8px;transition:filter .15s}.rs:hover,.box.resizing .rs{filter:brightness(1.6) saturate(2)}',
  '.box.resizing{box-shadow:0 0 0 2px var(--btn);transition:none}.dash.layouting{user-select:none;-webkit-user-select:none}',
  '.box{background:var(--panel);border:1px solid var(--line);border-radius:8px;overflow:hidden;animation:tl-rise .45s var(--ease) both}.box:nth-child(2){animation-delay:.05s}.box:nth-child(n+3){animation-delay:.1s}',
  '.box>header{display:flex;flex-wrap:wrap;gap:.25rem .75rem;align-items:baseline;padding:.7rem 1rem;border-bottom:1px solid var(--line)}.box>header h2{margin:0;font-size:.98rem;display:flex;gap:.45rem;align-items:center;flex:1}.box>header small{color:var(--muted);font-size:.75rem}',
  
  '.empty{color:var(--muted);padding:1.25rem 1rem;margin:0;text-align:center}.empty.ok{display:flex;gap:.5rem;align-items:center;justify-content:center;color:var(--ok)}',
  '.chips{display:flex;gap:.3rem;flex-wrap:wrap;padding:.6rem 1rem;border-bottom:1px solid var(--line);background:var(--subtle)}',
  '.chips button{font:inherit;font-size:.8rem;border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:999px;padding:.15rem .65rem;cursor:pointer;display:inline-flex;gap:.35rem;align-items:center;transition:background .15s,color .15s,border-color .15s}',
  '.chips .n{font-variant-numeric:tabular-nums;color:var(--muted);font-weight:600}.chips button[aria-pressed=true]{background:var(--text);color:var(--panel);border-color:var(--text)}.chips button[aria-pressed=true] .n{color:inherit;opacity:.75}',
  '.mrlist,.alist,.mlist,.duty,.board ul{list-style:none;margin:0;padding:0}',
  '.mrrow{display:grid;grid-template-columns:auto auto minmax(0,1fr) auto;gap:.7rem;align-items:center;padding:.65rem 1rem;border-top:1px solid var(--line);transition:background .15s;animation:tl-rise .3s var(--ease) both}.mrrow:first-child{border-top:0}.mrrow:hover{background:var(--subtle)}',
  '.mrrow .av{margin:0;width:28px;height:28px}.mrmain{min-width:0}.mrmain .t{display:flex;align-items:center;gap:.35rem;font-weight:600;min-width:0}.mrmain .t .tt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}.mrmain .t .pill{flex:none}.mr-ext{flex:none;display:grid;place-items:center;width:20px;height:20px;border-radius:4px;color:var(--muted);opacity:.55;transition:opacity .15s,background .15s,color .15s}.mr-ext .di{width:13px;height:13px}.mrrow:hover .mr-ext,.mr-ext:focus-visible{opacity:1}.mr-ext:hover{background:var(--subtle);color:var(--accent);text-decoration:none}.mrmain .m{font-size:.8rem;color:var(--muted);display:flex;flex-wrap:wrap;gap:.1rem .4rem}',
  '.muted-link{color:var(--muted)}.mrside{display:flex;gap:.6rem;align-items:center}',
  '.forge{display:inline-flex;align-items:center;align-self:center;margin-right:.25rem}.mrsel.mrsel-off,.mrsel.mrsel-off input{cursor:not-allowed}.mrsel-off input{opacity:.4}.appr-off{display:inline-flex;cursor:not-allowed}.appr-line .appr-off{margin-left:auto}.appr-line .appr-why{flex-basis:100%}.appr-off .btn{opacity:.5;pointer-events:none}.appr-why{display:block;font-size:.75rem;color:var(--muted)}',
  '.dot{width:20px;height:20px;border-radius:50%;display:grid;place-items:center}.dot .di{width:12px;height:12px;stroke-width:2.6}.dot-ok{background:var(--ok-bg);color:var(--ok)}.dot-bad{background:var(--closed-bg);color:var(--closed)}.dot-run{background:var(--run-bg);color:var(--run)}.dot-idle{background:var(--draft-bg);color:var(--draft)}',
  '.ci-ic{display:block;flex:none}.ci-none{width:16px;height:16px;border-radius:50%;border:1.5px dashed var(--line-strong);flex:none}.appr-badge{display:block;flex:none;height:18px;width:auto}.side [hidden]{display:none!important}',
  '.tref{border:0;background:none;padding:0;font:inherit;color:var(--accent);cursor:pointer}.tref:hover{text-decoration:underline}',
  '.hdlist{list-style:none;margin:0;padding:0}.hd{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.7rem;align-items:center;padding:.6rem 1rem;border-top:1px solid var(--line);cursor:pointer;transition:background .15s}.hd:first-child{border-top:0}.hd:hover{background:var(--subtle)}.hd:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}.hdmain{min-width:0}.hdmain .sum{display:block;font-size:.86rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.hdmain small{display:flex;flex-wrap:wrap;gap:.1rem .4rem;align-items:center;color:var(--muted);font-size:.8rem}.hdmain .key{font-family:var(--mono)}.hdlist .none{padding:.6rem 1rem;color:var(--muted);font-size:.8rem;border-top:1px solid var(--line)}',
  '.col.drop-here{background:var(--run-bg);box-shadow:inset 0 0 0 2px var(--btn)}@media (hover:hover) and (pointer:fine){.tk[data-issue]{touch-action:none}}.tk[data-issue]{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}.tk.tk-armed{transform:scale(1.03);box-shadow:var(--shadow-lg);border-color:var(--focus)}.tk.moved{animation:tl-new 1.6s var(--ease)}',
  '.tk[data-issue],.al[data-alert]{cursor:pointer}.tk[data-issue]:focus-visible,.al[data-alert]:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}.al[data-alert]{transition:background .15s}.al[data-alert]:hover{background:var(--subtle)}',
  '.tchip{display:inline-flex;align-items:center;gap:.25rem;font:600 .72rem var(--mono);color:var(--run);background:var(--run-bg);border:0;border-radius:4px;padding:.05rem .35rem;cursor:pointer;transition:filter .15s}.tchip:hover{filter:brightness(1.15)}.tchip .di{width:12px;height:12px}',
  '.drawer{position:fixed;inset:0;z-index:40}.drawer[hidden]{display:none}.drawer-bg{position:absolute;inset:0;background:rgba(0,0,0,.35);animation:tl-fade .2s var(--ease)}@keyframes tl-fade{from{opacity:0}}',
  '.drawer-panel{position:absolute;top:0;right:0;bottom:0;width:min(var(--dw,36rem),100vw);background:var(--panel);border-left:1px solid var(--line);box-shadow:var(--shadow-lg);display:flex;flex-direction:column;animation:tl-slide .28s var(--ease);padding-bottom:env(safe-area-inset-bottom,0px)}@keyframes tl-slide{from{transform:translateX(100%)}}',
  '.drawer-grip{position:absolute;left:-4px;top:0;bottom:0;width:9px;cursor:ew-resize;z-index:3;touch-action:none}.drawer-grip::after{content:"";position:absolute;left:4px;top:0;bottom:0;width:2px;background:var(--accent,currentColor);opacity:0;transition:opacity .15s}.drawer-grip:hover::after,.drawer-grip:focus-visible::after,.drawer.sizing .drawer-grip::after{opacity:.55}.drawer.sizing .drawer-panel{animation:none}.drawer.sizing{user-select:none}',
  '.drawer-panel>header .tool.on{color:var(--text)}.drawer .ic-todlg{display:block}.drawer .ic-tosb{display:none}.drawer[data-mode=dialog] .ic-todlg{display:none}.drawer[data-mode=dialog] .ic-tosb{display:block}',
  '@media (min-width:701px){.drawer[data-mode=dialog] .drawer-bg{background:rgba(0,0,0,.5)}.drawer[data-mode=dialog] .drawer-panel{top:50%;left:50%;right:auto;bottom:auto;transform:translate(-50%,-50%);width:min(60rem,94vw);height:min(54rem,90vh);border:1px solid var(--line);border-radius:12px;overflow:hidden;animation:tl-pop .2s var(--ease)}.drawer[data-mode=dialog] .drawer-grip{display:none}.drawer[data-mode=dialog] .drawer-panel>header{cursor:pointer}.drawer[data-mode=dialog][data-max] .drawer-panel{width:calc(100vw - 2rem);height:calc(100vh - 2rem);height:calc(100dvh - 2rem)}@keyframes tl-pop{from{opacity:0;transform:translate(-50%,-48%) scale(.98)}}}',
  '@media (max-width:700px){.drawer-grip,.drawer-panel>header [data-drawer-mode]{display:none}}',
  '.drawer-panel>header .tool{flex:none;width:30px;height:30px}.drawer-panel>header .tool .di{width:16px;height:16px}.drawer-panel>header .tool[hidden]{display:none}',
  '.drawer-panel>header{display:flex;gap:.35rem;align-items:center;padding:1rem 1.1rem .85rem;border-bottom:1px solid var(--line)}.drawer-panel h2{margin:0;font-size:1.05rem;line-height:1.35;flex:1;overflow-wrap:anywhere}',
  '.drawer-body{padding:0 1.1rem 1.5rem;overflow:auto;flex:1}.dmeta{position:sticky;top:0;z-index:2;background:var(--panel);padding-top:1rem;margin:0 -1.1rem 1rem;padding-inline:1.1rem;border-bottom:1px solid var(--line);box-shadow:0 8px 12px -12px rgba(0,0,0,.45)}.dmeta .dfacts{margin-bottom:.9rem}.dmeta .dactions{margin:0 0 .9rem}@media (max-height:600px){.dmeta{position:static}}.dfacts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:.45rem 1rem;margin:0 0 1rem;font-size:.88rem}.dfacts dt{color:var(--muted)}.dfacts dd{margin:0;overflow-wrap:anywhere}.dfacts .av{width:18px;height:18px}',
  '.dtext{white-space:pre-wrap;overflow-wrap:anywhere;font-size:.88rem;line-height:1.55;background:var(--subtle);border:1px solid var(--line);border-radius:6px;padding:.75rem .85rem}.drawer-body{scrollbar-width:none}.drawer-body::-webkit-scrollbar{display:none}.dsub{font-size:.8rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:1.1rem 0 .5rem}',
  '.dref{font:.82rem var(--mono);color:var(--muted)}a.dref:hover{color:var(--text)}.dlink{display:inline-flex;align-items:center;gap:.3rem}.dlink svg{width:14px;height:14px}.dlink .dlogo{width:16px;height:16px;flex:none}.who{display:inline-flex;align-items:center;margin-right:.6rem}.who .av{width:18px;height:18px}',
  '.pipe{display:inline-flex;gap:.4rem;align-items:center}.pipe-row{display:flex;flex-wrap:wrap;gap:.35rem .6rem;align-items:center}.stages{display:flex;flex-wrap:wrap;gap:.3rem}.stage{display:inline-flex;align-items:center;gap:.3rem;font-size:.78rem;border:1px solid var(--line);border-radius:999px;padding:.05rem .5rem .05rem .25rem;background:var(--subtle)}.appr-line{display:inline-flex;flex-wrap:wrap;gap:.5rem;align-items:center}',
  '.dactions{margin:0 0 1rem}.dstate{display:inline-flex;flex-wrap:wrap;gap:.4rem;align-items:center}.appr-line [data-approve],.appr-line [data-merge],.appr-line .aacts{margin-left:auto}.aacts{display:inline-flex;gap:.4rem}@media (max-width:40rem){.al .aacts .bl{display:none}.al .aacts .btn{gap:0;padding-inline:.45rem}}.pref{display:inline-flex;align-items:center;gap:0;background:none;border:0;padding:0;margin:0;font:inherit;color:inherit;cursor:pointer;text-align:left}.pref:hover>b,.pref:hover{text-decoration:underline;text-underline-offset:2px}.pref:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:4px}.pcard{display:flex;gap:.8rem;align-items:center;margin:.75rem 0 1rem}.pcard .av{width:48px;height:48px;flex:none;font-size:1rem}.pcard b{display:block;font-size:1.05rem}.pcard span{color:var(--muted);font-size:.85rem}.preach{display:flex;flex-wrap:wrap;gap:.4rem}.leave{padding:.75rem 1rem}.dmrs{list-style:none;margin:0 0 1rem;padding:0;display:flex;flex-direction:column;gap:.3rem}.dmr{display:flex;align-items:center;gap:.5rem;width:100%;min-width:0;font:inherit;font-size:.85rem;color:inherit;text-decoration:none;text-align:left;background:var(--subtle);border:1px solid var(--line);border-radius:6px;padding:.35rem .55rem;cursor:pointer}.dmr:hover{border-color:var(--line-strong)}.dmr code{font-size:.78rem;color:var(--muted);white-space:nowrap}.dmr .t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dmr .di{flex:none;color:var(--muted)}.tl{padding:.75rem 1rem;overflow-x:auto}.tl-grid{--first:minmax(10rem,14rem);display:grid;grid-template-columns:var(--first) var(--day-cols);gap:5px 2px;min-width:max-content}.tl-row{display:contents}.tl-n{display:flex;align-items:center;font-size:.84rem;white-space:nowrap;overflow:hidden;padding-right:.5rem;position:sticky;left:0;z-index:1;background:var(--panel);box-shadow:-1rem 0 0 var(--panel),3px 0 0 var(--panel)}@media (max-width:40rem){.tl-grid{--first:2rem}.tl-n{padding-right:.25rem}.tl-n .pref{font-size:0}.tl-n .av{margin-right:0}}.tl-n .av{width:20px;height:20px;margin-right:.4rem}.tl-here .tl-n{color:var(--muted)}.tl-d{font-size:.7rem;color:var(--muted);text-align:center;font-variant-numeric:tabular-nums;align-self:end;line-height:1.2}.tl-d small{display:block;font-size:.62rem;text-transform:uppercase}.tl-d.today{color:var(--text);font-weight:700}.tl-c{height:1.75rem;border-radius:3px;background:var(--subtle)}.ab-leave{background:var(--run)}.tl-c.hol,.cal-legend i.hol{background:repeating-linear-gradient(135deg,var(--line-strong) 0 2px,var(--subtle) 2px 6px)}.tl-o{display:flex;gap:2px;overflow:hidden}.tl-o i{flex:1;min-width:0}.tl-o i.hol{background:repeating-linear-gradient(135deg,rgba(255,255,255,.45) 0 2px,transparent 2px 6px)}.tl-d.hol{color:var(--closed);font-weight:600}.tl-p{display:none}.dash:not([data-tlp]) .tl:not([data-tlp-box])>.tl-p[data-tlp-page="0"],.dash[data-tlp="-2"] .tl:not([data-tlp-box])>.tl-p[data-tlp-page="-2"],.dash[data-tlp="-1"] .tl:not([data-tlp-box])>.tl-p[data-tlp-page="-1"],.dash[data-tlp="1"] .tl:not([data-tlp-box])>.tl-p[data-tlp-page="1"],.dash[data-tlp="2"] .tl:not([data-tlp-box])>.tl-p[data-tlp-page="2"],[data-tlp-box]:not([data-tlp])>.tl-p[data-tlp-page="0"],[data-tlp-box][data-tlp="-2"]>.tl-p[data-tlp-page="-2"],[data-tlp-box][data-tlp="-1"]>.tl-p[data-tlp-page="-1"],[data-tlp-box][data-tlp="1"]>.tl-p[data-tlp-page="1"],[data-tlp-box][data-tlp="2"]>.tl-p[data-tlp-page="2"]{display:block}.tl-bar{display:flex;gap:.3rem;justify-content:flex-end;margin:0 0 .5rem}.tl-solo{padding:0}.tl-solo .tl-grid{--first:0px;min-width:0}.tl-solo .tl-n{visibility:hidden;padding:0;overflow:hidden;width:0}@media (max-width:40rem){.tl-solo .tl-grid{--first:0px}}.tlnav .chip-h{padding:.1rem .45rem}.tlnav .chip-h .di{width:14px;height:14px}.tlnav .chip-h:disabled{opacity:.4;cursor:default}.tlr{color:var(--muted);font-size:.76rem;align-self:center;white-space:nowrap}@media (max-width:40rem){.tlr{display:none}}.ab-sick{background:var(--closed)}.ab-home{background:var(--ok)}.cal-legend{display:flex;gap:1rem;margin:.6rem 0 0;font-size:.76rem;color:var(--muted)}.cal-legend span{display:inline-flex;align-items:center;gap:.35rem}.cal-legend i{width:9px;height:9px;border-radius:2px;display:inline-block}.myshift{display:flex;width:fit-content;max-width:calc(100% - 2rem);gap:.55rem;align-items:flex-start;margin:.75rem 1rem .25rem;padding:.55rem .7rem;border-radius:8px;background:var(--subtle);font-size:.86rem;line-height:1.5}.myshift .di{flex:none;margin-top:.15rem;color:var(--muted)}.myshift.now{background:var(--run-bg);color:var(--run)}.hslot{display:flex;min-width:0;max-width:100%}.hslot .myshift{margin:0;max-width:100%;padding:.12rem .6rem;border-radius:999px;font-size:.78rem;line-height:1.45;gap:.35rem;align-items:center;align-self:center}.hslot .myshift .di{margin-top:0;width:.85rem;height:.85rem}.mpills{display:inline-flex;gap:.3rem;align-self:center}.mlist .none{display:none;padding:.75rem 1rem;color:var(--muted);font-size:.86rem}.mlist .past,.mlist .eh{display:none}.dash[data-mprev="1"] .mlist .day.past{display:block}.dash[data-mprev="1"] .mlist .mt.past{display:grid}.dash[data-mprev="1"] .mlist .eh{display:block;margin-top:.4rem;border-top:1px solid var(--line)}.mt.past{opacity:.62}.mlist .eh{font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);font-weight:700;padding:.6rem 1rem .2rem}.mlist .none-up{padding:.75rem 1rem;color:var(--muted);font-size:.86rem}.dash[data-mtf=today] .mlist [data-md]:not([data-md=today]),.dash[data-mtf=tomorrow] .mlist [data-md]:not([data-md=tomorrow]){display:none}.dash[data-mtf=today] .mlist:not(:has(.mt:not(.past)[data-md=today])) .only-today,.dash[data-mtf=tomorrow] .mlist:not(:has(.mt:not(.past)[data-md=tomorrow])) .only-tomorrow{display:block}.llist{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:.35rem}.llist li{display:flex;align-items:center;gap:.5rem;flex-wrap:wrap;font-size:.86rem}.llist li small{color:var(--muted)}.llist li.now small{color:var(--text)}.llist .av{width:20px;height:20px;margin-right:.4rem}.appr-line [data-approve]+[data-merge]{margin-left:0}.rich hr{border:0;border-top:1px solid var(--line);margin:.75rem 0}.mrrow[data-mr]{cursor:pointer}.mrrow[data-mr]:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}',
  '.dclamp.clipped .dtext{max-height:28rem;overflow:hidden;-webkit-mask-image:linear-gradient(#000 calc(100% - 4.5rem),transparent);mask-image:linear-gradient(#000 calc(100% - 4.5rem),transparent)}.dclamp .dmore{display:block;margin:.4rem auto 0;font:inherit;font-size:.82rem;color:var(--link,inherit);background:none;border:0;cursor:pointer;padding:.2rem .6rem}.dclamp .dmore:hover{text-decoration:underline}',
  // A merge request on the dashboard: the row is the box, with its panel button and the link to GitLab inside, so it
  // looks like a row that is only a link.
  '.dmrrow{display:flex;align-items:center;background:var(--subtle);border:1px solid var(--line);border-radius:6px;padding-right:.55rem}.dmrrow:hover{border-color:var(--line-strong)}.dmrrow .dmr{flex:1;width:auto;background:none;border:0;border-radius:5px 0 0 5px}.dmrrow .mr-ext{width:auto;height:auto;opacity:1}.dmrrow .mr-ext:hover{background:none}.dmrrow .mr-ext .di{width:16px;height:16px}.dmr .pill{flex:none;min-width:4.4rem;justify-content:center;text-align:center}',
  '.mrst{flex:none;display:inline-grid;place-items:center;width:24px;height:24px;border-radius:6px}.mrst .gli{width:16px;height:16px}.mrst-ok{color:var(--ok);background:var(--ok-bg)}.mrst-merged{color:var(--merged);background:var(--merged-bg)}.mrst-bad{color:var(--closed);background:var(--closed-bg)}.mrst-draft,.mrst-idle{color:var(--draft);background:var(--draft-bg)}',
  '.settings .set-card+.set-card{margin-top:1.5rem}.set-title{margin-bottom:1.25rem}.set-card>header{padding:.9rem 1.1rem}.set-card h3{font-size:1rem;gap:.55rem}.set-note{padding:.9rem 1.1rem;line-height:1.55}.set-row{padding:.95rem 1.1rem;gap:.9rem}.set-lab{gap:.25rem}.set-lab small{line-height:1.45}.set-kinds>summary{padding:1rem 1.1rem}.set-row[data-byo]{padding:1rem 1.1rem}.set-row[data-byo] .set-lab{flex:1 1 11rem}.set-row[data-byo]>img.byo-logo{margin-right:.15rem}.set-row[data-byo] .byo-link{margin-top:.15rem}',
  '.byo-msg{min-height:0;font-size:.8rem;color:var(--muted)}.byo-msg:empty{display:none}.byo-msg.ok{color:var(--ok)}.byo-msg.bad{color:var(--closed)}',
  '.byo-link{display:inline-flex;align-items:center;gap:.25rem;font-size:.78rem;color:var(--link,var(--text));text-decoration:none}.byo-link:hover{text-decoration:underline}.byo-link .di{width:12px;height:12px}',
  '.byo-logo{flex:none;width:24px;height:24px;border-radius:5px}',
  '.set-in{flex:1 1 12rem;min-width:0;font:inherit;font-size:.8rem;color:var(--text);background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:.3rem .5rem}.set-row [hidden]{display:none}',
  '.dtext.rich{white-space:normal;max-height:none;overflow:visible}.rich>:first-child{margin-top:0}.rich>:last-child{margin-bottom:0}.rich p{margin:.5rem 0}.rich h3,.rich h4,.rich h5,.rich h6{margin:1rem 0 .35rem;font-size:.92rem;font-weight:700}.rich h3{font-size:1rem}.rich ul,.rich ol{margin:.35rem 0;padding-left:1.3rem}.rich li{margin:.15rem 0}',
  '.rich code{font:.85em var(--mono);background:var(--panel);border:1px solid var(--line);border-radius:4px;padding:0 .25rem}.rich pre{font:.8rem/1.45 var(--mono);background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:.6rem .75rem;overflow:auto;white-space:pre}.rich blockquote{margin:.5rem 0;padding:.1rem .75rem;border-left:3px solid var(--line-strong);color:var(--muted)}',
  '.rich .tbl{overflow-x:auto}.rich table{border-collapse:collapse;font-size:.82rem;margin:.5rem 0}.rich th,.rich td{border:1px solid var(--line);padding:.25rem .5rem;text-align:left;vertical-align:top}.rich th{background:var(--panel)}.rich a{overflow-wrap:anywhere}',
  '@media (prefers-reduced-motion:no-preference){.btn-ack{transition:transform .15s,box-shadow .2s,border-color .2s,background-color .2s}.btn-ack:hover{border-color:var(--ok);box-shadow:0 0 0 3px var(--ok-bg);transform:translateY(-1px)}.btn-ack:active{transform:scale(.94);box-shadow:none}.btn-ack.is-busy{pointer-events:none;border-color:var(--ok);background:var(--ok-bg)}.btn-ack.is-busy svg{animation:aack-pulse .7s ease-in-out infinite}.btn-ack.is-done{pointer-events:none;border-color:var(--ok);background:var(--ok-bg);color:var(--ok)}.btn-ack.is-done svg path{stroke-dasharray:24;stroke-dashoffset:24;animation:aack-draw .3s ease-out forwards}.settled .aack,.settled .pill-ack{animation:aack-in .3s ease-out}.al{transition:opacity .3s}}@keyframes aack-pulse{50%{opacity:.35;transform:scale(.85)}}@keyframes aack-draw{to{stroke-dashoffset:0}}@keyframes aack-in{from{opacity:0;transform:scale(.85)}}',
  '.aright{display:inline-flex;align-items:center;justify-self:end;gap:.4rem;min-width:0;max-width:100%}.btn-unack{color:var(--muted)}.btn-unack:hover{color:var(--text)}' +
  '.aack{display:inline-flex;align-items:center;gap:.3rem;justify-self:end;max-width:min(15rem,100%);min-width:0;overflow:hidden;box-sizing:border-box;font-size:.75rem;line-height:1.2;color:var(--muted);background:var(--ok-bg);border:1px solid var(--ok);border-radius:999px;padding:.15rem .5rem}.aack>svg{flex:none;display:block;width:14px;height:14px;color:var(--ok);stroke:var(--ok)}.aack-t{display:inline-flex;align-items:center;gap:.25rem;min-width:0;overflow:hidden;white-space:nowrap}.aack-l{flex:none}.aasg{display:inline-flex;align-items:center;flex:none}.aasg .pref{padding:0}.aasg .pref+.pref{margin-left:-.35rem}.aasg .av{box-shadow:0 0 0 2px var(--card,var(--bg))}.aasg-more{margin-left:.25rem;font-size:.72rem;color:var(--muted)}.aack-n{display:inline-flex;align-items:center;min-width:0;overflow:hidden;margin-left:.15rem}.aack-n .pref .av{margin:0}.aack .pref{font:inherit;color:var(--text);gap:.25rem;min-width:0;max-width:100%;overflow:hidden;white-space:nowrap}.aack .pn{min-width:0;overflow:hidden;text-overflow:ellipsis}.aack .pref:hover{text-decoration:underline}.aack .av{flex:none;width:16px;height:16px;font-size:.55rem}',
  '.pill-ack .pref{font:inherit;color:inherit;gap:.25rem;text-align:left}.pill-ack .pref:hover{text-decoration:underline}.pill-ack .av{width:16px;height:16px}',
  '.pill-ack{display:inline-flex;align-items:center;gap:.3rem;min-width:0;max-width:100%}.pill-ack svg{flex:none;width:14px;height:14px}.pill-ack span{min-width:0;overflow-wrap:anywhere}',
  '.albar{display:flex;flex-wrap:wrap;align-items:center;gap:.35rem .6rem;margin:0;padding:.6rem 1rem;border-bottom:1px solid var(--line)}.alhead{display:flex;flex-wrap:wrap;align-items:center;min-width:0}.alhead .albar{padding:0;border:0}.alhead .albar:empty{display:none}.alc-h{padding:.55rem 1rem .35rem;font-size:.72rem;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);border-top:1px solid var(--line)}.alc-list{list-style:none;margin:0;padding:0}.alc{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:.6rem;align-items:center;padding:.5rem 1rem;border-top:1px solid var(--line);opacity:.72;transition:opacity .15s}.alc:hover{opacity:1}.alc b{font-weight:600;overflow-wrap:anywhere}.alc b a{color:inherit;text-decoration:none}.alc b a:hover{text-decoration:underline}.alc small{display:block;color:var(--muted)}.alcbox[hidden]{display:none}.albchips.chips{padding:0;border:0;background:none}.albf[aria-pressed=false]{opacity:.55;text-decoration:line-through}.albf[aria-pressed=false] span{text-decoration:none}.alnone[hidden]{display:none}.albchips{display:flex;flex-wrap:wrap;gap:.3rem;min-width:0}.albf{max-width:100%;overflow-wrap:anywhere}.albh{font-size:.78rem;color:var(--muted)}.albh[hidden],.albmore [hidden]{display:none}.albh .linkbtn{background:none;border:0;padding:0;color:var(--link,inherit);text-decoration:underline;cursor:pointer;font:inherit}.albmore{margin:.5rem 0 0}.al.lf-hide,.alist:not(.all) .al.al-more{display:none}',
  '.albl{display:flex;flex-wrap:wrap;gap:.2rem;margin-top:.2rem}.albl .lbl{margin:0}.lbl{display:inline-block;font-size:.75rem;background:var(--subtle);border:1px solid var(--line);border-radius:999px;padding:0 .5rem;margin:0 .2rem .2rem 0}.drawer .sk{height:12px;border-radius:4px;background:var(--subtle);margin:.6rem 0}',
  '.settled *{animation:none}.settled .tl-new{animation:tl-new 1.6s var(--ease)}.tl-new{animation:tl-new 1.6s var(--ease)}@keyframes tl-new{0%,30%{background:var(--run-bg)}100%{background:transparent}}',
  '.btn-sm{padding:.2rem .6rem;font-size:.82rem;width:auto}.btn-sm .di{width:14px;height:14px}.btn-sm[data-busy]::before{content:"";width:12px;height:12px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:tl-spin .7s linear infinite}.btn-sm[data-busy] .di{display:none}',
  '.chip-h{font:inherit;font-size:.78rem;border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:999px;padding:.1rem .6rem;cursor:pointer;display:inline-flex;gap:.35rem;align-items:center;align-self:center;transition:background .15s,color .15s,border-color .15s}.chip-h .n{font-variant-numeric:tabular-nums;color:var(--muted);font-weight:600}.chip-h[aria-pressed=true],.chip-h[aria-pressed=true] .n{background:var(--run-bg);color:var(--run);border-color:var(--run)}',
  '.dash[data-sprintmine="1"] .board .tk:not(.mine){display:none}[data-col-count] .n-mine{display:none}.dash[data-sprintmine="1"] [data-col-count] .n-all{display:none}.dash[data-sprintmine="1"] [data-col-count] .n-mine{display:inline}',
  '.daily{position:relative;max-width:28rem;margin:.75rem 1rem}.dy-btn{width:100%;display:flex;align-items:center;gap:.5rem;font:inherit;color:var(--text);background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:.4rem .6rem;cursor:pointer;text-align:left;transition:border-color .15s}.dy-btn:hover,.dy-btn[aria-expanded=true]{border-color:var(--line-strong)}.dy-btn>.di{flex:none;color:var(--muted);transition:transform .2s var(--ease)}.dy-btn[aria-expanded=true]>.di{transform:rotate(180deg)}.dy-cur{flex:1;min-width:0;display:flex;gap:.5rem;align-items:center}.dy-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.dy-list{position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:20;list-style:none;margin:0;padding:.3rem;background:var(--panel);border:1px solid var(--line);border-radius:8px;box-shadow:var(--shadow-lg);max-height:20rem;overflow:auto;animation:tl-menu .14s var(--ease)}.dy-list[hidden]{display:none}.dy-list li{display:flex;gap:.5rem;align-items:center;padding:.4rem .5rem;border-radius:6px;cursor:pointer}.dy-list li:hover,.dy-list li:focus{background:var(--subtle);outline:0}.dy-list li[aria-selected=true]{background:var(--run-bg)}.dy-list li.away-leave img,.dy-list li.away-sick img,.dy-cur img.away{opacity:.5}.dy-away{flex:none;color:#fff;font-weight:600;font-size:.75rem;border-radius:999px;padding:0 .5rem;white-space:nowrap}',
  '.dash[data-view=sprint][data-daily] .board .tk.daily-off{display:none}.n-daily{display:none}.dash[data-view=sprint][data-daily] [data-col-count] .n-all,.dash[data-view=sprint][data-daily] [data-col-count] .n-mine{display:none}.dash[data-view=sprint][data-daily] [data-col-count] .n-daily{display:inline}',
  '.diffs{border:1px solid var(--line);border-radius:6px;overflow:hidden;background:var(--panel)}.dbar{display:flex;gap:.3rem;align-items:center;padding:.4rem;background:var(--subtle);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:1}.dsel{flex:1;min-width:0;font:.78rem var(--mono);color:var(--text);background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:.3rem .4rem}.dsel[hidden]{display:none}.dpick{position:relative;flex:1;min-width:0}.dpick-btn{width:100%;display:flex;align-items:center;gap:.5rem;font:.8rem var(--mono);color:var(--text);background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:.35rem .55rem;cursor:pointer;text-align:left;transition:border-color .15s}.dpick-btn:hover,.dpick-btn[aria-expanded=true]{border-color:var(--line-strong)}.dpick-btn .di{flex:none;color:var(--muted);transition:transform .2s var(--ease)}.dpick-btn[aria-expanded=true] .di{transform:rotate(180deg)}.dpick-cur{flex:1;min-width:0;display:flex;gap:.5rem;align-items:center}.dpick .fn{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dpick .fn i{font-style:normal;color:var(--muted)}.dpick .dstat{flex:none}.dpick-list{position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:20;list-style:none;margin:0;padding:.3rem;background:var(--panel);border:1px solid var(--line);border-radius:8px;box-shadow:var(--shadow-lg);max-height:18rem;overflow:auto;animation:tl-menu .14s var(--ease)}.dpick-list[hidden]{display:none}.dpick-list li{display:flex;gap:.5rem;align-items:center;padding:.4rem .5rem;border-radius:6px;cursor:pointer;font:.8rem var(--mono)}.dpick-list li:hover,.dpick-list li:focus{background:var(--subtle);outline:0}.dpick-list li[aria-selected=true]{background:var(--run-bg)}',
  '.dpath{display:flex;align-items:center;gap:.5rem;padding:.4rem .6rem;border-bottom:1px solid var(--line);font-size:.8rem}.dpname{font:.78rem var(--mono);overflow-wrap:anywhere;flex:1;min-width:0}.dsum{text-transform:none;letter-spacing:0;font-weight:400;margin-left:.4rem;font-family:var(--mono)}',
  '.dtag{font-size:.7rem;color:var(--muted);border:1px solid var(--line);border-radius:999px;padding:0 .4rem}.dstat{display:inline-flex;gap:.4rem;font:.75rem var(--mono);flex:none}.dadd{color:var(--ok)}.ddel{color:var(--closed)}.dnote{margin:0;padding:.5rem .7rem}',
  '.diff-scroll{overflow:auto;max-height:70vh}.diff{border-collapse:collapse;font:.74rem/1.5 var(--mono);min-width:100%}.diff td{padding:0 .5rem;vertical-align:top}.diff .ln{color:var(--muted);text-align:right;user-select:none;width:1%;white-space:nowrap;border-right:1px solid var(--line)}.diff .dc{white-space:pre}.diff .dm{display:inline-block;width:1.1em;color:var(--muted);user-select:none}',
  '.dl-add td{background:var(--ok-bg)}.dl-del td{background:var(--closed-bg)}.dl-hunk td{color:var(--muted);background:var(--subtle)}.dl-meta td{color:var(--muted)}',
  '.mrlist .empty{display:none}.dash[data-nodraft="1"] .mrrow[data-f~=draft]{display:none}.chips-sep{flex:1}.hchips{padding:0;border:0;background:none;flex:1 1 22rem;align-self:center;min-width:0}.box-mrs>header h2{flex:0 0 auto}',
  '.chips .toggle[aria-pressed=true]{background:var(--run-bg);color:var(--run);border-color:var(--run)}',
  '.dash[data-mrf=review] .mrrow:not([data-f~=review]),.dash[data-mrf=mine] .mrrow:not([data-f~=mine]),.dash[data-mrf=human] .mrrow:not([data-f~=human]),.dash[data-mrf=bots] .mrrow:not([data-f~=bots]){display:none}',
  '.dash[data-mrf=review] .mrlist:not(:has([data-f~=review])) .only-review,.dash[data-mrf=mine] .mrlist:not(:has([data-f~=mine])) .only-mine,.dash[data-mrf=human] .mrlist:not(:has([data-f~=human])) .only-human,.dash[data-mrf=bots] .mrlist:not(:has([data-f~=bots])) .only-bots{display:block}',
  '.box-sprint .box-body{display:flex;flex-direction:column}.box-sprint .board{flex:1 1 auto}.board{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.6rem;padding:.75rem 1rem 1rem}.col{background:var(--subtle);border-radius:8px;padding:.5rem;min-width:0}',
  '.col h4{margin:0 0 .45rem;font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);display:flex;justify-content:space-between;padding:.1rem .2rem}.col ul{display:grid;gap:.4rem}',
  '.tk{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:.5rem .55rem;font-size:.82rem;display:grid;gap:.25rem;transition:transform .15s,box-shadow .15s}.tk:hover{transform:translateY(-1px);box-shadow:var(--shadow)}.tk.mine .who{color:var(--text)}.tk.mine .who .av{border-radius:50%;box-shadow:0 0 0 1.5px var(--panel),0 0 0 3px var(--run);margin-right:.5rem}',
  '.tk .key{font:.72rem var(--mono);color:var(--muted);display:flex;justify-content:space-between;gap:.4rem}.tk .key a{white-space:nowrap;flex:none}.tk .key span{font-family:inherit;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}.tk .sum{overflow-wrap:anywhere}.tk .who{display:flex;align-items:center;gap:.1rem;color:var(--muted);font-size:.75rem}.tk .who .av{width:16px;height:16px}',
  '.none{color:var(--muted);font-size:.8rem;padding:.3rem .2rem}',
  '.al{display:grid;grid-template-columns:auto auto minmax(0,1fr) auto;gap:.6rem;align-items:center;padding:.6rem 1rem;border-top:1px solid var(--line)}.al:first-child{border-top:0}.al b{display:block;font-size:.86rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.al b a{color:var(--text)}.al small{color:var(--muted)}.al.acked{opacity:.6}',
  '.prio{font:700 .72rem var(--mono);border-radius:4px;padding:.05rem .35rem;background:var(--draft-bg);color:var(--draft)}.prio-p1,.prio-p2{background:var(--closed-bg);color:var(--closed)}.prio-p3{background:var(--warn-bg);color:var(--warn)}',
  '.duty-who{display:flex;flex-wrap:wrap;align-items:center;gap:.2rem .7rem}.duty-p{display:inline-flex;align-items:center}.duty-p .av{width:22px;height:22px;margin-right:.45rem}.duty-next .duty-p{opacity:.65}.plist{list-style:none;margin:0;padding:.4rem 0}.plist li{display:flex;gap:.55rem;align-items:center;padding:.3rem 1rem;font-size:.86rem}.plist small{color:var(--muted)}.plist .di{flex:none;color:var(--muted)}.plist li.now small{color:var(--text)}.duty{border-top:1px solid var(--line);background:var(--subtle);padding:.4rem 0}.duty li{display:flex;gap:.55rem;align-items:center;padding:.3rem 1rem;font-size:.86rem}.duty small{color:var(--muted)}',
  '.mlist .day{font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);padding:.6rem 1rem .2rem}',
  '.mt{display:grid;grid-template-columns:3.2rem minmax(0,1fr) auto;gap:.6rem;align-items:center;padding:.5rem 1rem}.mt time{font:.8rem var(--mono);color:var(--muted);font-variant-numeric:tabular-nums}.mt b{display:block;font-size:.86rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mt small{color:var(--muted)}',
  '.mt.now{background:var(--run-bg)}.mt.now time{color:var(--run);font-weight:700}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}',
  '.tabbar{display:none}',
  '.toasts{position:fixed;z-index:30;right:max(1rem,env(safe-area-inset-right,0px));bottom:calc(1rem + env(safe-area-inset-bottom,0px));display:grid;gap:.5rem;justify-items:end;pointer-events:none}',
  '.ask{position:fixed;inset:0;z-index:90;display:grid;place-items:center;padding:1rem;background:rgba(5,5,8,.55);backdrop-filter:blur(3px);animation:tl-fade .18s var(--ease)}.ask.out{opacity:0;transition:opacity .16s}' +
  '.ask-p{width:min(25rem,100%);box-sizing:border-box;background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:16px;box-shadow:var(--shadow-lg);padding:1.4rem 1.4rem 1.1rem;display:grid;justify-items:center;gap:.55rem;text-align:center}' +
  '.ask-p h3{margin:.2rem 0 0;font-size:1.05rem}.ask-p p{margin:0;color:var(--muted);font-size:.9rem;line-height:1.4}' +
  '.ask-ic{display:grid;place-items:center;width:46px;height:46px;border-radius:50%;background:var(--ok-bg);color:var(--ok)}.ask-ic svg{width:22px;height:22px;stroke:currentColor}.ask-ic.bad{background:rgba(217,83,79,.16);color:#e0605c}' +
  '.ask-b{display:flex;flex-wrap:wrap;justify-content:center;gap:.6rem;margin-top:.8rem;width:100%}.ask-b .btn{flex:1 1 7rem}.ask-bad{background:#c4423f;border-color:#c4423f;color:#fff}.ask-bad:hover{background:#d4504d;border-color:#d4504d}' +
  '@media (prefers-reduced-motion:no-preference){.ask-p{animation:ask-pop .24s cubic-bezier(.2,.9,.3,1.25)}.ask-ic{animation:ask-ic .45s cubic-bezier(.2,.9,.3,1.4) .05s both}@keyframes ask-pop{from{opacity:0;transform:translateY(8px) scale(.94)}to{opacity:1;transform:none}}@keyframes ask-ic{from{transform:scale(.4)}to{transform:scale(1)}}}' +
  '.toast{--tc:#63a6e9;position:relative;overflow:hidden;pointer-events:auto;display:flex;align-items:flex-start;gap:.65rem;background:var(--bar);color:var(--bar-text);padding:.7rem .55rem .8rem .75rem;border-radius:12px;border:1px solid rgba(255,255,255,.08);box-shadow:var(--shadow-lg),inset 3px 0 0 var(--tc);font-weight:500;font-size:.9rem;line-height:1.4;width:max-content;max-width:min(380px,calc(100vw - 2rem));animation:tl-toast .45s var(--spring)}.toast-ok{--tc:#52b87a}.toast-bad{--tc:#f57f6c}.toast-warn{--tc:#e9be74}.toast-info{--tc:#63a6e9}.toast .ti{flex:none;display:grid;place-items:center;width:1.6rem;height:1.6rem;border-radius:50%;color:var(--tc);background:color-mix(in srgb,var(--tc) 18%,transparent)}.toast svg{width:1rem;height:1rem;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}.toast .tt{flex:1;min-width:0;padding-top:.15rem;overflow-wrap:anywhere}.toast .tx{flex:none;display:grid;place-items:center;width:1.5rem;height:1.5rem;margin:-.05rem 0 0;padding:0;border:0;border-radius:6px;background:none;color:inherit;opacity:.55;cursor:pointer}.toast .tx:hover,.toast .tx:focus-visible{opacity:1;background:rgba(255,255,255,.1)}.toast .tx svg{width:.85rem;height:.85rem}.toast .tp{position:absolute;left:0;bottom:0;height:3px;width:100%;background:var(--tc);opacity:.7;transform-origin:left;animation:tl-toast-tp var(--tms,4s) linear forwards}.toast.paused .tp{animation-play-state:paused}@keyframes tl-toast-tp{to{transform:scaleX(0)}}@media (prefers-reduced-motion:no-preference){.toast-ok .ti svg path{stroke-dasharray:24;stroke-dashoffset:24;animation:tl-toast-ck .45s .15s ease-out forwards}.toast-bad .ti{animation:tl-toast-sh .4s .1s}}@keyframes tl-toast-ck{to{stroke-dashoffset:0}}@keyframes tl-toast-sh{25%{transform:translateX(-2px)}50%{transform:translateX(2px)}75%{transform:translateX(-1px)}}.toast.out{opacity:0;transform:translateX(32px) scale(.96);transition:opacity .3s,transform .3s}',
  '@keyframes tl-toast{from{opacity:0;transform:translateY(12px) scale(.96)}to{opacity:1;transform:none}}',
  // one section at a time when a section is picked; everything on the overview
  '.box-st>header{padding:.55rem .95rem 0;border-bottom:0}.box-st>header h2{font-size:.82rem;font-weight:500;color:var(--muted)}.box-st .box-body{display:flex}.box-st .stat{flex:1;border:0;background:none;border-radius:0 0 8px 8px;padding:.2rem .95rem .75rem;animation:none}.box-st .stat:hover{transform:none;box-shadow:none;background:none}.box-st{transition:background .15s}.box-st:has(.stat:hover){background:var(--subtle)}.dash[data-view=mrs] .box:not([data-sec=mrs]),.dash[data-view=sprint] .box:not([data-sec=daily]):not([data-sec=sprint]):not([data-sec=helpdesk]),.dash[data-view=alerts] .box:not([data-sec=alerts]):not([data-sec=oncall]),.dash[data-view=meetings] .box:not([data-sec=meetings]):not([data-sec=leave]):not([data-sec=teamleave]){display:none}',
  '',
  // the settings view: one card of rows with switches; it replaces the cards while it is open
  '.settings{display:none;max-width:46rem}.dash[data-view=settings] .settings{display:block}.dash[data-view=settings] .layout,.dash[data-view=settings] .editbar{display:none!important}.set-title{font-size:1.25rem;margin:0 0 1rem}.set-dlg{border:1px solid var(--line);border-radius:12px;background:var(--bg);color:var(--text);padding:0;width:min(46rem,calc(100vw - 2rem));max-height:calc(100vh - 3rem);overflow:auto;box-shadow:var(--shadow-lg)}.set-dlg[open]{animation:tl-menu .18s var(--ease)}.set-dlg::backdrop{background:rgba(0,0,0,.5)}.set-dlg .settings{display:block!important;max-width:none;padding:1.1rem 1.25rem 1.25rem}.set-close{position:absolute;top:.7rem;right:.7rem}',
  '.set-card{background:var(--panel);border:1px solid var(--line);border-radius:8px;overflow:hidden;animation:tl-rise .45s var(--ease) both}.set-card>header{padding:.7rem 1rem;border-bottom:1px solid var(--line)}.set-card h3{margin:0;font-size:.98rem;display:flex;gap:.45rem;align-items:center}',
  '.set-note{margin:0;padding:.75rem 1rem;color:var(--muted);font-size:.85rem}.set-row{display:flex;align-items:center;gap:.75rem;padding:.7rem 1rem;border-top:1px solid var(--line)}.set-lab{flex:1;min-width:0;display:flex;flex-direction:column;gap:.1rem;cursor:pointer}.set-lab small{color:var(--muted);font-size:.8rem}',
  '.set-kinds>summary{display:flex;align-items:center;gap:.5rem;cursor:pointer;list-style:none;margin:0;padding:.9rem 1rem;font-size:.7rem;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);border-top:1px solid var(--line)}.set-kinds>summary::-webkit-details-marker{display:none}.set-kinds>summary:hover{color:var(--text)}.set-kinds>summary .di{margin-left:auto;width:16px;height:16px;transition:transform .2s}.set-kinds[open]>summary .di{transform:rotate(180deg)}.set-sum{text-transform:none;letter-spacing:0;font-weight:400}.set-kinds>summary+.set-row{border-top:0}.dash[data-notify=off] .set-kinds{opacity:.6}',
  '.set-sel{font:inherit;font-size:.8rem;color:var(--text);background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:.25rem .4rem}',
  '.switch{appearance:none;-webkit-appearance:none;flex:none;width:2.4rem;height:1.35rem;border-radius:999px;background:var(--line-strong);position:relative;cursor:pointer;margin:0;transition:background .15s}.switch::after{content:"";position:absolute;top:.15rem;left:.15rem;width:1.05rem;height:1.05rem;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.3);transition:transform .18s var(--ease)}',
  '.switch:checked{background:var(--accent)}.switch:checked::after{transform:translateX(1.05rem)}.switch:focus-visible{outline:2px solid var(--focus);outline-offset:2px}.switch:disabled{opacity:.45;cursor:not-allowed}',
  '@media (max-width:30rem){.set-row{flex-wrap:wrap}.set-lab{flex:1 1 calc(100% - 4rem)}.set-row .set-sel,.set-row .btn{order:3}}',
    '@media (max-width:68rem){.lrow{flex-direction:column}.lcol{flex:none}.box{height:auto!important}.lcol-rs{display:none!important}.tools .grip,.rs{display:none!important}.lrow:has(.box-st):not(:has(.box:not(.box-st))){display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.6rem}.box-st>header{padding:.45rem .7rem 0}.box-st>header h2{font-size:.76rem}.box-st .stat{padding:.1rem .7rem .55rem}.box-st .stat .v{font-size:1.35rem}.box-st .stat .s{font-size:.72rem}}',
  '@media (max-width:48rem){.dash,.dash.collapsed{grid-template-columns:1fr;background:none}.side{display:none}.dmain{padding:1rem max(1rem,env(safe-area-inset-right,0px)) 5.5rem max(1rem,env(safe-area-inset-left,0px))}',
  '.board{grid-template-columns:repeat(3,minmax(11rem,1fr));overflow-x:auto;scroll-snap-type:x mandatory}.col{scroll-snap-align:start}.mrside .appr-badge{display:none}',
  '.tabbar{display:flex;position:fixed;left:0;right:0;bottom:0;z-index:20;background:var(--panel);border-top:1px solid var(--line);padding:.3rem max(.25rem,env(safe-area-inset-right,0px)) calc(.3rem + env(safe-area-inset-bottom,0px)) max(.25rem,env(safe-area-inset-left,0px))}',
  '.tabbar button{flex:1;flex-direction:column;gap:.1rem;font-size:.68rem;color:var(--muted);padding:.3rem 0;position:relative;text-align:center;justify-content:center}.tabbar button[aria-current=true]{color:var(--accent)}.tabbar .di{width:20px;height:20px}',
  '.tabbar .badge{position:absolute;top:0;left:calc(50% + 4px);margin:0;font-size:.6rem;padding:0 .3rem}.toasts{bottom:calc(4.75rem + env(safe-area-inset-bottom,0px))}}',
  '@media (max-width:30rem){.stats{gap:.5rem}.stat{padding:.65rem .75rem}.stat .v{font-size:1.4rem}}',
].join('');

/**
 * The page script: switches sections and merge request filters, refreshes the sections every minute while the
 * page is visible, and sends an inline approval as ONE background POST (never repeated; a lost answer is reported
 * as such). It only puts the server's escaped HTML into the page.
 *
 * Every view has an address: #<view> (overview, mrs, sprint, alerts, meetings, settings), the merge request filter
 * as ?f=, an open detail panel as ?mr=, ?issue= or ?alert=. A change by the visitor adds a history entry, so Back
 * and Forward walk through the dashboard, and a link with such an address opens that view.
 */
export function dashboardScript(dashPath) {
  const B = JSON.stringify(dashPath);
  return `(function(){var B=${B},d=document.getElementById('dash');if(!d)return;var csrf=document.getElementById('dash-csrf'),busy=0;
function theme(t){var root=document.documentElement,sec=location.protocol==='https:'?'; Secure':'';if(t==='light'||t==='dark'){root.setAttribute('data-theme',t);document.cookie='tl_theme='+t+'; Path=/; Max-Age=31536000; SameSite=Lax'+sec}else{root.removeAttribute('data-theme');document.cookie='tl_theme=; Path=/; Max-Age=0; SameSite=Lax'+sec}document.querySelectorAll('[data-theme-set]').forEach(function(b){b.setAttribute('aria-pressed',String(b.getAttribute('data-theme-set')===(t==='light'||t==='dark'?t:'auto')))})}
function diffShow(box,i){var ps=box.querySelectorAll('[data-diff-pane]');if(!ps.length)return;i=(i+ps.length)%ps.length;ps.forEach(function(p,k){p.hidden=k!==i});var s=box.querySelector('[data-diff-sel]');if(s)s.value=String(i);box.querySelectorAll('[data-diff-to]').forEach(function(o){var on=+o.getAttribute('data-diff-to')===i;o.setAttribute('aria-selected',String(on));if(on){var c=box.querySelector('[data-diff-cur]');if(c)c.innerHTML=o.innerHTML}})}
function dpickClose(except){d.querySelectorAll('[data-diff-list]').forEach(function(l){if(l===except)return;l.hidden=true;var b=l.parentNode.querySelector('[data-diff-open]');if(b)b.setAttribute('aria-expanded','false')})}
function dpickOpen(btn){var l=btn.parentNode.querySelector('[data-diff-list]'),open=l.hidden;dpickClose(l);l.hidden=!open;btn.setAttribute('aria-expanded',String(open));if(open){var cur=l.querySelector('[aria-selected=true]')||l.firstElementChild;if(cur){cur.focus();cur.scrollIntoView({block:'nearest'})}}}
d.addEventListener('click',function(e){var ob=e.target.closest&&e.target.closest('[data-diff-open]');if(ob){e.preventDefault();dpickOpen(ob);return}var to=e.target.closest&&e.target.closest('[data-diff-to]');if(to){diffShow(to.closest('[data-diffs]'),+to.getAttribute('data-diff-to'));dpickClose();var b=to.closest('[data-diff-pick]').querySelector('[data-diff-open]');if(b)b.focus();return}if(!(e.target.closest&&e.target.closest('[data-diff-pick]')))dpickClose()});
d.addEventListener('keydown',function(e){var l=e.target.closest&&e.target.closest('[data-diff-list]');if(!l)return;var o=e.target.closest('[data-diff-to]');if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();var n=o&&(e.key==='ArrowDown'?o.nextElementSibling:o.previousElementSibling);if(n)n.focus()}else if(e.key==='Enter'||e.key===' '){e.preventDefault();if(o)o.click()}else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();dpickClose();var b=l.parentNode.querySelector('[data-diff-open]');if(b)b.focus()}});
document.addEventListener('change',function(e){var s=e.target.closest&&e.target.closest('[data-diff-sel]');if(s)diffShow(s.closest('[data-diffs]'),Number(s.value))});
function mrn(){document.querySelectorAll('[data-mrf-n]').forEach(function(n){n.textContent=d.querySelectorAll('.mrlist .mrrow[data-f~="'+n.getAttribute('data-mrf-n')+'"]').length})}
function mtf(v){var on=d.getAttribute('data-mtf')===v?'':v;d.setAttribute('data-mtf',on);try{localStorage.setItem('tl-mtf',on)}catch(e){}mark()}
function mprev(on){d.setAttribute('data-mprev',on?'1':'0');try{localStorage.setItem('tl-mprev',on?'1':'0')}catch(e){}mark()}
function mtn(){['today','tomorrow'].forEach(function(k){var c=d.querySelectorAll('.mlist .mt:not(.past)[data-md='+k+']').length;document.querySelectorAll('[data-mtf-n="'+k+'"]').forEach(function(n){n.textContent=c})})}
function smn(){var c=d.querySelectorAll('.board .tk.mine').length;document.querySelectorAll('[data-sprintmine-n]').forEach(function(n){n.textContent=c})}
function sprintmine(on){DAILY='';d.setAttribute('data-sprintmine',on?'1':'0');try{localStorage.setItem('tl-sprintmine',on?'1':'0')}catch(e){}mark()}
function nodraft(on){d.setAttribute('data-nodraft',on?'1':'0');try{localStorage.setItem('tl-drafts',on?'0':'1')}catch(e){}mark()}
var DAILY='';
function dailyApply(){var opts=arr(d.querySelectorAll('[data-daily-to]')),mine=d.getAttribute('data-sprintmine')==='1',cur=opts.filter(function(o){return mine?o.hasAttribute('data-me'):o.getAttribute('data-daily-to')===DAILY})[0];if(!opts.length)return;if(!cur){DAILY='';cur=opts[0]}var names=[];try{names=JSON.parse(cur.getAttribute('data-names')||'[]')}catch(e){}opts.forEach(function(o){o.setAttribute('aria-selected',String(o===cur))});var box=d.querySelector('[data-daily-cur]');if(box){box.textContent='';arr(cur.children).forEach(function(n){var c=n.cloneNode(true);if(c.tagName==='IMG'&&/away-(leave|sick)/.test(cur.className))c.classList.add('away');box.appendChild(c)})}if(DAILY)d.setAttribute('data-daily','1');else d.removeAttribute('data-daily');d.querySelectorAll('.board .col').forEach(function(col){var n=0;col.querySelectorAll('.tk').forEach(function(t){var on=!DAILY||names.indexOf(t.getAttribute('data-assignee'))>=0;t.classList.toggle('daily-off',!on);if(on)n++});var c=col.querySelector('.n-daily');if(c)c.textContent=n})}
function dailyClose(){d.querySelectorAll('[data-daily-list]').forEach(function(l){l.hidden=true;var b=l.parentNode.querySelector('[data-daily-open]');if(b)b.setAttribute('aria-expanded','false')})}
function dailyOpen(btn){var l=btn.parentNode.querySelector('[data-daily-list]'),open=l.hidden;l.hidden=!open;btn.setAttribute('aria-expanded',String(open));if(open){var cur=l.querySelector('[aria-selected=true]')||l.firstElementChild;if(cur){cur.focus();cur.scrollIntoView({block:'nearest'})}}}
function dailyPick(o){var me=o.hasAttribute('data-me');sprintmine(me);if(!me)DAILY=o.getAttribute('data-daily-to');dailyClose();dailyApply();tselUpdate();var b=d.querySelector('[data-daily-open]');if(b)b.focus()}
d.addEventListener('click',function(e){var ob=e.target.closest&&e.target.closest('[data-daily-open]');if(ob){e.preventDefault();dailyOpen(ob);return}var to=e.target.closest&&e.target.closest('[data-daily-to]');if(to){dailyPick(to);return}if(!(e.target.closest&&e.target.closest('[data-daily-pick]')))dailyClose()});
d.addEventListener('keydown',function(e){var l=e.target.closest&&e.target.closest('[data-daily-list]');if(!l)return;var o=e.target.closest('[data-daily-to]');if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();var n=o&&(e.key==='ArrowDown'?o.nextElementSibling:o.previousElementSibling);if(n)n.focus()}else if(e.key==='Enter'||e.key===' '){e.preventDefault();if(o)o.click()}else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();dailyClose();var b=l.parentNode.querySelector('[data-daily-open]');if(b)b.focus()}});
function tlp(s,box){var t=box||d,lo=${TEAM_LEAVE_PAGES[0]},hi=${TEAM_LEAVE_PAGES[1]},p=s?Math.max(lo,Math.min(hi,(parseInt(t.getAttribute('data-tlp'),10)||0)+s)):0;if(p)t.setAttribute('data-tlp',String(p));else t.removeAttribute('data-tlp');tln()}
function tln(){var lo=${TEAM_LEAVE_PAGES[0]},hi=${TEAM_LEAVE_PAGES[1]};function one(t,scope,own){var p=parseInt(t.getAttribute('data-tlp'),10)||0;scope.querySelectorAll('[data-tlp-step]').forEach(function(b){if(own(b)){var s=+b.getAttribute('data-tlp-step');b.disabled=s<0?p<=lo:s>0?p>=hi:p===0}});var g=null;scope.querySelectorAll('.tl-p[data-tlp-page="'+p+'"]').forEach(function(x){if(!g&&own(x))g=x});scope.querySelectorAll('[data-tlp-label]').forEach(function(l){if(own(l))l.textContent=g?g.getAttribute('aria-label'):''})}one(d,document,function(x){return !x.closest('[data-tlp-box]')});document.querySelectorAll('[data-tlp-box]').forEach(function(b){one(b,b,function(){return true})})}
function mark(){mrn();tln();if(SEL)selUpdate();document.querySelectorAll('[data-nodraft-toggle]').forEach(function(b){b.setAttribute('aria-pressed',String(d.getAttribute('data-nodraft')!=='1'))});document.querySelectorAll('[data-sprintmine-toggle]').forEach(function(b){b.setAttribute('aria-pressed',String(d.getAttribute('data-sprintmine')==='1'))});smn();mtn();document.querySelectorAll('[data-mprev-toggle]').forEach(function(b){b.setAttribute('aria-pressed',String(d.getAttribute('data-mprev')==='1'))});document.querySelectorAll('[data-mtf-to]').forEach(function(b){b.setAttribute('aria-pressed',String(d.getAttribute('data-mtf')===b.getAttribute('data-mtf-to')))});var v=d.getAttribute('data-view'),f=d.getAttribute('data-mrf');document.querySelectorAll('[data-view-to]').forEach(function(b){if(b.closest('.side,.tabbar'))b.setAttribute('aria-current',String(b.getAttribute('data-view-to')===v))});document.querySelectorAll('[data-mrf-to]').forEach(function(b){b.setAttribute('aria-pressed',String(b.getAttribute('data-mrf-to')===f))})}
var TOASTI={ok:'<path d="M5 12.5l4.2 4.2L19 7"/>',bad:'<path d="M12 7.5v5.5"/><path d="M12 16.6v.01"/><circle cx="12" cy="12" r="9"/>',warn:'<path d="M12 4L2.8 19.5h18.4z"/><path d="M12 10v4"/><path d="M12 16.8v.01"/>',info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 7.8v.01"/>'};function toastKind(t){if(/offline|lost|block|did not|could not|couldn.t|not allowed|failed|fail|expired|rejected|refused|not (merged|approved)|error|cannot/i.test(t))return 'bad';if(/^(still|check|nothing|no )/i.test(t))return 'warn';if(/^(merged|approved|moved|acknowledged|unacknowledged|resolved|closed|archived|reopened|rebased|saved|copied|notifications are on|layout reset)/i.test(t))return 'ok';return 'info'}function toast(t,kind){var r=document.getElementById('toasts');if(!r||!t)return;kind=TOASTI[kind]?kind:toastKind(String(t));var e=document.createElement('div');e.className='toast toast-'+kind;e.setAttribute('role',kind==='bad'?'alert':'status');e.innerHTML='<span class="ti"><svg viewBox="0 0 24 24" aria-hidden="true">'+TOASTI[kind]+'</svg></span><span class="tt"></span><button type="button" class="tx" aria-label="Dismiss"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button><i class="tp"></i>';e.querySelector('.tt').textContent=t;var ms=kind==='bad'?6500:4000,left=ms,since=Date.now(),timer=0;e.style.setProperty('--tms',ms+'ms');function gone(){clearTimeout(timer);if(e.classList.contains('out'))return;e.classList.add('out');setTimeout(function(){e.remove()},320)}function run(){since=Date.now();timer=setTimeout(gone,left)}e.addEventListener('mouseenter',function(){clearTimeout(timer);left-=Date.now()-since;e.classList.add('paused')});e.addEventListener('mouseleave',function(){e.classList.remove('paused');run()});e.querySelector('.tx').addEventListener('click',gone);r.appendChild(e);while(r.children.length>4)r.firstChild.remove();run()}
function settingsOpen(){var dl=d.querySelector('[data-settings-dlg]');if(!dl)return;document.querySelectorAll('[data-account-menu][open]').forEach(function(m){m.removeAttribute('open')});if(!dl.open){try{dl.showModal()}catch(e){dl.setAttribute('open','')}}if(location.hash.indexOf('#settings')!==0){try{history.pushState(null,'',location.pathname+location.search+'#settings')}catch(e){}}}
(function(){var dl=d.querySelector('[data-settings-dlg]');if(dl)dl.addEventListener('close',function(){settingsClosed()})})();
function settingsClosed(){if(location.hash.indexOf('#settings')===0){try{history.replaceState(null,'',location.pathname+location.search+here())}catch(e){}}}
function view(v){if(v==='settings'){settingsOpen();return}var sdl=d.querySelector('[data-settings-dlg]');if(sdl&&sdl.open)sdl.close();d.setAttribute('data-view',v);if(L&&v!=='settings'&&L.getAttribute('data-layout-of')!==v)applyL(readL(v));mark();document.querySelectorAll('[data-account-menu][open]').forEach(function(m){m.removeAttribute('open')});try{sessionStorage.setItem('tl-view',v)}catch(e){}if(!rbusy&&dr&&!dr.hidden){rbusy=true;closeDetail();rbusy=false}route();window.scrollTo({top:0,behavior:'smooth'})}
var tk=null;
function colCount(c){var n=c.querySelectorAll('.tk').length,s=c.querySelector('[data-col-count]');if(s)s.innerHTML='<span class="n-all">'+n+'</span><span class="n-mine">'+c.querySelectorAll('.tk.mine').length+'</span>';var ul=c.querySelector('ul'),none=ul&&ul.querySelector('.none');if(n&&none)none.remove()}
d.addEventListener('pointerdown',function(e){if(editing()||e.button>0||tk)return;var t=e.target.closest&&e.target.closest('.tk[data-issue]');if(!t||!t.closest('[data-col]'))return;tk={t:t,x:e.clientX,y:e.clientY,on:false,pid:e.pointerId,touch:e.pointerType==='touch',armed:e.pointerType!=='touch'};
if(tk.touch){var me=tk;me.timer=setTimeout(function(){if(tk!==me||me.on)return;me.armed=true;t.classList.add('tk-armed');try{if(navigator.vibrate)navigator.vibrate(15)}catch(x){}},450)}});
d.addEventListener('touchmove',function(e){if(tk&&tk.touch&&tk.armed)e.preventDefault()},{passive:false});
d.addEventListener('contextmenu',function(e){if(tk&&tk.touch&&e.target.closest&&e.target.closest('.tk[data-issue]'))e.preventDefault()});
d.addEventListener('pointermove',function(e){if(!tk)return;var t=tk.t;if(tk.touch&&!tk.armed){if(Math.abs(e.clientX-tk.x)+Math.abs(e.clientY-tk.y)>8){clearTimeout(tk.timer);tk=null}return}if(!tk.on){if(Math.abs(e.clientX-tk.x)+Math.abs(e.clientY-tk.y)<6)return;var r=t.getBoundingClientRect(),ph=mk('tk-ph');ph.style.height=r.height+'px';tk.from=t.closest('[data-col]');tk.list=t.parentNode;tk.index=arr(tk.list.children).indexOf(t);t.parentNode.insertBefore(ph,t);tk.ph=ph;tk.on=true;tk.dx=tk.x-r.left;tk.dy=tk.y-r.top;t.style.width=r.width+'px';t.style.left=r.left+'px';t.style.top=r.top+'px';t.classList.add('lifted-tk');d.appendChild(t);d.classList.add('layouting');try{t.setPointerCapture(tk.pid)}catch(x){}}
autoAt(e.clientY);t.style.left=(e.clientX-tk.dx)+'px';t.style.top=(e.clientY-tk.dy)+'px';var col=null;d.querySelectorAll('[data-col]').forEach(function(c){if(inRect(c.getBoundingClientRect(),e.clientX,e.clientY))col=c});if(!col)return;d.querySelectorAll('.col.drop-here').forEach(function(x){if(x!==col)x.classList.remove('drop-here')});if(col!==tk.from)col.classList.add('drop-here');var ul=col.querySelector('ul'),items=arr(ul.querySelectorAll('.tk')).filter(function(x){return x!==t}),ref=null;for(var i=0;i<items.length;i++){var ir=items[i].getBoundingClientRect();if(e.clientY<ir.top+ir.height/2){ref=items[i];break}}var cur=tk.ph.nextSibling;while(cur&&cur===t)cur=cur.nextSibling;if(tk.ph.parentNode===ul&&cur===ref)return;var none=ul.querySelector('.none');if(none)none.hidden=true;ul.insertBefore(tk.ph,ref)});
function tkDrop(){if(!tk)return;var m=tk;tk=null;asp=0;clearTimeout(m.timer);m.t.classList.remove('tk-armed');if(!m.on){if(m.touch&&m.armed){m.t.dataset.dragged='1';setTimeout(function(){delete m.t.dataset.dragged},60)}return}if(!online()){m.t.classList.remove('lifted-tk');['left','top','width'].forEach(function(p){m.t.style[p]=''});m.ph.parentNode.insertBefore(m.t,m.ph);m.ph.remove();d.classList.remove('layouting');d.querySelectorAll('.col.drop-here').forEach(function(x){x.classList.remove('drop-here')});toast('You are offline. Move the ticket again once you are back online.');return}var t=m.t,to=m.ph.closest('[data-col]'),pr=m.ph.getBoundingClientRect();t.dataset.dragged='1';setTimeout(function(){delete t.dataset.dragged},60);t.style.transition='left .16s var(--ease),top .16s var(--ease)';t.style.left=pr.left+'px';t.style.top=pr.top+'px';setTimeout(function(){m.ph.parentNode.insertBefore(t,m.ph);m.ph.remove();t.classList.remove('lifted-tk');['transition','left','top','width'].forEach(function(p){t.style[p]=''});d.classList.remove('layouting');d.querySelectorAll('.col.drop-here').forEach(function(x){x.classList.remove('drop-here')});d.querySelectorAll('.board .none[hidden]').forEach(function(x){x.hidden=false});colCount(to);colCount(m.from);var sib=function(x,dir){x=x[dir];while(x&&!(x.classList&&x.classList.contains('tk')&&x.offsetParent!==null))x=x[dir];return x},nx=sib(t,'nextElementSibling'),pv=sib(t,'previousElementSibling');if(to===m.from&&m.list.children[m.index]===t)return;function back(){m.list.insertBefore(t,m.list.children[m.index]||null);colCount(to);colCount(m.from)}busy++;var body=new URLSearchParams();body.set('csrf',csrf.value);body.set('key',t.getAttribute('data-issue'));body.set('to',to.getAttribute('data-col'));if(nx)body.set('before',nx.getAttribute('data-issue'));else if(pv)body.set('after',pv.getAttribute('data-issue'));
fetch(B+'/move',{method:'POST',credentials:'same-origin',cache:'no-store',headers:kh({'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'}),body:body.toString()}).then(function(r){return r.json().catch(function(){return {status:'failed',text:'The answer could not be read. Reload the board.'}})}).then(function(r){if(r.status==='moved')t.classList.add('moved');else flip(back);toast(r.text,r.status==='moved'?'ok':'bad')}).catch(function(){back();toast('The connection was lost. Reload the board to see where the ticket is now.')}).then(function(){busy--;dinv('/issue?key='+encodeURIComponent(t.getAttribute('data-issue')||''));setTimeout(refresh,800)})},170)}
d.addEventListener('pointerup',tkDrop);d.addEventListener('pointercancel',tkDrop);
var dr=d.querySelector('[data-drawer]'),dlast=null,dreq=0,dkey=null,dpush=false,rbusy=false;
function closeDetail(){if(!dr||dr.hidden)return;dr.hidden=true;document.body.style.overflow='';if(dlast&&dlast.focus)dlast.focus();dkey=null;if(!rbusy){if(dpush)try{history.back()}catch(e){}else unroute()}dpush=false}
function dpref(){try{return localStorage.getItem('tl-dmode')==='dialog'?'dialog':'side'}catch(e){return 'side'}}
function dmode(m){if(!dr)return;dr.setAttribute('data-mode',m);var b=dr.querySelector('[data-drawer-mode]');if(b){var t=m==='dialog'?'Show as sidebar':'Show as dialog';if(m!=='dialog')dr.removeAttribute('data-max');b.title=t;b.setAttribute('aria-label',t)}}
function dwset(w,save){w=Math.max(320,Math.min(Math.round(w),window.innerWidth-60));dr.style.setProperty('--dw',w+'px');if(save)try{localStorage.setItem('tl-dw',String(w))}catch(e){}}
(function(){if(!dr)return;dmode(dpref());try{var w=parseInt(localStorage.getItem('tl-dw'),10);if(w>0)dwset(w,false)}catch(e){}var g=dr.querySelector('[data-drawer-grip]'),pn=dr.querySelector('.drawer-panel'),drag=false;if(!g)return;
g.addEventListener('pointerdown',function(e){if(e.button)return;drag=true;try{g.setPointerCapture(e.pointerId)}catch(x){}dr.classList.add('sizing');e.preventDefault()});
g.addEventListener('pointermove',function(e){if(drag)dwset(window.innerWidth-e.clientX,false)});
function end(){if(!drag)return;drag=false;dr.classList.remove('sizing');dwset(pn.offsetWidth,true)}
g.addEventListener('pointerup',end);g.addEventListener('pointercancel',end);
g.addEventListener('dblclick',function(){dr.style.removeProperty('--dw');try{localStorage.removeItem('tl-dw')}catch(e){}});
g.addEventListener('keydown',function(e){var k=e.key==='ArrowLeft'?32:e.key==='ArrowRight'?-32:0;if(!k)return;e.preventDefault();dwset(pn.offsetWidth+k,true)});
document.addEventListener('click',function(e){var hd=e.target.closest&&e.target.closest('.drawer-panel>header');if(hd&&!e.target.closest('button,a')&&dr.getAttribute('data-mode')==='dialog'){if(dr.hasAttribute('data-max'))dr.removeAttribute('data-max');else dr.setAttribute('data-max','1');return}if(e.target.closest&&e.target.closest('[data-drawer-mode]'))dmode(dr.getAttribute('data-mode')==='dialog'?'side':'dialog')});
var dp=d.querySelector('[data-drawer-pref]');if(dp)dp.value=dpref()})();
(function(){var b=dr&&dr.querySelector('[data-drawer-body]');if(!b||typeof MutationObserver==='undefined')return;function clamp(){b.querySelectorAll('[data-clamp]:not([data-clamp-done])').forEach(function(w){var t=w.firstElementChild;if(!t||!t.clientHeight)return;w.setAttribute('data-clamp-done','1');w.classList.add('clipped');if(t.scrollHeight<=t.clientHeight+8){w.classList.remove('clipped');return}var m=document.createElement('button');m.type='button';m.className='dmore';m.textContent='Show more';m.addEventListener('click',function(){var on=w.classList.toggle('clipped');m.textContent=on?'Show more':'Show less'});w.appendChild(m)})}new MutationObserver(clamp).observe(b,{childList:true,subtree:true})})();
var DC=dload(),dst=null,pft=null;
function dload(){try{var o=JSON.parse(sessionStorage.getItem('tl-dc')||'{}'),r={};for(var k in o){if(o[k]&&o[k].x&&typeof o[k].t==='number')r[k]={t:o[k].t,x:o[k].x}}return r}catch(e){return {}}}
function dsave(){clearTimeout(dst);dst=setTimeout(function(){try{var o={},size=0;Object.keys(DC).filter(function(k){return DC[k]&&DC[k].x}).sort(function(a,b){return DC[b].t-DC[a].t}).slice(0,60).forEach(function(k){var v=JSON.stringify(DC[k].x);if(size+v.length>1500000)return;size+=v.length;o[k]={t:DC[k].t,x:DC[k].x}});sessionStorage.setItem('tl-dc',JSON.stringify(o))}catch(e){}},400)}
var BYO={jira:'tl-key-jira',youtrack:'tl-key-youtrack',opsgenie_oncall:'tl-key-opsgenie-oncall',opsgenie_support:'tl-key-opsgenie-support'},BYOH={jira:'X-TL-Jira-Key',youtrack:'X-TL-YouTrack-Key',opsgenie_oncall:'X-TL-Opsgenie-Oncall-Key',opsgenie_support:'X-TL-Opsgenie-Support-Key'};
function byoGet(k){try{return localStorage.getItem(BYO[k])||''}catch(e){return ''}}
function byoAny(){for(var k in BYO)if(byoGet(k))return true;return false}
function kh(h){h=h||{};for(var k in BYO){var v=byoGet(k);if(v)h[BYOH[k]]=v}return h}
function byoUi(){d.querySelectorAll('[data-byo]').forEach(function(r){var k=r.getAttribute('data-byo'),on=!!byoGet(k),st=r.querySelector('[data-byo-state]'),cl=r.querySelector('[data-byo-clear]');if(st)st.textContent=on?'Using your own key, kept in this browser only.':'Using the shared account.';if(cl)cl.hidden=!on})}
function byoMsg(row,text,tone){var m=row&&row.querySelector('[data-byo-msg]');if(!m)return;m.textContent=text||'';m.className='byo-msg'+(tone?' '+tone:'')}
function byoOk(v){return /^[\\x21-\\x7e]{8,512}$/.test(v)}
document.addEventListener('input',function(e){if(e.target.matches&&e.target.matches('[data-byo-input]'))byoMsg(e.target.closest('[data-byo]'),'')});
document.addEventListener('click',function(e){var ts=e.target.closest&&e.target.closest('[data-byo-test]'),sv=e.target.closest&&e.target.closest('[data-byo-save]'),cl=e.target.closest&&e.target.closest('[data-byo-clear]');if(!ts&&!sv&&!cl)return;var row=e.target.closest('[data-byo]'),k=row.getAttribute('data-byo'),inp=row.querySelector('[data-byo-input]'),v=(inp.value||'').trim();
if(ts){v=v||byoGet(k);if(!v){byoMsg(row,'Enter a key first.','bad');return}if(!byoOk(v)){byoMsg(row,'That does not look like a key.','bad');return}var th={'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'},tb=new URLSearchParams();th[BYOH[k]]=v;tb.set('csrf',csrf.value);tb.set('service',k);ts.disabled=true;byoMsg(row,'Testing…','');fetch(B+'/test-key',{method:'POST',credentials:'same-origin',cache:'no-store',headers:th,body:tb.toString()}).then(function(r){return r.json().catch(function(){return {text:'The test could not be done.'}})}).then(function(x){byoMsg(row,x.text||'No answer.',x.status==='ok'?'ok':'bad')}).catch(function(){byoMsg(row,'The dashboard could not be reached.','bad')}).then(function(){ts.disabled=false});return}
if(sv){if(!byoOk(v)){byoMsg(row,v?'That does not look like a key.':'Enter a key first.','bad');return}try{localStorage.setItem(BYO[k],v)}catch(x){byoMsg(row,'This browser cannot keep the key.','bad');return}inp.value=''}else{try{localStorage.removeItem(BYO[k])}catch(x){}}
Object.keys(DC).forEach(function(q){delete DC[q]});dsave();byoUi();refresh();byoMsg(row,sv?'Saved in this browser. The dashboard now uses your key.':'Removed. The shared account is used again.','ok')});
byoUi();
function dinv(q){delete DC[q];dsave()}
function pendLater(q,n,k){if(k>=3)return;setTimeout(function(){if(n!==dreq||!dr||dr.hidden)return;delete DC[q];dget(q,true).then(function(y){if(!y||n!==dreq||dr.hidden)return;var body=dr.querySelector('[data-drawer-body]'),st=body.scrollTop;body.innerHTML=y.html||'';body.scrollTop=st;if(y.pending)pendLater(q,n,k+1)}).catch(function(){})},3000)}
function dq(el){var m=el.getAttribute('data-mr'),i=el.getAttribute('data-issue'),a=el.getAttribute('data-alert'),pp=el.getAttribute('data-person');return pp?'/person?name='+encodeURIComponent(pp):m?'/mr?ref='+encodeURIComponent(m):i?'/issue?key='+encodeURIComponent(i):a?'/alert?id='+encodeURIComponent(a):null}
function dget(q,fresh){var c=DC[q],now=Date.now();if(c&&c.p&&(!fresh||now-c.t<30000))return c.p;var e={t:now,x:c&&c.x};e.p=fetch(B+q,{credentials:'same-origin',cache:'no-store',headers:kh()}).then(function(r){return r.ok?r.json():null}).then(function(x){if(x){e.x=x;e.t=Date.now();dsave()}else if(DC[q]===e&&!e.x)delete DC[q];return x},function(err){if(DC[q]===e){if(e.x)e.p=null;else delete DC[q]}throw err});DC[q]=e;return e.p}
function prefetch(el){var q=el&&dq(el);if(!q||!online())return;var c=DC[q];if(c&&Date.now()-c.t<30000)return;dget(q,true).catch(function(){})}
function pfIdle(){var go=function(){var seen={},els=[].slice.call(d.querySelectorAll('.mrlist .mrrow[data-mr]')).filter(function(x){return x.offsetParent!==null}).slice(0,5).concat([].slice.call(d.querySelectorAll('.board .tk.mine[data-issue]')).slice(0,5),[].slice.call(d.querySelectorAll('.alist [data-alert]')).slice(0,12),[].slice.call(d.querySelectorAll('.plist [data-person]')).slice(0,16)).filter(function(x){var q=dq(x);if(!q||seen[q])return false;seen[q]=1;return true});els.forEach(function(x,k){setTimeout(function(){prefetch(x)},k*250)})};if(window.requestIdleCallback)requestIdleCallback(go,{timeout:4000});else setTimeout(go,1500)}
d.addEventListener('pointerover',function(e){var el=e.target.closest&&e.target.closest('[data-person],.mrrow[data-mr],[data-issue],[data-alert]');clearTimeout(pft);if(el)pft=setTimeout(function(){prefetch(el)},120)});d.addEventListener('pointerout',function(){clearTimeout(pft)});d.addEventListener('focusin',function(e){var el=e.target.closest&&e.target.closest('[data-person],.mrrow[data-mr],[data-issue],[data-alert]');if(el)prefetch(el)});d.addEventListener('touchstart',function(e){var el=e.target.closest&&e.target.closest('[data-person],.mrrow[data-mr],[data-issue],[data-alert]');if(el)prefetch(el)},{passive:true});
pfIdle();
function openDetail(el){if(!dr)return;var who=el.getAttribute('data-person'),issue=who?null:el.getAttribute('data-issue'),alertId=who?null:el.getAttribute('data-alert'),mrk=who?null:el.getAttribute('data-mr'),n=++dreq,was=!dr.hidden;dlast=el;dkey=who?['person',who]:issue?['issue',issue]:alertId?['alert',alertId]:['mr',mrk];var t=dr.querySelector('#drawer-title'),body=dr.querySelector('[data-drawer-body]');t.textContent=who||issue||mrk||'Alert';body.innerHTML='<div class="sk" style="width:60%"></div><div class="sk" style="width:85%"></div><div class="sk" style="width:40%"></div><div class="sk" style="height:120px"></div>';if(who){var av=el.querySelector('img.av');body.innerHTML='<div class="pcard"></div><div class="sk" style="width:70%"></div><div class="sk" style="width:55%"></div><div class="sk" style="width:62%"></div>';var pc=body.querySelector('.pcard');if(av)pc.appendChild(av.cloneNode(true));var nb=document.createElement('div'),bn=document.createElement('b');bn.textContent=who;nb.appendChild(bn);pc.appendChild(nb)}if(!was){dmode(dpref());dr.removeAttribute('data-max')}dr.hidden=false;document.body.style.overflow='hidden';if(!rbusy){if(was)unroute();else{route();dpush=true}}var c=dr.querySelector('.drawer-panel [data-drawer-close]');if(c)c.focus();
var q=dq(el),c0=DC[q],show=function(x){if(n!==dreq)return;if(!x){body.innerHTML='';var p=document.createElement('p');p.className='note';p.textContent='Could not load the details right now.';body.appendChild(p);return}t.textContent=x.title||'';body.innerHTML=x.html||'';if(x.pending)pendLater(q,n,0)};if(c0&&c0.x)show(c0.x);if(c0&&c0.x&&Date.now()-c0.t<30000)return;dget(q,true).then(function(x){if(c0&&c0.x&&!x)return;if(c0&&c0.x&&x&&x.html===c0.x.html)return;var st=body.scrollTop,sv=body.querySelector('[data-diff-sel]');sv=sv&&sv.value;show(x);if(c0&&c0.x&&n===dreq){body.scrollTop=st;var bx=sv&&body.querySelector('[data-diffs]');if(bx)diffShow(bx,Number(sv))}}).catch(function(){if(n===dreq&&!(c0&&c0.x))body.textContent='Could not load the details right now.'})}
d.addEventListener('keydown',function(e){if(e.key==='Escape'&&dr&&!dr.hidden){closeDetail();return}if(e.key==='Escape'&&editing()&&!mv&&!rz){setEdit(false);return}var el=e.target;if((e.key==='Enter'||e.key===' ')&&el&&el.matches&&el.matches('[role=button][data-issue],[role=button][data-alert],.mrrow[data-mr]')){e.preventDefault();openDetail(el)}});
function collapse(on){d.classList.toggle('collapsed',on);var c=document.querySelector('[data-collapse]');if(c){c.setAttribute('aria-expanded',String(!on));c.title=on?'Expand sidebar':'Collapse sidebar'}try{localStorage.setItem('tl-side',on?'1':'0')}catch(e){}}
try{if(localStorage.getItem('tl-side')==='1'){d.style.transition='none';collapse(true);requestAnimationFrame(function(){requestAnimationFrame(function(){d.style.transition=''})})}}catch(e){}
var L=d.querySelector('[data-layout]'),LK='tl-layout2',DEFL=null,BOX={};try{DEFL=JSON.parse(L.getAttribute('data-default'))}catch(e){}
if(L)L.querySelectorAll('[data-sec]').forEach(function(b){BOX[b.getAttribute('data-sec')]=b});
function arr(x){return Array.prototype.slice.call(x)}
function boxes(){return L?arr(L.querySelectorAll('[data-sec]')):[]}
function rowsEl(){return L?arr(L.children).filter(function(n){return n.classList.contains('lrow')}):[]}
function colsOf(r){return arr(r.children).filter(function(n){return n.classList.contains('lcol')})}
function cardsOf(c){return arr(c.children).filter(function(n){return n.hasAttribute&&n.hasAttribute('data-sec')})}
function wOf(c){return +(c.style.getPropertyValue('--w'))||4}
function mk(cls){var e=document.createElement('div');e.className=cls;return e}
function markFill(){var rs=rowsEl();rs.forEach(function(r,i){r.classList.toggle('lrow-last',i===rs.length-1)});rs.forEach(function(r){colsOf(r).forEach(function(c){var vis=cardsOf(c).filter(function(b){return !b.classList.contains('is-hidden')&&!b.classList.contains('lifted')});cardsOf(c).forEach(function(b){b.classList.toggle('fill',b===vis[vis.length-1])})})})}
/** Narrow screens (one card under the other): move a card one step up or down in that order, in the same layout. */
function moveCard(b,dir){if(!b)return;var vis=boxes().filter(function(x){return x.offsetParent!==null&&!x.classList.contains('is-hidden')}),i=vis.indexOf(b),t=vis[i+dir];if(i<0||!t)return;flip(function(){if(dir<0)t.parentNode.insertBefore(b,t);else t.parentNode.insertBefore(b,t.nextSibling);decorate()});saveL();var btn=b.querySelector('[data-move="'+dir+'"]');if(btn)btn.focus();b.scrollIntoView({block:'nearest',behavior:'smooth'})}
function decorate(){rowsEl().forEach(function(r){colsOf(r).forEach(function(c){var live=arr(c.children).some(function(x){return (x.hasAttribute('data-sec')&&!x.classList.contains('lifted'))||x.classList.contains('box-ph')});if(!live&&!c.querySelector('.lifted'))c.remove();else c.classList.toggle('lcol-empty',!live)});if(!colsOf(r).length)r.remove()});L.querySelectorAll('[data-col-resize]').forEach(function(h){h.remove()});rowsEl().forEach(function(r){var cs=colsOf(r).filter(function(c){return !c.classList.contains('lcol-empty')});cs.forEach(function(c,i){if(i<cs.length-1){var h=document.createElement('span');h.className='lcol-rs';h.setAttribute('data-col-resize','');h.title='Drag to change the column widths, double-click to even them out';c.appendChild(h)}})});markFill()}
function snap(){var h={},hid=[];boxes().forEach(function(b){var k=b.getAttribute('data-sec');if(b.style.height)h[k]=parseInt(b.style.height,10);if(b.classList.contains('is-hidden'))hid.push(k)});return {rows:rowsEl().map(function(r){return {cols:colsOf(r).map(function(c){return {w:wOf(c),cards:cardsOf(c).map(function(b){return b.getAttribute('data-sec')})}}).filter(function(c){return c.cards.length})}}).filter(function(r){return r.cols.length}),height:h,hidden:hid}}
var hseen=null;
function hbar(){var bar=d.querySelector('[data-hidden-bar]');if(!bar)return;var hs=boxes().filter(function(b){return b.classList.contains('is-hidden')}),before=hseen;hseen={};hs.forEach(function(b){hseen[b.getAttribute('data-sec')]=1});bar.textContent='';if(!hs.length){bar.hidden=true;return}bar.hidden=false;var lab=document.createElement('span');lab.textContent='Hidden:';bar.appendChild(lab);hs.forEach(function(b){var t=document.createElement('button');t.type='button';t.setAttribute('data-unhide',b.getAttribute('data-sec'));t.title='Show this card again';var h=b.querySelector('h2');t.textContent=h?h.textContent:b.getAttribute('data-sec');if(before&&!before[b.getAttribute('data-sec')])t.classList.add('wiggle');bar.appendChild(t)})}
function lk(v){v=v||d.getAttribute('data-view')||'overview';return v==='overview'?LK:LK+':'+v}
function saveL(){markFill();var l=snap(),custom=JSON.stringify(l.rows)!==JSON.stringify(DEFL&&DEFL.rows)||Object.keys(l.height).length||l.hidden.length;try{if(custom)localStorage.setItem(lk(),JSON.stringify(l));else localStorage.removeItem(lk())}catch(e){}hbar();var r=document.querySelector('[data-layout-reset]');if(r)r.disabled=!custom}
function readOwn(v){try{var l=JSON.parse(localStorage.getItem(lk(v))||'null');return l&&Array.isArray(l.rows)?l:null}catch(e){return null}}
function readL(v){v=v||d.getAttribute('data-view')||'overview';var own=readOwn(v);if(own||v==='overview')return own;var base=readOwn('overview');return base?{rows:base.rows,height:{},hidden:base.hidden||[],inherited:true}:null}
function build(rows){var used={},out=[];(rows||[]).forEach(function(r){var re=mk('lrow');(r.cols||[]).forEach(function(c){var ce=mk('lcol'),w=+c.w;ce.style.setProperty('--w',String(w>0&&w<=24?w:4));(c.cards||[]).forEach(function(k){if(BOX[k]&&!used[k]){used[k]=1;ce.appendChild(BOX[k])}});if(ce.children.length)re.appendChild(ce)});if(re.children.length)out.push(re)});if(BOX.daily&&!used.daily)out.some(function(r){var s=r.querySelector('[data-sec=sprint]');if(!s)return false;s.parentNode.insertBefore(BOX.daily,s);used.daily=1;return true});var st=mk('lrow');Object.keys(BOX).forEach(function(k){if(used[k])return;if(k.indexOf('st-')===0){var sc=mk('lcol');sc.style.setProperty('--w','3');sc.appendChild(BOX[k]);st.appendChild(sc);return}var re=mk('lrow'),ce=mk('lcol');ce.style.setProperty('--w','12');ce.appendChild(BOX[k]);re.appendChild(ce);out.push(re)});if(st.children.length)out.unshift(st);L.textContent='';out.forEach(function(r){L.appendChild(r)});decorate()}
function applyL(l){if(!L)return;L.setAttribute('data-layout-of',d.getAttribute('data-view')||'overview');build(l?l.rows:(DEFL&&DEFL.rows));boxes().forEach(function(b){var k=b.getAttribute('data-sec'),h=l&&l.height&&+l.height[k];b.style.height=h>=120&&h<=4000?h+'px':'';b.classList.toggle('is-hidden',!!(l&&Array.isArray(l.hidden)&&l.hidden.indexOf(k)>=0))});hbar();var r=document.querySelector('[data-layout-reset]');if(r)r.disabled=!l||!!l.inherited}
applyL(readL());
function wide(){return window.matchMedia('(min-width:68.01rem)').matches&&d.getAttribute('data-view')!=='settings'}
function editing(){return d.classList.contains('editing')}
function setEdit(on){d.classList.toggle('editing',on);document.querySelectorAll('[data-edit-toggle]').forEach(function(t){t.setAttribute('aria-pressed',String(on))});if(on&&d.getAttribute('data-view')==='settings')view('overview')}
function flip(fn){var bs=boxes().filter(function(b){return !b.classList.contains('lifted')}),r={};bs.forEach(function(b){r[b.getAttribute('data-sec')]=b.getBoundingClientRect()});fn();bs.forEach(function(b){var o=r[b.getAttribute('data-sec')],n=b.getBoundingClientRect();if(!o||!n.width)return;var dx=o.left-n.left,dy=o.top-n.top;if(!dx&&!dy)return;b.style.transition='none';b.style.transform='translate('+dx+'px,'+dy+'px)';requestAnimationFrame(function(){requestAnimationFrame(function(){b.style.transition='transform .25s var(--ease)';b.style.transform='';setTimeout(function(){b.style.transition=''},270)})})})}
function nextCard(n){n=n.nextSibling;while(n&&!(n.hasAttribute&&n.hasAttribute('data-sec')&&!n.classList.contains('lifted')))n=n.nextSibling;return n}
var mv=null;
function unsplit(){if(mv&&mv.split){mv.split.col.style.setProperty('--w',String(mv.split.w0));mv.split=null}}
function placeIn(col,ref){if(mv.ph.parentNode===col&&nextCard(mv.ph)===ref)return;flip(function(){unsplit();col.insertBefore(mv.ph,ref||null);decorate()})}
function placeCol(row,col,side){var cs=colsOf(row),i=cs.indexOf(col),nb=side==='before'?cs[i-1]:cs[i+1],pc=mv.ph.parentNode;if(nb&&nb===pc&&pc.classList.contains('lcol-new'))return;flip(function(){unsplit();var nc=mk('lcol lcol-new'),alone=mv.src!==col&&!cardsOf(mv.src).some(function(x){return x!==mv.b});if(alone){nc.style.setProperty('--w',String(wOf(mv.src)))}else{var w0=wOf(col),nw=Math.max(2,Math.round(w0/2*2)/2);nc.style.setProperty('--w',String(nw));col.style.setProperty('--w',String(Math.max(2,w0-nw)));mv.split={col:col,w0:w0}}nc.appendChild(mv.ph);row.insertBefore(nc,side==='before'?col:col.nextSibling);decorate()})}
function placeRow(before){var pr=mv.ph.parentNode&&mv.ph.parentNode.parentNode;if(pr&&pr.classList.contains('lrow-new')&&pr.nextSibling===before)return;flip(function(){unsplit();var nr=mk('lrow lrow-new'),nc=mk('lcol lcol-new');nc.style.setProperty('--w','12');nc.appendChild(mv.ph);nr.appendChild(nc);L.insertBefore(nr,before||null);decorate()})}
function inRect(r,x,y){return x>=r.left&&x<=r.right&&y>=r.top&&y<=r.bottom}
d.addEventListener('pointerdown',function(e){if(!editing()||!wide()||e.button>0||mv)return;var hd=e.target.closest&&e.target.closest('.box>header');if(!hd||e.target.closest('[data-hide]'))return;var b=hd.closest('[data-sec]');e.preventDefault();var r=b.getBoundingClientRect(),ph=mk('box-ph');ph.style.height=r.height+'px';b.parentNode.insertBefore(ph,b);mv={b:b,ph:ph,src:b.parentNode,dx:e.clientX-r.left,dy:e.clientY-r.top,h0:b.style.height,split:null};b.style.width=r.width+'px';b.style.height=r.height+'px';b.style.left=r.left+'px';b.style.top=r.top+'px';b.classList.add('lifted');d.classList.add('layouting');decorate();strips(true);try{hd.setPointerCapture(e.pointerId)}catch(x){}});
d.addEventListener('pointermove',function(e){if(!mv)return;autoAt(e.clientY);cardMove(e.clientX,e.clientY)});
function strips(on){L.querySelectorAll('.lstrip').forEach(function(x){x.remove()});if(!on)return;var rs=rowsEl();rs.concat([null]).forEach(function(r){var st=mk('lstrip');st.textContent='New row';L.insertBefore(st,r)})}
function nextRow(n){n=n.nextSibling;while(n&&!(n.classList&&n.classList.contains('lrow')))n=n.nextSibling;return n}
function cardMove(x,y){if(!mv)return;mv.x=x;mv.y=y;mv.b.style.left=(x-mv.dx)+'px';mv.b.style.top=(y-mv.dy)+'px';var st=null;L.querySelectorAll('.lstrip').forEach(function(s2){var on=inRect(s2.getBoundingClientRect(),x,y);s2.classList.toggle('hot',on);if(on)st=s2});if(st)return placeRow(nextRow(st));var t=null;boxes().forEach(function(b){if(b===mv.b||b.classList.contains('is-hidden'))return;if(inRect(b.getBoundingClientRect(),x,y))t=b});if(t){var r=t.getBoundingClientRect(),fx=(x-r.left)/r.width,col=t.parentNode,row=col.parentNode;if(fx<0.18)return placeCol(row,col,'before');if(fx>0.82)return placeCol(row,col,'after');return placeIn(col,(y-r.top)/r.height<0.5?t:nextCard(t))}if(inRect(mv.ph.getBoundingClientRect(),x,y))return;var rows=rowsEl(),c=null;rows.forEach(function(rw){colsOf(rw).forEach(function(cl){if(!cl.classList.contains('lcol-empty')&&inRect(cl.getBoundingClientRect(),x,y))c=cl})});if(c)return placeIn(c,null);if(!rows.length)return placeRow(null);if(y<rows[0].getBoundingClientRect().top)return placeRow(rows[0]);var last=rows[rows.length-1].getBoundingClientRect();if(y>last.bottom)return placeRow(null);for(var i=1;i<rows.length;i++){var a=rows[i-1].getBoundingClientRect(),bb=rows[i].getBoundingClientRect();if(y>a.bottom&&y<bb.top)return placeRow(rows[i])}}
var asp=0,aloop=false;
function autoAt(y){var edge=72,h=window.innerHeight;asp=y<edge?-Math.ceil((edge-y)/3):y>h-edge?Math.ceil((y-(h-edge))/3):0;if(asp&&!aloop){aloop=true;requestAnimationFrame(autoStep)}}
function autoStep(){if(!asp||(!mv&&!(tk&&tk.on))){aloop=false;return}window.scrollBy(0,asp);if(mv)cardMove(mv.x,mv.y);requestAnimationFrame(autoStep)}
function drop(){if(!mv)return;var m=mv;mv=null;asp=0;var pr=m.ph.getBoundingClientRect();m.b.style.transition='left .18s var(--ease),top .18s var(--ease),width .18s var(--ease)';m.b.style.left=pr.left+'px';m.b.style.top=pr.top+'px';m.b.style.width=pr.width+'px';setTimeout(function(){m.ph.parentNode.insertBefore(m.b,m.ph);m.ph.remove();m.b.classList.remove('lifted');['transition','left','top','width'].forEach(function(p){m.b.style[p]=''});m.b.style.height=m.h0;L.querySelectorAll('.lcol-new,.lrow-new').forEach(function(n){n.classList.remove('lcol-new','lrow-new')});strips(false);d.classList.remove('layouting');decorate();saveL()},190)}
d.addEventListener('pointerup',drop);d.addEventListener('pointercancel',drop);
d.addEventListener('keydown',function(e){var g=e.target.closest&&e.target.closest('[data-grip]');if(!g||!wide()||!editing())return;var b=g.closest('[data-sec]'),col=b.parentNode,row=col.parentNode,cards=cardsOf(col),i=cards.indexOf(b),cs=colsOf(row),ci=cs.indexOf(col);if(e.key==='ArrowUp'){if(i>0)flip(function(){col.insertBefore(b,cards[i-1])})}else if(e.key==='ArrowDown'){if(i<cards.length-1)flip(function(){col.insertBefore(b,cards[i+1].nextSibling)})}else if(e.key==='ArrowLeft'){if(ci>0)flip(function(){cs[ci-1].appendChild(b)})}else if(e.key==='ArrowRight'){if(ci<cs.length-1)flip(function(){cs[ci+1].appendChild(b)})}else return;e.preventDefault();decorate();g.focus();saveL()});
var rz=null,cz=null;
d.addEventListener('pointerdown',function(e){if(!wide()||!editing()||e.button>0)return;var h=e.target.closest&&e.target.closest('[data-resize]');var ch=e.target.closest&&e.target.closest('[data-col-resize]');if(!h&&!ch)return;e.preventDefault();e.stopPropagation();if(h){var b=h.closest('[data-sec]'),c=b.parentNode,vis=colsOf(c.parentNode).filter(function(x){return !x.classList.contains('lcol-empty')}),i=vis.indexOf(c),rc=c.getBoundingClientRect();rz={b:b,top:b.getBoundingClientRect().top,cz:null};if(vis[i+1]){var rn=vis[i+1].getBoundingClientRect();rz.cz={c:c,n:vis[i+1],left:rc.left,span:rn.right-rc.left,total:wOf(c)+wOf(vis[i+1]),x0:null}}else if(vis[i-1]){var rp=vis[i-1].getBoundingClientRect();rz.cz={c:vis[i-1],n:c,left:rp.left,span:rc.right-rp.left,total:wOf(vis[i-1])+wOf(c),x0:e.clientX,b0:rc.left}}b.classList.add('resizing')}else{var c=ch.parentNode,cs=colsOf(c.parentNode).filter(function(x){return !x.classList.contains('lcol-empty')}),n=cs[cs.indexOf(c)+1];if(!n)return;var rc=c.getBoundingClientRect(),rn=n.getBoundingClientRect();cz={c:c,n:n,left:rc.left,span:rn.right-rc.left,total:wOf(c)+wOf(n)};c.classList.add('resizing-col')}d.classList.add('layouting');try{(h||ch).setPointerCapture(e.pointerId)}catch(x){}},true);
d.addEventListener('pointermove',function(e){if(rz){rz.b.style.height=Math.max(120,Math.round(e.clientY-rz.top))+'px';var z=rz.cz;if(z){var edge=z.x0===null?e.clientX:z.b0-(e.clientX-z.x0),f=Math.max(0.15,Math.min(0.85,(edge-z.left)/z.span)),wc=Math.round(z.total*f*2)/2;z.c.style.setProperty('--w',String(wc));z.n.style.setProperty('--w',String(Math.round((z.total-wc)*2)/2))}}if(cz){var f=Math.max(0.15,Math.min(0.85,(e.clientX-cz.left)/cz.span)),wc=Math.round(cz.total*f*2)/2;cz.c.style.setProperty('--w',String(wc));cz.n.style.setProperty('--w',String(Math.round((cz.total-wc)*2)/2))}});
function endRz(){if(!rz&&!cz)return;if(rz)rz.b.classList.remove('resizing');if(cz)cz.c.classList.remove('resizing-col');rz=null;cz=null;d.classList.remove('layouting');saveL()}
d.addEventListener('pointerup',endRz);d.addEventListener('pointercancel',endRz);
d.addEventListener('dblclick',function(e){if(!editing())return;var h=e.target.closest&&e.target.closest('[data-resize]');if(h){h.closest('[data-sec]').style.height='';saveL();return}var ch=e.target.closest&&e.target.closest('[data-col-resize]');if(ch){var c=ch.parentNode,cs=colsOf(c.parentNode),n=cs[cs.indexOf(c)+1];if(n){var t=wOf(c)+wOf(n);c.style.setProperty('--w',String(t/2));n.style.setProperty('--w',String(t/2));saveL()}}});
try{d.setAttribute('data-nodraft',localStorage.getItem('tl-drafts')==='1'?'0':'1')}catch(e){}try{if(localStorage.getItem('tl-sprintmine')==='1')d.setAttribute('data-sprintmine','1')}catch(e){}dailyApply();try{if(localStorage.getItem('tl-mprev')==='1')d.setAttribute('data-mprev','1');var mf0=localStorage.getItem('tl-mtf');if(mf0==='today'||mf0==='tomorrow')d.setAttribute('data-mtf',mf0)}catch(e){}
try{var sv=sessionStorage.getItem('tl-view'),sf=sessionStorage.getItem('tl-mrf');if(sv&&sv!=='settings')d.setAttribute('data-view',sv);if(sf)d.setAttribute('data-mrf',sf)}catch(e){}if(L&&d.getAttribute('data-view')!=='overview'&&d.getAttribute('data-view')!=='settings')applyL(readL());var ROUTE=/^#(overview|mrs|sprint|alerts|meetings|settings)(?:\\?(.*))?$/;
function here(){var v=d.getAttribute('data-view'),q=new URLSearchParams();if(v==='overview'||v==='mrs')q.set('f',d.getAttribute('data-mrf')||'');if(dkey&&dr&&!dr.hidden)q.set(dkey[0],dkey[1]);var s=q.toString();return '#'+v+(s?'?'+s:'')}
function route(){if(rbusy)return;var h=here();if(h===location.hash)return;try{history.pushState(null,'',location.pathname+location.search+h)}catch(e){}}
function unroute(){if(rbusy)return;try{history.replaceState(null,'',location.pathname+location.search+here())}catch(e){}}
function apply(){var m=ROUTE.exec(location.hash);if(!m)return false;rbusy=true;try{var q=new URLSearchParams(m[2]||''),f=q.get('f');var qa=q.get('act'),qi=q.get('alert');if(qa&&qi&&/^(acknowledge|unacknowledge|close)$/.test(qa)&&/^[A-Za-z0-9-]{1,80}$/.test(qi)){q.delete('act');var qs=q.toString();try{history.replaceState(null,'',location.pathname+location.search+'#'+m[1]+(qs?'?'+qs:''))}catch(e){}setTimeout(function(){if(qa==='close'||qa==='unacknowledge')abulk(qa,[qi]);else ask({title:'Acknowledge this alert?',text:'You are marked as the one who is looking into it.',ok:'Acknowledge'}).then(function(y){if(y)abulk(qa,[qi])})},300)}if(f&&/^[a-z]+$/.test(f)&&d.querySelector('[data-mrf-to="'+f+'"]')){d.setAttribute('data-mrf',f);try{sessionStorage.setItem('tl-mrf',f)}catch(e){}}if(d.getAttribute('data-view')!==m[1])view(m[1]);else mark();var o=null;['person','mr','issue','alert'].forEach(function(k){var x=q.get(k);if(x&&!o)o=[k,x]});if(!o)closeDetail();else if(!dkey||dr.hidden||dkey[0]!==o[0]||dkey[1]!==o[1]){var el=d.querySelector('[data-'+o[0]+'="'+(window.CSS&&CSS.escape?CSS.escape(o[1]):o[1].replace(/["\\\\]/g,''))+'"]');if(el)openDetail(el);else closeDetail()}dpush=false}finally{rbusy=false}unroute();return true}
if(!apply())unroute();window.addEventListener('popstate',apply);window.addEventListener('hashchange',apply);mark();
document.addEventListener('click',function(e){document.querySelectorAll('[data-account-menu][open]').forEach(function(m){if(!m.contains(e.target))m.removeAttribute('open')})});document.addEventListener('keydown',function(e){if(e.key==='Escape')document.querySelectorAll('[data-account-menu][open]').forEach(function(m){m.removeAttribute('open')})});
document.addEventListener('click',function(e){var h=e.target.closest('[data-home]');if(h){e.preventDefault();view('overview');return}var rf=e.target.closest('[data-refresh]');if(rf){refresh();return}var pr=e.target.closest('[data-person]');if(pr){e.preventDefault();openDetail(pr);return}var mb=e.target.closest('button[data-mr]');if(mb){openDetail(mb);return}if(e.target.closest('[data-settings-close]')){var sd=e.target.closest('dialog');if(sd)sd.close();return}if(e.target.matches&&e.target.matches('[data-settings-dlg]')){e.target.close();return}var aact=e.target.closest('[data-aact]');if(aact){abulk(aact.getAttribute('data-aact'),[aact.getAttribute('data-aid')]);return}var abt=e.target.closest('button[data-abulk]');if(abt){abulk(abt.getAttribute('data-abulk'));return}if(e.target.closest('[data-abulk-clear]')){ASEL={};aselUpdate();return}if(e.target.closest('[data-asel]')||e.target.closest('label.mrsel'))return;var tbt=e.target.closest('[data-tbulk-to]');if(tbt){tbulk(tbt.getAttribute('data-tbulk-to'));return}if(e.target.closest('[data-tbulk-clear]')){TSEL={};tselUpdate();return}var tsk=e.target.closest('.tk[data-issue]');if(tsk&&(e.shiftKey||e.ctrlKey||e.metaKey)){e.preventDefault();tselClick(tsk,e.shiftKey);return}if(e.target.closest('[data-bulk-approve]')){bulk('approve');return}if(e.target.closest('[data-bulk-merge]')){bulk('merge');return}if(e.target.closest('[data-bulk-clear]')){SEL={};selUpdate();return}var mrr=e.target.closest('.mrrow[data-mr]');if(mrr&&!e.target.closest('a,button,input,label')){openDetail(mrr);return}var di=e.target.closest('[data-issue],[data-alert]');if(di&&di.dataset.dragged)return;if(di&&!e.target.closest('a')){e.preventDefault();openDetail(di);return}if(e.target.closest('[data-drawer-close]')){closeDetail();return}var ds=e.target.closest('[data-diff-step]');if(ds){var bx=ds.closest('[data-diffs]'),sl=bx.querySelector('[data-diff-sel]');diffShow(bx,Number(sl.value)+Number(ds.getAttribute('data-diff-step')));return}var th=e.target.closest('[data-theme-set]');if(th){theme(th.getAttribute('data-theme-set'));return}if(e.target.closest('[data-nodraft-toggle]')){nodraft(d.getAttribute('data-nodraft')!=='1');return}if(e.target.closest('[data-mprev-toggle]')){mprev(d.getAttribute('data-mprev')!=='1');return}var mf=e.target.closest('[data-mtf-to]');if(mf){mtf(mf.getAttribute('data-mtf-to'));return}if(e.target.closest('[data-sprintmine-toggle]')){sprintmine(d.getAttribute('data-sprintmine')!=='1');dailyApply();tselUpdate();return}if(e.target.closest('[data-edit-toggle]')){setEdit(!editing());return}if(e.target.closest('[data-edit-done]')){setEdit(false);return}var mvb=e.target.closest('[data-move]');if(mvb){moveCard(mvb.closest('[data-sec]'),+mvb.getAttribute('data-move'));return}var hd=e.target.closest('[data-hide]');if(hd){var hb=hd.closest('[data-sec]');hb.classList.add('is-hidden');saveL();toast('Card hidden. Show it again from the toolbar above the cards.');return}var uh=e.target.closest('[data-unhide]');if(uh){var ub=d.querySelector('[data-sec="'+uh.getAttribute('data-unhide')+'"]');if(ub)ub.classList.remove('is-hidden');saveL();return}var lr=e.target.closest('[data-layout-reset]');if(lr){try{localStorage.removeItem(lk())}catch(x){}applyL(readL());toast('Layout reset');return}var t=e.target.closest('[data-collapse]');if(t){collapse(!d.classList.contains('collapsed'));return}var v=e.target.closest('[data-view-to]');if(v){var vf=v.getAttribute('data-mrf-set');if(vf){d.setAttribute('data-mrf',vf);try{sessionStorage.setItem('tl-mrf',vf)}catch(e){}}view(v.getAttribute('data-view-to'));return}var tb=e.target.closest('[data-tlp-step]');if(tb){tlp(+tb.getAttribute('data-tlp-step'),tb.closest('[data-tlp-box]'));return}var f=e.target.closest('[data-mrf-to]');if(f){d.setAttribute('data-mrf',f.getAttribute('data-mrf-to'));mark();try{sessionStorage.setItem('tl-mrf',f.getAttribute('data-mrf-to'))}catch(e){}route();return}var a=e.target.closest('[data-approve]');if(a){approve(a);return}var mg=e.target.closest('[data-merge]');if(mg)merge(mg)});
function pill(cls,text,title){var s=document.createElement('span');s.className='pill '+cls;s.textContent=text;if(title)s.title=title;return s}
function approve(b,q){q=q||{};if(b.disabled)return Promise.resolve(false);var ref=b.getAttribute('data-project')+'!'+b.getAttribute('data-iid'),done=false;if(!online()){toast('You are offline. Approve again once you are back online.');return Promise.resolve(false)}b.disabled=true;b.setAttribute('data-busy','');busy++;var body=new URLSearchParams();body.set('csrf',csrf.value);body.set('project',b.getAttribute('data-project'));body.set('iid',b.getAttribute('data-iid'));body.set('sha',b.getAttribute('data-sha'));
return fetch(B+'/approve',{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'},body:body.toString()}).then(function(r){return r.json().catch(function(){return {status:'unknown',text:'The answer could not be read. Check the merge request in GitLab.'}})}).then(function(r){var ok=r.status==='approved'||r.status==='already';if(ok){done=true;var ln=b.closest('.appr-line'),ob=ln&&ln.querySelector('.appr-badge');if(ob)ob.remove()}b.replaceWith(ok?pill('pill-ok','Approved',r.text):r.status==='unknown'?pill('pill-idle','Check GitLab',r.text):pill('pill-bad','Not approved',r.text));if(!q.quiet)toast(r.text,ok?'ok':r.status==='unknown'?'warn':'bad')}).catch(function(){b.replaceWith(pill('pill-idle','Check GitLab'));if(!q.quiet)toast('The connection was lost. Nothing is repeated automatically: check the merge request in GitLab.')}).then(function(){busy--;dinv('/mr?ref='+encodeURIComponent(ref));if(!q.quiet)setTimeout(function(){refresh();if(done)redetail(ref)},1500);return done})}
function merge(b,q){q=q||{};if(b.disabled)return Promise.resolve(false);if(!online()){toast('You are offline. Merge again once you are back online.');return Promise.resolve(false)}var ref=b.getAttribute('data-project')+'!'+b.getAttribute('data-iid'),done=false;if(!q.quiet&&!q.ok)return ask({title:'Merge '+ref+'?',text:'It is merged now, as your GitLab account.',ok:'Merge'}).then(function(y){return y?merge(b,Object.assign({},q,{ok:1})):false});b.disabled=true;b.setAttribute('data-busy','');busy++;var body=new URLSearchParams();body.set('csrf',csrf.value);body.set('project',b.getAttribute('data-project'));body.set('iid',b.getAttribute('data-iid'));body.set('sha',b.getAttribute('data-sha'));
return fetch(B+'/merge',{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'},body:body.toString()}).then(function(r){return r.json().catch(function(){return {status:'unknown',text:'The answer could not be read. Check the merge request in GitLab.'}})}).then(function(r){var ok=r.status==='merged'||r.status==='already';done=ok;b.replaceWith(ok?pill('pill-merged','Merged',r.text):r.status==='unknown'?pill('pill-idle','Check GitLab',r.text):pill('pill-bad','Not merged',r.text));if(!q.quiet)toast(r.text,ok?'ok':r.status==='unknown'?'warn':'bad')}).catch(function(){b.replaceWith(pill('pill-idle','Check GitLab'));if(!q.quiet)toast('The connection was lost. Nothing is repeated automatically: check the merge request in GitLab.')}).then(function(){busy--;dinv('/mr?ref='+encodeURIComponent(ref));if(!q.quiet)setTimeout(function(){refresh();if(done)redetail(ref)},1500);return done})}
var TSEL={},tselLast=null;
function tvis(){return arr(d.querySelectorAll('.board .tk[data-issue]')).filter(function(t){return t.offsetParent!==null})}
function tselUpdate(){var present={};d.querySelectorAll('.board .tk[data-issue]').forEach(function(t){var k=t.getAttribute('data-issue');present[k]=1;t.classList.toggle('selected',!!TSEL[k])});Object.keys(TSEL).forEach(function(k){if(!present[k])delete TSEL[k]});var n=tvis().filter(function(t){return TSEL[t.getAttribute('data-issue')]}).length;d.querySelectorAll('[data-tbulk]').forEach(function(bar){bar.hidden=!n;bar.querySelector('[data-tbulk-n]').textContent=n+' selected';bar.querySelectorAll('button').forEach(function(b){b.disabled=!!bulkBusy&&!b.hasAttribute('data-tbulk-clear')})})}
function tselClick(t,range){var k=t.getAttribute('data-issue');if(range&&tselLast&&tselLast!==k){var keys=tvis().map(function(x){return x.getAttribute('data-issue')}),a=keys.indexOf(tselLast),b=keys.indexOf(k);if(a>=0&&b>=0)keys.slice(Math.min(a,b),Math.max(a,b)+1).forEach(function(x){TSEL[x]=1})}else if(TSEL[k])delete TSEL[k];else TSEL[k]=1;tselLast=k;tselUpdate()}
function tbulk(to){if(bulkBusy)return;var ts=tvis().filter(function(t){return TSEL[t.getAttribute('data-issue')]&&t.closest('[data-col]').getAttribute('data-col')!==to});if(!ts.length){TSEL={};tselUpdate();return}if(!online()){toast('You are offline. Move the tickets once you are back online.');return}bulkBusy=1;busy++;tselUpdate();var ok=0,i=0;(function next(){if(i>=ts.length){bulkBusy=0;busy--;TSEL={};tselUpdate();toast('Moved '+ok+' of '+ts.length+' ticket'+(ts.length>1?'s':'')+'.');dinvIssues(ts);setTimeout(refresh,800);return}var t=ts[i++],body=new URLSearchParams();body.set('csrf',csrf.value);body.set('key',t.getAttribute('data-issue'));body.set('to',to);fetch(B+'/move',{method:'POST',credentials:'same-origin',cache:'no-store',headers:kh({'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'}),body:body.toString()}).then(function(r){return r.json().catch(function(){return {}})}).then(function(r){if(r.status==='moved'){ok++;t.classList.add('moved')}},function(){}).then(next)})()}
function dinvIssues(ts){ts.forEach(function(t){delete DC['/issue?key='+encodeURIComponent(t.getAttribute('data-issue'))]});dsave()}
var ASEL={},aselLast=null;
function avis(){return arr(d.querySelectorAll('.alist .al[data-alert]')).filter(function(x){return x.offsetParent!==null})}
function aselUpdate(){var present={};d.querySelectorAll('.alist .al[data-alert]').forEach(function(x){var k=x.getAttribute('data-alert'),c=x.querySelector('[data-asel]');present[k]=1;if(c)c.checked=!!ASEL[k];x.classList.toggle('selected',!!ASEL[k])});Object.keys(ASEL).forEach(function(k){if(!present[k])delete ASEL[k]});var n=avis().filter(function(x){return ASEL[x.getAttribute('data-alert')]}).length;d.querySelectorAll('[data-abulk]').forEach(function(bar){if(bar.tagName!=='DIV')return;bar.hidden=!n;bar.querySelector('[data-abulk-n]').textContent=n+' selected';bar.querySelectorAll('[data-abulk]').forEach(function(b){b.disabled=!!bulkBusy})})}
var AMORE=0;
function alk(){try{var v=JSON.parse(localStorage.getItem('tl-alf'));if(Array.isArray(v))return v.map(String)}catch(e){}return null}
var ALC=0;try{ALC=localStorage.getItem('tl-alc')==='1'?1:0}catch(e){}
function alclosed(on){ALC=on?1:0;try{localStorage.setItem('tl-alc',ALC?'1':'0')}catch(e){}var t=d.querySelector('[data-alclosed]');if(t)t.setAttribute('aria-pressed',ALC?'true':'false');var box=d.querySelector('[data-alcbox]');if(!box)return;box.hidden=!ALC;if(!ALC||box.getAttribute('data-busy'))return;box.setAttribute('data-busy','1');if(!box.innerHTML)box.innerHTML='<p class="note alc-load">Loading…</p>';fetch(B+'/alerts-closed',{credentials:'same-origin',cache:'no-store',headers:kh({'Accept':'application/json'})}).then(function(r){return r.ok?r.json():null}).catch(function(){return null}).then(function(x){box.removeAttribute('data-busy');box.innerHTML=x&&x.html?x.html:'<p class="note">Could not load them right now.</p>'})}
d.addEventListener('click',function(e){var t=e.target.closest&&e.target.closest('[data-alclosed]');if(t){e.preventDefault();e.stopPropagation();alclosed(!ALC)}});
var ALA=0;try{ALA=localStorage.getItem('tl-alack')==='1'?1:0}catch(e){}
function alack(on){ALA=on?1:0;try{localStorage.setItem('tl-alack',ALA?'1':'0')}catch(e){}alapply()}
d.addEventListener('click',function(e){var t=e.target.closest&&e.target.closest('[data-alack]');if(t){e.preventDefault();e.stopPropagation();alack(!ALA)}});
function alhead(){var hd=d.querySelector('[data-alhead]');if(!hd)return;var fb=null;d.querySelectorAll('[data-albar]').forEach(function(b){if(!hd.contains(b))fb=b});if(fb){hd.innerHTML='';hd.appendChild(fb)}var t=d.querySelector('[data-alclosed]');if(t)t.setAttribute('aria-pressed',ALC?'true':'false');var ak=d.querySelector('[data-alack]');if(ak)ak.setAttribute('aria-pressed',ALA?'true':'false');var box=d.querySelector('[data-alcbox]');if(box&&ALC&&!box.innerHTML)alclosed(1)}
function hslot(sec){var s=sec&&sec.querySelector('[data-hslot]');if(!s)return;var b=sec.querySelector('[data-sec-body] [data-tohead]');s.innerHTML='';if(b)s.appendChild(b)}
d.querySelectorAll('[data-hslot]').forEach(function(s){hslot(s.closest('[data-sec]'))});
function alapply(){alhead();var bar=d.querySelector('[data-albar]'),ul=d.querySelector('.alist');if(!ul)return;var off=alk();if(!off){try{off=JSON.parse(bar&&bar.getAttribute('data-def')||'[]')}catch(e){off=[]}}var o={};off.forEach(function(x){o[x]=1});if(bar)bar.querySelectorAll('[data-albf]').forEach(function(b){b.setAttribute('aria-pressed',o[b.getAttribute('data-albf')]?'false':'true')});var hid=0,vis=0,more=0;ul.querySelectorAll('.al').forEach(function(r){var ls=[];try{ls=JSON.parse(r.getAttribute('data-lbls')||'[]')}catch(e){}var h=(ALA&&r.classList.contains('acked'))||(ls.length?ls.some(function(l){return o[l]}):!!o['']);r.classList.toggle('lf-hide',h);if(h){hid++;r.classList.remove('al-more');var k=r.getAttribute('data-alert');if(k)delete ASEL[k]}else{vis++;var m=vis>12;r.classList.toggle('al-more',m);if(m)more++}});ul.classList.toggle('all',!!AMORE);var mb=d.querySelector('[data-amore]');if(mb){mb.hidden=!more;mb.setAttribute('aria-expanded',AMORE?'true':'false');mb.textContent=AMORE?'Show fewer':'Show '+more+' more'}var an=d.querySelector('[data-alnone]');if(an)an.hidden=!!vis;var hn=d.querySelector('[data-albh]');if(hn){hn.hidden=!hid;var n=hn.querySelector('[data-albh-n]');if(n)n.textContent=hid+' hidden'}aselUpdate()}
function alsave(off){try{localStorage.setItem('tl-alf',JSON.stringify(off))}catch(e){}alapply()}
d.addEventListener('click',function(e){var f=e.target.closest&&e.target.closest('[data-albf]');if(f){var bar=f.closest('[data-albar]'),off=[];bar.querySelectorAll('[data-albf]').forEach(function(b){var on=b.getAttribute('aria-pressed')==='true';if(b===f)on=!on;if(!on)off.push(b.getAttribute('data-albf'))});alsave(off);return}if(e.target.closest&&e.target.closest('[data-albf-all]')){ALA=0;try{localStorage.setItem('tl-alack','0')}catch(e){}alsave([]);return}if(e.target.closest&&e.target.closest('[data-amore]')){AMORE=AMORE?0:1;alapply()}});
alapply();
var ASKI=${JSON.stringify({ ok: ICONS.check, bad: ICONS.cross })};
function ask(o){return new Promise(function(res){var last=document.activeElement,ov=document.createElement('div');ov.className='ask';ov.innerHTML='<div class="ask-p" role="alertdialog" aria-modal="true" aria-labelledby="ask-t"><span class="ask-ic'+(o.danger?' bad':'')+'">'+(o.danger?ASKI.bad:ASKI.ok)+'</span><h3 id="ask-t"></h3><p></p><div class="ask-b"><button type="button" class="btn btn-secondary" data-ask="0"></button><button type="button" class="btn'+(o.danger?' ask-bad':'')+'" data-ask="1"></button></div></div>';ov.querySelector('h3').textContent=o.title;var tp=ov.querySelector('p');if(o.text)tp.textContent=o.text;else tp.remove();var bs=ov.querySelectorAll('[data-ask]');bs[0].textContent=o.cancel||'Cancel';bs[1].textContent=o.ok||'OK';var kd=function(e){if(e.key==='Escape'){e.preventDefault();e.stopPropagation();done(false)}else if(e.key==='Tab'){e.preventDefault();(document.activeElement===bs[1]?bs[0]:bs[1]).focus()}};function done(v){document.removeEventListener('keydown',kd,true);ov.classList.add('out');setTimeout(function(){ov.remove();if(last&&last.focus){try{last.focus()}catch(e){}}},160);res(v)}ov.addEventListener('click',function(e){if(e.target===ov){done(false);return}var b=e.target.closest&&e.target.closest('[data-ask]');if(b)done(b.getAttribute('data-ask')==='1')});document.addEventListener('keydown',kd,true);document.body.appendChild(ov);bs[1].focus()})}
function aterm(id){var r=d.querySelector('.al[data-alert="'+id+'"]');return r&&r.getAttribute('data-prov')==='allquiet'?'Resolve':'Close'}
function alertAct(id,action){var body=new URLSearchParams();body.set('csrf',csrf.value);body.set('id',id);body.set('action',action);return fetch(B+'/alert-action',{method:'POST',credentials:'same-origin',cache:'no-store',headers:kh({'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'}),body:body.toString()}).then(function(r){return r.json().catch(function(){return {status:'failed',text:'The answer could not be read. Check the alert in the alerting tool.'}})},function(){return {status:'failed',text:'The connection was lost. Check the alert in the alerting tool.'}})}
function abulk(action,ids,conf){if(bulkBusy)return;ids=ids||avis().filter(function(x){return ASEL[x.getAttribute('data-alert')]}).map(function(x){return x.getAttribute('data-alert')});if(!ids.length)return;if(!online()){toast('You are offline. Try again once you are back online.');return}if(action==='unacknowledge'&&!conf){ask({title:'Unacknowledge '+(ids.length>1?ids.length+' alerts':'this alert')+'?',text:'It is unattended again, and the others may be notified.',ok:'Unacknowledge'}).then(function(y){if(y)abulk(action,ids,true)});return}if(action==='close'&&!conf){var tm=aterm(ids[0]);ask({title:tm+' '+(ids.length>1?ids.length+' alerts':'this alert')+'?',text:tm==='Resolve'?'It is marked as resolved in All Quiet, for everyone.':'It is closed in the alerting tool, for everyone.',ok:tm,danger:true}).then(function(y){if(y)abulk(action,ids,true)});return}bulkBusy=1;busy++;aselUpdate();var ok=0,i=0,last='';var mk=function(id,fn){d.querySelectorAll('[data-aact="'+action+'"][data-aid="'+id+'"]').forEach(fn)};ids.forEach(function(x){mk(x,function(b){b.classList.add('is-busy')})});(function next(){if(i>=ids.length){bulkBusy=0;busy--;ASEL={};aselUpdate();toast(ids.length===1?last:(action==='close'?aterm(ids[0])+'d ':action==='unacknowledge'?'Unacknowledged ':'Acknowledged ')+ok+' of '+ids.length+' alerts.');ids.forEach(function(x){delete DC['/alert?id='+encodeURIComponent(x)]});dsave();setTimeout(refresh,1200);return}alertAct(ids[i++],action).then(function(r){last=r.text||'';var okr=r.status==='done'||r.status==='pending';mk(ids[i-1],function(b){b.classList.remove('is-busy');if(okr)b.classList.add('is-done')});if(r.status==='done'||r.status==='pending')ok++;next()})})()}
d.addEventListener('click',function(e){var c=e.target.closest&&e.target.closest('[data-asel]');if(!c)return;var k=c.getAttribute('data-asel');if(e.shiftKey&&aselLast&&aselLast!==k){var keys=avis().map(function(x){return x.getAttribute('data-alert')}),a=keys.indexOf(aselLast),b=keys.indexOf(k);if(a>=0&&b>=0){var on=c.checked;keys.slice(Math.min(a,b),Math.max(a,b)+1).forEach(function(x){if(on)ASEL[x]=1;else delete ASEL[x]})}}aselLast=k},true);
d.addEventListener('change',function(e){var c=e.target.closest&&e.target.closest('[data-asel]');if(!c)return;var k=c.getAttribute('data-asel');if(c.checked)ASEL[k]=1;else delete ASEL[k];aselUpdate()});
var SEL={},bulkBusy=0;
function selRows(){return arr(d.querySelectorAll('.mrlist .mrrow[data-mr]:not(.mrrow-github)')).filter(function(r){return SEL[r.getAttribute('data-mr')]&&r.offsetParent!==null})}
function selUpdate(){var present={};d.querySelectorAll('.mrrow[data-mr]:not(.mrrow-github)').forEach(function(r){var k=r.getAttribute('data-mr'),c=r.querySelector('[data-sel]');present[k]=1;if(c)c.checked=!!SEL[k];r.classList.toggle('selected',!!SEL[k])});Object.keys(SEL).forEach(function(k){if(!present[k])delete SEL[k]});var rows=selRows(),ap=rows.filter(function(r){return r.querySelector('[data-approve]')}).length,mg=rows.filter(function(r){return r.querySelector('[data-merge]')}).length;d.querySelectorAll('[data-bulk]').forEach(function(bar){bar.hidden=!rows.length;bar.querySelector('[data-bulk-n]').textContent=rows.length+' selected';var a=bar.querySelector('[data-bulk-approve]'),m=bar.querySelector('[data-bulk-merge]');a.disabled=!ap||!!bulkBusy;a.querySelector('[data-bulk-c]').textContent=ap;m.disabled=!mg||!!bulkBusy;m.querySelector('[data-bulk-c]').textContent=mg})}
function bulk(kind,conf){if(bulkBusy)return;var btns=selRows().map(function(r){return r.querySelector(kind==='merge'?'[data-merge]':'[data-approve]')}).filter(Boolean);if(!btns.length)return;if(kind==='merge'&&!conf){ask({title:'Merge '+btns.length+' merge request'+(btns.length>1?'s':'')+'?',text:'They are merged one after the other, as your GitLab account.',ok:'Merge'}).then(function(y){if(y)bulk(kind,1)});return}bulkBusy=1;selUpdate();var ok=0,i=0;(function next(){if(i>=btns.length){bulkBusy=0;toast((kind==='merge'?'Merged ':'Approved ')+ok+' of '+btns.length+(ok<btns.length?': the rows say why not':'')+'.');SEL={};selUpdate();setTimeout(refresh,1500);return}var b=btns[i++];(kind==='merge'?merge:approve)(b,{quiet:true}).then(function(r){if(r)ok++;next()},function(){next()})})()}
var selLast=null;
d.addEventListener('click',function(e){var c=e.target.closest&&e.target.closest('[data-sel]');if(!c)return;var k=c.getAttribute('data-sel');if(e.shiftKey&&selLast&&selLast!==k){var keys=arr(d.querySelectorAll('.mrlist .mrrow[data-mr]:not(.mrrow-github)')).filter(function(r){return r.offsetParent!==null}).map(function(r){return r.getAttribute('data-mr')}),a=keys.indexOf(selLast),b=keys.indexOf(k);if(a>=0&&b>=0){var on=c.checked;keys.slice(Math.min(a,b),Math.max(a,b)+1).forEach(function(x){if(on)SEL[x]=1;else delete SEL[x]})}}selLast=k},true);
d.addEventListener('change',function(e){var c=e.target.closest&&e.target.closest('[data-sel]');if(!c)return;var k=c.getAttribute('data-sel');if(c.checked)SEL[k]=1;else delete SEL[k];selUpdate()});
function redetail(ref){if(!dr||dr.hidden||!dkey||dkey[0]!=='mr'||dkey[1]!==ref)return;var n=dreq,body=dr.querySelector('[data-drawer-body]');dget('/mr?ref='+encodeURIComponent(ref),true).then(function(x){if(!x||n!==dreq||dr.hidden)return;var st=body.scrollTop;body.innerHTML=x.html||'';body.scrollTop=st}).catch(function(){})}
function refresh(){if((document.hidden&&!(non()&&!npush))||busy)return;var rb=document.querySelector('[data-refresh]');if(rb)rb.classList.add('busy');fetch(B+'/data',{credentials:'same-origin',cache:'no-store',headers:kh()}).then(function(r){if(leaving)return null;nc=!!r.headers.get('X-TL-From-Cache');net(!nc&&r.status<500,nc?'the saved copy (the server did not answer)':'HTTP '+r.status);if(r.status===401){forget();var u=document.getElementById('dash-updated');if(u)u.textContent='Signed out';if(rb)rb.title='Signed out. Reload the page to sign in again.';return null}return r.ok?r.json().catch(function(e){if(!leaving)net(false,'reading the answer failed: '+(e&&e.message));return null}):null},function(e){if(!leaving)net(false,'no answer: '+(e&&e.message));return null}).then(function(x){if(!x||busy||leaving)return;if(x.events&&!nc)nupdate(x.events);var s=x.sections||{};for(var k in s){var e=document.querySelector('[data-sec-body="'+k+'"]');if(!e||e.innerHTML===s[k])continue;var old={};e.querySelectorAll('[data-key]').forEach(function(n){old[n.getAttribute('data-key')]=1});var had=Object.keys(old).length;e.classList.add('settled');e.innerHTML=s[k];if(k==='sprint'||k==='daily')dailyApply();if(k==='sprint'){smn();tselUpdate()}if(k==='mrs'){mrn();pfIdle();selUpdate()}else if(k==='alerts'||k==='oncall'||k==='leave'){pfIdle();if(k==='alerts')alapply();if(k==='oncall')hslot(d.querySelector('[data-sec="oncall"]'))}if(had)e.querySelectorAll('[data-key]').forEach(function(n){if(!old[n.getAttribute('data-key')])n.classList.add('tl-new')})}var c=x.counts||{};for(var n in c){document.querySelectorAll('[data-count="'+n+'"]').forEach(function(el){el.textContent=c[n];el.hidden=!c[n]})}if(x.csrf){csrf.value=x.csrf;document.querySelectorAll('[data-csrf]').forEach(function(i){i.value=x.csrf})}var u=document.getElementById('dash-updated');if(u&&x.updated){u.textContent=x.updated;if(rb)rb.title='Updated '+x.updated+', refreshes every minute. Click to refresh now.'}mark()}).catch(function(err){d.setAttribute('data-refresh-error',String(err&&err.message||err).slice(0,200))}).then(function(){if(rb)rb.classList.remove('busy')})}
var pal=document.querySelector('[data-palette]'),pin=pal&&pal.querySelector('[data-pal-in]'),plist=pal&&pal.querySelector('[data-pal-list]'),pall=[],pshow=[],psel=0,plast=null;
function palItems(){var it=[];[['overview','Overview'],['mrs','Merge requests'],['sprint','Ticketing'],['alerts','Alerts'],['meetings','Calendar'],['settings','Settings']].forEach(function(v){it.push({g:'Go to',i:v[0],t:v[1],run:function(){view(v[0])}})});
it.push({g:'Actions',i:'refresh',t:'Refresh now',run:function(){refresh()}});it.push({g:'Actions',i:'bell',t:(non()?'Turn off':'Turn on')+' desktop notifications',run:function(){nmaster(!non())}});it.push({g:'Actions',i:'edit',t:editing()?'Finish customizing the layout':'Customize the layout',run:function(){setEdit(!editing())}});it.push({g:'Actions',i:'collapse',t:(d.classList.contains('collapsed')?'Expand':'Collapse')+' the sidebar',run:function(){collapse(!d.classList.contains('collapsed'))}});it.push({g:'Actions',i:'hide',t:(d.getAttribute('data-nodraft')==='1'?'Show':'Hide')+' draft merge requests',run:function(){nodraft(d.getAttribute('data-nodraft')!=='1')}});it.push({g:'Actions',i:'undo',t:'Reset the layout',run:function(){try{localStorage.removeItem(lk())}catch(x){}applyL(readL());toast('Layout reset')}});
d.querySelectorAll('.mrrow[data-mr]').forEach(function(r){var t=r.querySelector('.tt');it.push({g:'Merge requests',i:r.classList.contains('mrrow-github')?'mrs':'gitlab',t:t?t.textContent:'',s:r.getAttribute('data-mr'),run:function(){openDetail(r)}})});
d.querySelectorAll('.tk[data-issue]').forEach(function(r){var t=r.querySelector('.sum');it.push({g:'Sprint tickets',i:'jira',t:t?t.textContent:'',s:r.getAttribute('data-issue'),run:function(){openDetail(r)}})});
d.querySelectorAll('.hd[data-issue]').forEach(function(r){var t=r.querySelector('.sum');it.push({g:'Helpdesk tickets',i:'jira',t:t?t.textContent:'',s:r.getAttribute('data-issue'),run:function(){openDetail(r)}})});
d.querySelectorAll('.al[data-alert]').forEach(function(r){var t=r.querySelector('b');it.push({g:'Alerts',i:r.getAttribute('data-prov')||'opsgenie',t:t?t.textContent:'',s:(r.querySelector('.prio')||{}).textContent||'',run:function(){openDetail(r)}})});
document.querySelectorAll('[data-sec-body="people"] [data-pp]').forEach(function(r){var n=r.getAttribute('data-pp');it.push({g:'People',i:'person',t:n,s:r.getAttribute('data-where')||'',away:r.getAttribute('data-away')==='1',run:function(){var b=document.createElement('button');b.setAttribute('data-person',n);openDetail(b)}})});return it}
var PCMD={whereis:['People'],where:['People'],who:['People'],people:['People'],mrs:['Merge requests'],mr:['Merge requests'],alerts:['Alerts'],alert:['Alerts'],sprint:['Sprint tickets','Helpdesk tickets'],tickets:['Sprint tickets','Helpdesk tickets'],helpdesk:['Helpdesk tickets'],go:['Go to']};
function palRender(){var q=pin.value.toLowerCase().split(' ').filter(Boolean),w0=q.length?(q[0].charAt(0)==='/'?q[0].slice(1):q[0]):'',only=null;if(Object.prototype.hasOwnProperty.call(PCMD,w0)){only=PCMD[w0];q=q.slice(1)}pshow=pall.filter(function(i){if(only&&only.indexOf(i.g)<0)return false;var h=(only?i.t+' '+(i.s||''):i.t+' '+(i.s||'')+' '+i.g).toLowerCase();return q.every(function(w){return h.indexOf(w)>=0})});if(only&&only[0]==='People')pshow.sort(function(a,b){return (b.away?1:0)-(a.away?1:0)});pshow=pshow.slice(0,only?300:80);if(psel>=pshow.length)psel=Math.max(0,pshow.length-1);plist.textContent='';var g=null;if(!pshow.length){var n=document.createElement('li');n.className='none';n.textContent='Nothing matches.';plist.appendChild(n);return}pshow.forEach(function(i,k){if(i.g!==g){g=i.g;var h=document.createElement('li');h.className='grp';h.textContent=g;h.setAttribute('role','presentation');plist.appendChild(h)}var li=document.createElement('li');li.className='it';li.setAttribute('role','option');li.setAttribute('data-k',String(k));li.setAttribute('aria-selected',String(k===psel));var ic=i.i&&pal.querySelector('[data-pal-icons] [data-ico="'+i.i+'"]');if(ic){var c=ic.cloneNode(true);c.removeAttribute('data-ico');c.className='ico';li.appendChild(c)}var t=document.createElement('span');t.className='t';t.textContent=i.t;li.appendChild(t);if(i.s){var s2=document.createElement('span');s2.className='s';s2.textContent=i.s;li.appendChild(s2)}plist.appendChild(li)})}
function palMark(){plist.querySelectorAll('.it').forEach(function(li){var on=+li.getAttribute('data-k')===psel;li.setAttribute('aria-selected',String(on));if(on&&li.scrollIntoView)li.scrollIntoView({block:'nearest'})})}
function palOpen(){if(!pal)return;plast=document.activeElement;pall=palItems();psel=0;pin.value='';pal.hidden=false;palRender();pin.focus()}
function palClose(){if(!pal||pal.hidden)return;pal.hidden=true;if(plast&&plast.focus)plast.focus()}
function palRun(k){var i=pshow[k];if(!i)return;palClose();i.run()}
document.addEventListener('keydown',function(e){if((e.ctrlKey||e.metaKey)&&!e.altKey&&(e.key==='k'||e.key==='K')){e.preventDefault();if(pal&&pal.hidden)palOpen();else palClose()}});
if(pal){pin.addEventListener('input',function(){psel=0;palRender()});pin.addEventListener('keydown',function(e){if(e.key==='ArrowDown'){e.preventDefault();psel=Math.min(pshow.length-1,psel+1);palMark()}else if(e.key==='ArrowUp'){e.preventDefault();psel=Math.max(0,psel-1);palMark()}else if(e.key==='Enter'){e.preventDefault();palRun(psel)}else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();palClose()}});plist.addEventListener('click',function(e){var li=e.target.closest('.it');if(li)palRun(+li.getAttribute('data-k'))});plist.addEventListener('mousemove',function(e){var li=e.target.closest('.it');if(li&&+li.getAttribute('data-k')!==psel){psel=+li.getAttribute('data-k');palMark()}});pal.querySelector('[data-pal-close]').addEventListener('click',palClose)}
document.addEventListener('click',function(e){if(e.target.closest('[data-pal-open]')){e.preventDefault();palOpen()}});
var obar=d.querySelector('[data-offline-bar]');
function net(on,why){d.classList.toggle('is-offline',!on);if(obar){obar.hidden=on;obar.title=on?'':why||''}}
// A reload or navigation cancels a refresh in flight (Firefox rejects it like a network error): no offline bar for that.
var leaving=false;window.addEventListener('beforeunload',function(){leaving=true});window.addEventListener('pagehide',function(){leaving=true});window.addEventListener('pageshow',function(){leaving=false});
function online(){return navigator.onLine!==false}
window.addEventListener('online',function(){net(true);refresh()});window.addEventListener('offline',function(){net(false,'the browser is offline')});net(online());
if('serviceWorker' in navigator){try{navigator.serviceWorker.register(B+'/sw.js',{scope:B}).catch(function(){})}catch(e){}}
function forget(){try{sessionStorage.removeItem('tl-dc')}catch(e){}try{if(navigator.serviceWorker&&navigator.serviceWorker.controller)navigator.serviceWorker.controller.postMessage('forget')}catch(e){}try{if(window.caches)caches.delete('tl-dashboard')}catch(e){}}
document.addEventListener('submit',function(e){if(e.target&&e.target.action&&e.target.action.indexOf('/signout')>=0)forget()});
var NK='tl-notify',ND={},nseen=null,nfired={},nlast=[],nc=false,npush=false,PK=d.getAttribute('data-push-key')||'';try{ND=JSON.parse(d.getAttribute('data-notify-defaults')||'{}')}catch(e){}
function nget(){var s=null;try{s=JSON.parse(localStorage.getItem(NK)||'null')}catch(e){}s=s&&typeof s==='object'?s:{};var o={on:s.on===true,kinds:{},prio:/^P[1-5]$/.test(s.prio)?s.prio:ND.prio,lead:typeof s.lead==='number'&&s.lead>0&&s.lead<=60?s.lead:ND.lead};for(var k in ND.kinds)o.kinds[k]=s.kinds&&typeof s.kinds[k]==='boolean'?s.kinds[k]:ND.kinds[k];return o}
function nput(o){try{localStorage.setItem(NK,JSON.stringify(o))}catch(e){}nui();nsync()}
function nperm(){return 'Notification' in window?Notification.permission:'unsupported'}
function non(){return nget().on&&nperm()==='granted'}
function nui(){var o=nget(),p=nperm(),on=o.on&&p==='granted',st=d.querySelector('[data-notify-state]'),m=d.querySelector('[data-notify-on]'),tb=d.querySelector('[data-notify-test]');d.setAttribute('data-notify',on?'on':'off');if(!st)return;st.textContent=p==='unsupported'?(window.isSecureContext===false?'Notifications need the dashboard on HTTPS.':'This browser cannot show notifications.'):p==='denied'?'Blocked by the browser. Allow notifications for this site in its site settings, then reload the page.':on?(npush?'On. Notifications arrive even when the dashboard is closed.':'On while the dashboard is open, in a tab or as an app.'):'Off.';m.checked=on;m.disabled=p==='unsupported'||p==='denied';if(tb)tb.disabled=!on;d.querySelectorAll('[data-notify-kind]').forEach(function(c){c.checked=!!o.kinds[c.getAttribute('data-notify-kind')]});var sm=d.querySelector('[data-notify-sum]');if(sm){var nc=0,nt=0;for(var nk in o.kinds){nt++;if(o.kinds[nk])nc++}sm.textContent=' · '+nc+' of '+nt+' on'}var ps=d.querySelector('[data-notify-prio]');if(ps)ps.value=o.prio;var ls=d.querySelector('[data-notify-lead]');if(ls)ls.value=String(o.lead)}
function nmaster(want){var o=nget();if(!want){o.on=false;nput(o);toast('Notifications are off');return}var p=nperm();if(p==='granted'){o.on=true;nput(o);toast('Notifications are on');return}if(p!=='default'){nui();if(p==='denied')toast('The browser blocks notifications for this site.');return}try{var q=Notification.requestPermission();if(q&&q.then)q.then(function(r){var o2=nget();o2.on=r==='granted';nput(o2);toast(r==='granted'?'Notifications are on':'The browser did not allow notifications.')})}catch(e){nui()}}
function ngo(x){if(!x)return;view(/^(overview|mrs|sprint|alerts|meetings|settings)$/.test(x.v)?x.v:'overview');var o=x.o;if(Array.isArray(o)&&/^(mr|issue|alert)$/.test(o[0])&&typeof o[1]==='string'){var el=d.querySelector('[data-'+o[0]+'="'+(window.CSS&&CSS.escape?CSS.escape(o[1]):o[1])+'"]');if(el)openDetail(el)}}
function nshow(ev){var opt={body:ev.b||'',tag:ev.id,icon:B+'/icon-192.png',badge:B+'/icon-192.png',data:{v:ev.v,o:ev.o||null,url:B+'#'+(ev.v||'overview')}};function plain(){try{var n=new Notification(ev.t,opt);n.onclick=function(){try{window.focus()}catch(e){}ngo(opt.data);n.close()}}catch(e){}}var sw=navigator.serviceWorker;if(sw&&sw.getRegistration)sw.getRegistration(B).then(function(r){if(r&&r.showNotification)return r.showNotification(ev.t,opt);plain()}).catch(plain);else plain()}
function nwant(ev,o){return !!o.kinds[ev.k]&&(ev.k!=='alert'||(ev.p||5)<=+o.prio.slice(1))}
function nupdate(evs){if(!Array.isArray(evs))return;nlast=evs;var first=nseen===null;if(first)nseen={};var o=nget(),on=non(),out=[];evs.forEach(function(ev){if(!ev||!ev.id||ev.k==='meeting'||nseen[ev.id])return;nseen[ev.id]=1;if(!first&&on&&!npush&&nwant(ev,o))out.push(ev)});if(out.length>4)nshow({id:'tl-many',t:out.length+' new events on the dashboard',b:out.slice(0,3).map(function(e){return e.t}).join('\\n')+'\\n…',v:'overview'});else out.forEach(nshow);nmeet(first)}
function nmeet(seed){var o=nget(),now=Date.now(),lead=o.lead*60000,on=non();nlast.forEach(function(ev){if(!ev||ev.k!=='meeting'||nfired[ev.id])return;if(now>=ev.at-lead&&now<ev.at){nfired[ev.id]=1;if(!seed&&on&&!npush&&o.kinds.meeting)nshow({id:ev.id,t:ev.t,b:'In '+Math.max(1,Math.round((ev.at-now)/60000))+' min · '+ev.b,v:ev.v})}})}
document.addEventListener('change',function(e){var t=e.target;if(!t||!t.closest||!t.closest('[data-settings]'))return;if(t.hasAttribute('data-drawer-pref')){try{localStorage.setItem('tl-dmode',t.value==='dialog'?'dialog':'side')}catch(x){}return}if(t.hasAttribute('data-notify-on')){nmaster(t.checked);return}var o=nget();if(t.hasAttribute('data-notify-kind'))o.kinds[t.getAttribute('data-notify-kind')]=t.checked;else if(t.hasAttribute('data-notify-prio'))o.prio=t.value;else if(t.hasAttribute('data-notify-lead'))o.lead=+t.value;else return;nput(o)});
document.addEventListener('click',function(e){if(e.target.closest('[data-notify-test]')){if(non())nshow({id:'tl-test',t:'teams-live',b:'Notifications work. New events on the dashboard look like this.',v:'settings'});else nui()}});
if(navigator.serviceWorker)navigator.serviceWorker.addEventListener('message',function(e){var x=e.data;if(x&&x.tl==='open')ngo(x)});
function ub(s){s=s.replace(/-/g,'+').replace(/_/g,'/');while(s.length%4)s+='=';var r=atob(s),a=new Uint8Array(r.length);for(var i=0;i<r.length;i++)a[i]=r.charCodeAt(i);return a}
function npost(action,sub){var body=new URLSearchParams();body.set('csrf',csrf.value);body.set('action',action);body.set('sub',JSON.stringify(sub));var o=nget();body.set('settings',JSON.stringify({kinds:o.kinds,prio:o.prio,lead:o.lead}));return fetch(B+'/push',{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'},body:body.toString()}).then(function(r){return r.ok})}
function same(a,b){if(!a||!b)return false;a=new Uint8Array(a);if(a.length!==b.length)return false;for(var i=0;i<a.length;i++)if(a[i]!==b[i])return false;return true}
var nsyncing=null,nagain=false;
function nsync(){if(!PK||!('PushManager' in window)||!navigator.serviceWorker||!online())return;if(nsyncing){nagain=true;return}var want=non(),key=ub(PK);nsyncing=navigator.serviceWorker.ready.then(function(reg){return reg.pushManager.getSubscription().then(function(sub){if(!want){if(!sub)return false;return npost('remove',sub.toJSON()).catch(function(){}).then(function(){return sub.unsubscribe()}).then(function(){return false})}var old=sub&&!same(sub.options&&sub.options.applicationServerKey,key);return (old?sub.unsubscribe().then(function(){return null}):Promise.resolve(sub)).then(function(s){return s||reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key})}).then(function(s){return npost('save',s.toJSON())})})}).then(function(ok){npush=!!ok&&want}).catch(function(){npush=false}).then(function(){nsyncing=null;nui();if(nagain){nagain=false;nsync()}})}
document.addEventListener('click',function(e){if(e.target.closest('a[data-view-to]'))e.preventDefault()});document.addEventListener('visibilitychange',nui);nui();nsync();try{nupdate(JSON.parse(d.getAttribute('data-events')||'[]'))}catch(e){}setInterval(function(){nmeet(false)},20000);
setTimeout(refresh,byoAny()?0:1500);setInterval(refresh,60000);document.addEventListener('visibilitychange',function(){if(!document.hidden)refresh()})})();`;
}
