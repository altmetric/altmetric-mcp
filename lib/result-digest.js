// A readable index of what a result contains, rendered into the text block.
//
// The full payload only ever travels in `structuredContent`, and a client that
// forwards just the `content` blocks leaves the model with counts and nothing
// it can name: "Total sources: 6" without the six accounts. Serialising the
// whole payload into text as well would answer that, but it doubles every
// result against a token budget that is already the binding limit, so this
// renders one line per item with the fields a reader needs - who, when, where,
// how many - at a fraction of the size.
//
// Upstream strings reach the model as prose here, so every one of them goes
// through sanitizeUpstreamText first (see lib/output-guard.js); the raw values
// remain available in structuredContent.

import { sanitizeUpstreamText, UNTRUSTED_MARKER } from './output-guard.js';

// Bounds a digest for endpoints that return thousands of rows (explore_journals
// aggregates every matching journal into one page). The size guard trims the
// data itself; this keeps the digest proportionate in the meantime.
const MAX_DIGEST_ITEMS = 100;
const MAX_FIELD_LEN = 120;
const MAX_POST_AUTHORS = 5;

// Every field lands on a single line of a list the model reads, so collapse
// whitespace before anything else: a newline inside an upstream title or
// account name would otherwise split one item across two lines, letting that
// text pose as a further result or as one of our own truncation notes.
function clean(value) {
  if (value === null || value === undefined || value === '') return null;
  const collapsed = String(value).replace(/\s+/g, ' ').trim();
  if (collapsed === '') return null;
  const text = sanitizeUpstreamText(collapsed, MAX_FIELD_LEN);
  return text === '' ? null : text;
}

// id -> display name for anything the response embedded, so a mention can name
// its author instead of printing an opaque profile id. The block arrives as an
// array on the record endpoints and is documented as a keyed object elsewhere,
// so read either: on the object shape the id can live in the key rather than in
// the entry.
function namesFromIncluded(included) {
  const names = new Map();
  if (!included || typeof included !== 'object') return names;

  const entries = Array.isArray(included)
    ? included.map((entry) => [entry?.id, entry])
    : Object.entries(included);

  for (const [key, entry] of entries) {
    const name = entry?.attributes?.name ?? entry?.attributes?.title ?? entry?.name ?? entry?.title;
    const id = entry?.id ?? key;
    if (id != null && name) names.set(String(id), name);
  }
  return names;
}

function describeItem(item, names) {
  const attributes = item?.attributes ?? {};
  const authorId = item?.relationships?.author?.data?.id;
  const sourceName = attributes.name ?? (authorId != null ? names.get(String(authorId)) ?? authorId : null);
  const mentionCount = item?.meta?.['mention-count'];

  const parts = [
    clean(String(attributes['posted-on'] ?? attributes['publication-date'] ?? '').slice(0, 10)),
    clean(attributes['post-type'] ?? attributes['profile-type']),
    clean(sourceName),
    clean(attributes.title),
    clean(attributes['altmetric-score'] != null ? `score ${attributes['altmetric-score']}` : null),
    clean(mentionCount != null ? `${mentionCount} mention${mentionCount === 1 ? '' : 's'}` : null),
    clean(attributes.url),
  ].filter(Boolean);

  return parts.length > 0 ? parts.join(' | ') : null;
}

// Details Page payloads group posts by source rather than listing them, so
// summarise per source and name the first few authors behind each.
function describePosts(posts, held = {}) {
  const lines = [];
  for (const [source, entries] of Object.entries(posts)) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    const available = held[source]?.available;
    const authors = entries
      .slice(0, MAX_POST_AUTHORS)
      .map((post) => clean(post?.author?.name ?? post?.title ?? post?.author?.id_on_source))
      .filter(Boolean);
    // The ellipsis means "more posts than are named here", so it follows from
    // the cap, not from how many of the first few happened to be nameable.
    const more = entries.length > MAX_POST_AUTHORS && authors.length > 0 ? ', …' : '';
    const named = authors.length > 0 ? `: ${authors.join(', ')}${more}` : '';
    const count = available != null ? `${entries.length} of ${available}` : `${entries.length}`;
    lines.push(`  ${source} (${count})${named}`);
  }
  return lines;
}

// Returns the digest section to append to a summary, or '' when the payload has
// nothing worth indexing (aggregate endpoints, errors, empty pages).
export function renderDigest(structuredContent) {
  if (!structuredContent || typeof structuredContent !== 'object') return '';

  if (Array.isArray(structuredContent.data)) {
    const names = namesFromIncluded(structuredContent.included);
    const shown = structuredContent.data.slice(0, MAX_DIGEST_ITEMS);
    const lines = shown.map((item) => describeItem(item, names)).filter(Boolean);
    if (lines.length === 0) return '';

    const omitted = structuredContent.data.length - lines.length;
    const footer = omitted > 0 ? `\n  … and ${omitted} more in structured data` : '';
    return `\n\nResults:\n${lines.map((line) => `  ${line}`).join('\n')}${footer}`;
  }

  // Details searches and batch lookups list one research output per row, each
  // carrying its own per-source counts.
  if (Array.isArray(structuredContent.results)) {
    const shown = structuredContent.results.slice(0, MAX_DIGEST_ITEMS);
    const lines = shown.map(describeResult).filter(Boolean);
    if (lines.length === 0) return '';

    const omitted = structuredContent.results.length - lines.length;
    const footer = omitted > 0 ? `\n  … and ${omitted} more in structured data` : '';
    return `\n\nResults:\n${lines.map((line) => `  ${line}`).join('\n')}${footer}`;
  }

  const lines = structuredContent.posts && typeof structuredContent.posts === 'object'
    ? describePosts(structuredContent.posts, structuredContent.truncated?.posts ?? {})
    : sourceCounts(structuredContent).map(([label, value]) => `  ${label}: ${value}`);
  return lines.length > 0 ? `\n\nMentions by source:\n${lines.join('\n')}` : '';
}

// Details payloads carry the per-source breakdown as flat
// cited_by_<source>_count fields, next to two totals (accounts, posts).
// Internal shorthand source keys are relabelled.
const SOURCE_COUNT_KEY = /^cited_by_([a-z_]+)_count$/;
const SOURCE_COUNT_TOTALS = new Set(['accounts', 'posts']);
const SOURCE_LABELS = {
  tweeters: 'X',
  msm: 'news',
  feeds: 'blogs',
  fbwalls: 'facebook',
  rdts: 'reddit',
  rh: 'research highlights',
  qna: 'Q&A',
  gplus: 'google+',
};

// [label, count] pairs for every source with mentions, largest first.
function sourceCounts(payload) {
  return Object.entries(payload)
    .map(([key, value]) => [key.match(SOURCE_COUNT_KEY)?.[1], value])
    .filter(([source, value]) => source && !SOURCE_COUNT_TOTALS.has(source) && Number.isFinite(value) && value > 0)
    .sort(([, a], [, b]) => b - a)
    .map(([source, value]) => [SOURCE_LABELS[source] ?? source.replace(/_/g, ' '), value]);
}

function describeResult(item) {
  if (!item || typeof item !== 'object') return null;
  const counts = sourceCounts(item).map(([label, value]) => `${label}: ${value}`).join(', ');
  const parts = [
    clean(item.title),
    clean(item.score != null ? `score ${item.score}` : null),
    clean(item.doi),
    counts || null,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return Number.isInteger(item.rank) ? `${item.rank}. ${parts.join(' | ')}` : parts.join(' | ');
}

// The digest puts upstream prose in front of the model, so a summary that did
// not already carry the untrusted-content marker needs it once the digest is
// attached.
export function markerFor(baseText) {
  return baseText.includes(UNTRUSTED_MARKER) ? '' : `${UNTRUSTED_MARKER}\n`;
}
