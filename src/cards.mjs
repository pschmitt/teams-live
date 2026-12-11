// Adaptive Card builders for the optional rich messages (`teams.rich_messages`).
//
// Every builder takes plain data (no watcher or API objects) and returns an
// Adaptive Card object. Each card is laid out for what the entity is: a merge
// request shows approval, CI and rebase state, a Jira issue shows type,
// status, priority and assignee, and so on. The watcher always keeps the
// regular markdown text next to the card as the fallback.
//
// The merge request card keeps the status emojis of the regular messages (see
// the watcher): approval, CI, rebase and auto-merge. Its state (open, draft,
// merged, closed) is a GitLab-style badge image. Job and pipeline cards use the
// same CI status emojis.
//
// Layout of every card: a compact header with the logo of the service and a
// label for the kind of entity (for example "GitLab - Merge request"), then the
// title, an optional one-line subtitle and a few facts. Navigation uses inline
// links (the title and the cross references), not buttons. The one exception
// are the "👍 Approve" button of the merge request card (`approveUrl`, open
// merge requests) and the "🔄 Reopen" button (`reopenUrl`, closed ones), which
// open a capability-link confirmation page: they never act by themselves.

import { SERVICE_ICONS } from './card-icons.mjs';
import { MR_BADGES } from './mr-badges.mjs';
import { approvalBadge, approvalBadgeText } from './approval-badges.mjs';
import { CI_STATUS_ICONS } from './ci-icons.mjs';
import { GITLAB_ICONS_SMALL } from './gitlab-icons-small.mjs';
import { autoMergeFact, autoMergeRegularFact, compactMrFacts, repoIconColumn } from './card-compact.mjs';
import {
  HIGHLIGHT_LEVELS,
  expandTabs,
  highlightedRow,
  languageForPath,
  preserveWhitespace,
  restrictTokens,
  tokenizeLines,
} from './code-highlight.mjs';
import { planCardAvatars, isImageDataUri, personChipItems, pillImage, userRow } from './card-user-row.mjs';
import { iconTextColumns } from './card-icon-text.mjs';

export const ADAPTIVE_CARD_SCHEMA = 'http://adaptivecards.io/schemas/adaptive-card.json';
export const ADAPTIVE_CARD_VERSION = '1.4';

export const str = (value) => (value === undefined || value === null ? '' : String(value).trim());

export function textBlock(text, extra = {}) {
  return { type: 'TextBlock', text: str(text), wrap: true, ...extra };
}

function factSet(facts) {
  const entries = facts
    .map(([title, value]) => ({ title: str(title), value: str(value) }))
    .filter((f) => f.title && f.value);
  return entries.length > 0 ? { type: 'FactSet', facts: entries, spacing: 'Small' } : null;
}

/**
 * Whether a fact's value is too long for the value column on a phone: long text, or an unbroken token (a branch,
 * a host name, an address) that cannot wrap and would widen the whole fact table. A link counts by its label.
 */
export function isLongFactValue(value) {
  const shown = str(value).replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '');
  return shown.length > 64 || /\S{24,}/.test(shown);
}

/** A fact on two lines, the bold label over its value at full width (see isLongFactValue). */
function stackedFact(title, value) {
  return {
    type: 'Container',
    spacing: 'Small',
    items: [textBlock(title, { weight: 'Bolder', spacing: 'None' }), textBlock(value, { spacing: 'None' })],
  };
}

/** Facts without pictures: FactSet runs, with a long value stacked under its label between them. */
function factSets(facts) {
  const blocks = [];
  let run = [];
  const flush = () => {
    const set = factSet(run);
    if (set) blocks.push(set);
    run = [];
  };
  for (const fact of facts) {
    if (str(fact?.[0]) && isLongFactValue(fact?.[1])) {
      flush();
      blocks.push(stackedFact(str(fact[0]), str(fact[1])));
    } else run.push(fact);
  }
  flush();
  return blocks;
}

/**
 * A fact naming people. With no usable profile picture it is the plain
 * `[title, text]` fact, byte for byte; otherwise it carries the people so
 * `factBlocks` can render a picture row. `avatars` maps a name to a data URI.
 * Compact rows also render placeholder pictures when no photo is available.
 */
function personFact(title, text, names, avatars, headline = '', pill = null, compact = false, viaBot = [], profiles = null) {
  const marked = new Set((viaBot || []).map((n) => String(n).toLowerCase()));
  const has = (name) => avatars && Object.hasOwn(avatars, name) && avatars[name];
  if (!compact && !names.some(has)) {
    // Nobody has a picture: the pill is still shown, as a badge row with the names as text after it.
    return pill ? [title, text, { badge: pill, trail: names.join(', ') }] : [title, text];
  }
  return [title, text, { headline, pill, compact, people: names.map((name) => ({ name, avatar: has(name) ? avatars[name] : undefined, viaBot: marked.has(String(name).toLowerCase()), profile: profiles?.[name] || null })) }];
}

/**
 * A fact whose value is prefixed by a service logo (an embedded image, never a
 * remote URL). A FactSet value cannot hold an image, so `factBlocks` renders
 * the fact as a label + logo + value row, with the service name as the image's
 * alt text. The label stays: it lines up with the other fact labels.
 */
function logoFact(title, value, service) {
  const logo = SERVICE_ICONS[service];
  if (!logo || !str(value)) return [title, value];
  return [title, value, { logo, alt: SERVICES[service] || str(title) }];
}

// Rows with a picture cannot sit in a FactSet, whose title column sizes itself.
// So when a card has any, every fact becomes a row with one shared label width.
// A bold label is wider than 8px per character in the Teams font (the 8px formula
// wrapped "Auto-merge" onto two lines), so the width is generous: about 9.5px per
// character plus padding, never below 112px, so every label stays on one line.
// The value column takes the rest and wraps, so a phone width only shortens that.
const LABEL_PX_PER_CHAR = 9.5;
const LABEL_PX_PAD = 16;
const LABEL_PX_MIN = 112;
const LABEL_PX_MAX = 128;

function labelWidth(labels) {
  const longest = Math.max(0, ...labels.map((label) => label.length));
  return `${Math.min(LABEL_PX_MAX, Math.max(LABEL_PX_MIN, Math.ceil(longest * LABEL_PX_PER_CHAR) + LABEL_PX_PAD))}px`;
}

function factLabelColumn(title, width) {
  return {
    type: 'Column',
    width,
    verticalContentAlignment: 'Center',
    items: [textBlock(title, { weight: 'Bolder' })],
  };
}

/**
 * A fact as a row: the shared-width bold label, then the value (with its logo
 * when it has one). A `badge` fact (see mrStateBadge) shows the state image
 * instead of text; its value is only the text that follows the image.
 */
function factRow(title, value, width, logo = null, badge = null) {
  const columns = [factLabelColumn(title, width)];
  if (badge) {
    // The pill and its text flow (Layout.Flow): side by side when there is room, the text under the pill on a
    // phone, instead of a squeezed column beside it.
    columns.push({
      type: 'Column',
      width: 'stretch',
      verticalContentAlignment: 'Center',
      items: [
        value
          ? {
              type: 'Container',
              layouts: [{ type: 'Layout.Flow', horizontalItemsAlignment: 'Left', verticalItemsAlignment: 'Center', columnSpacing: 'Small', rowSpacing: 'Small' }],
              items: [pillImage(badge), textBlock(value, { spacing: 'None' })],
            }
          : pillImage(badge),
      ],
    });
    if (value) columns[0].verticalContentAlignment = 'Top';
    return { type: 'ColumnSet', spacing: 'Small', columns };
  }
  if (logo) {
    // The small icon and its text: the shared icon + text pair (one exact gap).
    columns.push(...iconTextColumns({ icon: { type: 'Image', url: logo.logo, altText: logo.alt, width: '16px', height: '16px' }, content: textBlock(value) }));
    return { type: 'ColumnSet', spacing: 'Small', columns };
  }
  columns.push({ type: 'Column', width: 'stretch', verticalContentAlignment: 'Center', items: [textBlock(value)] });
  return { type: 'ColumnSet', spacing: 'Small', columns };
}

/**
 * Facts as card items: one FactSet, unchanged, unless a fact has pictures (a
 * person row, see personFact, or a service logo, see logoFact). The FactSet
 * cannot align with those, so the whole fact list then becomes rows that share
 * one label width. The profile pictures of one card share a size budget.
 */
function factBlocks(facts) {
  if (!facts.some((f) => f?.[2]?.people || f?.[2]?.logo || f?.[2]?.badge)) return factSets(facts);
  const shown = facts.filter((f) => str(f[0]) && str(f[1]));
  const width = labelWidth(shown.map((f) => str(f[0])));
  const avatarPlan = planCardAvatars(shown.flatMap((fact) =>
    (fact[2]?.people || []).map((person) => ({ ...person, compact: fact[2].compact }))
  ));
  return shown.map((fact) => {
    const extra = fact[2];
    const built = extra?.people
      ? userRow(str(fact[0]), extra.people, { headline: extra.headline, pill: extra.pill, compact: extra.compact, stack: extra.stack, avatarPlan, labelWidth: width })
      : null;
    if (built) {
      return built.row;
    }
    if (!extra?.badge && !extra?.logo && isLongFactValue(fact[1])) return stackedFact(str(fact[0]), str(fact[1]));
    return extra?.badge
      ? factRow(str(fact[0]), str(extra.trail), width, null, extra.badge)
      : factRow(str(fact[0]), str(fact[1]), width, extra?.logo ? extra : null);
  });
}

/**
 * Returns the URL as a safe markdown link target, or '' when it is missing or
 * not an http(s) URL. Parentheses are percent-encoded so they cannot end the
 * link early.
 */
function safeHttpUrl(url) {
  const raw = str(url);
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return parsed.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
  } catch {
    return '';
  }
}

/** Escapes the characters that would break a markdown link label. */
function escapeLinkLabel(text) {
  return text.replace(/[\\[\]]/g, (c) => `\\${c}`);
}

/**
 * Markdown hyperlink for text inside a card. Without a usable http(s) URL
 * (or without text) the text is returned unchanged, so a missing URL never
 * leaves stray brackets behind.
 */
export function mdLink(text, url) {
  const label = str(text);
  const target = safeHttpUrl(url);
  if (!label || !target) return label;
  return `[${escapeLinkLabel(label)}](${target})`;
}

const SERVICES = {
  gitlab: 'GitLab',
  jira: 'Jira',
  youtrack: 'YouTrack',
  opsgenie: 'OpsGenie',
  allquiet: 'All Quiet',
  confluence: 'Confluence',
};

/** The header brand of an alert or on-call card: All Quiet's after the cutover, else OpsGenie's. */
const alertService = (provider) => (provider === 'allquiet' ? 'allquiet' : 'opsgenie');

// Brands without a logo: the header shows an emoji instead (used by the
// command reply cards, which are not about one service entity).
const EMOJI_BRANDS = {
  directory: { emoji: '🪪', name: 'Directory' },
  availability: { emoji: '📍', name: 'Availability' },
  calendar: { emoji: '📅', name: 'Calendar' },
  standup: { emoji: '🌅', name: 'Standup' },
  // Replies of the bot itself: help, status, errors, acknowledgements, notices.
  bot: { emoji: '🧢', name: 'teams-live' },
  leaderboard: { emoji: '🏆', name: 'Leaderboard' },
  dice: { emoji: '🎲', name: 'Dice' },
};

/**
 * Identifier slot of the header: the entity's own reference ("!42", "#7",
 * "APP-123") as a larger bold, right-aligned column, linked to the entity when
 * its URL is usable. Returns null without a usable reference, so an unknown ID
 * is simply left out and never guessed. The column is `auto` wide next to the
 * `stretch` label column: on a narrow card the label wraps instead of the two
 * overlapping.
 */
function referenceColumn(ref) {
  const text = str(ref?.text);
  if (!text || text.length > 40) return null;
  return {
    type: 'Column',
    width: 'auto',
    verticalContentAlignment: 'Center',
    items: [
      // Short references ("!1234", "EX-12") stay large; a long key would squeeze the header label on a phone.
      textBlock(mdLink(text, ref.url), { size: text.length <= 8 ? 'Large' : text.length <= 14 ? 'Medium' : 'Default', weight: 'Bolder', horizontalAlignment: 'Right', spacing: 'None' }),
    ],
  };
}

/** Numeric ID with its sigil ("!" merge request, "#" pipeline or job), or null when it is not a plain number. */
function numericReference(sigil, id, url) {
  const digits = str(id);
  return /^\d+$/.test(digits) ? { text: `${sigil}${digits}`, url } : null;
}

/**
 * Compact integration header: small service logo (or emoji), "Service - kind"
 * and, right-aligned, the optional identifier of the entity (see referenceColumn).
 */
function header(service, kind, glyph = null, ref = null, stats = null, extraColumns = []) {
  const emojiBrand = EMOJI_BRANDS[service];
  const name = emojiBrand ? emojiBrand.name : SERVICES[service];
  const lead = emojiBrand
    ? textBlock(emojiBrand.emoji, { size: 'Small' })
    : { type: 'Image', url: SERVICE_ICONS[service], altText: name, width: '16px', height: '16px' };
  const glyphColumn =
    glyph && GITLAB_ICONS_SMALL[glyph.icon]
      ? [
          {
            type: 'Column',
            width: 'auto',
            verticalContentAlignment: 'Center',
            items: [{ type: 'Image', url: GITLAB_ICONS_SMALL[glyph.icon], altText: glyph.label, width: '16px', height: '16px' }],
          },
        ]
      : [];
  return {
    type: 'ColumnSet',
    columns: [
      {
        type: 'Column',
        width: 'auto',
        verticalContentAlignment: 'Center',
        items: [lead],
      },
      ...glyphColumn,
      {
        type: 'Column',
        width: 'stretch',
        verticalContentAlignment: 'Center',
        // A logo already names the service: the label only says what it is, so it fits a phone on one line.
        items: [headerLabel(kind ? (emojiBrand ? `${name} · ${kind}` : kind) : name, stats)],
      },
      ...extraColumns,
      ...(referenceColumn(ref) ? [referenceColumn(ref)] : []),
    ],
  };
}

/**
 * The card's main line. By default the title is a Markdown hyperlink (which the
 * client underlines). `asAction` keeps the text plain and makes the whole line
 * a click target (`selectAction`) instead, so it opens the same URL without
 * the underline. Without a usable http(s) URL it is plain text either way.
 */
function titleBlock(text, url, { size, asAction }) {
  const label = str(text);
  const target = safeHttpUrl(url);
  if (!asAction || !label || !target) return textBlock(mdLink(label, url), { weight: 'Bolder', size });
  return {
    type: 'Container',
    selectAction: { type: 'Action.OpenUrl', url: target },
    // `Accent` is the closest a card gets to the client's link colour, which cannot be set directly.
    items: [textBlock(escapeMarkdownText(label), { weight: 'Bolder', size, color: 'Accent' })],
  };
}

/**
 * Makes a block a click target (`selectAction`) without changing how it looks:
 * the block moves unchanged into a container, which takes over its `spacing`.
 * Without a usable http(s) URL the block is returned as it is.
 */
function clickTarget(block, url) {
  const target = safeHttpUrl(url);
  if (!target) return block;
  const { spacing, ...inner } = block;
  return {
    type: 'Container',
    ...(spacing === undefined ? {} : { spacing }),
    selectAction: { type: 'Action.OpenUrl', url: target },
    items: [inner],
  };
}

/** The project page of a merge request URL (`<project url>/-/merge_requests/<iid>`), or null. */
function projectUrlOf(mrUrl) {
  const match = /^(https?:\/\/[^?#]+?)\/-\/merge_requests\/\d+/i.exec(str(mrUrl));
  return match ? match[1] : null;
}

/**
 * Wraps the entity body in a coloured container and assembles the card.
 * `titleUrl` turns the title into a hyperlink to the entity (`titleAsAction`: a
 * click target without the underline, see `titleBlock`); `subtitleUrl` makes the
 * subtitle a click target as well (`clickTarget`); `titleSize` is its
 * Adaptive Card text size (default Medium). `ref` is the
 * entity's identifier (`{ text, url }`) shown large at the right of the header,
 * so the title and subtitle do not repeat it.
 * `style` is an Adaptive Card container style (`good`, `attention`,
 * `warning`, `accent`, `emphasis`) and conveys the state at a glance.
 * `badges` is a row of non-interactive status badges, `extraItems` are
 * appended after the facts. `actions` are bottom buttons (Action.OpenUrl).
 */
export function assembleCard({
  service,
  kind,
  glyph = null,
  style = 'emphasis',
  title,
  titleUrl,
  titleSize = 'Medium',
  titleAsAction = false,
  ref = null,
  subtitle,
  subtitleUrl = null,
  badges = [],
  stats = null,
  facts = [],
  extraItems = [],
  actions = [],
  fallbackText,
  headerExtra = [],
  factLayout = null,
}) {
  const items = [
    header(service, kind, glyph, ref, stats, headerExtra),
    // `title: null` is a card whose header already names it (no second heading).
    title === null ? null : titleBlock(title || subtitle || 'Update', titleUrl, { size: titleSize, asAction: titleAsAction }),
    // `subtitleUrl` makes the subtitle a click target, with the same look as without.
    subtitle && title ? clickTarget(textBlock(subtitle, { isSubtle: true, spacing: 'None', size: 'Small' }), subtitleUrl) : null,
    badgeRow(badges),
    ...(factLayout ? factLayout(factBlocks(facts)) : factBlocks(facts)),
    ...extraItems,
  ].filter(Boolean);

  const card = {
    $schema: ADAPTIVE_CARD_SCHEMA,
    type: 'AdaptiveCard',
    version: ADAPTIVE_CARD_VERSION,
    msteams: { width: 'Full' },
    body: [{ type: 'Container', style, bleed: false, items }],
  };
  const buttons = actions
    .map((a) => ({ title: str(a?.title), url: safeHttpUrl(a?.url) }))
    .filter((a) => a.title && a.url)
    .map((a) => ({ type: 'Action.OpenUrl', title: a.title, url: a.url }));
  if (buttons.length > 0) card.actions = buttons;
  if (fallbackText) card.fallbackText = str(fallbackText);
  return card;
}

/**
 * The header's label ("GitLab · Merge request"). With exact line counts it is
 * followed, in the same wrapping text block, by the compact "+added -removed":
 * adjacent coloured runs (Good and Attention) that also carry a textual sign, so
 * the meaning does not depend on colour. Only exact totals are shown: null,
 * missing or malformed counts leave the label alone instead of a made-up zero.
 */
function headerLabel(text, stats) {
  const isCount = (v) => Number.isInteger(v) && v >= 0;
  if (!stats || !isCount(stats.additions) || !isCount(stats.deletions)) {
    return textBlock(text, { size: 'Small', weight: 'Bolder', isSubtle: true });
  }
  const run = (value, extra = {}) => ({ type: 'TextRun', text: value, size: 'Small', weight: 'Bolder', ...extra });
  return {
    type: 'RichTextBlock',
    inlines: [
      run(text, { isSubtle: true }),
      run('  '),
      run(`+${stats.additions}`, { color: 'Good' }),
      run(' '),
      run(`\u2212${stats.deletions}`, { color: 'Attention' }),
    ],
  };
}

/**
 * Row of status badges: small coloured columns with a bold label. They show
 * state only; they are not buttons and carry no action.
 */
function badgeRow(badges) {
  const columns = badges
    .filter((b) => b && str(b.text))
    .map((b) => ({
      type: 'Column',
      width: 'auto',
      style: b.style || 'emphasis',
      bleed: false,
      items: [textBlock(b.text, { size: 'Small', weight: 'Bolder', color: b.color, spacing: 'None' })],
    }));
  if (columns.length === 0) return null;
  return { type: 'ColumnSet', spacing: 'Small', columns };
}

/**
 * Status emoji of a GitLab pipeline/job. This is the one mapping shared with
 * the regular (markdown) messages of the watcher.
 */
export function ciStatusEmoji(status) {
  switch (str(status).toLowerCase()) {
    case 'success':
    case 'passed':
      return '\u2705';
    case 'failed':
      return '\u274c';
    case 'running':
      return '\u23f3';
    case 'pending':
    case 'waiting_for_resource':
    case 'preparing':
    case 'created':
      return '\u23f1\ufe0f';
    case 'canceled':
    case 'cancelled':
      return '\u26a0\ufe0f';
    case 'skipped':
      return '\u23ed\ufe0f';
    case 'manual':
      return '\u2699\ufe0f';
    default:
      return '\ud83d\udd39';
  }
}

/** GitLab status icon (gitlab-icons.mjs) for a pipeline/job status, or null. */
export function ciStatusGlyph(status) {
  const s = str(status).toLowerCase();
  const icon = {
    success: 'status_success',
    passed: 'status_success',
    failed: 'status_failed',
    running: 'status_running',
    pending: 'status_pending',
    waiting_for_resource: 'status_pending',
    created: 'status_created',
    preparing: 'status_created',
    scheduled: 'status_created',
    canceled: 'status_canceled',
    cancelled: 'status_canceled',
    skipped: 'status_skipped',
    manual: 'status_manual',
  }[s];
  return icon ? { icon, label: `Pipeline ${s.replace(/_/g, ' ')}` } : null;
}

/**
 * GitLab merge request state icon, in GitLab's colours: open green, merged
 * purple, closed red, draft neutral. A draft never masks a merged or closed one.
 */
function mrGlyph(state, draft = false) {
  if (state === 'merged') return { icon: 'merge', label: 'Merged' };
  if (state === 'closed') return { icon: 'merge-request-close', label: 'Closed' };
  if (draft) return { icon: 'merge-request', label: 'Draft' };
  return { icon: 'merge-request-open', label: 'Open' };
}

/**
 * The GitLab-style state badge (pill with the state glyph and the state in
 * words) of a merge request: merged and closed win over a draft flag.
 */
export function mrStateBadge(state, draft = false) {
  if (state === 'merged') return MR_BADGES.merged;
  if (state === 'closed') return MR_BADGES.closed;
  return draft ? MR_BADGES.draft : MR_BADGES.open;
}

/**
 * Maps a GitLab pipeline/job status to its label. The status is shown by its
 * icon (see ciStatusIcon) and the label; the card itself stays neutral.
 */
export function ciStatusInfo(status) {
  switch (str(status).toLowerCase()) {
    case 'success':
    case 'passed':
      return { label: 'Passed' };
    case 'success_with_warnings':
    case 'warning':
      return { label: 'Passed with warnings' };
    case 'failed':
      return { label: 'Failed' };
    case 'canceled':
    case 'cancelled':
      return { label: 'Canceled' };
    case 'running':
      return { label: 'Running' };
    case 'pending':
    case 'created':
    case 'waiting_for_resource':
    case 'preparing':
    case 'scheduled':
    case 'manual':
    case 'skipped':
      return { label: str(status).replace(/_/g, ' ') };
    default:
      return { label: str(status) || 'Unknown' };
  }
}

/**
 * The GitLab status icon (an outlined circle: teal check, red cross, blue
 * running, orange exclamation mark, gray for the rest) of a pipeline/job
 * status; unknown statuses get the neutral question-mark icon.
 */
export function ciStatusIcon(status) {
  const key =
    {
      success: 'success',
      passed: 'success',
      success_with_warnings: 'warning',
      warning: 'warning',
      failed: 'failed',
      running: 'running',
      pending: 'pending',
      waiting_for_resource: 'pending',
      preparing: 'preparing',
      created: 'created',
      scheduled: 'scheduled',
      canceled: 'canceled',
      cancelled: 'canceled',
      skipped: 'skipped',
      manual: 'manual',
    }[str(status).toLowerCase()] || 'unknown';
  return CI_STATUS_ICONS[key];
}

/** A fact whose value follows the GitLab status icon of `status` (see factRow). */
function ciStatusFact(title, status, text) {
  const icon = ciStatusIcon(status);
  return [title, text, { logo: icon.url, alt: icon.alt }];
}

/** "Status (#id)" fact for a pipeline: the GitLab status icon, then the linked status. */
function pipelineFact(pipeline, known) {
  if (!pipeline) {
    // No pipeline: say "none" when GitLab was asked, "unknown" when the lookup failed, nothing when not asked.
    if (known === true) return ['Pipeline', '\ud83c\udfd7\ufe0f None'];
    if (known === false) return ['Pipeline', '\u2754 Unknown'];
    return null;
  }
  const status = str(pipeline.status);
  const id = pipeline.id ? `#${pipeline.id}` : '';
  if (!status) {
    // A pipeline without a known status reads "unknown", as in the regular messages.
    return ciStatusFact('Pipeline', '', mdLink(id ? `Unknown (${id})` : 'Unknown', pipeline.url));
  }
  const label = ciStatusInfo(status).label;
  const text = mdLink(id ? `${label} (${id})` : label, pipeline.url);
  return ciStatusFact('Pipeline', status, text);
}

/** "!42 Title" reference to a merge request, linked when its URL is known. */
function mrReference(mr) {
  if (!mr?.iid) return '';
  return mdLink(`!${mr.iid}${mr.title ? ` ${mr.title}` : ''}`, mr.url);
}

const tri = (value) => (value === true ? true : value === false ? false : null);

/**
 * GitLab merge request.
 * `state`: `open` (status update), `merged`, `closed`, `rebase` (rebase
 * required) or `rebased` (rebase resolved).
 *
 * `approved` and `autoMerge` are tri-state: true, false, or null/undefined
 * when the value was not retrieved. An open merge request always shows both
 * (unknown reads "Unknown", never "no"). `pipelineKnown`
 * (true/false/undefined) tells "no pipeline" from a failed lookup. The rebase fact
 * appears only while a rebase is required. Merged and closed merge requests
 * keep the details that are known. `draft` marks an open merge request as a
 * draft (neutral); it never masks a merged or closed one. `approveUrl` adds an "👍 Approve" button
 * to a live merge request, `mergeUrl` a "🔀 Merge" button next to it (open and
 * non-draft only) and `reopenUrl` a "🔄 Reopen" button to a closed one (never a
 * merged one); each opens a confirmation page (see src/approve.mjs) and never
 * acts by itself. `author` (a display name) adds an "Author" fact;
 * with a profile picture in `avatars` it is a picture row, otherwise plain text.
 */
export function buildMergeRequestCard(mr, { compact = false } = {}) {
  const state = mr.state || 'open';
  const live = state === 'open' || state === 'rebase' || state === 'rebased';
  const approved = tri(mr.approved);
  const autoMerge = tri(mr.autoMerge);
  const rebaseRequired = state === 'rebase' || (state !== 'rebased' && mr.needsRebase === true);
  const reason = mr.hasConflicts ? 'merge conflicts' : 'behind target branch';

  const draft = mr.draft === true && live;
  // The state is a GitLab-style badge image (see mrStateBadge); `trail` is the text next to it.
  const badge = mrStateBadge(state, draft);
  let trail = '';
  if (state === 'rebase') {
    trail = mr.hasConflicts ? '⚠️ Rebase required (merge conflicts)' : '⚠️ Rebase required';
  } else if (state === 'rebased') {
    trail = '✅ Rebased, up to date and conflict-free';
  }
  // The fact value is the readable state; a FactSet (no picture support) or a screen reader gets it as text.
  const statusLabel = [badge.alt, trail].filter(Boolean).join(' · ');

  const approvers = (mr.approvedBy || []).filter(Boolean);
  // The approval state is a pill image ("Approved", or "N of M Approvals" from the counts GitLab
  // reported); `approval` is its readable text twin, used where no image can be shown.
  const approvalState = { approved, approvalsGiven: mr.approvalsGiven, approvalsRequired: mr.approvalsRequired };
  let approval = '';
  let approvalPill = null;
  if (approved === true) {
    approval = approvers.length > 0 ? `👍 By ${approvers.join(', ')}` : '👍 Approved';
    approvalPill = approvalBadge(approvalState);
  } else if (live || (state === 'closed' && approved === false)) {
    approval = approved === false ? `⏳ ${approvalBadgeText(approvalState)}` : '❔ Unknown';
    approvalPill = approvalBadge(approvalState);
  }

  let autoMergeText = '';
  if (autoMerge === true) {
    // Who enabled it is not shown: it is almost always the author, which the card already says.
    autoMergeText = '🔀 Enabled';
  } else if (live) {
    autoMergeText = autoMerge === false ? '⏸️ Disabled' : '❔ Unknown';
  }

  let rebase = '';
  if (rebaseRequired && state !== 'merged') {
    // The merge status is not repeated: the status row already says where the merge request stands.
    rebase = `⚠️ Required: ${reason}`;
  }

  const author = str(mr.author);
  const jiraLabel = str(mr.jira?.key) || (safeHttpUrl(mr.jira?.url) ? (mr.jira?.tracker === 'youtrack' ? 'YouTrack issue' : 'Jira issue') : '');

  return assembleCard({
    service: 'gitlab',
    kind: 'Merge request',
    glyph: mrGlyph(state, draft),
    // The outer background stays neutral in every state; the state shows in the status row.
    style: 'emphasis',
    title: mr.title || 'Merge request',
    titleUrl: mr.url,
    // The merge request title is the card's main line: one step above the others,
    // and a click target rather than an underlined link.
    titleSize: 'Large',
    titleAsAction: true,
    ref: numericReference('!', mr.iid, mr.url),
    // No project line under the title: the repository icon in the header links to the project.
    subtitle: null,
    subtitleUrl: projectUrlOf(mr.url),
    // Both cards: a repository icon in the header, linking to the project.
    headerExtra: [repoIconColumn(projectUrlOf(mr.url))].filter(Boolean),
    factLayout: compact ? compactMrFacts : null,
    stats: mr.diffStats,
    facts: [
      ['Status', statusLabel, { badge, trail }],
      author ? personFact('Author', author, [author], mr.avatars, '', null, false, [], mr.profiles) : ['Author', ''],
      approved === true && approvers.length > 0
        ? // With the pill, the "👍 By" lead is not needed: the pill says what the people did.
          personFact('Approval', approval, approvers.map(str), mr.avatars, approvalPill ? '' : '👍 By', approvalPill, compact || approvers.length > 1, mr.approvedVia, mr.profiles)
        : approvalPill
          ? ['Approval', approval, { badge: approvalPill, trail: '' }]
          : ['Approval', approval],
      pipelineFact(mr.pipeline, mr.pipelineKnown),
      ['Rebase', rebase],
      compact ? (autoMergeText ? autoMergeFact(autoMerge) : null) : autoMergeRegularFact(autoMerge, autoMergeText),
      logoFact('Ticket', mdLink(jiraLabel, mr.jira?.url), mr.jira?.tracker === 'youtrack' ? 'youtrack' : 'jira'),
    ].filter(Boolean),
    actions: live
      ? [
          // Rebase first (it changes the head the others refer to), then approve, then merge.
          mr.rebaseUrl ? { title: '🔁 Rebase', url: mr.rebaseUrl } : null,
          mr.approveUrl ? { title: '👍 Approve', url: mr.approveUrl } : null,
          // Never on a draft, and only while the merge request is open (not "rebase required").
          mr.mergeUrl && !draft && state !== 'rebase' ? { title: '🔀 Merge', url: mr.mergeUrl } : null,
        ].filter(Boolean)
      : state === 'closed' && mr.reopenUrl
        ? [{ title: '🔄 Reopen', url: mr.reopenUrl }]
        : [],
    fallbackText: mr.fallbackText,
  });
}

/** GitLab CI job. */
export function buildJobCard(job) {
  const info = ciStatusInfo(job.status);
  return assembleCard({
    service: 'gitlab',
    kind: 'CI job',
    glyph: ciStatusGlyph(job.status),
    // The card stays neutral: the status shows as its icon and text, not as a background.
    style: 'emphasis',
    title: job.name || 'CI job',
    titleUrl: job.url,
    ref: numericReference('#', job.id, job.url),
    subtitle: job.project,
    facts: [
      ciStatusFact('Status', job.status, info.label),
      ['Stage', job.stage],
      ['Ref', job.ref],
      ['Duration', job.duration],
      ['Reason', job.status === 'failed' ? job.failureReason : ''],
      pipelineFact(job.pipeline),
      ['Merge request', mrReference(job.mr)],
    ].filter(Boolean),
    fallbackText: job.fallbackText,
  });
}

/** GitLab CI pipeline. */
export function buildPipelineCard(pipeline) {
  const info = ciStatusInfo(pipeline.status);
  return assembleCard({
    service: 'gitlab',
    kind: 'Pipeline',
    glyph: ciStatusGlyph(pipeline.status) || { icon: 'pipeline', label: 'Pipeline' },
    style: 'emphasis',
    // A pipeline has no name of its own: its project is the title, the ID sits in the header.
    title: pipeline.project || 'Pipeline',
    titleUrl: pipeline.url,
    ref: numericReference('#', pipeline.id, pipeline.url),
    facts: [
      ciStatusFact('Status', pipeline.status, info.label),
      ['Ref', pipeline.ref],
      ['Duration', pipeline.duration],
      ['YAML errors', pipeline.yamlErrors],
      ['Merge request', mrReference(pipeline.mr)],
    ].filter(Boolean),
    fallbackText: pipeline.fallbackText,
  });
}

const JIRA_TYPE_ICONS = {
  bug: '🐛',
  story: '📖',
  task: '📋',
  subtask: '📄',
  spike: '⚡',
  epic: '🏔️',
  improvement: '💡',
};

/** Status icon of a Jira issue, as in the regular messages. */
function jiraStatusIcon(status, category) {
  const cat = str(category).toLowerCase();
  const name = str(status).toLowerCase();
  if (cat === 'done' || name === 'done' || name === 'closed' || name === 'resolved') return '🟢';
  if (name.includes('review')) return '🟣';
  if (cat === 'indeterminate' || name.includes('progress') || name.includes('active')) return '🟡';
  return '⚪';
}

/** Priority icon of a Jira issue, as in the regular messages. */
function jiraPriorityIcon(priority) {
  const p = str(priority).toLowerCase();
  if (p.includes('high') || p.includes('blocker') || p.includes('critical')) return '🔴';
  if (p.includes('low') || p.includes('trivial')) return '🟢';
  return '🟡';
}

/** Jira or YouTrack issue (`issue.tracker` says which; Jira when absent). */
export function buildJiraIssueCard(issue) {
  const service = issue.tracker === 'youtrack' ? 'youtrack' : 'jira';
  const category = str(issue.statusCategory).toLowerCase();
  const name = str(issue.status).toLowerCase();
  let style = 'emphasis';
  if (category === 'done' || ['done', 'closed', 'resolved'].includes(name)) {
    style = 'good';
  } else if (category === 'indeterminate' || name.includes('progress') || name.includes('review') || name.includes('active')) {
    style = 'accent';
  }
  const type = issue.issueType || 'Task';
  const typeIcon = JIRA_TYPE_ICONS[str(type).toLowerCase()] || JIRA_TYPE_ICONS.task;
  const status = str(issue.status);
  const priority = issue.priority || 'None';

  return assembleCard({
    service,
    kind: `${typeIcon} ${type}`,
    style,
    title: issue.summary || `${SERVICES[service]} issue`,
    titleUrl: issue.url,
    ref: str(issue.key) ? { text: issue.key, url: issue.url } : null,
    facts: [
      ['Status', status ? `${jiraStatusIcon(status, category)} ${status}` : ''],
      ['Priority', `${jiraPriorityIcon(issue.priority)} ${priority}`],
      personFact('Assignee', issue.assignee || 'Unassigned', issue.assignee ? [str(issue.assignee)] : [], issue.avatars, '', null, false, [], issue.profiles),
    ],
    fallbackText: issue.fallbackText,
  });
}

// OpsGenie priority colours. Teams cards only offer a few theme colours, so
// the shades are approximated: P2 (orange) and P3 (amber) share the "warning"
// style and differ by their dot and label. Closed has precedence over the
// acknowledgement state.
const OPSGENIE_PRIORITIES = {
  P1: { dot: '🔴', style: 'attention', color: 'Attention' },
  P2: { dot: '🟠', style: 'warning', color: 'Warning' },
  P3: { dot: '🟡', style: 'warning', color: 'Warning' },
  P4: { dot: '🟢', style: 'good', color: 'Good' },
  P5: { dot: '⚪', style: 'emphasis', color: undefined },
};

const OPSGENIE_PRIORITY_ICONS = { P1: '🚨', P2: '🔥', P3: '⚠️', P4: 'ℹ️', P5: '🔹' };

/** OpsGenie priority badge: coloured dot and label (P1 red ... P5 subdued). */
export function opsGeniePriorityBadge(priority) {
  const label = str(priority) || 'P3';
  const spec = OPSGENIE_PRIORITIES[label.toUpperCase()] || { dot: '🔹', style: 'emphasis', color: undefined };
  return { text: `${spec.dot} ${label}`, style: spec.style, color: spec.color };
}

/** OpsGenie status badge: CLOSED (green, wins), SNOOZED (blue), ACK'D (amber) or OPEN (red). */
export function opsGenieStatusBadge(alert) {
  if (str(alert.status).toLowerCase() === 'closed') return { text: 'CLOSED', style: 'good', color: 'Good' };
  if (alert.snoozed) return { text: 'SNOOZED', style: 'accent', color: 'Accent' };
  if (alert.acknowledged) return { text: "ACK'D", style: 'warning', color: 'Warning' };
  return { text: 'OPEN', style: 'attention', color: 'Attention' };
}

/** OpsGenie alert. */
/**
 * The /oncall reply: one row per duty queue with the responders' pictures (initials without a photo) and names,
 * "Off-duty" for a queue with nobody on duty. `queues`: [{ label, people: [name], avatars: {name: dataUri} }].
 */
export function buildOnCallCard({ queues = [], fallbackText, provider = '' } = {}) {
  const facts = queues.map(({ label, people = [], avatars = {} }) =>
    people.length ? personFact(label, people.join(', '), people, avatars, '', null, people.length > 1) : [label, 'Off-duty'],
  );
  return assembleCard({ service: alertService(provider), kind: 'On-call', title: 'On-Call Responders', facts, fallbackText });
}

export function buildOpsGenieAlertCard(alert) {
  const closed = str(alert.status).toLowerCase() === 'closed';
  const priority = str(alert.priority) || 'P3';
  const id = str(alert.id);
  const subtitle = alert.tinyId ? `#${alert.tinyId}` : id ? `Alert ${id.slice(0, 8)}` : '';
  const statusIcon = closed ? '⚪' : '🟢';

  return assembleCard({
    service: alertService(alert.provider),
    kind: 'Alert',
    // The badges carry the colour: the container stays neutral so they stand out.
    style: 'emphasis',
    title: alert.message || 'Alert',
    titleUrl: alert.url,
    subtitle,
    badges: [opsGeniePriorityBadge(priority), opsGenieStatusBadge(alert)],
    facts: [
      ['Priority', `${OPSGENIE_PRIORITY_ICONS[priority.toUpperCase()] || '⚠️'} ${priority}`],
      ['Status', `${statusIcon} ${alert.status || 'open'} (${alert.acknowledged ? 'acknowledged' : 'unacknowledged'})`],
      personFact('Owner', alert.owner || 'Unassigned', alert.owner ? [str(alert.owner)] : [], alert.avatars, '', null, false, [], alert.profiles),
    ],
    fallbackText: alert.fallbackText,
  });
}

/** A date for a card in the configured time zone ("Tue 8 Dec, 09:00"), '' for none. */
export function cardTime(iso, timeZone = 'Europe/Berlin') {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(t);
  } catch {
    return new Date(t).toISOString().slice(0, 16).replace('T', ' ');
  }
}

/**
 * A new OpsGenie alert posted to a chat (the alert notices), kept up to date in place: the container turns red for
 * P1/P2, amber for P3, green once closed. `actions` are the buttons ({title, url}); the caller leaves out what does
 * not apply (no Acknowledge once acknowledged, nothing but the OpsGenie link once closed).
 */
export function buildOpsGenieNoticeCard(alert, { actions = [], timeZone = 'Europe/Berlin', avatars = {}, profiles = null } = {}) {
  const status = str(alert.status).toLowerCase() || 'open';
  const closed = status === 'closed';
  const priority = (str(alert.priority) || 'P3').toUpperCase();
  const report = alert.report || {};
  const who = (s) => str(s).replace(/@.*$/, '').split('.').map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
  const owner = str(alert.owner);
  // The state as a coloured line under the title: red open, amber acknowledged, blue snoozed, green closed.
  const [stateText, stateColor] = closed
    ? [`🟢 Closed${report.closedBy ? ` by ${who(report.closedBy)}` : ''}`, 'Good']
    : alert.snoozed
      ? ['🔵 Snoozed', 'Accent']
      : alert.acknowledged
        ? [`🟡 Acknowledged${report.acknowledgedBy ? ` by ${who(report.acknowledgedBy)}` : ''}`, 'Warning']
        : ['🔴 Open, not acknowledged yet', 'Attention'];
  const tags = (alert.tags || []).slice(0, 8).map(str).filter(Boolean);
  const description = str(alert.description).replace(/\s+\n/g, '\n');
  // The buttons sit in the card, under the state they change: Acknowledge green, Close red, links neutral.
  const buttons = actions
    .map((a) => ({ title: str(a?.title), url: safeHttpUrl(a?.url), style: a?.style }))
    .filter((a) => a.title && a.url)
    .map((a) => ({ type: 'Action.OpenUrl', title: a.title, url: a.url, ...(a.style ? { style: a.style } : {}) }));
  const extraItems = [
    description
      ? textBlock(description.length > 600 ? `${description.slice(0, 600)}…` : description, { size: 'Small', isSubtle: true, spacing: 'Medium', maxLines: 6 })
      : null,
    buttons.length ? { type: 'ActionSet', spacing: 'Medium', actions: buttons } : null,
  ].filter(Boolean);
  const card = assembleCard({
    service: alertService(alert.provider),
    kind: alert.queue ? `Alert · ${alert.queue}` : 'Alert',
    // Neutral, so the coloured badges and state line stand out (a red container would swallow them).
    style: 'emphasis',
    title: `${OPSGENIE_PRIORITY_ICONS[priority] || '⚠️'} ${alert.message || 'Alert'}`,
    titleUrl: alert.url,
    ref: alert.tinyId ? { text: `#${alert.tinyId}`, url: alert.url } : null,
    badges: [opsGeniePriorityBadge(priority), opsGenieStatusBadge(alert), alert.count > 1 ? { text: `${alert.count}×`, style: 'emphasis' } : null],
    facts: [
      owner ? personFact('Owner', who(owner), [who(owner)], avatars, '', null, false, [], profiles) : null,
      ['Source', str(alert.source)],
      ['Entity', str(alert.entity)],
      ['Created', cardTime(alert.createdAt, timeZone)],
      ['Tags', tags.join(', ')],
    ].filter(Boolean),
    extraItems,
    fallbackText: alert.fallbackText,
  });
  // The state line goes right under the badges.
  const items = card.body[0].items;
  const at = items.findIndex((i) => i.type === 'ColumnSet' && i.columns?.some((c) => c.style && c.items?.[0]?.text === opsGenieStatusBadge(alert).text));
  items.splice(at < 0 ? 2 : at + 1, 0, textBlock(stateText, { color: stateColor, weight: 'Bolder', size: 'Small', spacing: 'Small' }));
  return card;
}

/**
 * The on-call handover: who is on duty now (large, with pictures), who handed over, until when, and who is next.
 * `change` comes from the notifier: `{schedule: {label}, now: [{name}], before: [{name}], until, next: {name, start}}`.
 */
export function buildOnCallHandoverCard(change, { avatars = {}, timeZone = 'Europe/Berlin', scheduleUrl = '', fallbackText, provider = '' } = {}) {
  const now = (change.now || []).map((p) => str(p.name)).filter(Boolean);
  const before = (change.before || []).map((p) => str(p.name)).filter(Boolean);
  const label = str(change.schedule?.label) || 'On-call';
  // The Support rotation is "on support", the others "on call".
  const support = change.queue === 'support' || /support/i.test(label);
  const where = support ? 'support' : 'call';
  const title = now.length ? `${support ? '💼' : '📟'} ${now.join(' & ')} ${now.length > 1 ? 'are' : 'is'} now on ${where}` : `📴 Nobody is on ${where}`;
  // Names always next to their pictures (never pictures only).
  // One person per line: on-call names are long, and a flow of several people squeezes them on a phone.
  const people = (title, names) => {
    if (!names.length) return [title, 'Nobody'];
    const fact = personFact(title, names.join(', '), names, avatars, '', null, false);
    if (fact[2]) fact[2].stack = true;
    return fact;
  };
  return assembleCard({
    service: alertService(provider),
    kind: `On-call · ${label}`,
    style: now.length ? 'accent' : 'warning',
    title,
    titleUrl: safeHttpUrl(scheduleUrl) || undefined,
    subtitle: `Handover on the ${label} rotation`,
    facts: [
      // Both queues (on call and support) with who is on duty now; the changed one also says who it was before.
      ...(Array.isArray(change.overview) && change.overview.length
        ? change.overview.map((o) => people(str(o.label) || 'On call', (o.now || []).map((p) => str(p.name)).filter(Boolean)))
        : [people(support ? 'On support' : 'On call', now)]),
      people('Before', before),
      ['Until', cardTime(change.until, timeZone)],
      change.next ? ['Next', `${str(change.next.name)} · ${cardTime(change.next.start, timeZone)}`] : null,
    ].filter(Boolean),
    actions: scheduleUrl ? [{ title: '📅 Schedule', url: scheduleUrl }] : [],
    fallbackText,
  });
}

/** A clock time for a card in the configured time zone ("09:05"), '' for none. */
export function cardClock(iso, timeZone = 'Europe/Berlin') {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(t);
  } catch {
    return new Date(t).toISOString().slice(11, 16);
  }
}

/** A duration in minutes as "45 min", "1 h" or "1 h 30 min". */
export function cardDuration(minutes) {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
}

// The look of each phase of a meeting reminder: container, coloured state line.
const MEETING_PHASES = {
  soon: { style: 'accent', color: 'Accent' },
  live: { style: 'good', color: 'Good' },
  ended: { style: 'emphasis', color: 'Default' },
  cancelled: { style: 'warning', color: 'Warning' },
};

/** The deep link of a Teams chat thread ("19:meeting_...@thread.v2"), '' for none. */
export function teamsChatLink(threadId) {
  const id = str(threadId);
  return /^19:[^\s/?#]+$/.test(id) ? `https://teams.microsoft.com/l/chat/${encodeURIComponent(id)}/0` : '';
}

/**
 * A meeting reminder (src/meeting-notify.mjs), edited in place as the meeting goes on: blue while it is coming up,
 * green while it is live, grey once it ended, amber when it was cancelled. The start time sits large at the right of
 * the header; under the title a coloured line says how long until it starts (or that it is live); then badges
 * (Teams, series, tentative, organizer), the organizer with their picture, the attendees (pictures and names that
 * flow and wrap on a phone, then "+N more"), the room, and the Join and Chat buttons.
 * `now` is when the card is drawn (for "in 5 min").
 */
export function buildMeetingCard(meeting, { phase = 'soon', now = Date.now(), timeZone = 'Europe/Berlin', avatars = {}, profiles = null, fallbackText } = {}) {
  const look = MEETING_PHASES[phase] || MEETING_PHASES.soon;
  const start = Date.parse(meeting.startTime);
  const end = Date.parse(meeting.endTime);
  const from = cardClock(meeting.startTime, timeZone);
  const to = cardClock(meeting.endTime, timeZone);
  const minutes = Number.isFinite(start) && Number.isFinite(end) ? (end - start) / 60_000 : null;
  const day = (() => {
    try {
      return Number.isFinite(start) ? new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short' }).format(start) : '';
    } catch {
      return '';
    }
  })();
  const joinUrl = safeHttpUrl(meeting.joinUrl);
  const chatUrl = teamsChatLink(meeting.threadId);
  const online = Boolean(meeting.isOnlineMeeting || joinUrl);
  const left = Number.isFinite(start) ? Math.max(0, Math.round((start - now) / 60_000)) : null;
  const stateText = {
    soon: left === null ? '⏰ Coming up' : left <= 0 ? '⏰ Starting now' : `⏰ Starts in ${cardDuration(left)}`,
    live: `🔴 Live now${to ? ` · until ${to}` : ''}`,
    ended: `✔️ Ended${to ? ` at ${to}` : ''}`,
    cancelled: '🚫 Cancelled',
  }[phase] || '⏰ Coming up';
  const organizer = str(meeting.organizer?.name);
  const location = str(meeting.location);
  // Teams puts its own name in the location of an online meeting: that says nothing the badge does not.
  const room = location && !/^microsoft teams/i.test(location) ? location : '';
  const series = /occurrence|exception|seriesmaster/i.test(str(meeting.eventType));
  const guests = (meeting.attendees?.people || []).map((p) => str(p?.name)).filter(Boolean);
  const more = Math.max(0, (Number(meeting.attendees?.total) || 0) - guests.length);
  const open = phase === 'soon' || phase === 'live';
  const buttons = [
    open && joinUrl ? { type: 'Action.OpenUrl', title: phase === 'live' ? '🎥 Join now' : '🎥 Join', url: joinUrl, style: 'positive' } : null,
    chatUrl ? { type: 'Action.OpenUrl', title: '💬 Meeting chat', url: chatUrl } : null,
  ].filter(Boolean);
  const card = assembleCard({
    service: 'calendar',
    kind: phase === 'live' ? 'Meeting · live' : 'Meeting',
    style: look.style,
    title: str(meeting.subject) || '(No subject)',
    titleUrl: open ? joinUrl : undefined,
    titleSize: 'Large',
    ref: from ? { text: from, url: open ? joinUrl : null } : null,
    subtitle: [day, from && to ? `${from} – ${to}` : from, minutes !== null ? cardDuration(minutes) : ''].filter(Boolean).join(' · '),
    badges: [
      online ? { text: '🎥 Teams', style: 'accent', color: 'Accent' } : null,
      series ? { text: '🔁 Series', style: 'emphasis' } : null,
      meeting.myResponse === 'Tentative' ? { text: '❔ Tentative', style: 'warning', color: 'Warning' } : null,
      meeting.isOrganizer ? { text: '👑 Yours', style: 'emphasis' } : null,
    ],
    facts: [
      organizer && !meeting.isOrganizer ? personFact('Organizer', organizer, [organizer], avatars, '', null, false, [], profiles) : null,
      guests.length ? personFact('Attendees', guests.join(', '), guests, avatars, '', null, false, [], profiles) : null,
      !guests.length && more ? ['Attendees', `👥 ${more}`] : null,
      room ? ['Where', `📍 ${room}`] : null,
    ].filter(Boolean),
    extraItems: [
      guests.length && more ? textBlock(`👥 +${more} more`, { size: 'Small', isSubtle: true, spacing: 'Small' }) : null,
      buttons.length ? { type: 'ActionSet', spacing: 'Medium', actions: buttons } : null,
    ].filter(Boolean),
    fallbackText,
  });
  // The state line goes right under the subtitle, in the phase's colour.
  const items = card.body[0].items;
  items.splice(Math.min(3, items.length), 0, textBlock(stateText, { color: look.color, weight: 'Bolder', size: phase === 'live' ? 'Medium' : 'Default', spacing: 'Small' }));
  return card;
}

/** Confluence page. */
export function buildConfluencePageCard(page) {
  const space = page.spaceName ? `${page.spaceName}${page.spaceKey ? ` (${page.spaceKey})` : ''}` : page.spaceKey;
  return assembleCard({
    service: 'confluence',
    kind: 'Page',
    style: 'emphasis',
    title: page.title || 'Confluence page',
    titleUrl: page.url,
    facts: [
      ['Space', space],
      ['Edited by', page.author],
    ],
    fallbackText: page.fallbackText,
  });
}

/**
 * The text rows of a preview: padded line numbers and a `>` gutter on the
 * requested lines (always, with or without context lines around them), so they
 * stand out even where no colour is shown (markdown, plain card).
 */
function previewRows(preview) {
  const lines = preview.lines;
  const width = String(lines.at(-1)?.n ?? preview.endLine).length;
  const marked = lines.some((l) => l.requested === true);
  const rows = lines.map((l) => `${marked ? (l.requested === true ? '> ' : '  ') : ''}${String(l.n).padStart(width, ' ')}  ${l.text}`);
  return { rows, width, marked };
}

/** Markdown of a code preview (the regular message and the card's fallback): header, link, fenced lines. */
export function formatCodePreviewMarkdown(preview) {
  const esc = (t) =>
    String(t ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  const range =
    preview.startLine === preview.endLine ? `L${preview.startLine}` : `L${preview.startLine}-${preview.endLine}`;
  const { rows } = previewRows(preview);
  // The fence is longer than any backtick run in the code, so the code cannot close it.
  const longestRun = Math.max(0, ...(rows.join('\n').match(/`+/g) || []).map((r) => r.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  const note = preview.truncated
    ? `\n\n_Showing ${preview.endLine - preview.startLine + 1} of ${preview.requestedEndLine - preview.startLine + 1} lines_`
    : '';
  return (
    `💻 **${esc(preview.path)}** (${range}) • ${esc(preview.project)} @ ${esc(preview.ref)}\n\n` +
    `🔗 [${esc(preview.path)}#${range}](${preview.url})\n\n` +
    `${fence}\n${rows.join('\n')}\n${fence}${note}`
  );
}

/**
 * GitLab code reference: the lines of a file a link points at. `preview` is the
 * result of GitLabClient.getBlobPreview; the lines keep their numbers.
 */
export function buildCodePreviewCard(preview) {
  const range =
    preview.startLine === preview.endLine ? `L${preview.startLine}` : `L${preview.startLine}-${preview.endLine}`;
  const { rows, width, marked } = previewRows(preview);
  const items = [highlightedCodeBlock(preview, width, marked) ?? codeBlock(rows, marked ? preview.lines.map((l) => l.requested === true) : null)];
  if (preview.truncated) {
    items.push(
      textBlock(`Showing ${preview.endLine - preview.startLine + 1} of ${preview.requestedEndLine - preview.startLine + 1} lines`, {
        isSubtle: true,
        size: 'Small',
      })
    );
  }
  return assembleCard({
    service: 'gitlab',
    kind: 'Code',
    style: 'emphasis',
    title: `${preview.path} (${range})`,
    titleUrl: preview.url,
    subtitle: `${preview.project} @ ${preview.ref}`,
    extraItems: items,
    fallbackText: preview.fallbackText,
  });
}

// ---------------------------------------------------------------------------
// Command reply cards
//
// The structured replies of the commands (/mrs, /whois, /whereis, /alerts,
// /sprint, ...) are formatted as markdown by the regular formatters. The card
// is generated from that same markdown, so every field of the regular reply
// reaches the card and the regular output stays untouched.
// ---------------------------------------------------------------------------

/**
 * Largest rich message (bytes on the wire, including the fallback copy of the
 * markdown and the escaping of the `cards` property, see richMessageWireBytes);
 * a bigger one falls back to the full regular markdown.
 */
export const MAX_CARD_BYTES = 24000;

/**
 * Replaces contact mentions (`@[Name](mri)`) by the bold name, and drops a
 * mention that only repeats a bold name next to it. A card must not ping
 * people for a status reply.
 */
export function stripMentionMarkup(markdown) {
  return String(markdown ?? '')
    .replace(/(\*\*([^*]+)\*\*) \(@\[\2\]\([^)\s]+\)\)/g, '$1')
    .replace(/@\[([^\]]+)\]\((?!https?:)([^)\s]+)\)/g, '**$1**');
}

/** HTML entities the regular formatters escape for Teams HTML (`escapeHtml`); a card shows text as is. */
function unescapeEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Card text: mention markup removed, code spans shown as plain text (cards do not render them). */
function cardText(markdown) {
  return unescapeEntities(stripMentionMarkup(markdown).replace(/`([^`\n]*)`/g, '$1'));
}

const BULLET_RE = /^(\s*)(?:([-•*])|(\d+)\.)\s+(.*)$/;
const FACT_RE = /^(?:([^\s[\]*_`A-Za-z0-9]+)\s+)?\*\*([^*]+)\*\*:\s*(.*)$/;
const LEADING_EMOJI_RE = /^[\p{Extended_Pictographic}[]/u;

/**
 * A nested row: a fixed-width spacer column next to the content, so the
 * hierarchy does not depend on leading spaces (which Teams collapses). The
 * explicit sub-bullet marker keeps it readable even without the spacer.
 */
function indentedRow(block, indent) {
  const level = Math.min(3, Math.max(1, Math.round(indent / 2)));
  return {
    type: 'ColumnSet',
    spacing: 'None',
    columns: [
      { type: 'Column', width: `${level * 16}px`, items: [{ type: 'TextBlock', text: '\u00a0', size: 'Small', spacing: 'None' }] },
      { type: 'Column', width: 'stretch', items: [block] },
    ],
  };
}

function parseBullet(line) {
  const m = BULLET_RE.exec(line);
  if (!m) return null;
  return { indent: m[1].replace(/\t/g, '  ').length, ordered: m[3] !== undefined, number: m[3], body: m[4].trim() };
}

/**
 * Builds a card from a markdown reply made of a head line, optional
 * paragraphs and bullet lists. Returns null when there is nothing list-like to
 * show (the caller then sends the plain markdown).
 *
 * - The first line becomes the title (inline links kept).
 * - A run of `- icon **Label**: value` bullets becomes a fact set.
 * - Any other bullet becomes one compact row (links and status emojis kept);
 *   indented bullets become indented rows below their parent.
 * - Paragraphs stay paragraphs, `_notes_` become small subtle notes.
 */
export function buildMarkdownCard(markdown, { service, kind, style = 'emphasis', fallbackText } = {}) {
  const lines = String(markdown ?? '').split('\n');
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) return null;

  const title = cardText(lines[first])
    .replace(/\*\*/g, '')
    .replace(/^[^\p{L}\p{N}[(#@!]+/u, '')
    .replace(/:\s*$/, '')
    .trim();
  if (!title) return null;

  const { items, bullets } = markdownBodyItems(lines, first + 1);
  if (bullets === 0) return null;
  return assembleCard({ service, kind, style, title, extraItems: items, fallbackText });
}

/**
 * Escapes what a TextBlock would interpret as markdown, for verbatim (code)
 * lines, and keeps the indentation: Teams collapses plain leading spaces.
 */
function verbatimText(line) {
  return preserveWhitespace(line.replace(/([\\*_[\]`])/g, '\\$1'));
}

/**
 * A fenced code block: one monospace line per row, so the layout (indentation,
 * grids, command output) survives; cards do not render markdown fences.
 */
function codeBlock(codeLines, highlighted = null) {
  return codeContainer(
    codeLines.map((line, index) => highlighted?.[index] ? {
      type: 'RichTextBlock',
      spacing: 'None',
      inlines: [{ type: 'TextRun', text: preserveWhitespace(line), fontType: 'Monospace', size: 'Small' }],
    } : {
      type: 'TextBlock',
      text: verbatimText(line),
      wrap: true,
      fontType: 'Monospace',
      size: 'Small',
      spacing: 'None',
    }),
    highlighted
  );
}

/**
 * Teams controls highlight colors; the shared background avoids per-section
 * container padding while inline highlights mark the requested rows.
 */
function codeContainer(rows, highlighted) {
  return {
    type: 'Container',
    style: 'default',
    spacing: 'Small',
    items: rows.map((row, index) => {
      if (!highlighted?.[index]) return row;
      if (row.type === 'RichTextBlock') {
        return { ...row, inlines: row.inlines.map((run) => ({ ...run, highlight: true })) };
      }
      return {
        type: 'RichTextBlock',
        spacing: 'None',
        inlines: [{ type: 'TextRun', text: row.text, fontType: 'Monospace', size: 'Small', highlight: true }],
      };
    }),
  };
}

/**
 * Largest highlighted code block (JSON bytes). Every styled token is a run of
 * its own, and a card has to fit MAX_CARD_BYTES on the wire together with its
 * header and fallback text (a card that does not fit is sent as plain
 * markdown), so a bigger block drops the colour of the less useful token types
 * and, as a last resort, stays plain.
 */
export const MAX_HIGHLIGHTED_CODE_BYTES = 14000;

/**
 * The code of a preview as a syntax-highlighted block: one RichTextBlock per
 * line whose runs carry the token colours. Null (plain block) when the file
 * type is not recognized or even the lightest highlighting is too large.
 */
function highlightedCodeBlock(preview, numberWidth, marked = false) {
  const language = languageForPath(preview.path);
  const tokenized = language ? tokenizeLines(preview.lines.map((l) => expandTabs(l.text)), language) : null;
  if (!tokenized) return null;
  for (const types of HIGHLIGHT_LEVELS) {
    const block = codeContainer(
      preview.lines.map((l, idx) =>
        highlightedRow({ number: l.n, requested: marked && l.requested === true }, restrictTokens(tokenized[idx], types), numberWidth)
      ),
      marked ? preview.lines.map((l) => l.requested === true) : null
    );
    if (Buffer.byteLength(JSON.stringify(block)) <= MAX_HIGHLIGHTED_CODE_BYTES) return block;
  }
  return null;
}

/**
 * Card items for the markdown lines from `from` on (see buildMarkdownCard for
 * the rules), plus fenced code blocks and `#` headings. `bullets` counts the
 * list rows, which is what makes a text "list-like".
 */
function markdownBodyItems(lines, from) {
  const nextNonEmpty = (start) => {
    for (let k = start; k < lines.length; k += 1) if (lines[k].trim()) return lines[k];
    return null;
  };

  const items = [];
  let bullets = 0;
  let i = from;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    if (/^\s*```/.test(line)) {
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        code.push(lines[i]);
        i += 1;
      }
      i += 1; // closing fence (or the end of an unterminated block)
      if (code.length > 0) items.push(codeBlock(code));
      continue;
    }
    const bullet = parseBullet(line);
    if (!bullet) {
      const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
      const text = heading ? `**${cardText(heading[1]).replace(/\*\*/g, '')}**` : cardText(line.trim());
      const upcoming = nextNonEmpty(i + 1);
      if (/^_[^_].*_$/.test(text) || /^\*[^*].*\*$/.test(text)) {
        items.push(textBlock(text, { isSubtle: true, size: 'Small', spacing: 'Small' }));
      } else {
        items.push(textBlock(text, { spacing: upcoming && parseBullet(upcoming) ? 'Medium' : 'Small' }));
      }
      i += 1;
      continue;
    }

    // A run of top-level unordered bullets, possibly all facts.
    if (bullet.indent === 0 && !bullet.ordered) {
      const run = [];
      let j = i;
      while (j < lines.length) {
        const b = parseBullet(lines[j]);
        if (!b || b.indent !== 0 || b.ordered) break;
        run.push(b);
        j += 1;
      }
      const facts = run.map((b) => FACT_RE.exec(b.body));
      if (facts.every(Boolean)) {
        items.push(...factSets(facts.map((m) => [`${m[1] ? `${m[1]} ` : ''}${m[2]}`, cardText(m[3]).replace(/\*\*/g, '')])));
        bullets += run.length;
        i = j;
        continue;
      }
    }

    const body = cardText(bullet.body);
    let text;
    if (bullet.ordered) text = `${bullet.number}. ${body}`;
    else if (bullet.indent > 0) text = LEADING_EMOJI_RE.test(body) ? body : `◦ ${body}`;
    else text = LEADING_EMOJI_RE.test(body) ? body : `• ${body}`;
    if (bullet.indent > 0) {
      items.push(indentedRow(textBlock(text, { size: 'Small', spacing: 'None' }), bullet.indent));
    } else {
      items.push(textBlock(text, { spacing: 'Small' }));
    }
    bullets += 1;
    i += 1;
  }
  return { items, bullets };
}

// ---------------------------------------------------------------------------
// Merge request list (/mrs)
// ---------------------------------------------------------------------------

// State of a listed merge request: the compact GitLab glyph (gitlab-icons-small.mjs),
// the readable label and, for the image-free variant, an emoji.
const MR_LIST_STATES = {
  open: { icon: 'merge-request-open', label: 'Open', emoji: '\u{1F7E2}' },
  draft: { icon: 'merge-request', label: 'Draft', emoji: '\u{1F4DD}' },
  merged: { icon: 'merge', label: 'Merged', emoji: '\u{1F7E3}' },
  closed: { icon: 'merge-request-close', label: 'Closed', emoji: '\u{1F534}' },
};

// Merge readiness that no other element of a row shows (CI has its icon,
// rebase and conflicts their badges): ready to merge, needs review, checking.
const MR_LIST_READINESS = {
  '✅': 'ready to merge',
  '\u{1F440}': 'needs review',
  '\u{1F504}': 'checking',
};

/** State of a listed merge request. Draft never masks a merged or closed one. */
export function mrListState({ state, draft } = {}) {
  const s = str(state).toLowerCase();
  if (s === 'merged') return 'merged';
  if (s === 'closed') return 'closed';
  return draft ? 'draft' : 'open';
}

/** Escapes what a TextBlock would read as markdown in plain text (titles). */
function escapeMarkdownText(text) {
  return text.replace(/[\\*_`[\]]/g, (c) => `\\${c}`);
}

const LIST_ICON_PX = '16px';

/** One image (or, without images, one emoji) in a fixed-width column; an empty one keeps the columns aligned. */
function listIconColumn(glyph, { images, emoji }) {
  const item =
    images && glyph && GITLAB_ICONS_SMALL[glyph.icon]
      ? { type: 'Image', url: GITLAB_ICONS_SMALL[glyph.icon], altText: glyph.label, width: LIST_ICON_PX, height: LIST_ICON_PX }
      : textBlock(images ? ' ' : emoji || ' ', { size: 'Small', spacing: 'None' });
  return { type: 'Column', width: images ? LIST_ICON_PX : 'auto', items: [item] };
}

/**
 * The small meta line of a list row. Without CI icons (or without CI status) it
 * is one text with the CI status as its emoji. With `ciIcons` the CI status is
 * the GitLab status icon, 16px like the state glyph, in its own column in front
 * of one text that starts with the CI label ("CI passed") and carries every
 * other fact after it. The icon comes first and the text takes all the rest of
 * the width, so a long author name or Jira key wraps instead of squeezing a
 * column. `before` is what precedes the CI status in the plain line ("Open",
 * the author), `ci` its label or '', `after` what follows (Jira, badges, readiness).
 */
function mrListMetaLine({ before, ci, after, ciStatus, ciIcons, authorChip = null }) {
  const small = { size: 'Small', isSubtle: true, spacing: 'None' };
  if (authorChip) {
    // The author leads the line as `<picture> <name>` (flat items, so rows stay small on the wire and the
    // picture can never be stranded from the name by a long trail), then the CI status and the rest.
    const icon = ciIcons && ci ? ciStatusIcon(ciStatus) : null;
    const rest = [ci && (icon ? ci : `${ciStatusEmoji(ciStatus)} ${ci}`), ...before.slice(0, -1), ...after].filter(Boolean).join(' \u00b7 ');
    const items = personChipItems(authorChip, { textStyle: small, trail: '\u00b7' });
    if (icon) items.push({ type: 'Image', url: icon.url, altText: icon.alt, width: LIST_ICON_PX, height: LIST_ICON_PX });
    if (rest) items.push(textBlock(rest, small));
    return {
      type: 'Container',
      spacing: 'None',
      layouts: [{ type: 'Layout.Flow', horizontalItemsAlignment: 'Left', verticalItemsAlignment: 'Center', columnSpacing: 'Small', rowSpacing: 'None' }],
      items,
    };
  }
  if (!ciIcons || !ci) {
    return textBlock([...before, ci && `${ciStatusEmoji(ciStatus)} ${ci}`, ...after].filter(Boolean).join(' \u00b7 '), small);
  }
  const icon = ciStatusIcon(ciStatus);
  return {
    type: 'ColumnSet',
    spacing: 'None',
    columns: iconTextColumns({
      icon: { type: 'Image', url: icon.url, altText: icon.alt, width: LIST_ICON_PX, height: LIST_ICON_PX },
      iconWidth: LIST_ICON_PX,
      content: textBlock([ci, ...before, ...after].join(' \u00b7 '), small),
    }),
  };
}

/**
 * One merge request as a compact row: the GitLab state glyph (an emoji
 * without images), the linked reference and title, and one meta line. The CI
 * status is the GitLab status icon of the other cards (the emoji without
 * images) with its label. With `avatars`, a row whose author has a picture (`row.avatar`, a
 * data URI) shows the author as `<picture> <name>` (personChip), 18px like on the other cards.
 */
function mrListRow(row, { images, ciIcons, avatars = false }) {
  const state = MR_LIST_STATES[row.state] || MR_LIST_STATES.open;
  const ciLabel = row.ciStatus ? `CI ${ciStatusInfo(row.ciStatus).label.toLowerCase()}` : '';
  const readiness = MR_LIST_READINESS[row.statusEmoji];
  const author = cardText(row.author || '').replace(/\*\*/g, '');
  const jira = row.jira?.key ? `\u{1F3AB} ${mdLink(row.jira.key, row.jira.url)}` : '';
  const before = [state.label, author].filter(Boolean);
  const after = [jira, ...(row.badges || []).map((b) => cardText(b)), readiness && `${row.statusEmoji} ${readiness}`].filter(Boolean);

  const title = `${mdLink(row.ref, row.url)} ${escapeMarkdownText(str(row.title))}`.trim();
  const columns = [
    listIconColumn({ icon: state.icon, label: state.label }, { images, emoji: state.emoji }),
    {
      type: 'Column',
      width: 'stretch',
      items: [
        textBlock(title, { weight: 'Bolder' }),
        mrListMetaLine({
          before,
          ci: ciLabel,
          after,
          ciStatus: row.ciStatus,
          ciIcons,
          authorChip: avatars && author && isImageDataUri(row.avatar) ? { name: author, avatar: row.avatar } : null,
        }),
      ],
    },
  ];
  return { type: 'ColumnSet', spacing: 'Small', columns };
}

/** Rows grouped by project, in order of first appearance. */
function groupRowsByProject(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = str(row.project);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups].map(([project, items]) => ({ project, rows: items }));
}

/**
 * Card for the merge request list (`/mrs`): a title, then per section a
 * heading and, per project, a project heading with its merge requests
 * indented below it (a spacer column, not whitespace). Each row shows the
 * GitLab state glyph (open, draft, merged, closed), the linked reference and
 * title, and one meta line with the readable state, author, CI status, Jira
 * ticket and the approval, rebase and auto-merge badges of the regular list. Nothing is left out: the sections,
 * rows and notes are the ones of the regular markdown list.
 *
 * `images: false` swaps the state glyph images for emojis: a list repeats
 * the glyph once per row, and a card is limited in size (MAX_CARD_BYTES), so a
 * long list needs the lighter form.
 *
 * `ciIcons: false` keeps the state glyph images but writes the CI status as its
 * emoji: each CI icon costs about as much as a state glyph, so it is the first
 * thing a long list gives up (default: the value of `images`).
 *
 * `avatars: true` adds the author pictures the rows carry (see mrListRow); the
 * caller decides which rows get one, as a card is limited in size.
 *
 * `part` is `[index, total]` for one card of a list that needs several (the
 * label says which); the caller gives each card its own sections.
 *
 * `title`/`heading`/`note` are the markdown of the regular list. Returns null
 * without any row.
 */
export function buildMrListCard({ title, sections, images = true, ciIcons = images, avatars = false, part = null, fallbackText } = {}) {
  const usable = (sections || []).filter((sec) => (sec.rows || []).length > 0);
  if (usable.length === 0) return null;
  const clean = (text) =>
    cardText(text)
      .replace(/\*\*/g, '')
      .replace(/:\s*$/, '')
      .trim();
  const headTitle = clean(title).replace(/^[^\p{L}\p{N}[(#@!]+/u, '');

  const items = [];
  for (const sec of usable) {
    if (sec.heading) items.push(textBlock(`**${clean(sec.heading)}**`, { spacing: 'Medium' }));
    for (const group of groupRowsByProject(sec.rows)) {
      const rows = group.rows.map((row) => mrListRow(row, { images, ciIcons, avatars }));
      if (!group.project) {
        items.push(...rows);
        continue;
      }
      items.push(textBlock(`**${escapeMarkdownText(group.project)}**`, { size: 'Small', spacing: 'Medium' }));
      items.push({
        type: 'ColumnSet',
        spacing: 'None',
        columns: [
          { type: 'Column', width: '16px', items: [textBlock(' ', { size: 'Small', spacing: 'None' })] },
          { type: 'Column', width: 'stretch', items: rows },
        ],
      });
    }
    if (sec.note) items.push(textBlock(cardText(sec.note), { isSubtle: true, size: 'Small', spacing: 'Small' }));
  }
  return assembleCard({
    service: 'gitlab',
    kind: part && part[1] > 1 ? `Merge requests ${part[0]}/${part[1]}` : 'Merge requests',
    title: headTitle,
    extraItems: items,
    fallbackText,
  });
}

// Kind label and container colour of a generic reply, from its leading emoji.
const REPLY_TONES = [
  [/^(?:❌|⛔|🚫|🚨)/u, { kind: 'Error', style: 'attention' }],
  [/^(?:⚠️?)/u, { kind: 'Warning', style: 'warning' }],
  [/^(?:✅|✔️?)/u, { kind: 'Done', style: 'good' }],
];

/**
 * Card for any reply of the bot (help, status, errors, acknowledgements,
 * admin notices, command output): the markdown is shown in full, nothing is
 * left out. Text with a head line and a list gets the head line as the title
 * (same layout as the command cards); everything else is a header plus the
 * paragraphs, lists and code blocks of the text. The container colour follows
 * a leading status emoji (error, warning, done).
 *
 * `part` is `[index, total]` for one card of a text that had to be split.
 * Never returns null for non-empty text.
 */
export function buildReplyCard(markdown, { part = null, fallbackText } = {}) {
  const text = String(markdown ?? '').trim();
  if (!text) return null;
  const tone = REPLY_TONES.find(([re]) => re.test(text))?.[1] || {};
  const kind = part && part[1] > 1 ? `${part[0]}/${part[1]}` : tone.kind;
  const style = tone.style || 'emphasis';

  if (!part || part[0] === 1) {
    const listCard = buildMarkdownCard(text, { service: 'bot', kind, style, fallbackText });
    if (listCard) return listCard;
  }
  const { items } = markdownBodyItems(text.split('\n'), 0);
  return assembleCard({
    service: 'bot',
    kind,
    style,
    title: items.length === 0 ? cardText(text) : '',
    extraItems: items,
    fallbackText,
  });
}

/**
 * Splits a markdown text into parts that each fit a card, in order, losing
 * nothing. `fits(partMarkdown)` tells whether one part still fits (the caller
 * measures the card on the wire). Lines are packed greedily; a part ends at a
 * blank line when one is close, a code block cut in two is closed and reopened
 * so each part stays well-formed, and a single line too long for a card is cut
 * into pieces (never inside a surrogate pair). At most `maxParts` parts are
 * returned: the rest is dropped with a note on the last part (the one case
 * where text is not shown in full); that part is measured with the note, so it
 * still fits.
 *
 * The size of a part is found by doubling then bisecting the number of lines
 * (about 2 log n `fits` calls per part), and the text after the last part is
 * only counted, never measured: the work is bounded by the output kept, not by
 * the size of the input.
 */
export function splitMarkdownForCards(markdown, fits, { maxParts = 10 } = {}) {
  const lines = String(markdown ?? '').trim().split('\n');
  const isFence = (line) => /^\s*```/.test(line);
  // parity[j]: a code block is open before line j.
  let parity = [];
  const recomputeParity = (from) => {
    for (let j = from; j < lines.length; j += 1) parity[j + 1] = parity[j] !== isFence(lines[j]);
  };
  parity = [false];
  recomputeParity(0);
  const hasContent = (list) => list.some((l) => l.trim() && !isFence(l));

  // Markdown of lines [from, from + count): reopens a block open at `from`, closes one open at the end.
  const render = (from, count, last = lines[from + count - 1]) => {
    const body = lines.slice(from, from + count - 1);
    body.push(last);
    const open = isFence(last) ? !parity[from + count - 1] : parity[from + count - 1];
    return [...(parity[from] ? ['```'] : []), ...body, ...(open ? ['```'] : [])].join('\n');
  };
  const largestFit = (from, measure) => {
    const max = lines.length - from;
    let good = 0;
    let probe = 1;
    while (probe <= max && measure(from, probe)) {
      good = probe;
      probe *= 2;
    }
    let bad = Math.min(probe, max + 1);
    while (bad - good > 1) {
      const mid = (good + bad) >> 1;
      if (measure(from, mid)) good = mid;
      else bad = mid;
    }
    return good;
  };
  // Longest prefix of `text` that fits, cut between code points (never inside a surrogate pair).
  const largestHead = (text, measure) => {
    const points = Array.from(text);
    let good = 0;
    let bad = points.length + 1;
    while (bad - good > 1) {
      const mid = (good + bad) >> 1;
      if (measure(points.slice(0, mid).join(''))) good = mid;
      else bad = mid;
    }
    return points.slice(0, good).join('').length;
  };

  const parts = [];
  let i = 0;
  while (i < lines.length && parts.length < maxParts) {
    const lastPart = parts.length === maxParts - 1;
    // The last part is measured with the note it may need (an upper bound of it).
    const measure = (from, count) => fits(render(from, count) + (lastPart && from + count < lines.length ? truncationNote(lines.length - from) : ''));
    let count = largestFit(i, measure);
    if (count === 0) {
      // The line alone is too long: keep the largest head that fits, queue the rest.
      const line = lines[i];
      const head = largestHead(line, (text) => fits(render(i, 1, text) + (lastPart ? truncationNote(lines.length - i) : '')));
      if (head === 0) {
        // Not even one character fits (pathological fits): stop instead of looping forever.
        break;
      }
      parts.push(render(i, 1, line.slice(0, head)));
      if (head < line.length) {
        lines[i] = line.slice(head);
        recomputeParity(i);
      } else {
        i += 1;
      }
      continue;
    }
    let skip = 0;
    if (i + count < lines.length && !parity[i + count]) {
      // Prefer to end at a blank line when one is close.
      for (let k = count - 1; k >= Math.max(1, count - 8); k -= 1) {
        if (!lines[i + k].trim()) {
          count = k;
          skip = 1;
          break;
        }
      }
    }
    const text = render(i, count);
    if (hasContent(lines.slice(i, i + count))) parts.push(text);
    i += count + skip;
    // The blank lines at the start of the next part are dropped.
    while (i < lines.length && !lines[i].trim() && !parity[i]) i += 1;
  }
  if (i < lines.length && parts.length > 0) {
    // Normally measured into the last part already; stopping early (not one more character
    // fits) skips that, so only add the note where it stays within the budget.
    const withNote = parts[parts.length - 1] + truncationNote(lines.length - i);
    if (fits(withNote)) parts[parts.length - 1] = withNote;
  }
  return parts;
}

function truncationNote(n) {
  return `\n\n_Output truncated: ${n} more line${n === 1 ? '' : 's'} not shown._`;
}
