import assert from 'node:assert/strict';
import notePost, { createMuseReservations, cancelMuseReservation } from '../api/note-post.js';
import muse from '../lib/muse-handler.js';

process.env.GITHUB_TOKEN = 'test-token';
process.env.MUSE_API_KEY = 'test-key-012345678901234567890123456789';
let schedules = [];
let scheduleSha = 1;
let workflow = '';
let workflowSha = 1;
let conflictOnce = true;
let writes = 0;
const reply = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, options = {}) => {
  if (String(url).includes('login.microsoftonline.com')) return reply(200, { access_token: 'test-access' });
  if (String(url).includes('graph.microsoft.com')) {
    return reply(200, { value: [
      { id: 'article-3', name: '新しい記事.md', lastModifiedDateTime: '2099-01-02T00:00:00Z' },
      { id: 'article-4', name: 'もう一つの記事.md', lastModifiedDateTime: '2099-01-01T00:00:00Z' },
    ] });
  }
  const schedule = String(url).includes('/contents/data/note-post-schedules.json');
  const workflowFile = String(url).includes('/contents/.github/workflows/note-post-reservations.yml');
  if (!schedule && !workflowFile) throw new Error(`想定外の呼び出し: ${url}`);
  if (!options.method || options.method === 'GET') {
    const content = schedule ? JSON.stringify(schedules) : workflow;
    return reply(200, { sha: String(schedule ? scheduleSha : workflowSha), content: Buffer.from(content).toString('base64') });
  }
  const body = JSON.parse(options.body);
  if (schedule && conflictOnce) {
    conflictOnce = false;
    schedules.push({ id: 'other', fileId: 'other-article', status: 'scheduled', noteTarget: 'blog_main', publishAt: '2099-01-01T00:00:00.000Z' });
    scheduleSha++;
    return reply(409, {});
  }
  const current = schedule ? scheduleSha : workflowSha;
  if (body.sha !== String(current)) return reply(409, {});
  if (schedule) { schedules = JSON.parse(Buffer.from(body.content, 'base64').toString()); scheduleSha++; writes++; }
  else { workflow = Buffer.from(body.content, 'base64').toString(); workflowSha++; }
  return reply(200, {});
};

const input = {
  requestId: 'test_001', noteTarget: 'blog_main',
  items: [
    { articleId: 'article-1', publishAt: '2099-01-02T16:43:00+09:00', title: '記事1' },
    { articleId: 'article-2', publishAt: '2099-01-02T17:08:00+09:00', title: '記事2' },
  ],
};
const first = await createMuseReservations(input);
assert.equal(first.replay, false);
assert.equal(first.created[0].publishAt, '2099-01-02T07:43:00.000Z');
assert.equal(first.created[1].publishAt, '2099-01-02T08:08:00.000Z');
assert.equal(schedules.length, 3);
assert.equal(schedules.some(item => item.id === 'other'), true);
const second = await createMuseReservations(input);
assert.equal(second.replay, true);
assert.equal(writes, 1);
assert.equal(second.created[0].id, first.created[0].id);
await assert.rejects(() => createMuseReservations({ ...input, items: [{ ...input.items[0], publishAt: '2099-01-02T18:00:00+09:00' }] }), { statusCode: 409 });
await assert.rejects(() => createMuseReservations({ ...input, requestId: 'another', items: [input.items[0]] }), { statusCode: 409 });
await assert.rejects(() => createMuseReservations({ ...input, requestId: 'bad', items: [{ ...input.items[0], publishAt: '2099-01-02T16:43:00' }] }), { statusCode: 400 });
const cancelled = await cancelMuseReservation(first.created[0].id, 'blog_main');
assert.equal(cancelled.reservation.status, 'cancelled');
assert.equal((await cancelMuseReservation(first.created[0].id, 'blog_main')).replay, true);

let result;
const res = { setHeader() {}, status(code) { this.code = code; return this; }, json(value) { result = value; return this; } };
await muse({ method: 'GET', headers: {}, query: { resource: 'reservations' } }, res);
assert.equal(res.code, 401);
await notePost({ method: 'GET', headers: {}, query: { museApi: '1', resource: 'reservations' } }, res);
assert.equal(res.code, 401);
await muse({ method: 'GET', headers: { authorization: `Bearer ${process.env.MUSE_API_KEY}` }, query: { resource: 'reservations' } }, res);
assert.equal(res.code, 200);
assert.equal(result.reservations.find(item => item.articleId === 'article-2').publishAt, '2099-01-02T08:08:00.000Z');
const headers = { authorization: `Bearer ${process.env.MUSE_API_KEY}` };
await muse({ method: 'GET', headers, query: { resource: 'articles', status: 'candidate' } }, res);
assert.equal(res.code, 200);
assert.deepEqual(result.articles.map(item => item.id), ['article-3', 'article-4']);
const body = { requestId: 'interval_01', startAt: '2099-01-03T16:43:00+09:00', intervalMinutes: 30, items: [{ articleId: 'article-3' }, { articleId: 'article-4', publishAt: '2099-01-03T17:08:00+09:00' }] };
await muse({ method: 'POST', headers, query: { resource: 'reservations' }, body }, res);
assert.equal(res.code, 200);
assert.equal(result.reservations[0].publishAt, '2099-01-03T07:43:00.000Z');
assert.equal(result.reservations[1].publishAt, '2099-01-03T08:08:00.000Z');
await muse({ method: 'POST', headers, query: { resource: 'reservations' }, body }, res);
assert.equal(result.replay, true);
await muse({ method: 'GET', headers, query: { resource: 'articles', folderPath: '../noteアップ済' } }, res);
assert.equal(res.code, 400);
console.log('認証、候補取得、間隔と個別時刻、競合、再送、重複防止、取消を検証しました');
