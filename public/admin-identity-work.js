// The unified identity queue, its own page /admin/identity: one read-only list over GET /api/admin/identity-work. It starts no action, no import, no step,
// no external call. The only requests are GETs of that route. State lives in memory; a stale cursor keeps the rows on screen and
// says they are not current, and the owner reloads from the first page.
const iwLive = {state: {type: '', disposition: '', include: false, q: ''}, rows: [], next: null, coverage: {}, evidenceHistory: null, moreFailed: false, mode: 'idle', seq: 0, controller: null, error: null, started: false};

function iwEl(id) {return document.querySelector('#' + id);}
function iwSetHidden(id, hidden) {const node = iwEl(id); if (node) node.hidden = hidden;}
function iwReadForm() {
  return {type: iwEl('iw-type').value, disposition: iwEl('iw-disposition').value, include: iwEl('iw-include').checked, q: iwEl('iw-q').value.trim()};
}
function iwPaint() {
  const view = {mode: iwLive.mode, rows: iwLive.rows, nextCursor: iwLive.next, coverage: iwLive.coverage};
  const busy = iwLive.mode === 'loading' || iwLive.mode === 'more';
  iwSetHidden('iw-loading', !busy);
  iwEl('iw-loading').setAttribute('aria-busy', busy ? 'true' : 'false');
  const failed = iwLive.mode === 'error';
  iwSetHidden('iw-error', !failed);
  iwEl('iw-error-text').textContent = failed ? iwEl('iw-error-text').dataset.text || '' : '';
  iwSetHidden('iw-stale', iwLive.mode !== 'stale');
  iwEl('iw-verdict').textContent = iwLive.mode === 'idle' ? 'Очередь ещё не прочитана.' : iwVerdict(view);
  iwEl('iw-results').innerHTML = iwRowsHtml(iwLive.rows);
  const empty = !busy && !failed && !iwLive.rows.length && iwLive.mode !== 'idle';
  iwSetHidden('iw-empty', !empty);
  if (empty) iwEl('iw-empty-text').textContent = iwEmptyText(view);
  iwEl('iw-coverage-body').innerHTML = iwCoverageHtml(iwLive.coverage);
  const more = iwEl('iw-more');
  // A failed "show more" keeps the rows and the cursor, so it can be repeated. A failed first page or a stale list has nothing to continue.
  more.hidden = !iwLive.next || (iwLive.mode === 'error' && !iwLive.moreFailed) || iwLive.mode === 'stale';
  more.disabled = iwLive.mode === 'more' || iwLive.mode === 'loading';
  more.textContent = iwLive.mode === 'more' ? 'Читаем…' : 'Показать ещё';
  iwEl('iw-include').disabled = iwEl('iw-disposition').value !== '';
}
function iwFail(code) {
  iwLive.mode = 'error';
  iwEl('iw-error-text').dataset.text = iwErrorText(code);
  iwEl('iw-error-text').textContent = iwErrorText(code);
}
async function iwLoad(more) {
  if (iwLive.controller) iwLive.controller.abort();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  iwLive.controller = controller;
  const seq = ++iwLive.seq;
  const state = more ? iwLive.state : iwReadForm();
  // A first page starts a new query: nothing of the previous query (rows, coverage, pin, cursor) may stay on screen as current,
  // and the previous cursor must never be sent with the new filter.
  if (!more) {iwLive.state = state; iwLive.rows = []; iwLive.next = null; iwLive.coverage = {}; iwLive.evidenceHistory = null;}
  iwLive.mode = more ? 'more' : 'loading';
  iwLive.moreFailed = false;
  iwPaint();
  const cursor = more ? iwLive.next : null;
  const result = await loadIdentityWork(state, cursor, {signal: controller ? controller.signal : undefined});
  if (seq !== iwLive.seq || result.mode === 'aborted') return;
  if (result.mode === 'stale') {iwLive.mode = 'stale'; iwPaint(); return;}
  if (result.mode === 'error') {iwLive.moreFailed = Boolean(more); iwFail(result.error); iwPaint(); return;}
  iwLive.mode = 'ready';
  // Live keyset pages (ADR 0273): a row whose age or order changed between pages may be served twice, and is shown once.
  const shown = new Set(more ? iwLive.rows.map(row => row.key) : []);
  iwLive.rows = more ? iwLive.rows.concat(result.rows.filter(row => !shown.has(row.key))) : result.rows;
  iwLive.next = result.nextCursor;
  // Rows are appended, so what an earlier page of this query left undecided stays flagged; the coverage of the page just loaded is the current state.
  iwLive.coverage = iwWithEarlier(result.coverage, iwLive.evidenceHistory);
  iwLive.evidenceHistory = iwEvidenceRecord(iwLive.evidenceHistory, result.coverage?.letterboxd_rated_candidate?.page?.evidence);
  iwPaint();
}
function iwReset() {
  iwEl('iw-type').value = ''; iwEl('iw-disposition').value = ''; iwEl('iw-include').checked = false; iwEl('iw-q').value = '';
  iwLoad(false);
}
function startIdentityWork() {
  if (iwLive.started || !iwEl('iw-section')) return;
  iwLive.started = true;
  iwEl('iw-form').addEventListener('submit', event => {event.preventDefault(); iwLoad(false);});
  iwEl('iw-disposition').addEventListener('change', iwPaint);
  iwEl('iw-reset').addEventListener('click', iwReset);
  iwEl('iw-refresh').addEventListener('click', () => iwLoad(false));
  iwEl('iw-reload').addEventListener('click', () => iwLoad(false));
  iwEl('iw-retry').addEventListener('click', () => iwLoad(iwLive.moreFailed));
  iwEl('iw-more').addEventListener('click', () => iwLoad(true));
  iwLoad(false);
}

startIdentityWork();
