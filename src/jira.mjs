import './test-guard.mjs';
import fs from 'node:fs';
import { createLogger } from './logger.mjs';

const log = createLogger('jira');

// The helpdesk list is served from the cache; older than this it is read again before it is shown.
const HELPDESK_FRESH_MS = 60_000;
const HELPDESK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PROJECTS_TTL_MS = 6 * 60 * 60 * 1000;

/** A failed Jira HTTP request; `status` is the HTTP status code. */
export class JiraHttpError extends Error {
  constructor(message, status, { resource = false } = {}) {
    super(message);
    this.name = 'JiraHttpError';
    this.status = status;
    this.resource = resource;
  }

  /** The one issue is not accessible (no permission or not found); the credentials may be fine. */
  get isIssueAccessError() {
    return this.resource && (this.status === 403 || this.status === 404);
  }
}

export class JiraClient {
  constructor({ url = '', token = '', boardId = '', project = 'CKS', helpdeskJql = '', helpdeskCacheFile = null, onAuthError = null, onSuccess = null } = {}) {
    this.baseUrl = (url || '').replace(/\/+$/, '');
    this.token = token || '';
    this.boardId = String(boardId || '').trim();
    this.project = String(project || 'CKS').trim();
    this.helpdeskJql = String(helpdeskJql || '').trim();
    this.helpdeskCacheFile = helpdeskCacheFile;
    this.helpdesk = this.loadHelpdeskCache();
    this.helpdeskLoading = null;
    this.projects = null;
    this.onAuthError = onAuthError;
    this.onSuccess = onSuccess;
    this.currentUser = null;
  }

  isConfigured() {
    return Boolean(this.baseUrl && this.token);
  }

  /**
   * This client with a visitor's own token, for the length of one request: same server and board, but its own
   * (empty) caches, nothing written to disk, and no service-wide alarm when the token is refused. The token lives
   * only in the returned object, which is dropped with the request.
   */
  as(token) {
    if (!token) return this;
    const own = Object.create(this);
    Object.assign(own, { token: String(token), helpdeskCacheFile: null, helpdesk: null, helpdeskLoading: null, projects: null, currentUser: null, onAuthError: null, onSuccess: null });
    return own;
  }

  /**
   * Finds Jira issue links in text (browse URLs, RapidBoard/selectedIssue URLs, project issue URLs).
   */
  findIssueLinks(text, { allowQuotes = false } = {}) {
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
        let key = null;

        // 1. /browse/KEY-123
        const browseMatch = parsed.pathname.match(/\/browse\/([a-zA-Z][a-zA-Z0-9]+-\d+)/i);
        if (browseMatch) {
          key = browseMatch[1].toUpperCase();
        }

        // 2. Query param selectedIssue=KEY-123 (e.g. RapidBoard)
        if (!key && parsed.searchParams.has('selectedIssue')) {
          const sel = parsed.searchParams.get('selectedIssue');
          const selMatch = sel ? sel.match(/^([a-zA-Z][a-zA-Z0-9]+-\d+)$/i) : null;
          if (selMatch) {
            key = selMatch[1].toUpperCase();
          }
        }

        // 3. /projects/PROJ/issues/KEY-123
        if (!key) {
          const projMatch = parsed.pathname.match(/\/projects\/[^\/\s"'<>]+\/issues\/([a-zA-Z][a-zA-Z0-9]+-\d+)/i);
          if (projMatch) {
            key = projMatch[1].toUpperCase();
          }
        }

        // 4. /issue/KEY-123
        if (!key) {
          const issueMatch = parsed.pathname.match(/\/issue\/([a-zA-Z][a-zA-Z0-9]+-\d+)/i);
          if (issueMatch) {
            key = issueMatch[1].toUpperCase();
          }
        }

        if (key && !seen.has(key)) {
          seen.add(key);
          results.push({
            key,
            url: this.issueUrl(key) || rawUrl,
          });
        }
      } catch {
        // Not a valid URL
      }
    }

    return results;
  }

  /**
   * The ticket keys named anywhere in a free text (a merge request description), in order of appearance. Only
   * keys of projects Jira really has count, so "UTF-8" or "SHA-256" are no tickets.
   */
  async findIssueKeys(text, { now = Date.now() } = {}) {
    const found = [...String(text ?? '').matchAll(/(?<![A-Za-z0-9_])([A-Z][A-Z0-9]{0,15})-([1-9]\d{0,8})(?![A-Za-z0-9_])/g)];
    if (!found.length) return [];
    if (!this.projects || now - this.projects.at > PROJECTS_TTL_MS) {
      const list = await this.request('rest/api/2/project');
      this.projects = { at: now, keys: new Set((list || []).map((p) => p.key)) };
    }
    return [...new Set(found.filter((m) => this.projects.keys.has(m[1])).map((m) => `${m[1]}-${m[2]}`))];
  }

  issueUrl(key) {
    if (!key) return '';
    const cleanKey = String(key).trim().toUpperCase();
    return `${this.baseUrl || 'https://jira.wiit.one'}/browse/${cleanKey}`;
  }

  findAssociatedIssues(item = {}) {
    if (!item) return [];
    const results = [];
    const seen = new Set();

    const addKey = (rawKey) => {
      if (!rawKey) return;
      const key = String(rawKey).trim().toUpperCase();
      const parts = key.split('-');
      if (parts.length !== 2) return;
      const [proj, num] = parts;
      if (!num || /^0+$/.test(num)) return; // Skip placeholders like CKS-0000
      if (/^(cve|rfc|iso|sha|arm|x86)$/i.test(proj)) return; // Skip common false positives
      if (!seen.has(key)) {
        seen.add(key);
        results.push({
          key,
          url: this.issueUrl(key),
        });
      }
    };

    const isBot = Boolean(
      item.isBot ||
      item.author?.username?.toLowerCase().includes('renovate') ||
      item.author?.username?.toLowerCase().includes('bot') ||
      (Array.isArray(item.labels) && item.labels.includes('renovate'))
    );

    // 1. Explicit ticket label in description (e.g. "Ticket: ...", "Jira: ...", "Closes: ...", "Relates to: ...")
    if (item.description) {
      const labelMatches = item.description.matchAll(
        /(?:^|\n)\s*(?:ticket|jira|issue|closes|fixes|resolves|relates to)[\s:]+(?:https?:\/\/[^\s"'<>]+\/browse\/)?([a-zA-Z][a-zA-Z0-9]+-\d+)/gim
      );
      for (const m of labelMatches) {
        addKey(m[1]);
      }
    }

    // 2. Source branch (e.g. story/CKS-123-..., feature/HELP-1590-..., bugfix/IMGT-456-...)
    if (item.source_branch) {
      const branchMatch =
        item.source_branch.match(/^(?:story|feature|hotfix|bugfix|fix)\/([a-zA-Z][a-zA-Z0-9]+)-(\d+)/i) ||
        item.source_branch.match(/^([a-zA-Z][a-zA-Z0-9]+)-(\d+)/i);
      if (branchMatch) {
        addKey(`${branchMatch[1]}-${branchMatch[2]}`);
      }
    }

    // 3. Title (e.g. "[CKS-484] ...", "CKS-484: ...", "... (CKS-626)")
    if (item.title) {
      const titleMatches = item.title.matchAll(/(?:^|[\[\(\s])([a-zA-Z][a-zA-Z0-9]+)-([1-9]\d*)(?:[\]\)\s:]|$)/g);
      for (const m of titleMatches) {
        addKey(`${m[1]}-${m[2]}`);
      }
    }

    // 4. Description full Jira browse URL (for non-bots, searching before any "Release Notes" section)
    if (item.description && !isBot) {
      const textToSearch = item.description.split(/###?\s*Release Notes/i)[0];
      const urlMatches = textToSearch.matchAll(/https?:\/\/[^\s"'<>]+\/browse\/([a-zA-Z][a-zA-Z0-9]+-\d+)/gi);
      for (const m of urlMatches) {
        addKey(m[1]);
      }
    }

    return results;
  }

  findAssociatedIssue(item = {}) {
    const issues = this.findAssociatedIssues(item);
    return issues.length > 0 ? issues[0] : null;
  }

  async getCurrentUser() {
    if (this.currentUser) return this.currentUser;
    if (!this.isConfigured()) return null;
    try {
      this.currentUser = await this.request('rest/api/2/myself');
      return this.currentUser;
    } catch {
      return null;
    }
  }

  /**
   * `resource: true` marks a request for one named resource (an issue): there a
   * 403 (no permission to this issue) or 404 (no such issue) is a fact about that
   * resource, not about the credentials, so it is thrown as a JiraHttpError and
   * does not raise the service-wide auth alert. A 401 is always an auth failure.
   */
  async request(path, { method = 'GET', body = null, resource = false } = {}) {
    if (!this.baseUrl || !this.token) {
      throw new Error('Jira is not configured (missing URL or token)');
    }

    const url = `${this.baseUrl}/${path.replace(/^\/+/, '')}`;
    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
      'User-Agent': 'teams-live/1.0',
    };
    if (body) {
      headers['Content-Type'] = 'application/json';
    }

    const options = {
      method,
      headers,
      signal: AbortSignal.timeout(15_000),
    };
    if (body) {
      options.body = JSON.stringify(body);
    }

    const res = await fetch(url, options);
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const errStr = `Jira HTTP ${res.status}: ${errText.slice(0, 150)}`;
      if (res.status === 401 || (res.status === 403 && !resource)) {
        this.onAuthError?.(errStr);
      }
      throw new JiraHttpError(errStr, res.status, { resource });
    }
    this.onSuccess?.('Jira');
    // Writes such as a transition answer 204 without a body.
    if (res.status === 204) return null;
    return await res.json();
  }

  /**
   * Retrieves single issue details.
   */
  async getIssue(issueKey) {
    const key = String(issueKey || '').trim().toUpperCase();
    if (!key) throw new Error('Issue key is required');
    const endpoint = `rest/api/2/issue/${encodeURIComponent(key)}?fields=summary,status,assignee,priority,issuetype`;
    const res = await this.request(endpoint, { resource: true });
    const fields = res.fields || {};
    return {
      key: res.key,
      summary: fields.summary || '(No summary)',
      status: fields.status?.name || 'Unknown',
      statusCategory: fields.status?.statusCategory?.key || '',
      assignee: fields.assignee?.displayName || 'Unassigned',
      priority: fields.priority?.name || 'None',
      issueType: fields.issuetype?.name || 'Task',
      url: this.baseUrl ? `${this.baseUrl}/browse/${res.key}` : '',
    };
  }

  /** The saved helpdesk list of the same query, or null. */
  loadHelpdeskCache() {
    if (!this.helpdeskCacheFile) return null;
    try {
      const saved = JSON.parse(fs.readFileSync(this.helpdeskCacheFile, 'utf8'));
      return saved?.jql === this.helpdeskJql && Number.isFinite(saved.at) && Array.isArray(saved.data?.tickets) ? { at: saved.at, data: saved.data } : null;
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn(`Could not read the saved helpdesk tickets: ${err.message}`);
      return null;
    }
  }

  saveHelpdeskCache() {
    if (!this.helpdeskCacheFile) return;
    const tmp = `${this.helpdeskCacheFile}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ jql: this.helpdeskJql, ...this.helpdesk }), { mode: 0o600 });
      fs.renameSync(tmp, this.helpdeskCacheFile);
    } catch (err) {
      log.warn(`Could not save the helpdesk tickets: ${err.message}`);
    }
  }

  /**
   * The helpdesk list from the cache (kept in `helpdeskCacheFile` across restarts): older than a minute it is
   * answered at once and read again in the background. Only without a list of the last day is Jira waited for.
   */
  async cachedHelpdeskTickets({ now = Date.now() } = {}) {
    const hit = this.helpdesk && now - this.helpdesk.at < HELPDESK_MAX_AGE_MS ? this.helpdesk : null;
    if (hit && now - hit.at < HELPDESK_FRESH_MS) return hit.data;
    this.helpdeskLoading ||= this.getHelpdeskTickets()
      .then((data) => {
        this.helpdesk = { at: Date.now(), data };
        this.saveHelpdeskCache();
        return data;
      })
      .finally(() => {
        this.helpdeskLoading = null;
      });
    if (!hit) return this.helpdeskLoading;
    this.helpdeskLoading.catch((err) => log.warn(`Could not refresh the helpdesk tickets: ${err.message}`));
    return hit.data;
  }

  /**
   * The tickets of the configured helpdesk query (`jira.helpdesk_jql`), in its order: the first 50, with the
   * number of all of them.
   */
  async getHelpdeskTickets() {
    const fields = 'summary,status,assignee,reporter,priority,created,updated';
    const res = await this.request(`rest/api/2/search?jql=${encodeURIComponent(this.helpdeskJql)}&maxResults=50&fields=${fields}`);
    const tickets = (res.issues || []).map((issue) => {
      const f = issue.fields || {};
      return {
        key: issue.key,
        summary: f.summary || '(No summary)',
        status: f.status?.name || 'Unknown',
        statusCategory: f.status?.statusCategory?.key || '',
        assignee: f.assignee?.displayName || 'Unassigned',
        reporter: f.reporter?.displayName || '',
        priority: f.priority?.name || '',
        created: f.created || '',
        updated: f.updated || '',
        url: this.baseUrl ? `${this.baseUrl}/browse/${issue.key}` : '',
      };
    });
    return { total: Number(res.total) || tickets.length, tickets };
  }

  /**
   * Retrieves open tasks in active sprint(s) that are To Do, In Progress, or In Review.
   * Does NOT leak Jira URL, board name, or board ID.
   */
  async getActiveSprintTasks() {
    const jql = `project = ${this.project} AND sprint in openSprints() AND statusCategory != Done ORDER BY Rank ASC`;
    // Every field the ticket's panel shows, so it opens from this (cached) list without a call per ticket.
    const fields = 'summary,status,assignee,reporter,priority,issuetype,description,labels,created,updated';
    const issues = [];
    for (let startAt = 0; startAt < 1000; startAt += 100) {
      const res = await this.request(`rest/api/2/search?jql=${encodeURIComponent(jql)}&startAt=${startAt}&maxResults=100&fields=${fields}`);
      const page = res.issues || [];
      issues.push(...page);
      if (page.length < 100 || issues.length >= (Number(res.total) || 0)) break;
    }

    const todo = [];
    const inProgress = [];
    const inReview = [];

    for (const issue of issues) {
      const statusObj = issue.fields?.status || {};
      const statusName = statusObj.name || '';
      const categoryKey = statusObj.statusCategory?.key || '';
      const assigneeObj = issue.fields?.assignee;
      const assigneeName = assigneeObj?.displayName || 'Unassigned';
      const summary = issue.fields?.summary || '';

      const f = issue.fields || {};
      const item = {
        key: issue.key,
        summary,
        assignee: assigneeName,
        status: statusName,
        url: this.baseUrl ? `${this.baseUrl}/browse/${issue.key}` : '',
        // The rest of what the ticket's panel shows (see the `issue` source in main.mjs).
        statusCategory: categoryKey,
        reporter: f.reporter?.displayName || '',
        priority: f.priority?.name || '',
        issueType: f.issuetype?.name || '',
        description: typeof f.description === 'string' ? f.description : '',
        labels: Array.isArray(f.labels) ? f.labels : [],
        created: f.created || '',
        updated: f.updated || '',
        detailed: true,
      };

      if (statusName.toLowerCase() === 'in review' || statusName.toLowerCase().includes('review')) {
        inReview.push(item);
      } else if (categoryKey === 'indeterminate' || statusName.toLowerCase().includes('progress')) {
        inProgress.push(item);
      } else {
        todo.push(item);
      }
    }

    return {
      total: issues.length,
      todo,
      inProgress,
      inReview,
    };
  }
}
