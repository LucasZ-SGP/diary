// Pure helpers shared by app.js and the tests. Nothing in here touches the
// DOM, the network or localStorage, so `node --test` can exercise all of it.

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

// YYYY-MM-DD in the browser's own time zone. toISOString() would give the UTC
// date, which in Singapore is yesterday until 08:00.
export function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function monthOf(date) {
  return String(date).slice(0, 7);
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function weekday(date) {
  // Parse as a calendar date, not an instant, so the zone cannot shift it.
  const [y, m, d] = String(date).split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

export function monthLabel(month) {
  const [y, m] = month.split('-');
  return `${y} 年 ${Number(m)} 月`;
}

export function newId(date, now = Date.now()) {
  const rand = Math.random().toString(36).slice(2, 6);
  return `${date.replace(/-/g, '')}-${now.toString(36)}${rand}`;
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

// Newest first; entries on the same day by when they were written.
export function compareEntries(a, b) {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
}

// Insert or replace one entry in a month file's list. The list is always
// re-read from GitHub just before this runs, so an entry saved from another
// device in the meantime is kept rather than overwritten.
export function upsertEntry(list, entry) {
  const out = (list || []).filter((e) => e.id !== entry.id);
  out.push(entry);
  return out.sort(compareEntries);
}

export function removeEntry(list, id) {
  return (list || []).filter((e) => e.id !== id);
}

export function parseTags(text) {
  const seen = new Set();
  return String(text || '')
    .split(/[\s,，、#]+/)
    .map((t) => t.trim())
    .filter((t) => t && !seen.has(t) && seen.add(t));
}

// Characters a reader would count: CJK characters one each, Latin words one
// each. Close enough to what a word processor shows for mixed text.
export function wordCount(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
  const words = (s.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9][\w'’-]*/g) || []).length;
  return cjk + words;
}

// Saving is just saving. An entry asks for a comment only by mentioning
// @claude, and never when the author has kept it away from the AI. The
// Action in the data repo applies the same test (wantsComment in run.mjs).
export const MENTION = /[@＠]claude\b/i;

export function wantsComment(entry) {
  if (entry.aiComment === false) return false;
  if (!String(entry.body || '').trim()) return false;
  return MENTION.test(`${entry.title || ''}\n${entry.body}`);
}

// What the comment block under an entry should say.
//   off      - no @claude, or the AI is not allowed to read this entry
//   pending  - waiting for the Action
//   ready    - a comment exists and matches the latest request
export function commentState(entry, comment) {
  if (!wantsComment(entry)) return 'off';
  if (!comment) return 'pending';
  if ((comment.request ?? 0) < (entry.commentRequest ?? 0)) return 'pending';
  return 'ready';
}

// ---------------------------------------------------------------------------
// Base64 <-> UTF-8. btoa/atob are Latin-1 only and the diary is Chinese.
// ---------------------------------------------------------------------------

export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function base64ToUtf8(b64) {
  const binary = atob(String(b64).replace(/\s/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------------------
// Markdown. A deliberately small renderer instead of a library: the page holds
// a token that can write to the private repo, so it loads no third-party code
// at all, and everything is escaped before any markup is added.
// ---------------------------------------------------------------------------

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function inline(escaped) {
  // Pull code spans out first so nothing inside them is formatted.
  const codes = [];
  let s = escaped.replace(/`([^`]+)`/g, (_, c) => {
    codes.push(`<code>${c}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  const links = [];
  const keep = (html) => {
    links.push(html);
    return `\u0001${links.length - 1}\u0001`;
  };
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (_, text, url) =>
    keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`));
  s = s.replace(/(^|[\s(（])(https?:\/\/[^\s<)（）]+)/g, (_, pre, url) =>
    pre + keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`));
  s = s
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/[@＠]claude\b/gi, '<span class="mention">$&</span>');
  s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => links[i]);
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[i]);
}

export function renderMarkdown(src) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let para = [];
  let list = null; // { tag, items }
  let quote = [];

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map((l) => inline(escapeHtml(l))).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(escapeHtml(i))}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  const flushQuote = () => {
    if (quote.length) out.push(`<blockquote>${renderMarkdown(quote.join('\n'))}</blockquote>`);
    quote = [];
  };
  const flushAll = () => { flushPara(); flushList(); flushQuote(); };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (/^```/.test(line)) {
      flushAll();
      const body = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) body.push(lines[i]);
      out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }
    if (/^>\s?/.test(line)) {
      flushPara(); flushList();
      quote.push(line.replace(/^>\s?/, ''));
      continue;
    }
    flushQuote();

    if (!line.trim()) { flushPara(); flushList(); continue; }

    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      flushAll();
      const level = h[1].length + 2; // the entry title is the h2, so # becomes h3
      out.push(`<h${level}>${inline(escapeHtml(h[2]))}</h${level}>`);
      continue;
    }
    if (/^(-{3,}|\*{3,})\s*$/.test(line)) { flushAll(); out.push('<hr>'); continue; }

    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const tag = ul ? 'ul' : 'ol';
      if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
      list.items.push((ul || ol)[1]);
      continue;
    }
    flushList();
    para.push(line);
  }
  flushAll();
  return out.join('\n');
}
