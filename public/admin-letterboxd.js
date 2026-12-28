// /admin/letterboxd: pick the archive, watch the job, read the result. The job lives on the server, so the page keeps
// nothing: every open reads it again, and while it runs the page reads it again every few seconds.
const IMPORT_POLL_MS = 4000;
const IMPORT_MAX_BYTES = 10 * 1024 * 1024;
const importLive = {read: null, sending: false, dismissed: null, timer: null, seq: 0, pending: null, screen: 'loading'};

const importNode = selector => document.querySelector(selector);

function importError(text) {
  const node = importNode('#import-error');
  node.textContent = text;
  node.hidden = !text;
}

function importControls() {
  const file = importNode('#import-file').files?.[0];
  const enabled = importLive.read?.enabled === true;
  importNode('#import-file-name').textContent = file ? file.name : '';
  importNode('#import-choose').disabled = importLive.sending;
  importNode('#import-submit').disabled = importLive.sending || !enabled || !file;
  importNode('#import-submit').textContent = importLive.sending ? 'Отправляем…' : 'Импортировать';
}

function importShow(screen) {
  const changed = screen !== importLive.screen;
  importLive.screen = screen;
  importNode('#import-loading').hidden = screen !== 'loading';
  importNode('#import-pick').hidden = screen !== 'pick';
  const job = importNode('#import-job');
  job.hidden = screen !== 'progress' && screen !== 'done';
  return changed;
}

function importRender({offline = false} = {}) {
  const read = importLive.read, job = read.job, box = importNode('#import-job');
  const active = job?.state === 'running' || job?.state === 'paused';
  if (active) {
    importShow('progress');
    importError('');
    box.innerHTML = importProgressHtml(job, {enabled: read.enabled, offline});
    return;
  }
  const partial = job?.state === 'failed' && job.marksRemoved?.length > 0;
  if ((job?.state === 'completed' || partial) && importLive.dismissed !== job.id) {
    // The result is written once: an open list stays open.
    if (importShow('done')) {box.innerHTML = partial ? importFailedHtml(job) : importDoneHtml(job); box.focus();}
    importError('');
    return;
  }
  const changed = importShow('pick');
  box.innerHTML = '';
  importNode('#import-last').textContent = importLastText(read.lastImportedAt);
  if (changed) importError(!read.enabled ? importErrorText('import_closed') : job?.state === 'failed' ? IMPORT_FAILED_TEXT : '');
  importControls();
}

function importSchedule() {
  clearTimeout(importLive.timer);
  const state = importLive.read?.job?.state;
  if (importLive.read?.enabled && (state === 'running' || state === 'paused')) importLive.timer = setTimeout(importRefresh, IMPORT_POLL_MS);
}

async function importRefresh() {
  const seq = ++importLive.seq;
  clearTimeout(importLive.timer);
  const result = await readImport();
  if (seq !== importLive.seq) return false;
  if (result.ok) {
    importLive.read = result.body;
    importRender();
  } else if (importLive.screen === 'progress') {
    importRender({offline: true});
  } else {
    importShow('pick');
    importError(importErrorText(result.error));
    importControls();
  }
  importSchedule();
  return result.ok;
}

async function importSubmit() {
  const file = importNode('#import-file').files?.[0];
  if (!file || importLive.sending) return;
  importError('');
  if (file.size > IMPORT_MAX_BYTES) {importError(importErrorText('archive_too_large')); return;}
  importLive.sending = true;
  importControls();
  const result = await sendImport(file);
  importLive.sending = false;
  if (result.ok) {
    importNode('#import-file').value = '';
    await importRefresh();
  } else {
    // A lost answer or another tab may have started a job: the read says, and its screen replaces the form.
    await importRefresh();
    if (importLive.screen === 'pick' || result.error === 'import_running') importError(importErrorText(result.error));
  }
  importControls();
}

function onImportSubmit(event) {
  event.preventDefault();
  importLive.pending = importSubmit();
  return importLive.pending;
}

importNode('#import-choose').addEventListener('click', () => importNode('#import-file').click());
importNode('#import-file').addEventListener('change', () => {importError(''); importControls();});
importNode('#import-form').addEventListener('submit', onImportSubmit);
importNode('#import-job').addEventListener('click', event => {
  if (!event.target?.closest?.('[data-import-again]')) return;
  importLive.dismissed = importLive.read.job.id;
  importRender();
});
window.addEventListener('pagehide', () => clearTimeout(importLive.timer));
window.addEventListener('pageshow', event => {if (event.persisted) importLive.pending = importRefresh();});
importLive.pending = importRefresh();
