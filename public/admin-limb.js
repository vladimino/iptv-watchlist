// The Limb page as weeding (ADR 0306): one observation at a time, a bed of ten answers. Reads: one window of
// /limb/stuck when the queue of this tab is empty, one /limb/candidates per card. «Это он» is the existing identity confirm
// and execute pair (after it, ADR 0181's bounded preview once, then similar
// observations one at a time, each answered as its own single assignment), «Не фильм» one write of its own (ADR 0312), «Отменить» the existing revoke or that write reversed; nothing is repeated on an unknown outcome. «Позже» is kept in this browser only.
const GARDEN_BED = 10;
const GARDEN_WINDOWS = 2;
// At most this many similar observations are asked about after one «Это он».
const GARDEN_SIMILAR = 10;
// How long the next card may wait for the preview; a later answer is ignored.
const GARDEN_SIMILAR_WAIT = 4000;
// After this long the progress line says the request is slow and still running.
const GARDEN_SLOW = 5000;
// Bracketed suffixes that name a broadcast format, not another film.
const GARDEN_FORMAT = /(\s*[([](?:v\.?o\.?(?:s\.?(?:e\.?)?)?|hd|uhd|4k|sd|3d|dual)[)\]])+\s*$/i;
const GARDEN_LATER = 'limb-later';
const GARDEN_BASIS = 'Выбрано владельцем в Лимбе';
// Groups most likely to have a ready answer come first, within the rows read so far.
const GARDEN_ORDER = ['held', 'year', 'runtime', 'other', 'same', 'title'];
const GARDEN_ERRORS = {
  writer_active: 'Занято: идёт проверка программы. Ничего не изменено, попробуй чуть позже.',
  lease_held: 'Занято: запись не освободилась. Ничего не изменено, нажми ещё раз.',
  series_unknown: 'Сейчас нельзя проверить состояние. Ничего не изменено.',
  record_changed: 'Запись успела измениться. Попробуй ещё раз.',
  stale_pin: 'Запись успела измениться. Попробуй ещё раз.',
  not_found: 'Этой записи уже нет в программе.',
  // Adding a film that is not in the catalogue (ADR 0313).
  film_removed: 'Этот фильм убран из каталога. Чтобы привязать, сначала верни его.',
  film_excluded: 'Этот фильм исключён из каталога. Ничего не изменено.',
  tmdb_retired: 'Эта запись TMDB заменена или удалена. Выбери другую.',
  policy_excluded: 'Документальные фильмы и концерты в каталог не добавляются. Ничего не изменено.',
  tmdb_not_found: 'В TMDB такого фильма нет. Ничего не изменено.',
  tmdb_unavailable: 'TMDB не ответил. Ничего не изменено, попробуй ещё раз.',
  writer_closed: 'Добавлять фильмы сейчас нельзя. Ничего не изменено.',
  removal_unavailable: 'Добавлять фильмы сейчас нельзя. Ничего не изменено.',
  admission_refused: 'Каталог не принял фильм, связь не записана.',
  film_unresolved: 'Фильм добавлен не до конца, связь не записана. Нажми «Это он» ещё раз.',
  add_unstored: 'Не получилось начать добавление. Ничего не изменено, попробуй ещё раз.',
};
// Answers are refused while the programme is being published (ADR 0135), so the page says so before anything is pressed. Discovery at work is no hold (ADR 0317).
const GARDEN_HOLD = 'Обновляется программа передач, ответы принимаются после её выхода';
// Why a film added by an answer stays after «Отменить».
const GARDEN_KEPT = {
  other_answer: 'на него ссылается ещё один твой ответ', rating: 'у него есть твоя оценка', viewing: 'у него есть просмотр', watched: 'он отмечен просмотренным',
  watchlist: 'он в Watchlist', anticipated: 'на нём стоит «Особо жду»', sync: 'по нему ждёт синхронизация', import: 'по нему идёт импорт', unreadable: 'не удалось проверить твои отметки',
};
const GARDEN_UNKNOWN = 'Ответа не было. Неизвестно, сохранилось ли: повторять не стоит, обнови страницу позже.';
const GARDEN_SPROUT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 23V11M12 16C7 16 4 13 4 8c5 0 8 3 8 8M12 13c0-5 3-8 8-8 0 5-3 8-8 8M7 23l2-5M17 23l-2-5"/></svg>';
const gd = {answers: null, notice: null, queue: [], next: null, read: false, bed: [], card: null, marked: null, busy: false, turn: 0, later: new Set(), back: new Set(), stop: null, finding: false, seek: 0, revoked: new Set(), pending: null, hold: null, checkFailed: false, refusals: new Set(), wrong: null, result: null};

const gardenEl = () => document.querySelector('#garden');
function gardenEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
}
function gardenLoadLater() {
  try { gd.later = new Set(JSON.parse(localStorage.getItem(GARDEN_LATER) || '[]')); } catch { gd.later = new Set(); }
}
function gardenSaveLater() {
  try { localStorage.setItem(GARDEN_LATER, JSON.stringify([...gd.later])); } catch { /* private mode: «Позже» lasts until the page is closed */ }
}
// A write is known to have changed nothing only when a readable refusal below 500 says so.
const gardenLost = done => !done.body || done.status === 0 || done.status >= 500 || done.error === 'in_progress' || done.body.state === 'unknown'
  || (done.ok && done.body.state !== 'applied' && done.body.state !== 'succeeded');
// One write at a time: the pressed button spins, every other one is disabled, and a fixed line says what is being done.
function gardenBegin(kind, id, label, status) {
  gd.busy = true;
  const pending = {kind, id, label, status};
  pending.timer = setTimeout(() => {
    if (gd.pending !== pending) return;
    pending.slow = true;
    gardenRender();
  }, GARDEN_SLOW);
  gd.pending = pending;
}
function gardenEnd() {
  clearTimeout(gd.pending?.timer);
  gd.pending = null;
  gd.busy = false;
}
const gardenIs = (kind, id) => gd.pending?.kind === kind && gd.pending.id === id;
const GARDEN_SPIN = '<i class="gd-spin" aria-hidden="true"></i>';
const gardenWait = text => `<p class="pl-note" role="status">${GARDEN_SPIN}${text}</p>`;
const gardenShowTop = () => gardenEl().querySelector?.('.wz-top')?.scrollIntoView({block: 'start'});
// A button that may be far from the message about it: bring that message on screen.
const gardenShowError = () => gardenEl().querySelector?.('[role="alert"]')?.scrollIntoView({block: 'nearest'});
// The inside of a button: its own words, or the spinner and what it is doing now.
const gardenLabel = (kind, id, text) => gardenIs(kind, id) ? GARDEN_SPIN + gd.pending.label : text;
// The buttons a hold refuses. «Позже», search and «Выбрать» write nothing on the server and stay.
const gardenWrites = (kind, id) => kind === 'pick' || kind === 'restore' || kind === 'revoke' || (kind === 'undo' && !gd.bed.find(item => item.key === id)?.later) || (kind === 'act' && (id === 'notfilm' || id === 'unlink' || id === 'shelve' || id === 'unshelve'));
const gardenState = (kind, id) => `${gardenIs(kind, id) ? ' aria-busy="true"' : ''}${gd.busy || (gd.hold && gardenWrites(kind, id)) ? ' disabled' : ''}`;
// Every read of this page brings the state along; a refusal text that the hold caused leaves with it.
function gardenHeld(body) {
  if (body?.hold === undefined) return;
  gd.hold = body.hold;
  gd.checkFailed = false;
  if (gd.hold) return;
  const caused = text => [...gd.refusals].some(refusal => text?.includes(refusal));
  if (caused(gd.card?.failure)) gd.card.failure = null;
  if (caused(gd.notice)) gd.notice = null;
  for (const item of [...gd.bed, ...(gd.marked?.rows || []), ...(gd.answers?.rows || [])]) if (caused(item.note)) item.note = null;
}
async function gardenReadHold() {
  const result = await adminCall('/limb/stuck', {state: 1});
  if (result.ok) gardenHeld(result.body);
  return gd.hold;
}
function gardenHoldRefusal() {
  const text = GARDEN_HOLD + '. Ничего не изменено.';
  gd.refusals.add(text);
  return text;
}
// What to say about a refusal. «Занято» may be one of the two holds: one state read tells, and the page then shows it.
async function gardenRefused(code, fallback) {
  if ((code === 'lease_held' || code === 'writer_active') && await gardenReadHold()) return gardenHoldRefusal();
  return GARDEN_ERRORS[code] || fallback;
}
async function gardenRecheck() {
  gardenBegin('act', 'recheck', 'Проверяю…', 'Проверяю, можно ли уже отвечать…');
  gd.checkFailed = false;
  gardenRender();
  const result = await adminCall('/limb/stuck', {state: 1});
  if (result.ok) gardenHeld(result.body);
  else gd.checkFailed = true;
  gardenEnd();
  gardenRender();
}
const gardenName = row => [row.title, row.year].filter(Boolean).join(', ');
const gardenFold = text => String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const GARDEN_NO_RUNTIME = 'В TMDB не указана длительность';
const GARDEN_NO_OTHERS = 'Других фильмов с таким названием нет';
function gardenCountry(code) {
  try { return new Intl.DisplayNames(['ru'], {type: 'region'}).of(code) || code; } catch { return code; }
}

// What the programme and one film agree on. null: one side does not say, so nothing is claimed.
function gardenMatch(film, programme, row) {
  const title = gardenFold(row.title);
  const year = programme.year && film.year ? Math.abs(programme.year - film.year) <= 1 : null;
  const near = Math.max(8, (film.runtime || 0) * .08);
  const runtime = programme.minutes.length && film.runtime ? programme.minutes.some(minutes => Math.abs(minutes - film.runtime) <= near) : null;
  return {title: gardenFold(film.title) === title || gardenFold(film.original) === title, year, runtime};
}
// The film's overview repeats the programme's own description: eight words in a row, or the whole of a shorter overview of at least five.
function gardenDescribed(film, programme) {
  const words = gardenFold(film.overview).split(' ').filter(Boolean);
  const text = ` ${gardenFold(programme.description)} `;
  const run = Math.min(8, words.length);
  return run >= 5 && words.some((_, at) => at + run <= words.length && text.includes(` ${words.slice(at, at + run).join(' ')} `));
}
// A film outside the catalogue can be chosen too: the answer adds it (ADR 0313).
const gardenPickable = film => !film.refusal || film.refusal === 'film_absent';
// Best first; films that agree equally keep the order of the server (its own confirmed and held ids come first).
function gardenRank(candidates, programme, row) {
  const value = film => {
    const match = gardenMatch(film, programme, row);
    // A matching description says more than title, year and length together.
    return (gardenDescribed(film, programme) ? 16 : 0) + (match.title ? 8 : 0) + (match.year === true ? 2 : match.year === false ? -2 : 0) + (match.runtime === true ? 1 : match.runtime === false ? -1 : 0);
  };
  return candidates.map((film, index) => ({film, index, value: value(film)})).sort((a, b) => b.value - a.value || a.index - b.index).map(item => item.film);
}

async function gardenReadWindow() {
  const result = await adminCall('/limb/stuck', {after: gd.next});
  if (!result.ok) return result.error;
  gardenHeld(result.body);
  const rank = row => GARDEN_ORDER.indexOf(row.group);
  const known = new Set([...gd.queue, ...gd.bed].map(item => item.key));
  // Rows whose held or confirmed film is in the catalogue can be answered with «Это он»: they come first.
  gd.queue = gd.queue.concat(result.body.rows.filter(row => !known.has(row.key))).sort((a, b) => gd.back.has(b.key) - gd.back.has(a.key) || !a.follow - !b.follow || !a.ready - !b.ready || rank(a) - rank(b));
  gd.next = result.body.next;
  gd.read = true;
  return null;
}
const gardenWaiting = () => gd.queue.find(row => !gd.later.has(row.key));

// The next card: from the queue of this tab, and only when it is empty from the next window of the list.
async function gardenAdvance() {
  const turn = ++gd.turn;
  gd.card = null;
  gd.stop = null;
  if (gd.bed.length >= GARDEN_BED) return gardenRender();
  if (!gardenWaiting()) gardenRender();
  for (let reads = 0; !gardenWaiting() && (!gd.read || gd.next) && reads < GARDEN_WINDOWS; reads++) {
    const error = await gardenReadWindow();
    if (turn !== gd.turn) return;
    if (error) { gd.stop = error === 'not_authoritative' ? 'closed' : 'failed'; return gardenRender(); }
  }
  const row = gardenWaiting();
  if (!row) { gd.stop = gd.next ? 'more' : 'end'; return gardenRender(); }
  gd.card = {row, loading: true, view: 'main', query: ''};
  return gardenSearch('');
}
// «Не тот фильм»: the lengths of the other records, for the warning about different programmes. Read once; a failed read adds nothing.
async function gardenReadLengths(shown) {
  if (gd.wrong.minutes) return;
  const reads = await Promise.all(gd.wrong.records.filter(key => key !== shown).map(key => adminCall('/discovery-recovery', {key})));
  gd.wrong.minutes = reads.flatMap(read => read.ok && read.body.observation?.durations || []).filter(value => Number.isFinite(value) && value > 0);
}
// One candidates read. An empty query is the programme's own title; a typed one only fills the list under the search field.
async function gardenSearch(query) {
  const card = gd.card;
  const turn = ++gd.turn;
  // A series or Letterboxd link names no film to assign: say so without a request.
  card.link = /themoviedb\.org\/tv\//.test(query) ? 'series' : /letterboxd\.com|boxd\.it/.test(query) ? 'letterboxd' : null;
  card.query = query;
  // A read started from the second step (the record changed under it) goes back to the choice.
  if (card.view === 'confirm') card.view = 'other';
  // A follow-up reads only the film it asks about, by its id; «Другой» then searches as any card does.
  const asked = !query && !card.full ? card.row.follow?.tmdbId : null;
  card.loading = !card.link;
  card.error = null;
  gardenRender();
  if (card.link) return;
  const movie = /themoviedb\.org\/movie\/(\d+)/.exec(query);
  if (card.wrong) await gardenReadLengths(card.row.key);
  const result = await adminCall('/limb/candidates', {key: card.row.key, q: movie || asked ? 'https://www.themoviedb.org/movie/' + (asked || movie[1]) : query});
  if (turn !== gd.turn || gd.card !== card) return;
  card.loading = false;
  gardenHeld(result.body);
  if (card.wrong && result.error === 'not_found' && gd.wrong.records.length > 1) {
    gd.wrong.records = gd.wrong.records.filter(key => key !== card.row.key);
    return gardenOpenRecord(gd.wrong.records[0]);
  }
  if (card.wrong && result.ok) {
    card.current = result.body.current || null;
    Object.assign(card.row, {title: result.body.programme.title, year: result.body.programme.year});
  }
  // Only a record that is gone or already has this film is not asked about.
  const subject = asked && result.ok ? result.body.candidates.find(film => film.tmdbId === asked) : null;
  if (asked && (result.ok ? subject?.refusal === 'already_current' : result.error === 'not_found')) return gardenDone(null);
  // The film itself could not be read (TMDB did not answer): the question stays, with «Ещё раз».
  if (!result.ok || (asked && !subject)) card.error = result.error || 'film_unread';
  else {
    const body = result.body;
    card.programme = body.programme;
    card.decisionHash = body.decisionHash;
    card.searchFailed = body.searchFailed;
    card.onlyCurrent = !!body.onlyCurrent;
    if (!query) card.ownOnlyCurrent = card.onlyCurrent;
    // The card's own search failing is remembered: «Назад» from a typed search brings «Ещё раз» back.
    if (!query) card.ownFailed = body.searchFailed;
    card.found = gardenRank(body.candidates, body.programme, card.row);
    if (asked) card.suggested = card.found[0];
    // The film asked about stays the first one after «Другой».
    if (!query) card.candidates = card.suggested ? [card.suggested, ...card.found.filter(film => film.tmdbId !== card.suggested.tmdbId)] : card.found;
  }
  gardenRender();
}

function gardenBed() {
  const done = gd.bed.length;
  const cells = Array.from({length: GARDEN_BED}, (_, index) => {
    const item = gd.bed[index];
    if (item) return item.later ? `<span class="is-later">${GARDEN_SPROUT}</span>` : '<span class="is-done"></span>';
    return `<span class="${index === done && gd.card ? 'is-now' : ''}">${GARDEN_SPROUT}</span>`;
  }).join('');
  return `<div class="gd-bed"><div class="gd-soil" role="img" aria-label="Пройдено ${done} из ${GARDEN_BED}">${cells}</div><span class="gd-count"><b>${done}</b> из ${GARDEN_BED}</span></div>`;
}
function gardenPoster(film) {
  return film.poster ? `<img class="gd-poster" src="${gardenEscape(film.poster)}" alt="" width="185" height="278">` : `<span class="gd-poster" aria-hidden="true">${gardenEscape(film.title)}</span>`;
}
const gardenTmdb = film => `<a href="https://www.themoviedb.org/movie/${gardenEscape(film.tmdbId)}" target="_blank" rel="noopener">Открыть в TMDB ↗</a>`;
const gardenFacts = film => [film.original && film.original !== film.title ? film.original : null, film.year, film.runtime ? film.runtime + ' мин' : null, film.countries.map(gardenCountry).join(', ')].filter(Boolean).join(' · ');
const gardenRefusal = film => film.refusal === 'already_current' ? 'Уже привязан' : film.refusal === 'film_removed' ? 'Убран из каталога' : 'Привязать нельзя';
// A removed film cannot be chosen until it is back (ADR 0311); the way back stays beside it.
const gardenBringBack = (film, style = 'pc-link') => film.removedFilmId ? `<button type="button" class="${style}" data-back-film="${gardenEscape(film.removedFilmId)}"${gd.busy ? ' disabled' : ''}>${gardenIs('act', 'unremove') && gd.card.returning === film.removedFilmId ? GARDEN_SPIN + gd.pending.label : 'Вернуть в каталог'}</button>` : '';
// Where it airs helps to tell two films apart: the first three names, the rest unfold in place.
function gardenChannels(names = []) {
  if (!names.length) return '';
  const third = names[2], rest = names.slice(3);
  // A phone shows two names: the third one and the count on the button differ by the stylesheet.
  const more = names.length > 2 ? ` <button type="button" data-channels="1"${rest.length ? '' : ' class="is-narrow"'}>${rest.length ? `<i class="is-wide">ещё ${rest.length}</i>` : ''}<i class="is-narrow">ещё ${rest.length + 1}</i></button>` : '';
  return `<div class="gd-channels">${names.length > 1 ? 'Каналы' : 'Канал'}: <b>${gardenEscape(names.slice(0, 2).join(', '))}</b>${third ? `<span class="gd-third">, <b>${gardenEscape(third)}</b></span>` : ''}${rest.length ? `<span hidden>, <b>${gardenEscape(rest.join(', '))}</b></span>` : ''}${more}</div>`;
}
function gardenEpg() {
  const p = gd.card.programme;
  const facts = [p.year, p.minutes.length ? p.minutes.join(', ') + ' мин' : null, p.categories.join(', ')].filter(Boolean).join(' · ');
  return `<div class="gd-epg"><span>В программе</span><b>${gardenEscape(p.title)}</b><small>${gardenEscape(facts)}</small>${gardenChannels(p.channels)}<p>${p.description ? gardenEscape(p.description) : 'Описания нет.'}</p></div>`;
}
function gardenLinks() {
  const {title, year} = gd.card.row;
  const link = (href, name) => `<a href="${gardenEscape(href)}" target="_blank" rel="noopener">${name} ↗</a>`;
  return `<div class="gd-check"><span>Проверить самому:</span>${link('https://www.google.com/search?q=' + encodeURIComponent([title, year, 'фильм'].filter(Boolean).join(' ')), 'Google')}${link('https://www.themoviedb.org/search/movie?query=' + encodeURIComponent(title), 'TMDB')}${link('https://letterboxd.com/search/films/' + encodeURIComponent(title) + '/', 'Letterboxd')}</div>`;
}
// The search field with its button: Enter does the same.
function gardenFind(label) {
  const off = gd.busy || gd.card.loading;
  return `<form class="wz-form" role="search">${label ? `<label for="gd-q">${label}</label>` : ''}<div class="wz-find"><input id="gd-q" type="search" name="q" value="${gardenEscape(gd.card.query)}" placeholder="Название или ссылка TMDB"${label ? '' : ' aria-label="Название или ссылка на фильм в TMDB"'} autocomplete="off" enterkeyhint="search" maxlength="300"${off ? ' disabled' : ''}><button type="submit" class="wz-btn is-main"${off ? ' disabled' : ''}>${gd.card.loading ? GARDEN_SPIN + 'Ищу' : 'Найти'}</button></div></form>`;
}
const gardenBox = (title, text) => `<div class="gd-box"><b>${title}</b><p>${text}</p></div>`;
const gardenButton = (action, text, main) => `<button type="button" class="pc-button ${main ? 'is-main' : 'is-quiet'}" data-act="${action}"${gardenState('act', action)}>${gardenLabel('act', action, text)}</button>`;
const gardenPickButton = (film, main, text = 'Это он', style = 'pc-button') => `<button type="button" class="${style}${main ? ' is-main' : ''}" data-pick="${gardenEscape(film.tmdbId)}"${gardenState('pick', film.tmdbId)}>${gardenLabel('pick', film.tmdbId, text)}</button>`;
const gardenChosen = film => gardenIs('pick', film.tmdbId) ? ' is-chosen' : '';
function gardenGrid(films) {
  return `<div class="gd-grid">${films.map(film => `<div class="gd-pick${gardenChosen(film)}">${gardenPoster(film)}<b>${gardenEscape(film.title)}</b><small>${gardenEscape([film.year, film.runtime ? film.runtime + ' мин' : film.runtime === 0 ? GARDEN_NO_RUNTIME : null, film.countries.map(gardenCountry).join(', ')].filter(Boolean).join(' · '))}</small><small>${gardenEscape(film.directors.join(', '))}</small>${film.overview ? `<p>${gardenEscape(film.overview)}</p>` : ''}${gardenTmdb(film)}${film.refusal === 'film_absent' ? '<small>Нет в каталоге: добавлю</small>' : ''}${gardenPickable(film) ? gardenPickButton(film, gardenDescribed(film, gd.card.programme)) : `<em>${gardenRefusal(film)}</em>${gardenBringBack(film)}`}</div>`).join('')}</div>`;
}
// One answer covers every programme under this title and year: say so when that may be more than one film.
function gardenShared() {
  const minutes = gd.card.wrong ? [...new Set([...gd.card.programme.minutes, ...gd.wrong.minutes || []])].sort((a, b) => a - b) : gd.card.programme.minutes;
  // «Не тот фильм» answers several records at once: one of them without a year is enough to warn.
  const year = gd.card.programme.year && (!gd.card.wrong || gd.wrong.records.every(key => key.split('|')[1]));
  // «Не тот фильм» has no «Позже»: the warning stays, the advice goes.
  const later = text => gd.card.wrong ? '' : text;
  if (minutes.length > 1 && minutes[minutes.length - 1] - minutes[0] > 20) return `<p class="gd-why">Под этим названием идут передачи разной длины: ${minutes.join(' и ')} мин.${later(' Если это разные передачи, жми «Позже»: разделить их пока нельзя.')}</p>`;
  return year ? '' : `<p class="gd-why">Года в программе нет: позже под тем же названием могут показать другой фильм.${later(' Если не уверен, жми «Позже».')}</p>`;
}
const gardenHead = (question, why) => `<h2 class="gd-q">${question}</h2>${why ? `<p class="gd-why">${why}</p>` : ''}`;
// What one answer covers: the same plate as in «Другой», at the top of the card, before the question.
const gardenTop = () => `<div class="wz-scope gd-scope">${gardenScope()}</div>`;
const gardenActs = list => `<div class="gd-acts">${list.join('')}</div>`;

// «Другой» is two steps: choose a film next to what the programme says, then check it and write. Nothing is written before the second.
const gardenWzButton = (action, text, main) => `<button type="button" class="wz-btn${main ? ' is-main' : ''}" data-act="${action}"${gardenState('act', action)}>${gardenLabel('act', action, text)}</button>`;
const gardenKnown = id => [...(gd.card.found || []), ...(gd.card.candidates || [])].find(film => film.tmdbId === id);
function gardenFilm(film, choose) {
  const p = gd.card.programme;
  const match = gardenMatch(film, p, gd.card.row);
  const mark = (value, agrees) => `<b${agrees === null ? '' : ` class="${agrees ? 'is-ok' : 'is-no'}"`}>${gardenEscape(value)}</b>`;
  const numbers = [film.year ? mark(film.year, match.year) : null, film.runtime ? mark(film.runtime + ' мин', match.runtime) : film.runtime === 0 ? mark(GARDEN_NO_RUNTIME, false) : null, gardenEscape(film.countries.map(gardenCountry).join(', '))].filter(Boolean).join(' · ');
  const directors = film.directors.join(', '), cast = film.cast.join(', ');
  const side = choose ? `<div class="wz-side">${film.refusal === 'film_absent' ? '<em>добавится в каталог</em>' : ''}<a href="https://www.themoviedb.org/movie/${gardenEscape(film.tmdbId)}" target="_blank" rel="noopener">TMDB ↗</a>${gardenPickable(film) ? `<button type="button" class="wz-btn" data-choose="${gardenEscape(film.tmdbId)}"${gd.busy ? ' disabled' : ''}>Выбрать</button>` : `<em>${gardenRefusal(film)}</em>${gardenBringBack(film)}`}</div>` : '';
  return `<article class="wz-film">${gardenPoster(film)}<div class="wz-info"><h3>${gardenEscape(film.title)}${film.original && film.original !== film.title ? `<small>${gardenEscape(film.original)}</small>` : ''}</h3><p class="wz-num">${numbers}</p>${directors ? `<p class="wz-who">реж. ${gardenEscape(directors)}</p>` : ''}${cast ? `<p class="wz-who wz-cast">${gardenEscape(cast)}</p>` : ''}</div>${side}${film.overview ? `<p class="wz-ov">${gardenEscape(film.overview)}</p>` : ''}</article>`;
}
const gardenGroup = (label, body, fresh) => `<p class="wz-group${fresh ? ' is-new' : ''}">${label}</p>${body}`;
const gardenList = (films, fresh) => `<div class="wz-list${fresh ? ' is-new' : ''}">${films.map(film => gardenFilm(film, true)).join('')}</div>`;
const gardenEmpty = (title, text) => `<div class="wz-empty" role="status"><b>${title}</b>${text ? `<p>${text}</p>` : ''}</div>`;
function gardenChoices() {
  const card = gd.card;
  const link = /themoviedb\.org\/movie\/\d+/.test(card.query);
  const failed = card.error === 'not_found' ? gardenEmpty(GARDEN_ERRORS.not_found)
    : card.error || card.searchFailed ? gardenEmpty('Поиск сейчас не отвечает', card.query ? 'Ничего не изменено. Нажми «Найти» ещё раз.' : `Ничего не изменено. ${gardenWzButton('retry', 'Ещё раз')}`) : null;
  // What the field answered comes first and stands apart; the variants from before stay under it.
  let answer = '', found = [];
  if (card.link) answer = gardenGroup('Поиск', card.link === 'series' ? gardenEmpty('Это ссылка на сериал', 'Сериал как фильм привязать нельзя.') : gardenEmpty('Ссылка на Letterboxd не подходит', 'Вставь ссылку на этот фильм в TMDB или его название.'));
  else if (card.loading) answer = gardenGroup(link ? 'По твоей ссылке' : 'Поиск', `<div class="wz-list is-new"><p class="wz-status" role="status">${GARDEN_SPIN}${link ? 'Читаю фильм из TMDB…' : 'Ищу…'}</p></div>`, true);
  else if (failed) answer = gardenGroup('Поиск', failed);
  else if (card.query) {
    found = card.found || [];
    answer = found.length ? gardenGroup(link ? 'Нашёл по твоей ссылке' : 'Нашёл по твоему запросу', gardenList(found, true), true)
      : gardenGroup('Поиск', `<div class="wz-empty" role="status"><b>${link ? 'По этой ссылке фильм не прочитался' : card.current && card.onlyCurrent ? GARDEN_NO_OTHERS : `По «${gardenEscape(card.query)}» ничего не нашлось`}</b>${gardenLinks()}</div>`);
  }
  const before = (card.candidates || []).filter(film => !found.some(other => other.tmdbId === film.tmdbId));
  const same = before.filter(film => gardenMatch(film, card.programme, card.row).title).length;
  if (before.length) return answer + gardenGroup(answer ? 'Были раньше' : same > 1 ? `С таким названием: ${same}` : 'Варианты', gardenList(before));
  return answer || gardenGroup('Варианты', `<div class="wz-empty" role="status"><b>${card.current && card.ownOnlyCurrent ? GARDEN_NO_OTHERS : 'Поиск фильма с таким названием не нашёл'}</b>${gardenLinks()}</div>`);
}
function gardenProgramme() {
  const p = gd.card.programme;
  const facts = [p.year, p.minutes.length ? p.minutes.join(', ') + ' мин' : null, p.categories.join(', ')].filter(Boolean).join(' · ');
  return `<aside class="wz-prog"><div class="wz-mscope">${gardenScope()}</div><div class="wz-inner"><span class="wz-label">В программе</span><h3>${gardenEscape(p.title)}</h3><p class="wz-facts">${gardenEscape(facts)}</p>${gardenChannels(p.channels)}<p class="wz-desc">${p.description ? gardenEscape(p.description) : 'Описания нет.'}</p>${p.description && p.description.length > 60 ? '<button type="button" class="wz-more" data-desc="1">Всё описание</button>' : ''}<p class="wz-none">Постера и режиссёра в программе нет</p>${gardenLinks()}</div></aside>`;
}
// What the answer covers, with the warnings about a title that may be more than one film.
function gardenScope() {
  const names = (gd.card.wrong ? gd.wrong.records : [gd.card.row.key]).map(gardenRecordName);
  const list = names.map(name => `<span>«${gardenEscape(name)}»</span>`);
  const titles = list.length > 1 ? `${list.slice(0, -1).join(', ')} и ${list[list.length - 1]}` : list[0];
  return `<strong>${list.length > 1 ? 'Ответ исправит все показы' : 'Ответ запомнится для всех показов'} ${titles}</strong>${gd.card.programme ? gardenShared() : ''}`;
}
// Said before anything is pressed: the writing buttons are off while it holds. In «Другой» it sits under the header the page scrolls to.
function gardenHoldLine() {
  if (!gd.hold) return '';
  const failed = gd.checkFailed ? '. Проверить не получилось, нажми ещё раз' : '';
  return `<div class="gd-pause" role="status"><span>${gardenEscape(GARDEN_HOLD + failed)}</span><button type="button" class="pc-link" data-act="recheck"${gardenState('act', 'recheck')}>${gardenLabel('act', 'recheck', 'Проверить')}</button></div>`;
}
function gardenOtherHtml() {
  const card = gd.card;
  // A refusal belongs under the header, in the size of the rest of the steps.
  const error = (card.failure ? `<p class="admin-note is-failed" role="alert">${gardenEscape(card.failure)}</p>` : '') + (card.removed ? `<div class="wz-actions">${gardenWzButton('unremove', 'Вернуть в каталог')}</div>` : '');
  const chosen = card.view === 'confirm' ? gardenKnown(card.chosen) : null;
  const steps = ['Выбери фильм', 'Проверь и запиши'].map((name, index) => `<li${index === (chosen ? 1 : 0) ? ' class="is-on" aria-current="step"' : ''}><i>${index + 1}</i><span>${name}</span></li>`).join('');
  const back = card.wrong && !chosen ? gardenToFilm('wz-back', '← К фильму') : `<button type="button" class="wz-back" data-act="back"${gd.busy ? ' disabled' : ''}>← Назад</button>`;
  const top = `<div class="wz-top">${back}<ol class="wz-steps">${steps}</ol>${card.wrong ? '' : `<span class="wz-count"><b>${Math.min(gd.bed.length + 1, GARDEN_BED)}</b> из ${GARDEN_BED}</span>`}</div>`;
  let body;
  if (chosen) {
    const p = card.programme;
    const match = gardenMatch(chosen, p, card.row);
    const note = [match.year === false ? `Год расходится: в программе ${p.year}, у фильма ${chosen.year}.` : null,
      match.runtime === false ? `Длина расходится: в программе ${p.minutes.join(', ')} мин, у фильма ${chosen.runtime}.` : null,
      chosen.refusal === 'film_absent' ? 'Фильм добавится в каталог.' : null].filter(Boolean).join(' ');
    body = gardenGroup('Ты выбираешь', `<div class="wz-list is-new${gardenIs('pick', chosen.tmdbId) ? ' is-chosen' : ''}">${gardenFilm(chosen, false)}</div>`, true)
      + (note ? `<p class="wz-note">${gardenEscape(note)}</p>` : '') + `<div class="wz-actions">${gardenPickButton(chosen, true, card.wrong ? 'Заменить для всех показов' : 'Записать для всех показов', 'wz-btn')}</div>`;
  } else {
    body = gardenFind('') + gardenChoices() + `<div class="wz-nope"><span>Ничего не подошло?</span>${card.wrong ? (card.current ? gardenWzButton('unlink', 'Только отвязать') : '') : gardenWzButton('later', 'Позже')}${gardenWzButton('notfilm', 'Не фильм')}</div>`;
  }
  return `${top}${gardenHoldLine()}${error}<div class="wz-scope">${gardenScope()}</div>${card.wrong ? gardenCurrent() : ''}<div class="wz-cols">${gardenProgramme()}<div class="wz-body">${body}</div></div>`;
}
function gardenCardHtml() {
  const card = gd.card;
  const name = gardenEscape(gardenName(card.row));
  const notFilm = gardenButton('notfilm', 'Не фильм');
  const error = (card.failure ? `<p class="admin-note is-failed" role="alert">${gardenEscape(card.failure)}</p>` : '') + (card.removed ? gardenActs([gardenButton('unremove', 'Вернуть в каталог')]) : '');
  if (card.wrong) {
    if (card.programme && !card.unknown) return gardenOtherHtml();
    if (card.loading) return gardenWait('Читаю запись…');
    const why = card.unknown ? '' : card.error === 'not_found' ? 'Этой записи уже нет в программе.' : 'Не получилось прочитать запись.';
    return gardenHead(why || name) + error + `<p class="gd-lists">${card.unknown || card.error === 'not_found' ? '' : gardenButton('retry', 'Ещё раз')}${gardenToFilm('pc-link', '← К фильму')}</p>`;
  }
  if (card.unknown) return gardenHead(name) + error + gardenActs([gardenButton('drop', 'Дальше', true)]);
  if (!card.programme) {
    if (card.loading) return gardenTop() + gardenHead(name) + gardenWait('Ищу фильм…');
    const gone = card.error === 'not_found';
    return gardenHead(name, gone ? 'Этой записи уже нет в программе.' : 'Не получилось прочитать запись.')
      + gardenActs(gone ? [gardenButton('drop', 'Дальше', true)] : [gardenButton('retry', 'Ещё раз', true), gardenButton('later', 'Позже')]);
  }
  if (card.view !== 'main') return gardenOtherHtml();
  const p = card.programme;
  const films = card.candidates || [];
  if (!films.length) {
    const failed = !card.query && card.searchFailed;
    return gardenTop() + gardenHead(failed ? 'Поиск не отвечает' : 'Какой это фильм?', failed ? 'Подобрать фильм сейчас нечем.' : 'Поиск фильма с таким названием не нашёл.')
      + error + gardenEpg() + gardenLinks() + gardenFind('Нашёл? Вставь название (можно по-английски) или ссылку на фильм в TMDB')
      + gardenBox('Фильма нет в TMDB?', 'Тогда добавить его нельзя: жми «Позже».')
      + gardenActs(failed ? [gardenButton('retry', 'Ещё раз', true), notFilm, gardenButton('later', 'Позже')] : [notFilm, gardenButton('later', 'Позже', true)]);
  }
  const best = films[0];
  const match = gardenMatch(best, p, card.row);
  // A follow-up may differ from the film's title by a format suffix only; anything else is warned about as usual.
  const formatOnly = !!card.row.follow && !match.title && gardenMatch(best, p, {title: card.row.title.replace(GARDEN_FORMAT, '')}).title;
  const same = films.filter(film => gardenMatch(film, p, card.row).title);
  // Several films of this title and nothing in the programme picks one: show them side by side.
  if (!card.row.follow && same.length > 1 && (card.row.group === 'same' || !p.year)) {
    return gardenTop() + gardenHead('Какой из них показывают?', 'Фильмов с таким названием несколько. Сравни сюжет.') + error + gardenEpg() + gardenGrid(same)
      + gardenLinks() + gardenActs([gardenButton('other', 'Другой'), notFilm, gardenButton('later', 'Позже')]);
  }
  const why = best.refusal === 'film_removed' ? ''
    : match.year === false ? `Не сходится год: в программе ${p.year}, у фильма ${best.year}.`
    : match.runtime === false ? `Не сходится длина: в программе ${p.minutes.join(', ')} мин, у фильма ${best.runtime}. Это может быть другая версия или другой фильм.`
      : formatOnly ? '' : !match.title ? 'Название не совпадает в точности.'
        : card.row.follow ? ''
        : card.row.group === 'held' ? 'Платформа нашла этот фильм, но сама подтвердить не решилась.' : 'Платформа сама не решилась: проверь, тот ли это фильм.';
  const chips = [['title', 'название'], ['year', 'год'], ['runtime', 'длина']].filter(([field]) => match[field] !== null && (field !== 'title' || !formatOnly))
    .map(([field, label]) => `<i class="${match[field] ? '' : 'is-no'}">${match[field] ? '✓' : '≠'} ${label}</i>`).join('') + (best.runtime === 0 ? `<i class="is-no">${GARDEN_NO_RUNTIME}</i>` : '') + (gardenDescribed(best, p) ? '<i>✓ описание</i>' : '');
  const people = best.directors.join(', ');
  const blocked = !best.refusal ? '' : best.refusal === 'film_absent'
    ? gardenBox('Этого фильма ещё нет в каталоге', 'Если это он, добавлю его. «Отменить» уберёт обратно.')
    : best.refusal === 'film_removed'
    ? `<div class="gd-box"><b>Этот фильм убран из каталога</b><p>Чтобы привязать, сначала верни его.</p>${gardenBringBack(best)}</div>`
    : gardenBox(gardenRefusal(best), 'Выбери другой или отложи.');
  return gardenTop() + gardenHead(card.row.follow ? 'А это тоже он?' : match.year === false || match.runtime === false ? 'Это тот же фильм?' : 'Это он?', gardenEscape(why)) + error
    + `<div class="gd-pair">${gardenEpg()}<div class="gd-guess${gardenChosen(best)}">${gardenPoster(best)}<div class="gd-info"><h3>${gardenEscape(best.title)}</h3><p class="gd-sub">${gardenEscape(gardenFacts(best))}</p>${people ? `<p class="gd-sub">${gardenEscape(people)}</p>` : ''}<div class="gd-chips">${chips}</div>${best.overview ? `<p class="gd-long">${gardenEscape(best.overview)}</p>` : ''}${gardenTmdb(best)}</div></div></div>`
    + blocked + gardenLinks()
    + gardenActs([...(gardenPickable(best) ? [gardenPickButton(best, true)] : []), gardenButton('other', 'Другой', !gardenPickable(best)), notFilm, gardenButton('later', 'Позже')]);
}

const gardenUndoButton = item => item.unknown ? '' : `<button type="button" class="pc-link" data-undo="${gardenEscape(item.key)}"${gardenState('undo', item.key)}>${gardenLabel('undo', item.key, 'Отменить')}</button>`;
function gardenFlowers() {
  const colors = ['#dcf68c', '#f2b155', '#abc7e0', '#e69ab0', '#dcf68c', '#c6b4f0', '#f2b155', '#abc7e0', '#e69ab0', '#dcf68c'];
  return `<svg class="gd-flowers" viewBox="0 0 560 90" aria-hidden="true">${colors.map((color, index) => {
    const x = 28 + index * 56, y = 34 + (index % 3) * 9;
    return `<path d="M${x} 82V${y}M${x} 68q-12 0-14-11q12 0 14 11" stroke="#6f8a52" stroke-width="2.5" fill="none"/>${[0, 72, 144, 216, 288].map(angle => `<ellipse cx="${x}" cy="${y - 8}" rx="5" ry="8" fill="${color}" transform="rotate(${angle} ${x} ${y})"/>`).join('')}<circle cx="${x}" cy="${y}" r="4.5" fill="#101411"/>`;
  }).join('')}<path d="M0 84H560" stroke="#4a3f2e" stroke-width="4"/></svg>`;
}
function gardenEndHtml() {
  if (gd.stop === 'closed' || gd.stop === 'failed') {
    return `<div class="gd-clean"><h2>Не получилось</h2><p>${gd.stop === 'closed' ? 'Список сейчас недоступен.' : 'Не удалось прочитать список.'}</p>${gardenButton('more', 'Ещё раз', true)}</div>`;
  }
  const films = gd.bed.filter(item => !item.later && !item.notFilm).length, nonfilms = gd.bed.filter(item => item.notFilm).length, postponed = gd.bed.length - films - nonfilms;
  const rows = gd.bed.map(item => `<li><span>${gardenEscape(item.title)}<small>${gardenEscape(item.note || item.text)}</small></span>${gardenUndoButton(item)}</li>`).join('');
  const done = rows ? `<ul class="gd-done">${rows}</ul>` : '';
  if (gd.stop === 'more') return `<div class="gd-clean"><h2>Пока больше ничего</h2><p>В проверенной части застрявших нет, но проверено не всё.</p>${gardenButton('more', 'Искать дальше', true)}${done}</div>`;
  if (!gd.bed.length) return `<div class="gd-clean">${gardenFlowers()}<h2>Клумба чистая</h2><p>${gd.later.size ? 'Осталось только отложенное.' : 'Ничего не застряло.'}</p></div>`;
  const more = gardenWaiting() || gd.next;
  return `<div class="gd-clean">${gardenFlowers()}<h2>Клумба чистая</h2><p>${films} с фильмом · ${nonfilms} не фильм · ${postponed} отложено</p>${more ? gardenButton('bed', 'Ещё грядка', true) : ''}${done}</div>`;
}
function gardenRender() {
  let html;
  // The two steps of «Другой» have their own header, with the place in the bed.
  const listed = !!gd.marked || !!gd.answers;
  const wizard = !listed && !gd.result && !!gd.card?.programme && !gd.card.unknown && gd.card.view !== 'main';
  if (gd.result) html = gardenResultHtml();
  else if (gd.wrong) html = gd.card ? gardenCardHtml() : gardenWait('Читаю запись…');
  else if (gd.answers) html = gardenAnswersHtml();
  else if (gd.marked) html = gardenMarkedHtml();
  else if (gd.card || gd.finding) {
    const last = gd.bed[gd.bed.length - 1];
    html = (wizard ? '' : gardenBed()) + (gd.card ? gardenCardHtml() : gardenWait('Ищу похожие записи…')) + (last ? `<div class="gd-toast" role="status"><span>${gardenEscape(last.note || `✓ ${last.title} → ${last.text}`)}</span>${gardenUndoButton(last)}</div>` : '');
  } else if (gd.bed.length >= GARDEN_BED || gd.stop) html = gardenEndHtml();
  else html = gardenWait('Читаю…');
  if (!listed && gd.notice) html = `<p class="admin-note is-failed" role="alert">${gardenEscape(gd.notice)}</p>` + html;
  const link = (act, text) => `<button type="button" class="pc-link" data-act="${act}"${gd.busy ? ' disabled' : ''}>${text}</button>`;
  // The postponed count is this browser's own list: no read. Not offered where reading the list again would repeat an unknown write or drop a result.
  const restore = gd.later.size && !gd.result && !gd.wrong && !gd.finding && !gd.card?.unknown ? link('restore', `Вернуть отложенные (${gd.later.size})`) : '';
  const open = !listed && !wizard && (gd.card || gd.stop || gd.bed.length >= GARDEN_BED) ? `<p class="gd-lists">${link('answers', 'Мои ответы')}${link('marked', 'Отмеченные «не фильм»')}${restore}</p>` : '';
  // Fixed to the top of the screen: seen wherever the pressed button is, and nothing on the page moves.
  const progress = gd.pending ? `<div class="gd-progress" role="status">${GARDEN_SPIN}<span>${gardenEscape(gd.pending.status)}${gd.pending.slow ? `<small>Дольше обычного. ${gardenWrites(gd.pending.kind, gd.pending.id) ? 'Жду, пока освободится запись' : 'Запрос ещё идёт'}: не закрывай страницу.</small>` : ''}</span></div>` : '';
  gardenEl().innerHTML = (wizard ? '' : gardenHoldLine()) + html + open + progress;
}

// The current row is answered: it leaves the queue, takes a place in the bed (unless dropped) and the next one comes.
function gardenKeep(entry) {
  const row = gd.card.row;
  gd.queue = gd.queue.filter(item => item.key !== row.key);
  if (entry) gd.bed.push({key: row.key, title: row.title, row, ...entry});
}
function gardenDone(entry) {
  gardenKeep(entry);
  return gardenAdvance();
}
// Similar observations of the film just chosen: the rows this tab has already read whose title starts with the answered one, and
// the selectable rows of ADR 0181's bounded D1 preview. Only unanswered ones are asked about; a failed or slow read asks nothing more.
async function gardenSimilar(answered, tmdbId) {
  const seek = ++gd.seek;
  let timer;
  const result = await Promise.race([adminCall('/discovery-recovery/group-preview', {tmdbId}),
    new Promise(resolve => { timer = setTimeout(() => resolve({ok: false}), GARDEN_SIMILAR_WAIT); })]);
  clearTimeout(timer);
  // «Отменить» was pressed meanwhile: the answer these questions came from is being taken back.
  if (seek !== gd.seek) return false;
  const skip = new Set([answered.key, ...gd.later, ...gd.bed.map(item => item.key)]);
  const title = gardenFold(answered.title);
  const near = gd.queue.filter(row => title && (gardenFold(row.title) + ' ').startsWith(title + ' '));
  const listed = (result.ok && result.body.rows || []).filter(item => item.selectable && item.observation
    && item.decision?.status !== 'verified' && item.decision?.status !== 'excluded_nonfilm')
    .map(item => ({key: item.key, title: item.observation.title ?? item.key, year: item.observation.year ?? null, group: 'other'}));
  const found = new Map();
  for (const row of [...near, ...listed]) {
    if (skip.has(row.key) || gd.revoked.has(row.key + ' ' + tmdbId) || found.has(row.key) || found.size >= GARDEN_SIMILAR) continue;
    const queued = gd.queue.find(item => item.key === row.key);
    found.set(row.key, {...(queued || row), follow: {tmdbId, from: answered.key, queued}});
  }
  gd.queue = [...found.values(), ...gd.queue.filter(row => !found.has(row.key))];
  return true;
}
// The confirm and execute pair of one identity command on one record, over the decision `decisionHash` names.
// -> {saved: {requestId, decisionHash, added}}, or {code} of the refusal, or {lost: true} when the write may have happened.
async function gardenCommand(key, decisionHash, command) {
  const read = await loadDiscoveryRecovery(key);
  if (read.mode !== 'ready') return {code: read.error || 'failed'};
  const confirmed = await confirmDiscoveryIdentity({key, pin: read.answer.pin, basis: GARDEN_BASIS, ...command});
  // A removed film is offered back (ADR 0313 decision 4).
  if (!confirmed.ok) return {code: confirmed.body?.reason || confirmed.error || 'failed', removed: confirmed.body?.filmId};
  // The card may be older than the record: write only over the decision the card was read from.
  if (confirmed.body.scope?.decisionHash !== decisionHash) return {code: 'record_changed'};
  const done = await executeDiscoveryIdentity(confirmed.body.confirmation);
  if (gardenLost(done)) return {lost: true};
  if (!done.ok) return {code: done.body.reason || done.error || 'failed'};
  return {saved: {requestId: confirmed.body.confirmation.idempotencyKey, decisionHash: done.body.receipt?.decisionHash, added: done.body.receipt?.filmAdded === true}};
}
// One command on the current card. -> what was saved, or null with the reason said on the card.
// The caller has already begun the pending state; it stays only when the write was saved and `keep` asks for it.
async function gardenWrite(command, keep) {
  const card = gd.card;
  let done = {code: 'failed'};
  try {
    done = await gardenCommand(card.row.key, card.decisionHash, command);
    if (done.code === 'film_removed') card.removed = done.removed;
    if (done.lost) { card.unknown = true; card.failure = GARDEN_UNKNOWN + gardenRestUntouched(); }
  } finally {
    if (done.code) card.failure = await gardenRefused(done.code, 'Не получилось. Ничего не изменено.');
    if (!done.saved || !keep) gardenEnd();
    if (done.code === 'record_changed') await gardenSearch('');
    else if (!done.saved) gardenRender();
    if (!done.saved) gardenShowError();
  }
  return done.saved || null;
}
const gardenRestUntouched = () => gd.card.wrong && gd.wrong.records.length > 1 ? ' Остальные названия не трогал.' : '';
// «Не тот фильм» (the button on the film page): one record, the two steps, then what was done. The page holds no bed and no queue here.
const gardenToFilm = (style, text) => `<a class="${style}" href="${gardenEscape(gd.wrong.from)}">${text}</a>`;
const gardenKeyName = key => {
  const [title, year] = key.split('|');
  return [title.charAt(0).toUpperCase() + title.slice(1), year].filter(Boolean).join(', ');
};
const gardenRecordName = key => key === gd.card.row.key ? gardenName(gd.card.row) : gardenKeyName(key);
function gardenOpenRecord(key) {
  const [title, year] = key.split('|');
  gd.card = {row: {key, title, year: Number(year) || null, group: 'other'}, loading: true, view: 'other', query: '', wrong: true};
  return gardenSearch('');
}
function gardenWrongStart(params) {
  const from = params.get('from') || '';
  const film = params.get('film') || '';
  gd.wrong = {filmId: film && !film.startsWith('film:') ? 'film:' + film : film, from: /^\/film\/[^/\\]+$/.test(from) ? from : '/', records: params.getAll('record').filter(Boolean)};
  return gardenOpenRecord(gd.wrong.records[0]);
}
const gardenFilmLine = film => [film.title || 'TMDB ' + film.tmdbId, film.year].filter(Boolean).join(' · ');
function gardenCurrent() {
  const film = gd.card.current;
  if (!film) return '<p class="wz-now is-none">Сейчас ни к какому фильму не привязана</p>';
  return `<div class="wz-now">${gardenPoster(film)}<div><span>Сейчас привязан</span><b>${gardenEscape(film.title || 'TMDB ' + film.tmdbId)}</b> <small>${gardenEscape([film.year, film.runtime ? film.runtime + ' мин' : null].filter(Boolean).join(' · '))}</small></div></div>`;
}
// Whether the film the record left has no showing at all: only a complete read says so.
async function gardenNoShows(filmId) {
  try {
    const response = await fetch('/api/catalog/film-id/' + encodeURIComponent(filmId) + '?sections=availability', {headers: {Accept: 'application/json'}});
    const shows = (await response.json())?.sections?.availability;
    return response.ok && shows?.state === 'present' && shows.shows?.length === 0;
  } catch { return false; }
}
async function gardenShowResult(result) {
  const old = gd.card.current;
  gardenBegin('act', 'after', 'Проверяю…', 'Проверяю показы прежнего фильма…');
  gardenRender();
  const left = !!old && !!gd.wrong.filmId && await gardenNoShows(gd.wrong.filmId);
  gardenEnd();
  gd.result = {key: gd.card.row.key, old, left, ...result};
  gd.card = null;
  gardenRender();
  gardenEl().scrollIntoView?.({block: 'start'});
}
// Why a record stayed as it was, after another one of the same answer had been written.
const GARDEN_LEFT = {
  writer_active: 'занято проверкой программы', lease_held: 'запись занята', record_changed: 'запись успела измениться', stale_pin: 'запись успела измениться',
  not_found: 'этой записи уже нет в программе', other_film: 'привязана к другому фильму',
};
const GARDEN_AFTER_LOST = 'не пробовал после пропавшего ответа';
const GARDEN_HELD = 'обновляется программа передач';
// The other records of the same film get the answer of the card, one at a time. `answer(key, read)` writes one record from its fresh read.
// An unknown outcome or a hold stops the run: the rest are named as not corrected, nothing is repeated.
async function gardenRest(tmdbId, answer, stop = null) {
  const done = [], failed = [];
  const rest = gd.wrong.records.filter(key => key !== gd.card.row.key);
  for (const [index, key] of rest.entries()) {
    const title = gardenKeyName(key);
    if (stop) { failed.push({title, why: stop}); continue; }
    gd.pending.status = `Исправляю ещё «${title}» (${index + 2} из ${rest.length + 1})…`;
    gardenRender();
    // By its link: one film is read from TMDB, no search.
    const read = await adminCall('/limb/candidates', {key, q: tmdbId ? 'https://www.themoviedb.org/movie/' + tmdbId : ''});
    gardenHeld(read.body);
    const out = read.ok ? await answer(key, read.body) : {code: read.error || 'failed'};
    if (out.saved) done.push({key, title, ...out.saved});
    else if (out.same) done.push({key, title});
    else {
      const held = (out.code === 'lease_held' || out.code === 'writer_active') && await gardenReadHold();
      const why = out.why || (out.lost ? 'неизвестно, сохранилось ли' : held ? GARDEN_HELD : GARDEN_LEFT[out.code] || 'сервер отказал');
      failed.push({title, why});
      if (out.lost) stop = GARDEN_AFTER_LOST;
      else if (held) stop = why;
    }
  }
  return {done, failed};
}
async function gardenReplace(film) {
  const saved = await gardenWrite({effect: 'assign', tmdbId: film.tmdbId, manualChoice: true}, true);
  if (!saved) return;
  const rest = await gardenRest(film.tmdbId, (key, read) => read.current?.tmdbId === film.tmdbId ? {same: true}
    : gardenCommand(key, read.decisionHash, {effect: 'assign', tmdbId: film.tmdbId, manualChoice: true}));
  gardenEnd();
  return gardenShowResult({kind: 'replaced', film, records: [{key: gd.card.row.key, title: gardenName(gd.card.row), ...saved}, ...rest.done], failed: rest.failed});
}
// «Только отвязать» refuses the current film on one record; «Не фильм» does that first, because a linked record cannot take the mark.
// Only the film the page shows is refused: a record attached to another one is left and named.
async function gardenDetachOne(key, read, shown, notFilm) {
  if (read.current && read.current.tmdbId !== shown?.tmdbId) return {code: 'other_film'};
  let decisionHash = read.decisionHash, saved = {};
  if (read.current) {
    const out = await gardenCommand(key, decisionHash, {effect: 'reject', tmdbId: read.current.tmdbId});
    if (!out.saved) return out;
    saved = out.saved;
    decisionHash = saved.decisionHash;
  }
  if (!notFilm) return read.current ? {saved} : {same: true};
  const result = await gardenPostNotFilm(key, decisionHash, true);
  if (result.ok) return {saved};
  if (!read.current) return {code: result.error, lost: result.lost};
  return {code: result.error, lost: result.lost, why: result.lost ? 'отвязал, но неизвестно, записалось ли «не фильм»' : 'отвязал, но «не фильм» не записалось'};
}
async function gardenDetach(notFilm) {
  const card = gd.card;
  if (gd.busy || !card?.decisionHash || card.unknown) return;
  gardenBegin('act', notFilm ? 'notfilm' : 'unlink', notFilm ? 'Запоминаю…' : 'Отвязываю…', notFilm ? 'Запоминаю: это не фильм…' : 'Отвязываю показы…');
  card.failure = null;
  gardenRender();
  const first = {key: card.row.key, title: gardenName(card.row)}, failed = [], done = [first];
  let kind = notFilm ? 'notfilm' : 'unlinked', stop = null;
  if (card.current) {
    const saved = await gardenWrite({effect: 'reject', tmdbId: card.current.tmdbId}, true);
    if (!saved) return;
    first.decisionHash = saved.decisionHash;
  }
  if (notFilm) {
    const result = await gardenPostNotFilm(card.row.key, first.decisionHash || card.decisionHash, true);
    if (!result.ok && !card.current) {
      card.unknown = result.lost;
      card.failure = result.lost ? GARDEN_UNKNOWN + gardenRestUntouched() : await gardenRefused(result.error, 'Не получилось. Ничего не изменено.');
      gardenEnd();
      gardenRender();
      return gardenShowError();
    }
    // Unlinked, but not marked: said as it is, and the other records are still answered.
    if (!result.ok) {
      if (result.lost) stop = GARDEN_AFTER_LOST;
      else if ((result.error === 'lease_held' || result.error === 'writer_active') && await gardenReadHold()) stop = GARDEN_HELD;
      done.length = 0;
      failed.push({title: gardenName(card.row), why: result.lost ? 'отвязал, но неизвестно, записалось ли «не фильм»' : 'отвязал, но «не фильм» не записалось'});
    }
  }
  const rest = await gardenRest(card.current?.tmdbId || card.candidates?.[0]?.tmdbId, (key, read) => gardenDetachOne(key, read, card.current, notFilm), stop);
  gardenEnd();
  return gardenShowResult({kind, records: [...done, ...rest.done], failed: [...failed, ...rest.failed]});
}
// «Отвязать» after a replacement takes the new links back; the old ones do not return, and the button says so by its name.
async function gardenResultUnlink() {
  const done = gd.result;
  const open = () => done.records.filter(item => item.requestId && !item.undone && !item.unknown);
  if (gd.busy || done?.kind !== 'replaced' || !open().length) return;
  gardenBegin('undo', done.key, 'Отвязываю…', 'Отвязываю показы…');
  done.note = null;
  gardenRender();
  const notes = [];
  let stop = null;
  for (const item of open()) {
    if (stop) { notes.push(`${item.title}: ${stop}.`); continue; }
    const {done: answer, lost} = await gardenRevoke(item.key, item.requestId);
    if (lost) { item.unknown = true; stop = GARDEN_AFTER_LOST; notes.push(`${item.title}: ${GARDEN_UNKNOWN}`); }
    else if (!answer.ok) {
      notes.push(`${item.title}: ${await gardenRefused(answer.error, 'не получилось отвязать.')}`);
      if (gd.hold) stop = GARDEN_HELD;
    } else item.undone = true;
  }
  // An added film is removed only after every answer that holds it is taken back.
  for (const item of done.records.filter(item => item.added && item.undone && !item.removed)) {
    if (done.records.some(other => other.requestId && !other.undone)) break;
    item.removed = true;
    const kept = await gardenRemoveAdded(item);
    if (kept) notes.push(kept);
  }
  done.note = notes.join(' ') || null;
  gardenEnd();
  gardenRender();
}
// «Убрать из каталога» for the film left without showings, and its way back. The server refuses a film with the owner's marks.
async function gardenShelve(action) {
  const done = gd.result;
  if (gd.busy || !done?.left) return;
  const remove = action === 'shelve';
  gardenBegin('act', action, remove ? 'Убираю…' : 'Возвращаю…', remove ? 'Убираю фильм из каталога…' : 'Возвращаю фильм в каталог…');
  done.shelfNote = null;
  gardenRender();
  const answer = await gardenPost(`/films/${encodeURIComponent(gd.wrong.filmId)}/removal`, 'film_removal', {action: remove ? 'remove' : 'restore'});
  gardenEnd();
  if (answer.ok && answer.body.result === (remove ? 'removed' : 'restored')) done.shelved = remove;
  else if (answer.lost) done.shelfNote = GARDEN_UNKNOWN;
  else if (answer.body?.result === 'refused') done.shelfNote = `Убрать нельзя: ${(answer.body.reasons || []).map(reason => GARDEN_KEPT[reason]).filter(Boolean).join(', ') || 'есть твои отметки'}.`;
  else done.shelfNote = 'Не получилось. Ничего не изменено.';
  gardenRender();
}
function gardenResultHtml() {
  const done = gd.result;
  const note = text => text ? `<em role="status">${gardenEscape(text)}</em>` : '';
  const arrow = text => `<span><span aria-hidden="true">→</span>&nbsp;${gardenEscape(text)}</span>`;
  const to = done.kind === 'replaced' ? gardenFilmLine(done.film) : done.kind === 'notfilm' ? 'не фильм' : 'без фильма';
  const written = done.records.filter(item => item.requestId);
  const open = written.filter(item => !item.undone && !item.unknown);
  const many = done.records.length > 1;
  // One button takes the whole answer back.
  const unlink = done.kind !== 'replaced' ? '' : open.length ? `<button type="button" class="pc-link" data-act="result-unlink"${gardenState('undo', done.key)}>${gardenLabel('undo', done.key, open.length > 1 ? 'Отвязать все' : 'Отвязать')}</button>`
    : written.length && written.every(item => item.undone) ? '<span class="gd-undone">✓ Отвязано</span>' : '';
  const rows = done.records.map(item => `<li><div class="gd-answer"><b>${gardenEscape(item.title)}</b> ${arrow(to)}${many && item.undone ? note('✓ Отвязано') : ''}</div>${many ? '' : unlink}</li>`).join('')
    + done.failed.map(item => `<li><div class="gd-answer"><b>${gardenEscape(item.title)}</b> <span>не исправлено: ${gardenEscape(item.why)}</span></div></li>`).join('')
    + (done.note ? `<li><div class="gd-answer">${note(done.note)}</div></li>` : '') + (many && unlink ? `<li>${unlink}</li>` : '');
  let left = '';
  if (done.left) {
    const action = done.shelved ? 'unshelve' : 'shelve';
    left = `<li><div class="gd-answer"><b>${gardenEscape(gardenFilmLine(done.old))}</b> <span>${done.shelved ? 'убран из каталога' : 'остался в каталоге, показов нет'}</span>${note(done.shelfNote)}</div><button type="button" class="pc-link" data-act="${action}"${gardenState('act', action)}>${gardenLabel('act', action, done.shelved ? 'Вернуть' : 'Убрать из каталога')}</button></li>`;
  }
  const film = done.kind === 'replaced' && !(written.length && written.every(item => item.undone)) ? `<a class="pc-button is-main" href="/film/tmdb_${gardenEscape(done.film.tmdbId)}">Открыть фильм</a>` : '';
  const head = done.failed.length ? 'Исправил не всё' : {replaced: 'Заменил', unlinked: 'Отвязал', notfilm: 'Не фильм'}[done.kind];
  return `<div class="gd-clean gd-result"><h2>${head}</h2><ul class="gd-answers">${rows}${left}</ul><div class="gd-result-acts">${film}${gardenToFilm(film ? 'pc-button is-quiet' : 'pc-button is-main', 'Назад')}</div></div>`;
}
async function gardenPick(tmdbId) {
  if (gd.busy || !gd.card || gd.card.unknown) return;
  const card = gd.card, key = card.row.key;
  const film = gardenKnown(tmdbId);
  if (!film || !gardenPickable(film)) return;
  if (film.refusal === 'film_absent') gardenBegin('pick', tmdbId, 'Добавляю фильм…', `Добавляю «${film.title}» в каталог…`);
  else gardenBegin('pick', tmdbId, 'Запоминаю…', `Запоминаю: это «${film.title}»…`);
  gd.notice = null;
  card.failure = null;
  card.removed = null;
  gardenRender();
  if (card.wrong) return gardenReplace(film);
  const saved = await gardenWrite({effect: 'assign', tmdbId, manualChoice: true});
  if (!saved) return;
  const added = saved.added;
  const entry = {text: [film.title, film.year, added ? 'добавлен в каталог' : null].filter(Boolean).join(' · '), requestId: saved.requestId, tmdbId: film.tmdbId, filmAdded: added};
  // One preview per chain: an answer to a follow-up about the same film reads nothing more.
  if (card.row.follow?.tmdbId === film.tmdbId) return gardenDone(entry);
  // The answer and its «Отменить» are shown first; the next card waits for the preview, not the other way round.
  gardenKeep(entry);
  gd.turn++;
  gd.card = null;
  gd.finding = true;
  gardenRender();
  if (!await gardenSimilar(card.row, film.tmdbId)) return;
  gd.finding = false;
  // The marked list is open: its read goes on, and «Назад» brings the next card.
  return gd.marked || gd.answers ? undefined : gardenAdvance();
}
// One owner write of this page. No readable answer, or a 5xx: it may have happened.
async function gardenPost(path, action, body) {
  try {
    const response = await fetch('/api/admin' + path, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-IPTV-Admin-Action': action}, body: JSON.stringify(body)});
    const answer = await response.json().catch(() => null);
    return {ok: response.ok && !!answer, lost: !answer || response.status >= 500, body: answer};
  } catch { return {ok: false, lost: true, body: null}; }
}
// The second half of «Отменить» for a film this answer added (ADR 0313 decision 8). -> null, or what to tell the owner.
async function gardenRemoveAdded(item) {
  const done = await gardenPost('/discovery-recovery/added-film-remove', 'discovery_identity_correct', {key: item.key, requestId: item.requestId});
  if (done.ok && (done.body.result === 'removed' || done.body.result === 'absent')) return null;
  if (done.lost) return `${item.title}: связь снята. Неизвестно, убран ли фильм из каталога.`;
  if (done.body.error === 'lease_held' && await gardenReadHold()) return `${item.title}: связь снята, но фильм остался в каталоге. ${gardenHoldRefusal()}`;
  const why = done.body.reasons?.map(reason => GARDEN_KEPT[reason]).filter(Boolean).join(', ') || (done.body.error === 'lease_held' ? 'запись занята' : 'убрать не получилось');
  return `${item.title}: связь снята, но фильм остался в каталоге: ${why}. Убрать его можно кнопкой «Убрать из каталога» на странице фильма.`;
}
// `filmId`: the button beside a removed film; without it, the one under a refusal.
async function gardenUnremove(filmId) {
  const card = gd.card, id = filmId || card?.removed;
  if (gd.busy || !id) return;
  card.returning = filmId || null;
  gardenBegin('act', 'unremove', 'Возвращаю…', 'Возвращаю фильм в каталог…');
  gardenRender();
  const done = await gardenPost(`/films/${encodeURIComponent(id)}/removal`, 'film_removal', {action: 'restore'});
  gardenEnd();
  if (done.ok && done.body.result === 'restored') {
    card.removed = null;
    card.failure = null;
    // The owner's own search stays. The card's first guesses are read again too when they still call this film removed.
    const query = card.query;
    if (query && card.candidates?.some(film => film.removedFilmId === id)) await gardenSearch('');
    return gd.card === card ? gardenSearch(query) : undefined;
  }
  card.failure = done.lost ? GARDEN_UNKNOWN : 'Не получилось вернуть фильм.';
  if (done.lost) card.removed = null;
  gardenRender();
  gardenShowError();
}
async function gardenPostNotFilm(key, expectedDecisionHash, notFilm) {
  try {
    const response = await fetch('/api/admin/discovery-recovery/not-film', {method: 'POST', headers: {'Content-Type': 'application/json', 'X-IPTV-Admin-Action': 'discovery_not_film'}, body: JSON.stringify({key, expectedDecisionHash, notFilm})});
    const body = await response.json().catch(() => null);
    if (response.ok && body?.decisionHash) return {ok: true, body};
    // No readable answer, or a 5xx: the write may have happened.
    return {ok: false, lost: !body || response.ok || response.status >= 500, error: body?.error || body?.refusal || 'failed'};
  } catch { return {ok: false, lost: true, error: 'network'}; }
}
// The mark answers for every programme of this title and year; nothing is repeated when no answer came.
async function gardenNotFilm() {
  if (gd.busy || !gd.card?.decisionHash || gd.card.unknown) return;
  const card = gd.card;
  gardenBegin('act', 'notfilm', 'Запоминаю…', 'Запоминаю: это не фильм…');
  card.failure = null;
  gardenRender();
  const result = await gardenPostNotFilm(card.row.key, card.decisionHash, true);
  const refusal = result.ok || result.lost ? null : await gardenRefused(result.error, 'Не получилось. Ничего не изменено.');
  gardenEnd();
  if (result.ok) return gardenDone({text: 'не фильм', notFilm: result.body.decisionHash});
  if (result.lost) { card.unknown = true; card.failure = GARDEN_UNKNOWN; }
  else {
    card.failure = refusal;
    if (result.error === 'record_changed') return gardenSearch('').then(gardenShowError);
  }
  gardenRender();
  gardenShowError();
}
function gardenLater() {
  gd.later.add(gd.card.row.key);
  gardenSaveLater();
  return gardenDone({later: true, text: 'отложено'});
}
// The existing preview, confirm and execute of one saved answer. Only a lost execute can have saved something; it is not offered again.
async function gardenRevoke(key, requestId) {
  const preview = await revokePreviewGet(key, requestId);
  const confirmed = preview.ok ? await revokeConfirmPost({key, requestId, pin: preview.body.pin, basis: GARDEN_BASIS}) : preview;
  const done = confirmed.ok ? await revokeExecutePost(confirmed.body.confirmation) : confirmed;
  return {done, lost: confirmed.ok && gardenLost(done)};
}
// Undo: «Позже» is forgotten here; an assignment is revoked. The row comes back as the current card.
async function gardenUndo(key) {
  if (gd.busy) return;
  const item = gd.bed.find(entry => entry.key === key);
  if (!item) return;
  gd.notice = null;
  // Taken back while the preview is still being read: its answer is dropped.
  if (gd.finding) {
    gd.seek++;
    gd.finding = false;
  }
  if (item.later) {
    gd.later.delete(key);
    gardenSaveLater();
  } else if (item.notFilm) {
    gardenBegin('undo', key, 'Отменяю…', 'Отменяю ответ…');
    gardenRender();
    const result = await gardenPostNotFilm(key, item.notFilm, false);
    const refusal = result.ok || result.lost ? null : await gardenRefused(result.error, 'не получилось отменить.');
    gardenEnd();
    if (!result.ok) {
      item.unknown = result.lost;
      item.note = `${item.title}: ` + (result.lost ? GARDEN_UNKNOWN : refusal);
      return gd.card ? gardenRender() : gardenAdvance();
    }
  } else {
    gardenBegin('undo', key, 'Отменяю…', 'Отменяю ответ…');
    gardenRender();
    let undone = false;
    try {
      const {done, lost} = await gardenRevoke(key, item.requestId);
      undone = done.ok && !lost;
      item.unknown = lost;
      if (!undone) item.note = `${item.title}: ` + (lost ? GARDEN_UNKNOWN : await gardenRefused(done.error, 'не получилось отменить.'));
    } finally {
      gardenEnd();
      if (!undone) gardenRender();
    }
    if (!undone) return gd.card ? undefined : gardenAdvance();
    gd.revoked.add(key + ' ' + item.tmdbId);
    if (item.filmAdded) {
      gardenBegin('undo', key, 'Убираю фильм…', 'Убираю добавленный фильм из каталога…');
      gardenRender();
      gd.notice = await gardenRemoveAdded(item);
      gardenEnd();
    }
    // A postponed question from that answer comes back later as an ordinary record too.
    for (const entry of gd.bed) if (entry.row.follow?.from === key) entry.row = entry.row.follow.queued || {...entry.row, follow: undefined};
  }
  gd.bed = gd.bed.filter(entry => entry !== item);
  // The questions that came from the answer taken back are not asked.
  gd.queue = gd.queue.flatMap(row => row.follow?.from !== key ? [row] : row.follow.queued ? [row.follow.queued] : []);
  // The record comes back as an ordinary card: the film just taken back is not asked about again.
  const back = item.later || item.notFilm || !item.row.follow ? item.row : item.row.follow.queued || {...item.row, follow: undefined};
  gd.queue = [back, ...gd.queue.filter(row => row.key !== key)];
  return gardenAdvance();
}
// The observations marked «не фильм», window by window, each with its way back.
async function gardenMarked() {
  const turn = ++gd.turn;
  const marked = gd.marked;
  marked.loading = true;
  gardenRender();
  const result = await adminCall('/limb/not-film', {after: marked.next});
  if (turn !== gd.turn || gd.marked !== marked) return;
  marked.loading = false;
  marked.failed = !result.ok;
  if (result.ok) {
    gardenHeld(result.body);
    marked.rows = marked.rows.concat(result.body.rows);
    marked.next = result.body.next;
  }
  gardenRender();
}
async function gardenRestore(key) {
  const marked = gd.marked;
  const row = marked?.rows.find(item => item.key === key);
  if (gd.busy || !row) return;
  gardenBegin('restore', key, 'Возвращаю…', 'Возвращаю запись…');
  gardenRender();
  const result = await gardenPostNotFilm(key, row.decisionHash, false);
  const refusal = result.ok || result.lost ? null : await gardenRefused(result.error, 'Не получилось вернуть.');
  gardenEnd();
  if (result.ok) {
    marked.rows = marked.rows.filter(item => item !== row);
    gd.bed = gd.bed.filter(item => item.key !== key);
  } else {
    row.unknown = result.lost;
    row.note = result.lost ? GARDEN_UNKNOWN : refusal;
  }
  gardenRender();
}
function gardenMarkedHtml() {
  const marked = gd.marked;
  const rows = marked.rows.map(row => `<li><span>${gardenEscape(gardenName(row))}<small>${gardenEscape(row.note || 'не фильм')}</small></span>${row.unknown ? '' : `<button type="button" class="pc-link" data-restore="${gardenEscape(row.key)}"${gardenState('restore', row.key)}>${gardenLabel('restore', row.key, 'Вернуть')}</button>`}</li>`).join('');
  const state = marked.loading ? '<p class="pl-note" role="status">Читаю…</p>' : marked.failed ? '<p class="pl-note">Не удалось прочитать список.</p>' + gardenButton('marked-more', 'Ещё раз')
    : marked.next ? (rows ? '' : '<p class="pl-note">Пока ничего не нашлось.</p>') + gardenButton('marked-more', 'Показать ещё') : rows ? '' : '<p class="pl-note">Отмеченных нет.</p>';
  return `<div class="gd-clean"><h2>Отмечены «не фильм»</h2>${rows ? `<ul class="gd-done">${rows}</ul>` : ''}${state}${gardenButton('marked-close', 'Назад', true)}</div>`;
}
// «Мои ответы»: one read of every «Это он» answer that still holds; search and «Показать ещё» work on what was read.
const GARDEN_ANSWERS_STEP = 20;
const gardenFilmName = row => row.film?.title ? row.film.title + (row.film.year ? ` (${row.film.year})` : '') : 'TMDB ' + row.tmdbId;
function gardenDay(at) {
  const date = new Date(at || NaN);
  if (Number.isNaN(date.getTime())) return 'Без даты';
  const now = new Date();
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(date.getFullYear(), date.getMonth(), date.getDate())) / 86400000);
  if (days === 0) return 'Сегодня';
  if (days === 1) return 'Вчера';
  return new Intl.DateTimeFormat('ru', {day: 'numeric', month: 'long', ...(date.getFullYear() === now.getFullYear() ? {} : {year: 'numeric'})}).format(date);
}
function gardenFound() {
  const query = gardenFold(gd.answers.query);
  return query ? gd.answers.rows.filter(row => gardenFold(`${row.title} ${row.film?.title || ''}`).includes(query)) : gd.answers.rows;
}
function gardenAnswerRow(row) {
  const id = row.requestId;
  const asked = gd.answers.asked === id;
  let side = '';
  if (asked) side = `<div class="gd-ask"><button type="button" class="pc-button is-main" data-revoke="${gardenEscape(id)}"${gardenState('revoke', id)}>${gardenLabel('revoke', id, 'Отозвать')}</button><button type="button" class="pc-button is-quiet" data-act="answer-no"${gd.busy ? ' disabled' : ''}>Нет</button></div>`;
  else if (!row.done && !row.unknown) side = `<button type="button" class="pc-link" data-ask="${gardenEscape(id)}"${gd.busy || gd.hold ? ' disabled' : ''}>Отозвать</button>`;
  const line = row.note ? `<em class="${row.done ? 'is-done' : ''}"${row.done ? ' role="status"' : ' role="alert"'}>${gardenEscape(row.note)}</em>`
    : asked ? `<em>Связь снимется${row.filmAdded ? ', а добавленный фильм уберётся из каталога' : ''}</em>` : '';
  return `<li${row.done ? ' class="is-gone"' : ''}><div class="gd-answer"><b>${gardenEscape(row.title)}</b> <span><span aria-hidden="true">→</span>&nbsp;<a href="https://www.themoviedb.org/movie/${gardenEscape(row.tmdbId)}" target="_blank" rel="noopener">${gardenEscape(gardenFilmName(row))}</a></span>${line}</div>${side}</li>`;
}
function gardenAnswersList() {
  const answers = gd.answers;
  if (answers.loading) return gardenWait('Читаю…');
  if (answers.failed) return '<p class="pl-note" role="alert">Не удалось прочитать список.</p>' + gardenButton('answers-read', 'Ещё раз');
  const found = gardenFound();
  if (!found.length) return `<p class="pl-note" role="status">${answers.rows.length ? 'Ничего не нашлось.' : 'Ответов пока нет.'}</p>`;
  const days = [];
  for (const row of found.slice(0, answers.shown)) {
    const day = gardenDay(row.at);
    if (days.at(-1)?.day !== day) days.push({day, rows: []});
    days.at(-1).rows.push(row);
  }
  const rest = found.length - answers.shown;
  const more = rest > 0 ? `<p class="gd-more">${gardenButton('answers-more', `Показать ещё ${Math.min(rest, GARDEN_ANSWERS_STEP)}`)}</p>`
    : answers.truncated ? '<p class="pl-note">Показаны только самые новые ответы.</p>' : '';
  return days.map(group => `<h3 class="gd-day">${gardenEscape(group.day)}</h3><ul class="gd-answers">${group.rows.map(gardenAnswerRow).join('')}</ul>`).join('') + more;
}
const gardenAnswersCount = () => gd.answers.loading || gd.answers.failed ? '' : String(gardenFound().length);
function gardenAnswersHtml() {
  return `<div class="gd-ans-top"><button type="button" class="wz-back" data-act="answers-close"${gd.busy ? ' disabled' : ''}>← Назад</button><h2>Мои ответы</h2><span class="gd-ans-count">${gardenAnswersCount()}</span></div>`
    + `<input class="gd-ans-find" type="search" value="${gardenEscape(gd.answers.query)}" placeholder="Название" aria-label="Название" autocomplete="off" maxlength="200">`
    + `<div class="gd-ans-list">${gardenAnswersList()}</div>`;
}
async function gardenAnswers() {
  const turn = ++gd.turn;
  const answers = gd.answers;
  Object.assign(answers, {loading: true, failed: false});
  gardenRender();
  const result = await adminCall('/limb/answers');
  if (turn !== gd.turn || gd.answers !== answers) return;
  answers.loading = false;
  answers.failed = !result.ok;
  if (result.ok) {
    gardenHeld(result.body);
    answers.rows = result.body.answers;
    answers.truncated = result.body.truncated;
  }
  gardenRender();
}
// Only the list and the count are redrawn: the field being typed in stays.
function gardenAnswersFind(query) {
  if (!gd.answers) return;
  Object.assign(gd.answers, {query, shown: GARDEN_ANSWERS_STEP});
  gardenEl().querySelector('.gd-ans-list').innerHTML = gardenAnswersList();
  gardenEl().querySelector('.gd-ans-count').textContent = gardenAnswersCount();
}
// Revoke of one past answer, its outcome said in the same row.
async function gardenAnswerRevoke(requestId) {
  const row = gd.answers?.rows.find(item => item.requestId === requestId);
  if (gd.busy || !row || row.done || row.unknown) return;
  gardenBegin('revoke', requestId, 'Отзываю…', 'Отзываю ответ…');
  row.note = null;
  gardenRender();
  try {
    const {done, lost} = await gardenRevoke(row.key, row.requestId);
    if (lost) { row.unknown = true; row.note = GARDEN_UNKNOWN; }
    else if (!done.ok) row.note = await gardenRefused(done.error, 'Не получилось отозвать.');
    else {
      row.done = true;
      gd.revoked.add(row.key + ' ' + row.tmdbId);
      // The answer of this visit is taken back here too: its «Отменить» has nothing left to do.
      gd.bed = gd.bed.filter(item => item.requestId !== row.requestId);
      row.note = '✓ Отозвано';
      if (row.filmAdded) {
        gardenEnd();
        gardenBegin('revoke', requestId, 'Убираю фильм…', 'Убираю добавленный фильм из каталога…');
        gardenRender();
        const kept = await gardenRemoveAdded(row);
        row.note = kept ? '✓ ' + kept.slice(row.title.length + 2).replace(/^с/, 'С') : '✓ Отозвано, фильм убран из каталога';
      }
    }
  } finally {
    gardenEnd();
    gd.answers.asked = null;
    gardenRender();
  }
}
// The first step ends here: no request, the second step shows what will be written.
function gardenChoose(tmdbId) {
  const film = gd.busy || !gd.card?.programme ? null : gardenKnown(tmdbId);
  if (!film || !gardenPickable(film)) return;
  Object.assign(gd.card, {view: 'confirm', chosen: tmdbId, failure: null, removed: null});
  gardenRender();
  gardenShowTop();
}
function gardenAct(action) {
  if (gd.busy) return;
  if (action === 'unremove') return gardenUnremove();
  if (action === 'result-unlink') return gardenResultUnlink();
  if (action === 'shelve' || action === 'unshelve') return gardenShelve(action);
  if (gd.card?.wrong && (action === 'unlink' || action === 'notfilm')) return gardenDetach(action === 'notfilm');
  if (action === 'recheck') return gardenRecheck();
  gd.notice = null;
  if (action === 'marked') { gd.marked = {rows: [], next: null}; return gardenMarked(); }
  if (action === 'marked-more') return gardenMarked();
  if (action === 'answers') { gd.answers = {rows: [], query: '', shown: GARDEN_ANSWERS_STEP, asked: null}; return gardenAnswers(); }
  if (action === 'answers-read') return gardenAnswers();
  if (action === 'answers-more') { gd.answers.shown += GARDEN_ANSWERS_STEP; return gardenRender(); }
  if (action === 'answer-no') { gd.answers.asked = null; return gardenRender(); }
  if (action === 'marked-close' || action === 'answers-close') {
    gd.marked = null;
    gd.answers = null;
    if (gd.finding) return gardenRender();
    // A card whose outcome is unknown leaves the queue, as with «Дальше»: rebuilt, it would offer the write again.
    return gd.card?.unknown ? gardenDone(null) : gardenAdvance();
  }
  if (action === 'later') return gardenLater();
  if (action === 'notfilm') return gardenNotFilm();
  if (action === 'drop') return gardenDone(null);
  if (action === 'retry') return gardenSearch('');
  if (action === 'other' || action === 'back') {
    gd.turn++;
    // A follow-up has read one film only: «Другой» runs the ordinary search of this record once.
    // From the second step «Назад» returns to the choice as it was left.
    if (action === 'back' && gd.card.view === 'confirm') {
      Object.assign(gd.card, {view: 'other', failure: null, removed: null});
      gardenRender();
      return gardenShowTop();
    }
    if (action === 'other' && gd.card.row.follow && !gd.card.full) {
      Object.assign(gd.card, {view: 'other', full: true, failure: null});
      const read = gardenSearch('');
      gardenShowTop();
      return read;
    }
    Object.assign(gd.card, {view: action === 'other' ? 'other' : 'main', query: '', link: null, failure: null, loading: false, error: null, searchFailed: !!gd.card.ownFailed});
    gardenRender();
    // Both steps of «Другой» open at their header, not at the scroll position of the card.
    if (action === 'other') gardenShowTop();
    return;
  }
  if (action === 'bed') { gd.bed = []; return gardenAdvance(); }
  // The postponed rows are behind the cursor of this tab: read the list again from its start.
  if (action === 'restore') {
    // They come first, so the link does not answer with the card already on the screen.
    gd.back = gd.later;
    gd.later = new Set();
    gardenSaveLater();
    gd.bed = gd.bed.filter(item => !item.later);
    gd.queue = [];
    gd.next = null;
    gd.read = false;
    return gardenAdvance();
  }
  if (action === 'more') return gardenAdvance();
}
gardenEl().addEventListener('click', event => {
  const target = name => event.target.closest(`[${name}]`)?.getAttribute(name);
  if (target('data-pick')) return gardenPick(target('data-pick'));
  if (target('data-choose')) return gardenChoose(target('data-choose'));
  if (target('data-back-film')) {
    if (gd.busy || !gd.card) return;
    Object.assign(gd.card, {removed: null, failure: null});
    return gardenUnremove(target('data-back-film'));
  }
  // Only unfolds the programme's description: a redraw would lose what is being typed.
  if (target('data-desc')) return event.target.closest('.wz-prog').classList.toggle('is-open');
  // Unfolds in place too. The pinned panel of a phone is unpinned, so a long list cannot cover the films.
  if (target('data-channels')) {
    const button = event.target.closest('[data-channels]');
    const list = button.parentElement;
    list.classList.add('is-all');
    const hidden = list.querySelector('[hidden]');
    if (hidden) hidden.hidden = false;
    button.closest('.wz-prog')?.classList.add('is-open');
    return button.remove();
  }
  if (target('data-ask')) { if (gd.busy) return; gd.answers.asked = target('data-ask'); return gardenRender(); }
  if (target('data-revoke')) return gardenAnswerRevoke(target('data-revoke'));
  if (target('data-undo')) return gardenUndo(target('data-undo'));
  if (target('data-restore')) return gardenRestore(target('data-restore'));
  if (target('data-act')) return gardenAct(target('data-act'));
});
gardenEl().addEventListener('input', event => {
  if (event.target.classList?.contains('gd-ans-find')) gardenAnswersFind(event.target.value);
});
gardenEl().addEventListener('submit', event => {
  event.preventDefault();
  const query = String(new FormData(event.target).get('q') || '').trim();
  if (!query || !gd.card || gd.busy) return;
  // What the field finds is chosen in the two steps of «Другой», from a card without candidates too.
  gd.card.view = 'other';
  gardenSearch(query);
});
const gardenParams = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
if (gardenParams.get('record')) gardenWrongStart(gardenParams);
else {
  gardenLoadLater();
  gardenAdvance();
}
