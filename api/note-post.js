/**
 * Vercel Serverless Function: note公開投稿トリガー
 *
 * GET    /api/note-post        → 予約投稿一覧を返す
 * POST   /api/note-post        → 即時公開 or 予約投稿を登録
 * DELETE /api/note-post        → 予約投稿をキャンセル
 */

import { randomUUID, createHash } from 'crypto';

const GITHUB_API = 'https://api.github.com';
const DEFAULT_NOTE_TARGET = 'blog_main';
const ALLOWED_NOTE_TARGETS = new Set(['blog_main', 'xpost_tech', 'info_viewer', 'cookie', 'taishi', 'shii']);
const SCHEDULE_VAR_NAME = 'NOTE_POST_SCHEDULES';
const SCHEDULE_FILE_PATH = 'data/note-post-schedules.json';
const RESERVATION_WORKFLOW_PATH = '.github/workflows/note-post-reservations.yml';
const RESERVATION_MONITOR_LEAD_MINUTES = 35;
const RESERVATION_MONITOR_SESSION_MINUTES = 330;
const RESERVATION_MONITOR_POLL_SECONDS = 60;
const RESERVATION_TRIGGER_WINDOW_MINUTES = RESERVATION_MONITOR_LEAD_MINUTES;
const RESERVATION_DIRECT_DISPATCH_MAX_WAIT_SECONDS = 2400;
const RESERVATION_LATE_GRACE_MINUTES = 720;
const RESERVATION_DIRECT_SOURCE = 'github-reservation-direct';

function firstString(value, fallback = '') {
  if (Array.isArray(value)) return value[0] || fallback;
  return typeof value === 'string' ? value : fallback;
}

function normalizeNoteTarget(value) {
  const resolved = typeof value === 'string' && value.trim()
    ? value.trim()
    : DEFAULT_NOTE_TARGET;
  if (!ALLOWED_NOTE_TARGETS.has(resolved)) {
    throw new Error(`noteTarget が不正です: ${resolved}`);
  }
  return resolved;
}

function parseSchedules(rawValue) {
  if (!rawValue) return [];
  try {
    const parsed = JSON.parse(rawValue);
    return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === 'object') : [];
  } catch {
    return [];
  }
}

function normalizeArticleMap(articles) {
  const map = new Map();
  if (!Array.isArray(articles)) return map;
  for (const article of articles) {
    if (!article || typeof article !== 'object' || !article.id) continue;
    map.set(String(article.id), {
      title: firstString(article.title, firstString(article.h1Title, firstString(article.name, ''))),
      name: firstString(article.name, ''),
      path: firstString(article.path, ''),
    });
  }
  return map;
}

function toIsoString(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString();
}

function encodeContent(value) {
  return Buffer.from(value, 'utf8').toString('base64');
}

function decodeContent(value) {
  return Buffer.from(String(value || '').replace(/\n/g, ''), 'base64').toString('utf8');
}

function encodeRepoPath(path) {
  return String(path || '').split('/').map(encodeURIComponent).join('/');
}

function cronFromDate(date) {
  return `${date.getUTCMinutes()} ${date.getUTCHours()} ${date.getUTCDate()} ${date.getUTCMonth() + 1} *`;
}

function generateReservationCrons(schedules, now = new Date()) {
  const nowMs = now.getTime();
  const leadMs = RESERVATION_MONITOR_LEAD_MINUTES * 60 * 1000;
  const sessionMs = RESERVATION_MONITOR_SESSION_MINUTES * 60 * 1000;
  const entries = (schedules || [])
    .filter(item => item && item.status === 'scheduled')
    .map((item) => {
      const publishMs = Date.parse(item.publishAt || '');
      return Number.isFinite(publishMs) ? { item, publishMs } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.publishMs - b.publishMs);

  const sessions = [];
  for (const entry of entries) {
    const monitorStartMs = entry.publishMs - leadMs;
    if (monitorStartMs <= nowMs) continue;

    const current = sessions[sessions.length - 1];
    if (current && entry.publishMs <= current.monitorEndMs) {
      continue;
    }

    sessions.push({
      monitorStartMs,
      monitorEndMs: monitorStartMs + sessionMs,
      cron: cronFromDate(new Date(monitorStartMs)),
    });
  }

  return sessions.map(session => session.cron);
}

function buildReservationWorkflow(schedules) {
  const crons = generateReservationCrons(schedules);
  const lines = [
    'name: Note 公開投稿 予約監視セッション',
    '',
    '# このファイルは予約一覧から自動生成します。',
    '# 1回起動した監視ジョブが、セッション中に定期確認して対象予約を起動します。',
    '',
    'on:',
    '  workflow_dispatch:',
  ];

  if (crons.length > 0) {
    lines.push('  schedule:');
    for (const cron of crons) {
      lines.push(`    - cron: '${cron}'`);
    }
  }

  lines.push(
    '',
    'jobs:',
    '  dispatch-reserved-posts:',
    '    runs-on: ubuntu-latest',
    `    timeout-minutes: ${RESERVATION_MONITOR_SESSION_MINUTES + 10}`,
    '    concurrency:',
    '      group: note-post-reservation-dispatch',
    '      cancel-in-progress: false',
    '    permissions:',
    '      actions: write',
    '      contents: write',
    '    steps:',
    '      - name: リポジトリをチェックアウト',
    '        uses: actions/checkout@v4',
    '',
    '      - name: 予約時刻が近い投稿ジョブを監視して起動',
    '        env:',
    '          GH_PAT: ${{ secrets.GH_PAT }}',
    '          GITHUB_TOKEN: ${{ github.token }}',
    '          NOTE_POST_SCHEDULE_SOURCE: github-reservation-monitor',
    `          NOTE_POST_QUEUE_STALE_MINUTES: "90"`,
    `          NOTE_POST_PRESTART_WINDOW_MINUTES: "${RESERVATION_TRIGGER_WINDOW_MINUTES}"`,
    `          NOTE_POST_LATE_GRACE_MINUTES: "${RESERVATION_LATE_GRACE_MINUTES}"`,
    `          NOTE_POST_MONITOR_MODE: "true"`,
    `          NOTE_POST_MONITOR_DURATION_MINUTES: "${RESERVATION_MONITOR_SESSION_MINUTES}"`,
    `          NOTE_POST_MONITOR_POLL_SECONDS: "${RESERVATION_MONITOR_POLL_SECONDS}"`,
    '        run: python .github/scripts/note_post_schedule_dispatch.py',
  );

  return `${lines.join('\n')}\n`;
}

function selectDirectDispatchItems(items, now = new Date()) {
  const nowMs = now.getTime();
  return (items || []).filter((item) => {
    const publishMs = Date.parse(item.publishAt || '');
    if (!Number.isFinite(publishMs)) return false;
    const waitMs = publishMs - nowMs;
    return waitMs <= RESERVATION_DIRECT_DISPATCH_MAX_WAIT_SECONDS * 1000 && waitMs >= -60_000;
  });
}

function markSchedulesQueued(schedules, ids, source, now = new Date()) {
  const targetIds = new Set(ids);
  const queuedAt = now.toISOString();
  return schedules.map((item) => {
    if (!item || !targetIds.has(item.id)) return item;
    return {
      ...item,
      status: 'queued',
      queuedAt,
      queuedBy: source,
      dispatchAttempts: Number(item.dispatchAttempts || 0) + 1,
      error: '',
    };
  });
}

function isCancellableSchedule(item) {
  return item && (item.status === 'scheduled' || item.status === 'queued');
}

async function githubFetch(repo, token, path, options = {}) {
  return await fetch(`${GITHUB_API}/repos/${repo}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.headers || {}),
    },
  });
}

async function readRepoFile(repo, token, path) {
  const response = await githubFetch(repo, token, `/contents/${encodeRepoPath(path)}`);
  if (response.status === 404) return { exists: false, sha: '', content: '' };
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`${path} 取得失敗: ${response.status} ${text.slice(0, 200)}`);
  }
  const data = await response.json();
  return {
    exists: true,
    sha: data.sha || '',
    content: decodeContent(data.content || ''),
  };
}

async function syncReservationWorkflow(repo, token, schedules) {
  let updated = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const source = await readSchedulesFile(repo, token);
    const latest = source.exists ? source.schedules : schedules;
    const content = buildReservationWorkflow(latest);
    const current = await readRepoFile(repo, token, RESERVATION_WORKFLOW_PATH);
    if (!current.exists || current.content !== content) {
      const body = { message: 'Update note post reservation workflow', content: encodeContent(content) };
      if (current.sha) body.sha = current.sha;
      const response = await githubFetch(repo, token, `/contents/${encodeRepoPath(RESERVATION_WORKFLOW_PATH)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (response.status === 409 || response.status === 422) continue;
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`予約専用Workflow更新失敗: ${response.status} ${text.slice(0, 300)}`);
      }
      updated = true;
    }
    const confirmed = await readSchedulesFile(repo, token);
    if (confirmed.sha === source.sha) return { updated, cronCount: generateReservationCrons(latest).length };
  }
  throw new Error('予約一覧が更新されたため、予約監視の同期を再試行してください');
}

async function readGithubVariable(repo, token, name) {
  const response = await githubFetch(repo, token, `/actions/variables/${name}`);
  if (response.status === 404) return '';
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub Variable取得失敗: ${response.status} ${text.slice(0, 200)}`);
  }
  const data = await response.json();
  return data.value || '';
}

async function loadSchedules(repo, token) {
  const file = await readSchedulesFile(repo, token);
  if (file.exists && file.schedules.length > 0) return file.schedules;

  const raw = await readGithubVariable(repo, token, SCHEDULE_VAR_NAME);
  const variableSchedules = parseSchedules(raw);
  if (file.exists) {
    if (variableSchedules.length > 0) {
      await saveSchedules(repo, token, variableSchedules);
      return variableSchedules;
    }
    return file.schedules;
  }

  if (variableSchedules.length > 0) {
    await saveSchedules(repo, token, variableSchedules);
  }
  return variableSchedules;
}

async function saveSchedules(repo, token, schedules, expectedSchedules = null) {
  const sorted = [...schedules].sort((a, b) => {
    const left = new Date(a.publishAt || 0).getTime();
    const right = new Date(b.publishAt || 0).getTime();
    return left - right;
  });
  const file = await readSchedulesFile(repo, token);
  if (expectedSchedules && JSON.stringify(file.schedules) !== JSON.stringify(expectedSchedules)) {
    throw new Error('予約一覧が更新されました。最新の一覧を確認して再試行してください');
  }
  const body = {
    message: 'Update note post schedules',
    content: encodeContent(`${JSON.stringify(sorted, null, 2)}\n`),
  };
  if (file.sha) body.sha = file.sha;
  const response = await githubFetch(repo, token, `/contents/${encodeRepoPath(SCHEDULE_FILE_PATH)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`予約ファイル更新失敗: ${response.status} ${text.slice(0, 200)}`);
  }
  return sorted;
}

async function readSchedulesFile(repo, token) {
  const response = await githubFetch(repo, token, `/contents/${encodeRepoPath(SCHEDULE_FILE_PATH)}`);
  if (response.status === 404) return { exists: false, sha: '', schedules: [] };
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`予約ファイル取得失敗: ${response.status} ${text.slice(0, 200)}`);
  }
  const data = await response.json();
  return {
    exists: true,
    sha: data.sha || '',
    schedules: parseSchedules(decodeContent(data.content || '')),
  };
}

async function dispatchNotePostWorkflow(repo, token, item) {
  const response = await githubFetch(repo, token, '/actions/workflows/note-post.yml/dispatches', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ref: 'main',
      inputs: {
        file_id: item.fileId,
        no_top_image: String(Boolean(item.noTopImage)),
        note_target: item.noteTarget || DEFAULT_NOTE_TARGET,
        publish_mode: item.mode || (item.id ? 'scheduled_due' : 'now'),
        scheduled_at: item.publishAt || '',
        schedule_id: item.id || '',
        article_title: item.title || item.name || '',
      },
    }),
  });

  if (response.status === 204) return { success: true };
  const text = await response.text();
  return { success: false, error: text || `HTTP ${response.status}` };
}

function buildScheduleItems(ids, body, noteTarget) {
  const now = new Date().toISOString();
  const articleMap = normalizeArticleMap(body.articles);
  const scheduleMap = new Map();
  if (Array.isArray(body.scheduleItems)) {
    for (const item of body.scheduleItems) {
      if (!item || typeof item !== 'object') continue;
      const fileId = firstString(item.fileId || item.id, '');
      if (!fileId) continue;
      scheduleMap.set(String(fileId), item);
    }
  }
  return ids.map((fileId) => {
    const meta = articleMap.get(String(fileId)) || {};
    const scheduleMeta = scheduleMap.get(String(fileId)) || {};
    const publishAt = toIsoString(scheduleMeta.publishAt || scheduleMeta.scheduledAt || body.publishAt || body.scheduledAt || body.scheduleAt);
    if (!publishAt) {
      throw new Error(`publishAt は必須です: ${fileId}`);
    }
    if (new Date(publishAt).getTime() <= Date.now() - 60_000) {
      throw new Error(`予約日時は現在時刻より後にしてください: ${firstString(meta.title, firstString(meta.name, fileId))}`);
    }
    return {
      id: randomUUID(),
      status: 'scheduled',
      fileId: String(fileId),
      title: firstString(scheduleMeta.title, firstString(meta.title, firstString(body.articleTitle, ''))),
      name: firstString(scheduleMeta.name, firstString(meta.name, firstString(body.articleName, ''))),
      path: firstString(scheduleMeta.path, firstString(meta.path, '')),
      noteTarget,
      noTopImage: Boolean(scheduleMeta.noTopImage || scheduleMeta.no_top_image || body.noTopImage || body.no_top_image),
      publishAt,
      createdAt: now,
      queuedAt: '',
      publishedAt: '',
      publishedUrl: '',
      error: '',
    };
  });
}

export async function readMuseSchedules() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw Object.assign(new Error('予約の保存先が設定されていません'), { statusCode: 503 });
  const file = await readRepoFile(process.env.GITHUB_REPO || 'seahirodigital/Blog_Vercel', token, SCHEDULE_FILE_PATH);
  if (!file.exists) throw Object.assign(new Error('予約ファイルが見つかりません'), { statusCode: 503 });
  try {
    const schedules = JSON.parse(file.content);
    if (!Array.isArray(schedules)) throw new Error();
    return schedules;
  } catch {
    throw Object.assign(new Error('予約ファイルを読み取れません'), { statusCode: 503 });
  }
}

// Muse の予約は、読み込んだ版を条件に更新して二重登録と他の更新の消失を防ぐ。
export async function createMuseReservations(body) {
  const repo = process.env.GITHUB_REPO || 'seahirodigital/Blog_Vercel';
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw Object.assign(new Error('予約の保存先が設定されていません'), { statusCode: 503 });
  const requestId = String(body.requestId || '').trim();
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(requestId)) throw Object.assign(new Error('requestId は英数字、ハイフン、アンダースコアで指定してください'), { statusCode: 400 });
  const target = normalizeNoteTarget(body.noteTarget);
  const input = body.items;
  if (!Array.isArray(input) || input.length < 1 || input.length > 50) throw Object.assign(new Error('items は1〜50件で指定してください'), { statusCode: 400 });
  const items = input.map(item => {
    const articleId = String(item.articleId || '').trim();
    const publishAt = String(item.publishAt || '').trim();
    if (!articleId || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(publishAt) || !Number.isFinite(Date.parse(publishAt))) {
      throw Object.assign(new Error('記事IDとタイムゾーン付き予約日時を指定してください'), { statusCode: 400 });
    }
    return { articleId, publishAt: new Date(publishAt).toISOString(), title: String(item.title || '').slice(0, 300), name: String(item.name || '').slice(0, 300), path: String(item.path || '').slice(0, 1000) };
  });
  if (new Set(items.map(item => item.articleId)).size !== items.length) throw Object.assign(new Error('同じ記事が複数指定されています'), { statusCode: 400 });
  const fingerprint = createHash('sha256').update(JSON.stringify({ target, items })).digest('hex');
  let created = [], saved = [], replay = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const file = await readRepoFile(repo, token, SCHEDULE_FILE_PATH);
    if (!file.exists) throw Object.assign(new Error('予約ファイルが見つかりません'), { statusCode: 503 });
    let existing;
    try { existing = JSON.parse(file.content); if (!Array.isArray(existing)) throw new Error(); }
    catch { throw Object.assign(new Error('予約ファイルを読み取れません'), { statusCode: 503 }); }
    const previous = existing.filter(item => item.museRequestId === requestId);
    if (previous.length) {
      if (previous.some(item => item.museFingerprint !== fingerprint) || previous.length !== items.length) throw Object.assign(new Error('この requestId は別の予約に使用済みです'), { statusCode: 409 });
      created = previous; saved = existing; replay = true; break;
    }
    if (items.some(item => Date.parse(item.publishAt) <= Date.now() + 60000)) throw Object.assign(new Error('予約日時は現在より1分以上後にしてください'), { statusCode: 400 });
    for (const item of items) {
      if (existing.some(entry => entry.fileId === item.articleId && (entry.noteTarget || DEFAULT_NOTE_TARGET) === target && entry.status !== 'cancelled')) {
        throw Object.assign(new Error(`予約・投稿履歴の確認が必要です: ${item.articleId}`), { statusCode: 409 });
      }
    }
    const now = new Date().toISOString();
    created = items.map(item => ({
      id: randomUUID(), status: 'scheduled', fileId: item.articleId, title: item.title,
      name: item.name, path: item.path, noteTarget: target, noTopImage: false,
      publishAt: item.publishAt, createdAt: now, queuedAt: '', publishedAt: '', publishedUrl: '', error: '',
      museRequestId: requestId, museFingerprint: fingerprint,
    }));
    const direct = selectDirectDispatchItems(created);
    saved = direct.length ? markSchedulesQueued([...existing, ...created], direct.map(item => item.id), RESERVATION_DIRECT_SOURCE) : [...existing, ...created];
    saved.sort((a, b) => Date.parse(a.publishAt || 0) - Date.parse(b.publishAt || 0));
    const response = await githubFetch(repo, token, `/contents/${encodeRepoPath(SCHEDULE_FILE_PATH)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Register Muse note reservations', sha: file.sha, content: encodeContent(`${JSON.stringify(saved, null, 2)}\n`) }),
    });
    if (response.status === 409 || response.status === 422) { saved = []; continue; }
    if (!response.ok) throw Object.assign(new Error(`予約の保存に失敗しました: HTTP ${response.status}`), { statusCode: 503 });
    created = created.map(item => saved.find(entry => entry.id === item.id));
    break;
  }
  if (!saved.length) throw Object.assign(new Error('予約の更新が競合しました。同じ requestId で再試行してください'), { statusCode: 409 });
  // 保存後に同期が失敗しても、同じ requestId の再送で同期を再試行できる。
  await syncReservationWorkflow(repo, token, saved);
  const dispatchFailures = [];
  if (!replay) {
    for (const item of created.filter(entry => entry.status === 'queued')) {
      const result = await dispatchNotePostWorkflow(repo, token, item);
      if (!result.success) dispatchFailures.push({ reservationId: item.id, error: result.error });
    }
  }
  return { replay, created, dispatchFailures };
}

export async function cancelMuseReservation(id, account) {
  const repo = process.env.GITHUB_REPO || 'seahirodigital/Blog_Vercel';
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw Object.assign(new Error('予約の保存先が設定されていません'), { statusCode: 503 });
  for (let attempt = 0; attempt < 5; attempt++) {
    const file = await readRepoFile(repo, token, SCHEDULE_FILE_PATH);
    let schedules;
    try { schedules = JSON.parse(file.content); if (!Array.isArray(schedules)) throw new Error(); }
    catch { throw Object.assign(new Error('予約ファイルを読み取れません'), { statusCode: 503 }); }
    const item = schedules.find(entry => entry.id === id && (entry.noteTarget || DEFAULT_NOTE_TARGET) === account);
    if (!item) throw Object.assign(new Error('予約が見つかりません'), { statusCode: 404 });
    if (item.status === 'cancelled') {
      await syncReservationWorkflow(repo, token, schedules);
      return { reservation: item, replay: true };
    }
    if (item.status !== 'scheduled') throw Object.assign(new Error('投稿処理が始まった予約は自動取消できません'), { statusCode: 409 });
    const updated = { ...item, status: 'cancelled', cancelledAt: new Date().toISOString() };
    const next = schedules.map(entry => entry.id === id ? updated : entry);
    const response = await githubFetch(repo, token, `/contents/${encodeRepoPath(SCHEDULE_FILE_PATH)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Cancel Muse note reservation', sha: file.sha, content: encodeContent(`${JSON.stringify(next, null, 2)}\n`) }),
    });
    if (response.status === 409 || response.status === 422) continue;
    if (!response.ok) throw Object.assign(new Error(`予約の取消に失敗しました: HTTP ${response.status}`), { statusCode: 503 });
    await syncReservationWorkflow(repo, token, next);
    return { reservation: updated, replay: false };
  }
  throw Object.assign(new Error('予約の更新が競合しました。再試行してください'), { statusCode: 409 });
}

export default async function handler(req, res) {
  if (req.query?.museApi === '1') {
    const { default: museHandler } = await import('../lib/muse-handler.js');
    return museHandler(req, res);
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const githubToken = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || 'seahirodigital/Blog_Vercel';

  if (!githubToken) {
    return res.status(500).json({ error: 'GITHUB_TOKEN が設定されていません' });
  }

  try {
    if (req.method === 'GET') {
      const schedules = await loadSchedules(repo, githubToken);
      return res.status(200).json({ schedules });
    }

    if (req.method === 'DELETE') {
      const bodyIds = Array.isArray(req.body?.scheduleIds) ? req.body.scheduleIds : [];
      const queryIds = Array.isArray(req.query?.scheduleIds)
        ? req.query.scheduleIds
        : firstString(req.query?.scheduleIds, '').split(',');
      const scheduleIds = [
        firstString(req.body?.scheduleId || req.query?.scheduleId, ''),
        ...bodyIds,
        ...queryIds,
      ].map(id => String(id || '').trim()).filter(Boolean);
      const cancelAll = Boolean(req.body?.cancelAll || req.query?.cancelAll === 'true');
      const schedules = await loadSchedules(repo, githubToken);
      const targetIds = new Set(cancelAll
        ? schedules.filter(isCancellableSchedule).map(item => item.id)
        : scheduleIds);

      if (targetIds.size === 0) {
        return res.status(400).json({ error: 'scheduleId は必須です' });
      }

      const cancelledAt = new Date().toISOString();
      const cancelledIds = [];
      const next = schedules.map((item) => {
        if (!item || !targetIds.has(item.id) || !isCancellableSchedule(item)) return item;
        cancelledIds.push(item.id);
        return { ...item, status: 'cancelled', cancelledAt };
      });
      const saved = await saveSchedules(repo, githubToken, next, schedules);
      const reservationWorkflow = await syncReservationWorkflow(repo, githubToken, saved);
      return res.status(200).json({
        success: true,
        schedules: saved,
        cancelledIds,
        cancelledCount: cancelledIds.length,
        reservationWorkflow,
      });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const body = req.body || {};
    const ids = Array.isArray(body.fileIds)
      ? body.fileIds.filter(Boolean).map(String)
      : body.fileId
        ? [String(body.fileId)]
        : [];
    if (ids.length === 0) {
      return res.status(400).json({ error: 'fileId または fileIds は必須です' });
    }

    const noteTarget = normalizeNoteTarget(body.noteTarget);
    const mode = firstString(body.mode || body.action, 'now');

    if (mode === 'schedule') {
      const existing = await loadSchedules(repo, githubToken);
      const items = buildScheduleItems(ids, body, noteTarget);
      const directDispatchItems = selectDirectDispatchItems(items);
      const directIds = directDispatchItems.map(item => item.id);
      const prepared = directIds.length > 0
        ? markSchedulesQueued([...existing, ...items], directIds, RESERVATION_DIRECT_SOURCE)
        : [...existing, ...items];
      let schedules = await saveSchedules(repo, githubToken, prepared, existing);
      let reservationWorkflow = await syncReservationWorkflow(repo, githubToken, schedules);
      const directDispatched = [];
      const directFailures = [];

      for (const item of directDispatchItems) {
        const queuedItem = schedules.find(schedule => schedule.id === item.id) || item;
        const result = await dispatchNotePostWorkflow(repo, githubToken, queuedItem);
        if (result.success) {
          directDispatched.push({ id: item.id, fileId: item.fileId, title: item.title || item.name || '' });
        } else {
          directFailures.push({
            id: item.id,
            fileId: item.fileId,
            title: item.title || item.name || '',
            error: result.error,
          });
        }
      }

      if (directFailures.length > 0) {
        const failureMap = new Map(directFailures.map(item => [item.id, item.error]));
        schedules = await saveSchedules(
          repo,
          githubToken,
          schedules.map((item) => failureMap.has(item.id)
            ? { ...item, status: 'error', error: failureMap.get(item.id) }
            : item),
          schedules,
        );
        reservationWorkflow = await syncReservationWorkflow(repo, githubToken, schedules);
      }

      return res.status(200).json({
        success: directFailures.length === 0,
        message: directFailures.length === 0
          ? `${items.length}件のnote公開予約を登録しました。`
          : `予約登録後の事前起動に一部失敗しました: ${directFailures.map(item => item.fileId).join(', ')}`,
        schedules,
        created: items,
        directDispatched,
        directFailures,
        reservationWorkflow,
      });
    }

    const articleMap = normalizeArticleMap(body.articles);
    const results = [];
    for (const fileId of ids) {
      const meta = articleMap.get(fileId) || {};
      const item = {
        id: '',
        fileId,
        title: firstString(meta.title, firstString(body.articleTitle, '')),
        name: firstString(meta.name, firstString(body.articleName, '')),
        noteTarget,
        noTopImage: Boolean(body.noTopImage || body.no_top_image),
        mode: 'now',
      };
      const result = await dispatchNotePostWorkflow(repo, githubToken, item);
      results.push({ fileId, ...result });
      if (ids.length > 1) await new Promise(resolve => setTimeout(resolve, 500));
    }

    const allSuccess = results.every(result => result.success);
    return res.status(200).json({
      success: allSuccess,
      message: allSuccess
        ? `${results.length}件のnote公開投稿を開始しました。`
        : `一部失敗: ${results.filter(result => !result.success).map(result => result.fileId).join(', ')}`,
      results,
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}
