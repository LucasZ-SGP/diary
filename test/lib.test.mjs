import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  localDate, monthOf, weekday, monthLabel, upsertEntry, removeEntry, parseTags,
  wordCount, commentState, wantsComment, utf8ToBase64, base64ToUtf8, renderMarkdown, compareEntries,
} from '../lib.js';

test('localDate uses local fields, not UTC', () => {
  assert.equal(localDate(new Date(2026, 0, 5, 0, 30)), '2026-01-05');
});

test('month and weekday helpers', () => {
  assert.equal(monthOf('2026-12-18'), '2026-12');
  assert.equal(weekday('2026-12-18'), '周五');
  assert.equal(monthLabel('2026-03'), '2026 年 3 月');
});

test('upsertEntry replaces by id and keeps newest first', () => {
  const a = { id: 'a', date: '2026-12-01', createdAt: '1' };
  const b = { id: 'b', date: '2026-12-03', createdAt: '1' };
  const list = upsertEntry([a], b);
  assert.deepEqual(list.map((e) => e.id), ['b', 'a']);
  const edited = upsertEntry(list, { ...a, title: 'x' });
  assert.equal(edited.length, 2);
  assert.equal(edited.find((e) => e.id === 'a').title, 'x');
  assert.deepEqual(removeEntry(edited, 'b').map((e) => e.id), ['a']);
});

test('same-day entries order by creation time, newest first', () => {
  const x = { date: '2026-12-18', createdAt: '2026-12-18T01:00:00Z' };
  const y = { date: '2026-12-18', createdAt: '2026-12-18T09:00:00Z' };
  assert.deepEqual([x, y].sort(compareEntries), [y, x]);
});

test('parseTags splits on spaces, commas and #, and dedupes', () => {
  assert.deepEqual(parseTags('#移民, AI  工作，AI、生活'), ['移民', 'AI', '工作', '生活']);
  assert.deepEqual(parseTags(''), []);
});

test('wordCount counts CJK characters and Latin words', () => {
  assert.equal(wordCount('今天 I-140 排上期了'), 6 + 1);
  assert.equal(wordCount('hello world'), 2);
});

test('commentState: only entries that mention @claude get a comment', () => {
  const e = { body: '内容 @claude 你怎么看', aiComment: true, commentRequest: 0 };
  assert.equal(commentState({ ...e, body: '只是保存' }, null), 'off');
  assert.equal(commentState({ ...e, aiComment: false }, null), 'off');
  assert.equal(commentState({ ...e, body: '  ' }, null), 'off');
  assert.equal(commentState(e, null), 'pending');
  assert.equal(commentState(e, { request: 0 }), 'ready');
  assert.equal(commentState({ ...e, commentRequest: 2 }, { request: 1 }), 'pending');
  assert.equal(commentState({ ...e, commentRequest: 2 }, { request: 2 }), 'ready');
  // A comment left over from before the @claude was removed is not shown.
  assert.equal(commentState({ ...e, body: '改掉了' }, { request: 0 }), 'off');
  // Entries written before the fields existed count as allowed, request 0.
  assert.equal(commentState({ body: '@claude' }, { text: 'y' }), 'ready');
});

test('wantsComment matches @Claude, full-width ＠ and the title', () => {
  assert.ok(wantsComment({ body: '@Claude 看看' }));
  assert.ok(wantsComment({ body: '＠claude' }));
  assert.ok(wantsComment({ title: '问 @claude', body: '正文' }));
  assert.ok(!wantsComment({ body: '@claudette 不是' }));
  assert.ok(!wantsComment({ body: '没有提到' }));
});

test('@claude is highlighted, but not inside code', () => {
  assert.match(renderMarkdown('问 @claude 一下'), /<span class="mention">@claude<\/span>/);
  assert.match(renderMarkdown('`@claude`'), /<code>@claude<\/code>/);
});

test('base64 round-trips Chinese and emoji', () => {
  const s = '日记 📓 I-140';
  assert.equal(base64ToUtf8(utf8ToBase64(s)), s);
  // GitHub wraps base64 at 60 columns.
  const wrapped = utf8ToBase64(s.repeat(20)).replace(/(.{60})/g, '$1\n');
  assert.equal(base64ToUtf8(wrapped), s.repeat(20));
});

test('markdown escapes HTML before formatting', () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)> **粗**');
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img'));
  assert.ok(html.includes('<strong>粗</strong>'));
});

test('markdown links allow only http(s) and mailto', () => {
  assert.ok(renderMarkdown('[a](https://x.com)').includes('href="https://x.com"'));
  assert.ok(!renderMarkdown('[a](javascript:alert(1))').includes('href'));
  assert.ok(!renderMarkdown('[a](https://x.com" onclick="y)').includes('onclick="'));
});

test('markdown block structure', () => {
  const html = renderMarkdown('# 标题\n第一行\n第二行\n\n- 甲\n- 乙\n\n> 引用\n\n```\n<b>\n```');
  assert.match(html, /<h3>标题<\/h3>/);
  assert.match(html, /<p>第一行<br>第二行<\/p>/);
  assert.match(html, /<ul><li>甲<\/li><li>乙<\/li><\/ul>/);
  assert.match(html, /<blockquote><p>引用<\/p><\/blockquote>/);
  assert.match(html, /<pre><code>&lt;b&gt;<\/code><\/pre>/);
});

test('code spans are not formatted inside', () => {
  assert.match(renderMarkdown('`**x**` *y*'), /<code>\*\*x\*\*<\/code> <em>y<\/em>/);
});

test('bare URLs become links', () => {
  assert.match(renderMarkdown('见 https://example.com/a?b=1 吧'), /<a href="https:\/\/example.com\/a\?b=1"/);
});
