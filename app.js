/* 日记 - static front end.
 *
 * The diary itself lives in a PRIVATE GitHub repo, read and written through
 * the Contents API with a fine-grained token the user pastes into Settings:
 *
 *   diary/entries/YYYY-MM.json   one file per month, written by this page
 *   diary/comments/YYYY-MM.json  AI comments, written only by a GitHub Action
 *                                in the private repo, never by this page
 *
 * Keeping the two apart means the page and the Action never write the same
 * file, so they cannot conflict. Every save is a commit, which doubles as
 * version history.
 *
 * Open with ?demo to try the page on made-up entries without a token.
 */

import {
  localDate, monthOf, weekday, monthLabel, newId, compareEntries,
  upsertEntry, removeEntry, parseTags, wordCount, commentState,
  utf8ToBase64, base64ToUtf8, escapeHtml, renderMarkdown,
} from './lib.js';

const ENTRIES_DIR = 'diary/entries';
const COMMENTS_DIR = 'diary/comments';
const LS = { cfg: 'diary.config', draft: 'diary.draft' };
const DEMO = new URLSearchParams(location.search).has('demo');

// How often to look for new comments while one is pending, and for how long
// after the last save before giving up until the next reload.
const POLL_MS = 20_000;
const POLL_FOR_MS = 15 * 60_000;
// A comment still missing after this long probably means the Action failed.
const LATE_MS = 10 * 60_000;

const $ = (id) => document.getElementById(id);

const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ } },
  del(key) { try { localStorage.removeItem(key); } catch { /* ignore */ } },
};

const state = {
  months: {},        // 'YYYY-MM' -> { entries: [...], sha }
  comments: {},      // entry id -> { text, model, generatedAt, request }
  commentShas: {},   // comment file name -> blob sha, to skip unchanged files
  query: '',
  tag: null,
  editing: null,     // the entry open in the editor, or null for a new one
  lastWrite: 0,
};

let api = null;
let pollTimer = null;

// ---------------------------------------------------------------------------
// GitHub Contents API
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

function githubApi(cfg) {
  const base = `https://api.github.com/repos/${cfg.repo}/contents/`;
  const branch = cfg.branch || 'main';
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${cfg.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };

  async function request(path, init) {
    const url = init ? base + path : `${base}${path}?ref=${encodeURIComponent(branch)}`;
    let res;
    try {
      // no-store: GitHub marks these responses cacheable for 60 s, which
      // would show a stale month right after saving it.
      res = await fetch(url, { cache: 'no-store', ...init, headers: { ...headers, ...(init ? { 'Content-Type': 'application/json' } : {}) } });
    } catch {
      throw new ApiError('连不上 GitHub，检查一下网络。', 'network');
    }
    if (res.status === 404 && !init) return null;
    if (res.ok) return res.json();
    if (res.status === 401) throw new ApiError('token 无效或已过期，请在设置里换一个。', 'auth');
    if (res.status === 403) {
      const left = res.headers.get('x-ratelimit-remaining');
      if (left === '0') throw new ApiError('GitHub API 调用次数暂时用完了，过一会儿再试。', 'rate');
      throw new ApiError('token 没有这个仓库的 Contents 读写权限。', 'auth');
    }
    if (res.status === 404) throw new ApiError(`找不到仓库 ${cfg.repo}，或者 token 看不到它。`, 'notfound');
    // 409: the sha we sent is stale. 422: a sha was required but missing,
    // i.e. the file was created from another device since we last looked.
    if (res.status === 409 || res.status === 422) throw new ApiError('文件刚被其他设备改过。', 'conflict');
    throw new ApiError(`GitHub 返回了 ${res.status}。`, 'other');
  }

  return {
    async list(dir) {
      const r = await request(dir);
      return Array.isArray(r) ? r : [];
    },
    async read(path) {
      const r = await request(path);
      if (!r) return null;
      return { data: JSON.parse(base64ToUtf8(r.content)), sha: r.sha };
    },
    async write(path, data, sha, message) {
      const body = { message, branch, content: utf8ToBase64(JSON.stringify(data, null, 2) + '\n') };
      if (sha) body.sha = sha;
      const r = await request(path, { method: 'PUT', body: JSON.stringify(body) });
      return r.content.sha;
    },
  };
}

// Same interface, in memory, so the page can be tried and tested without a
// token. Comments "arrive" a few seconds after a save, as the Action's would.
function demoApi() {
  const files = new Map();
  let n = 0;
  const put = (path, data) => files.set(path, { data: structuredClone(data), sha: `demo${++n}` });
  const today = localDate();
  const daysAgo = (k) => localDate(new Date(Date.now() - k * 86_400_000));
  const sample = [
    { date: daysAgo(9), title: '一个普通的周末', body: '早上去了趟菜市场，下午把积压的文件整理了一下。\n\n晚上看了部老电影，比记忆里的好看。', tags: ['生活'] },
    { date: daysAgo(3), title: '工具在变', body: '这一年用的工具变化太快了。年初还在手动写的东西，现在描述一下就能做出来。\n\n- 好处：省下大把时间\n- 担心：自己的手艺会不会退化\n\n> 也许该担心的不是手艺，而是判断力。\n\n@claude 你觉得呢', tags: ['AI', '工作'] },
    { date: today, title: '试写', body: '这是演示模式里的一篇日记。平时保存就只是保存；写了 @claude，几秒钟后下面会出现一段演示用的点评。', tags: ['演示'] },
  ].map((e, i) => ({ id: newId(e.date, Date.now() - i * 1000), aiComment: i !== 0, commentRequest: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...e }));
  const byMonth = {};
  for (const e of sample) (byMonth[monthOf(e.date)] ||= []).push(e);
  for (const [m, list] of Object.entries(byMonth)) put(`${ENTRIES_DIR}/${m}.json`, { schemaVersion: 1, month: m, entries: list.sort(compareEntries) });
  const c = sample[1];
  put(`${COMMENTS_DIR}/${monthOf(c.date)}.json`, { schemaVersion: 1, month: monthOf(c.date), comments: {
    [c.id]: { text: '年初还在手动写，年底就开始担心手艺了，这一年确实快。判断力这件事，工具暂时还替不了你。', model: 'demo', generatedAt: new Date().toISOString(), request: 0 },
  } });

  const scheduled = new Set();
  function fakeComment(entry) {
    setTimeout(() => {
      const path = `${COMMENTS_DIR}/${monthOf(entry.date)}.json`;
      const cur = files.get(path)?.data || { schemaVersion: 1, month: monthOf(entry.date), comments: {} };
      cur.comments[entry.id] = { text: `（演示点评）这篇写了 ${wordCount(entry.body)} 字。真正的点评由数据仓库的 GitHub Action 调用 Claude，结合以前的日记生成。`, model: 'demo', generatedAt: new Date().toISOString(), request: entry.commentRequest || 0 };
      put(path, cur);
    }, 4000);
  }

  scheduled.add(`${sample[2].id}:0`);
  fakeComment(sample[2]);

  return {
    async list(dir) {
      return [...files.keys()].filter((p) => p.startsWith(dir + '/')).map((p) => ({ name: p.slice(dir.length + 1), sha: files.get(p).sha }));
    },
    async read(path) {
      const f = files.get(path);
      return f ? { data: structuredClone(f.data), sha: f.sha } : null;
    },
    async write(path, data, sha) {
      const cur = files.get(path);
      if ((cur?.sha || null) !== (sha || null)) throw new ApiError('文件刚被其他设备改过。', 'conflict');
      put(path, data);
      if (path.startsWith(ENTRIES_DIR)) {
        const comments = files.get(`${COMMENTS_DIR}/${monthOf(data.month + '-01')}.json`)?.data.comments || {};
        for (const e of data.entries) {
          const key = `${e.id}:${e.commentRequest || 0}`;
          if (!scheduled.has(key) && commentState(e, comments[e.id]) === 'pending') { scheduled.add(key); fakeComment(e); }
        }
      }
      return files.get(path).sha;
    },
  };
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

const MONTH_FILE = /^(\d{4}-\d{2})\.json$/;

async function loadEntries() {
  const files = (await api.list(ENTRIES_DIR)).filter((f) => MONTH_FILE.test(f.name));
  const changed = files.filter((f) => state.months[f.name.slice(0, 7)]?.sha !== f.sha);
  const read = await Promise.all(changed.map((f) => api.read(`${ENTRIES_DIR}/${f.name}`)));
  changed.forEach((f, i) => {
    if (read[i]) state.months[f.name.slice(0, 7)] = { entries: read[i].data.entries || [], sha: read[i].sha };
  });
  const present = new Set(files.map((f) => f.name.slice(0, 7)));
  for (const m of Object.keys(state.months)) if (!present.has(m)) delete state.months[m];
}

async function loadComments() {
  const files = (await api.list(COMMENTS_DIR)).filter((f) => MONTH_FILE.test(f.name));
  const changed = files.filter((f) => state.commentShas[f.name] !== f.sha);
  if (!changed.length) return false;
  const read = await Promise.all(changed.map((f) => api.read(`${COMMENTS_DIR}/${f.name}`)));
  changed.forEach((f, i) => {
    if (!read[i]) return;
    state.commentShas[f.name] = read[i].sha;
    Object.assign(state.comments, read[i].data.comments || {});
  });
  return true;
}

async function refresh({ quiet = false } = {}) {
  if (!quiet) setStatus('正在读取…');
  try {
    await Promise.all([loadEntries(), loadComments()]);
    if (!quiet) setStatus(null);
  } catch (e) {
    setStatus(e.message, 'error');
    if (e.kind === 'auth' || e.kind === 'notfound') openSettings(e.message);
  }
  render();
  schedulePoll();
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

// Re-read the month, apply the change, write it back; on a conflict, start
// over from the newer copy. The change is always "this one entry", so applying
// it on top of someone else's edit is safe.
async function mutateMonth(month, change, message) {
  const path = `${ENTRIES_DIR}/${month}.json`;
  for (let attempt = 1; ; attempt++) {
    const cur = await api.read(path);
    const entries = change(cur?.data?.entries || []);
    try {
      const sha = await api.write(path, { schemaVersion: 1, month, entries }, cur?.sha, message);
      state.months[month] = { entries, sha };
      return;
    } catch (e) {
      if (e.kind !== 'conflict' || attempt >= 3) throw e;
    }
  }
}

async function saveEntry(entry, previous) {
  const month = monthOf(entry.date);
  const verb = previous ? 'edit' : 'add';
  await mutateMonth(month, (list) => upsertEntry(list, entry), `diary: ${verb} ${entry.date}`);
  // Moved to another month: write the new copy first, then drop the old one,
  // so a failure in between leaves a duplicate rather than a loss.
  if (previous && monthOf(previous.date) !== month) {
    await mutateMonth(monthOf(previous.date), (list) => removeEntry(list, entry.id), `diary: move ${previous.date} to ${entry.date}`);
  }
  state.lastWrite = Date.now();
}

async function deleteEntry(entry) {
  await mutateMonth(monthOf(entry.date), (list) => removeEntry(list, entry.id), `diary: delete ${entry.date}`);
  delete state.comments[entry.id];
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function allEntries() {
  return Object.values(state.months).flatMap((m) => m.entries).sort(compareEntries);
}

function matches(entry) {
  if (state.tag && !(entry.tags || []).includes(state.tag)) return false;
  const q = state.query.trim().toLowerCase();
  if (!q) return true;
  const hay = [entry.title, entry.body, (entry.tags || []).join(' '), state.comments[entry.id]?.text].join('\n').toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${localDate(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function renderComment(entry, box, foot) {
  const comment = state.comments[entry.id];
  const s = commentState(entry, comment);
  box.className = 'entry-comment';
  box.innerHTML = '';
  foot.querySelector('[data-act="recomment"]').hidden = s !== 'ready';
  if (s === 'off' || s === 'empty') { box.hidden = true; return; }
  box.hidden = false;

  if (s === 'pending') {
    box.classList.add('pending');
    const since = Date.parse(entry.updatedAt || entry.createdAt || 0);
    box.textContent = Date.now() - since > LATE_MS
      ? '点评还没出来。可能是 GitHub Action 没跑成功，去数据仓库的 Actions 页面看看。'
      : 'Claude 在读，通常一两分钟…';
    return;
  }

  const stale = entry.updatedAt && comment.generatedAt && Date.parse(entry.updatedAt) > Date.parse(comment.generatedAt) + 60_000;
  box.innerHTML = `
    <div class="comment-head"><span class="comment-label">Claude</span><span class="muted">${escapeHtml(fmtTime(comment.generatedAt))}</span></div>
    <div class="comment-body prose">${renderMarkdown(comment.text)}</div>
    ${stale ? '<div class="comment-note muted">这段点评写于日记修改之前。</div>' : ''}`;
}

function renderEntry(entry) {
  const node = $('entryTpl').content.firstElementChild.cloneNode(true);
  node.dataset.id = entry.id;
  node.querySelector('.entry-date').innerHTML = `<time datetime="${escapeHtml(entry.date)}">${escapeHtml(entry.date.slice(5).replace('-', ' / '))}</time><span>${weekday(entry.date)}</span>`;
  const title = node.querySelector('.entry-title');
  if (entry.title) title.textContent = entry.title; else title.remove();
  node.querySelector('.entry-body').innerHTML = renderMarkdown(entry.body);

  const tags = node.querySelector('.entry-tags');
  if (entry.tags?.length) {
    for (const t of entry.tags) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tag';
      b.textContent = `#${t}`;
      b.addEventListener('click', () => setTag(t));
      tags.append(b);
    }
  } else tags.remove();

  const foot = node.querySelector('.entry-foot');
  const edited = entry.updatedAt && entry.createdAt && Date.parse(entry.updatedAt) - Date.parse(entry.createdAt) > 60_000;
  foot.querySelector('.entry-meta').textContent = `${wordCount(entry.body)} 字${edited ? ' · 修改过' : ''}`;
  renderComment(entry, node.querySelector('.entry-comment'), foot);

  foot.querySelector('[data-act="edit"]').addEventListener('click', () => openEditor(entry));
  foot.querySelector('[data-act="delete"]').addEventListener('click', () => onDelete(entry));
  foot.querySelector('[data-act="recomment"]').addEventListener('click', () => onRecomment(entry));
  return node;
}

function render() {
  const entries = allEntries();
  const shown = entries.filter(matches);
  const timeline = $('timeline');
  timeline.innerHTML = '';

  $('toolbar').hidden = entries.length === 0;
  const total = entries.reduce((n, e) => n + wordCount(e.body), 0);
  $('summary').textContent = entries.length
    ? `${entries.length} 篇 · ${total.toLocaleString('zh-CN')} 字 · 最近一篇 ${entries[0].date}`
    : '';

  renderTags(entries);

  if (!entries.length) {
    timeline.innerHTML = '<div class="empty"><p>还没有日记。</p><p class="muted">点右上角“写一篇”，写下第一篇。</p></div>';
    return;
  }
  if (!shown.length) {
    timeline.innerHTML = '<div class="empty"><p class="muted">没有符合条件的日记。</p></div>';
    return;
  }

  let month = null;
  for (const e of shown) {
    const m = monthOf(e.date);
    if (m !== month) {
      month = m;
      const h = document.createElement('h3');
      h.className = 'month';
      h.textContent = monthLabel(m);
      timeline.append(h);
    }
    timeline.append(renderEntry(e));
  }
}

function renderTags(entries) {
  const counts = new Map();
  for (const e of entries) for (const t of e.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
  const row = $('tags');
  row.innerHTML = '';
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'));
  for (const [t, n] of sorted) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tag' + (state.tag === t ? ' on' : '');
    b.textContent = `#${t} ${n}`;
    b.addEventListener('click', () => setTag(state.tag === t ? null : t));
    row.append(b);
  }
}

function setTag(tag) {
  state.tag = tag;
  render();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

let statusTimer = null;
function setStatus(text, kind = 'info', ttl = 0) {
  const el = $('status');
  clearTimeout(statusTimer);
  if (!text) { el.hidden = true; return; }
  el.hidden = false;
  el.textContent = text;
  el.className = `status ${kind}`;
  if (ttl) statusTimer = setTimeout(() => { el.hidden = true; }, ttl);
}

// ---------------------------------------------------------------------------
// Polling for comments
// ---------------------------------------------------------------------------

function anyPending() {
  return allEntries().some((e) => commentState(e, state.comments[e.id]) === 'pending');
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (!api || !anyPending()) return;
  if (Date.now() - state.lastWrite > POLL_FOR_MS && state.lastWrite) return;
  pollTimer = setTimeout(async () => {
    if (document.visibilityState === 'visible') {
      try { if (await loadComments()) render(); } catch { /* try again next tick */ }
    }
    schedulePoll();
  }, POLL_MS);
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

function editorValues() {
  return {
    date: $('fDate').value,
    title: $('fTitle').value.trim(),
    body: $('fBody').value.replace(/\s+$/, ''),
    tags: parseTags($('fTags').value),
    aiComment: $('fAi').checked,
  };
}

function updateCount() {
  $('fCount').textContent = `${wordCount($('fBody').value)} 字`;
}

function autosize() {
  const t = $('fBody');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight + 2, window.innerHeight * 0.6) + 'px';
}

function openEditor(entry = null) {
  state.editing = entry;
  const draft = store.get(LS.draft, null);
  const useDraft = draft && (draft.id || null) === (entry?.id || null);
  const v = useDraft ? draft : entry || { date: localDate(), title: '', body: '', tags: [], aiComment: true };
  $('editorTitle').textContent = entry ? '编辑日记' : '写日记';
  $('fDate').value = v.date || localDate();
  $('fTitle').value = v.title || '';
  $('fBody').value = v.body || '';
  $('fTags').value = (v.tags || []).join(' ');
  $('fAi').checked = v.aiComment !== false;
  $('editorHint').textContent = useDraft ? '已恢复上次没保存的草稿' : 'Ctrl / ⌘ + Enter 保存';
  updateCount();
  $('editor').showModal();
  autosize();
  $('fBody').focus();
}

function editorDirty() {
  const v = editorValues();
  const e = state.editing;
  if (!e) return !!(v.title || v.body.trim() || v.tags.length);
  return v.date !== e.date || v.title !== (e.title || '') || v.body !== (e.body || '')
    || v.tags.join(' ') !== (e.tags || []).join(' ') || v.aiComment !== (e.aiComment !== false);
}

function closeEditor({ force = false } = {}) {
  if (!force && editorDirty() && !confirm('有没保存的修改，草稿会留在这台设备上。确定关闭吗？')) return;
  $('editor').close();
}

async function onSave(ev) {
  ev.preventDefault();
  const v = editorValues();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date)) { $('fDate').focus(); return; }
  if (!v.title && !v.body.trim()) { $('fBody').focus(); return; }

  const now = new Date().toISOString();
  const prev = state.editing;
  const entry = prev
    ? { ...prev, ...v, updatedAt: now }
    : { id: newId(v.date), ...v, createdAt: now, updatedAt: now, commentRequest: 0 };

  const btn = $('btnSave');
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    await saveEntry(entry, prev);
    store.del(LS.draft);
    $('editor').close();
    setStatus('已保存。', 'ok', 2500);
    render();
    schedulePoll();
  } catch (e) {
    setStatus(`没保存成功：${e.message}草稿还在编辑框里。`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '保存';
  }
}

async function onDelete(entry) {
  const name = entry.title ? `“${entry.title}”` : `${entry.date} 的这篇`;
  if (!confirm(`删除${name}？\n\n仓库的提交历史里还能找回。`)) return;
  setStatus('正在删除…');
  try {
    await deleteEntry(entry);
    setStatus('已删除。', 'ok', 2500);
  } catch (e) {
    setStatus(`没删除成功：${e.message}`, 'error');
  }
  render();
}

async function onRecomment(entry) {
  const comment = state.comments[entry.id];
  const next = Math.max(entry.commentRequest || 0, comment?.request || 0) + 1;
  setStatus('正在请求新的点评…');
  try {
    await saveEntry({ ...entry, commentRequest: next, updatedAt: new Date().toISOString() }, entry);
    setStatus('已请求，一两分钟后会出现新的点评。', 'ok', 4000);
  } catch (e) {
    setStatus(`请求失败：${e.message}`, 'error');
  }
  render();
  schedulePoll();
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function openSettings(error = null) {
  const cfg = store.get(LS.cfg, {});
  $('cfgRepo').value = cfg.repo || '';
  $('cfgBranch').value = cfg.branch || 'main';
  $('cfgToken').value = cfg.token || '';
  $('settingsError').hidden = !error;
  $('settingsError').textContent = error || '';
  if (!$('settings').open) $('settings').showModal();
}

async function onSaveSettings(ev) {
  ev.preventDefault();
  const cfg = {
    repo: $('cfgRepo').value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, ''),
    branch: $('cfgBranch').value.trim() || 'main',
    token: $('cfgToken').value.trim(),
  };
  if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.repo)) { $('cfgRepo').focus(); return; }
  if (!cfg.token) { $('cfgToken').focus(); return; }
  store.set(LS.cfg, cfg);
  $('settings').close();
  start();
}

function onForget() {
  if (!confirm('从这台设备上删除 token？日记本身不受影响。')) return;
  store.del(LS.cfg);
  store.del(LS.draft);
  $('settings').close();
  location.reload();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function start() {
  const cfg = store.get(LS.cfg, null);
  if (DEMO) api = demoApi();
  else if (cfg?.repo && cfg?.token) api = githubApi(cfg);
  else api = null;

  const locked = !api;
  $('intro').hidden = !locked;
  $('btnNew').hidden = locked;
  $('btnRefresh').hidden = locked;
  if (DEMO) $('summary').textContent = '演示模式';
  if (locked) { $('timeline').innerHTML = ''; return; }
  state.months = {};
  state.comments = {};
  state.commentShas = {};
  refresh();
}

function wire() {
  $('btnNew').addEventListener('click', () => openEditor());
  $('btnRefresh').addEventListener('click', () => refresh());
  $('btnSettings').addEventListener('click', () => openSettings());
  $('btnIntroSetup').addEventListener('click', () => openSettings());
  $('search').addEventListener('input', (e) => { state.query = e.target.value; render(); });

  $('editorForm').addEventListener('submit', onSave);
  $('settingsForm').addEventListener('submit', onSaveSettings);
  $('btnForget').addEventListener('click', onForget);

  for (const btn of document.querySelectorAll('#editor [data-close]')) btn.addEventListener('click', () => closeEditor());
  for (const btn of document.querySelectorAll('#settings [data-close]')) btn.addEventListener('click', () => $('settings').close());
  // Esc fires `cancel`; route it through the same unsaved-changes check.
  $('editor').addEventListener('cancel', (e) => { e.preventDefault(); closeEditor(); });

  const saveDraft = () => store.set(LS.draft, { id: state.editing?.id || null, ...editorValues() });
  for (const id of ['fDate', 'fTitle', 'fBody', 'fTags', 'fAi']) $(id).addEventListener('input', saveDraft);
  $('fBody').addEventListener('input', () => { updateCount(); autosize(); });
  $('editorForm').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $('editorForm').requestSubmit(); }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && api && anyPending()) loadComments().then((c) => c && render()).catch(() => {});
  });
}

wire();
start();
