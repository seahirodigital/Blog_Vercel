import { timingSafeEqual } from 'crypto';
import articlesHandler from '../api/articles.js';
import { readMuseSchedules, createMuseReservations, cancelMuseReservation } from '../api/note-post.js';

const ACCOUNTS = new Set(['blog_main', 'cookie', 'taishi']);

function authorized(req) {
  const expected = Buffer.from(process.env.MUSE_API_KEY || '');
  const match = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i);
  const supplied = Buffer.from(match ? match[1] : '');
  return expected.length >= 32 && supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function callHandler(handler, req) {
  let code = 200, data;
  const res = {
    setHeader() {},
    status(value) { code = value; return this; },
    json(value) { data = value; return this; },
    end() { return this; },
  };
  await handler(req, res);
  if (code >= 400) throw Object.assign(new Error(data?.error || '既存機能の呼び出しに失敗しました'), { statusCode: code });
  return data;
}

function isUploaded(path) {
  return String(path || '').split('/').some(part => ['noteアップ済', 'noteアップ済み'].includes(part.trim()));
}

function validateFolderPath(value) {
  const path = String(value || '').trim();
  if (path.length > 1000 || path.includes('\\') || path.split('/').some(part => part === '.' || part === '..') || isUploaded(path)) {
    throw Object.assign(new Error('フォルダの指定を確認してください'), { statusCode: 400 });
  }
  return path;
}

function articleStatus(article, schedules, account) {
  if (isUploaded(article.path)) return 'published';
  const history = schedules.filter(item => String(item.fileId) === String(article.id) && (item.noteTarget || 'blog_main') === account && item.status !== 'cancelled');
  if (history.some(item => item.status === 'published' || item.publishedUrl)) return 'published';
  if (history.some(item => ['queued', 'publishing', 'running'].includes(item.status))) return 'posting';
  if (history.some(item => item.status === 'scheduled')) return 'scheduled';
  if (history.length) return 'needs_review';
  return 'candidate';
}

async function readSchedules() {
  return readMuseSchedules();
}

async function readArticles(account, folderPath) {
  const data = await callHandler(articlesHandler, {
    method: 'GET', headers: {},
    query: { account, folderPath, mode: 'shallow', h1Limit: '0', includeAllArticles: 'true', articleLimit: '0' },
  });
  return data;
}

async function readArticleContent(account, folderPath, id) {
  const data = await readArticles(account, validateFolderPath(folderPath));
  if (!(data.articles || []).some(item => String(item.id) === String(id))) {
    throw Object.assign(new Error('指定フォルダ内に記事が見つかりません'), { statusCode: 404 });
  }
  return callHandler(articlesHandler, { method: 'GET', headers: {}, query: { account, id: String(id) } });
}

function reservation(item) {
  return {
    reservationId: item.id, articleId: item.fileId, title: item.title, account: item.noteTarget || 'blog_main',
    publishAt: item.publishAt, status: item.status, publishedUrl: item.publishedUrl || null,
    editorUrl: item.editorUrl || null, error: item.error || null, requestId: item.museRequestId || null,
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!authorized(req)) return res.status(401).json({ success: false, error: '認証に失敗しました' });
  const resource = String(req.query?.resource || '');
  const account = String(req.query?.account || req.body?.noteTarget || 'blog_main');
  if (!ACCOUNTS.has(account)) return res.status(400).json({ success: false, error: '対象アカウントが不正です' });
  try {
    if (resource === 'articles' && req.method === 'GET') {
      const folderPath = validateFolderPath(req.query?.folderPath);
      const limit = Math.max(1, Math.min(100, Number.parseInt(req.query?.limit || '30', 10) || 30));
      const [data, schedules] = await Promise.all([readArticles(account, folderPath), readSchedules()]);
      const articles = (data.articles || []).map(article => ({ ...article, status: articleStatus(article, schedules, account) }));
      const filtered = req.query?.status === 'candidate' ? articles.filter(item => item.status === 'candidate') : articles;
      return res.status(200).json({ success: true, account, folderPath, articles: filtered.slice(0, limit), folders: data.folders || [], total: filtered.length, hasMore: filtered.length > limit, statusNote: 'candidate は予約履歴と保存先からの判定です。履歴外で投稿した記事は判別できません。' });
    }
    if (resource === 'reservations' && req.method === 'GET') {
      const schedules = await readSchedules();
      const id = String(req.query?.id || '');
      const requestId = String(req.query?.requestId || '');
      const items = schedules.filter(item => (item.noteTarget || 'blog_main') === account && (!id || item.id === id) && (!requestId || item.museRequestId === requestId));
      return res.status(200).json({ success: true, reservations: items.map(reservation) });
    }
    if (resource === 'article' && req.method === 'GET') {
      const data = await readArticleContent(account, req.query?.folderPath, req.query?.id || '');
      return res.status(200).json({ success: true, articleId: String(req.query?.id || ''), content: data.content });
    }
    if (resource === 'dry-run' && req.method === 'POST') {
      const articleId = String(req.body?.articleId || '');
      const data = await readArticleContent(account, req.body?.folderPath, articleId);
      const content = String(data.content || '');
      const issues = [];
      if (!content.trim()) issues.push({ level: 'error', code: 'empty', message: '記事本文が空です' });
      if (/(?:生データ|文字起こし|transcript|raw data)\s*[:：]/i.test(content.slice(-5000))) issues.push({ level: 'warning', code: 'raw_data', message: '本文末尾付近に生データを示す見出しがあります。内容を確認してください' });
      const youtube = /https?:\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\//i.test(content);
      const amazon = /https?:\/\/(?:[a-z0-9-]+\.)*(?:amazon\.[a-z.]+|amzn\.to)\//i.test(content);
      return res.status(200).json({ success: true, articleId, issues, checks: { youtubeLinkDetected: youtube, amazonLinkDetected: amazon, externalLinkAvailability: 'not_checked' }, canSchedule: !issues.some(issue => issue.level === 'error'), note: '簡易検査です。リンク切れや本文の品質は確認していません。' });
    }
    if (resource === 'reservations' && req.method === 'POST') {
      const body = req.body || {};
      if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 50) return res.status(400).json({ success: false, error: 'items は1〜50件で指定してください' });
      const hasInterval = body.startAt !== undefined || body.intervalMinutes !== undefined;
      let requested = body.items;
      if (hasInterval) {
        const start = String(body.startAt || '');
        const minutes = Number(body.intervalMinutes);
        if (!/(?:Z|[+-]\d\d:\d\d)$/.test(start) || !Number.isFinite(Date.parse(start)) || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
          return res.status(400).json({ success: false, error: 'startAt と intervalMinutes（1〜1440分）を指定してください' });
        }
        requested = body.items.map((item, index) => ({
          ...item, publishAt: item.publishAt || new Date(Date.parse(start) + index * minutes * 60000).toISOString(),
        }));
      }
      const schedules = await readSchedules();
      const prior = schedules.filter(item => item.museRequestId === String(body.requestId || ''));
      let items;
      if (prior.length) {
        // 再送では、最初に保存した記事情報を用いて同じ要求か確認する。
        items = requested.map(item => {
          const original = prior.find(entry => entry.fileId === item.articleId);
          return { ...item, title: original?.title || '', name: original?.name || '', path: original?.path || '' };
        });
      } else {
        const folderPath = validateFolderPath(body.folderPath);
        const data = await readArticles(account, folderPath);
        const available = new Map((data.articles || []).filter(article => articleStatus(article, schedules, account) === 'candidate').map(article => [String(article.id), article]));
        items = requested.map(item => {
          const article = available.get(String(item.articleId || ''));
          if (!article) throw Object.assign(new Error(`未投稿候補として確認できません: ${String(item.articleId || '')}`), { statusCode: 409 });
          return { articleId: String(article.id), publishAt: item.publishAt, title: article.h1Title || article.name, name: article.name, path: article.path };
        });
      }
      const result = await createMuseReservations({ requestId: body.requestId, noteTarget: account, items });
      return res.status(200).json({ success: result.dispatchFailures.length === 0, replay: result.replay, reservations: result.created.map(reservation), dispatchFailures: result.dispatchFailures });
    }
    if (resource === 'reservations' && req.method === 'DELETE') {
      const id = String(req.body?.reservationId || req.query?.id || '').trim();
      if (!id) return res.status(400).json({ success: false, error: 'reservationId は必須です' });
      const result = await cancelMuseReservation(id, account);
      return res.status(200).json({ success: true, replay: result.replay, reservation: reservation(result.reservation) });
    }
    return res.status(404).json({ success: false, error: '対象の操作がありません' });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, error: error.message || '処理に失敗しました' });
  }
}
