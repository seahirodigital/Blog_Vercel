const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(path.dirname(__dirname), 'public', 'index.html'), 'utf8');
const begin = source.indexOf('      const openNotePostModal = (options = {}) => {');
const end = source.indexOf('      const handleNotePostSubmit = async', begin);
assert.ok(begin >= 0 && end > begin);
const states = {};
const messages = [];
const reserved = { fileId: 'article-1', publishAt: '2099-01-02T07:43:00.000Z', status: 'scheduled' };
const context = {
  articles: [{ id: 'article-1' }, { id: 'article-2' }],
  selectedArticle: null,
  currentPostTargetIds: ['article-1'],
  scheduledPostIds: new Set(['article-1']),
  scheduledPostMap: new Map([['article-1', reserved]]),
  showToast: message => messages.push(message),
  getNextNotePostDraft: () => ({ date: '2099-01-03', time: '12:00' }),
  toDateInputValue: date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
  toTimeInputValue: date => `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`,
  Date,
};
for (const name of ['EditingExisting', 'TargetIds', 'ActiveTargetId', 'ScheduleDrafts', 'IntervalMode', 'SelectedDate', 'Time', 'IntervalStartDate', 'IntervalStartTime', 'Month', 'Mode', 'ModalOpen']) {
  context['setNotePost' + name] = value => { states[name] = value; };
}
const open = vm.runInNewContext(`${source.slice(begin, end)}; openNotePostModal`, context);
open({ ids: ['article-1'], mode: 'schedule' });
assert.equal(states.ModalOpen, undefined);
assert.ok(messages.some(message => message.includes('予約済み')));
messages.length = 0;
open({ ids: ['article-1'], mode: 'schedule', editExisting: true });
assert.equal(states.ModalOpen, true);
assert.equal(states.EditingExisting, true);
assert.equal(states.ActiveTargetId, 'article-1');
assert.equal(states.ScheduleDrafts['article-1'].date, context.toDateInputValue(new Date(reserved.publishAt)));
assert.equal(states.ScheduleDrafts['article-1'].time, context.toTimeInputValue(new Date(reserved.publishAt)));
assert.equal(states.Mode, 'schedule');
assert.match(source, /scheduledPostIds\.has\(String\(ctxMenu\.article\.id\)\)/);
assert.match(source, /予約投稿の編集/);
assert.match(source, /同じ記事の同じ日時に予約があります/);

(async () => {
  const startSubmit = source.indexOf('      const handleNotePostSubmit = async');
  const endSubmit = source.indexOf('      const handleCancelNotePostSchedule = async', startSubmit);
  assert.ok(startSubmit >= 0 && endSubmit > startSubmit);
  let requests = 0;
  let confirmed = false;
  let confirmCalls = 0;
  const submitContext = {
    notePostMode: 'schedule',
    selectedPostTargets: [{ id: 'article-1', title: '記事', name: '記事.md', path: '' }],
    notePostScheduleDrafts: { 'article-1': { date: states.ScheduleDrafts['article-1'].date, time: states.ScheduleDrafts['article-1'].time } },
    hasChanges: false, notePostIntervalMode: false, notePostRandomOrder: false,
    notePostEditingExisting: true, activeNotePostSchedules: [reserved], selectMode: false,
    normalizeNotePostTime: value => value,
    showToast: message => messages.push(message),
    confirm: () => { confirmCalls++; return confirmed; },
    setNotePostRunning() {}, setNotePostActiveTargetId() {}, loadNotePostSchedules: async () => {},
    triggerNotePost: async () => { requests++; },
    Date,
  };
  const submit = vm.runInNewContext(`${source.slice(startSubmit, endSubmit)}; handleNotePostSubmit`, submitContext);
  messages.length = 0;
  await submit('schedule');
  assert.equal(requests, 0);
  assert.equal(confirmCalls, 0);
  assert.ok(messages.some(message => message.includes('同じ記事の同じ日時')));
  submitContext.notePostScheduleDrafts['article-1'] = { date: '2099-01-03', time: '12:00' };
  await submit('schedule');
  assert.equal(requests, 0);
  assert.equal(confirmCalls, 1);
  confirmed = true;
  await submit('schedule');
  assert.equal(requests, 1);
  console.log('予約済み記事からの編集画面、同時刻の重複防止、別日時追加の確認を検証しました');
})().catch(error => { console.error(error); process.exitCode = 1; });
