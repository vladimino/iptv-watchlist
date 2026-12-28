// What /admin/letterboxd says (ADR 0292 section 1): pure functions from the job read to plain Russian text and HTML.
// The Worker answers codes; no code, identifier or technical detail reaches the screen. Every value is escaped.
const IMPORT_OLDER_TEXT = 'Этот архив старее уже загруженного, скачай свежий.';
const IMPORT_DAMAGED_TEXT = 'Архив повреждён или в нём нет оценок.';
const IMPORT_NAME_TEXT = 'Нужен файл с исходным именем от Letterboxd.';
const IMPORT_RETRY_TEXT = 'Не получилось. Попробуй ещё раз чуть позже.';
const IMPORT_ERROR_TEXT = Object.freeze({
  archive_older: IMPORT_OLDER_TEXT,
  archive_unreadable: IMPORT_DAMAGED_TEXT,
  file_missing: IMPORT_DAMAGED_TEXT,
  ratings_invalid: IMPORT_DAMAGED_TEXT,
  ratings_empty: IMPORT_DAMAGED_TEXT,
  export_time_missing: IMPORT_NAME_TEXT,
  import_running: 'Импорт уже идёт. Дождись, пока он закончится.',
  import_closed: 'Импорт пока не включён.',
  archive_too_large: 'Файл слишком большой. Нужен ZIP от Letterboxd не больше 10 МБ.',
  invalid_form: 'Файл не отправился. Выбери ZIP от Letterboxd ещё раз.',
  unsupported_media_type: 'Файл не отправился. Выбери ZIP от Letterboxd ещё раз.',
  length_required: 'Файл не отправился. Выбери ZIP от Letterboxd ещё раз.',
  preview_busy: 'Сервер занят другим архивом. Попробуй через минуту.',
  access_denied: 'Нет доступа. Обнови страницу и войди заново.',
  personal_unavailable: 'Сейчас загрузить архив нельзя. Попробуй позже.',
  storage_unavailable: 'Сейчас загрузить архив нельзя. Попробуй позже.',
  last_import_unreadable: 'Сейчас загрузить архив нельзя. Попробуй позже.',
  network: 'Нет связи с сервером. Проверь интернет и попробуй ещё раз.',
});
// The one failure of a started job.
const IMPORT_FAILED_TEXT = 'Импорт прервался и не закончился. Загрузи тот же архив ещё раз.';

function importErrorText(code) {
  return Object.prototype.hasOwnProperty.call(IMPORT_ERROR_TEXT, code) ? IMPORT_ERROR_TEXT[code] : IMPORT_RETRY_TEXT;
}

function importEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
}

const importCount = value => Number.isInteger(value) && value >= 0 ? value : 0;

function importLastText(value) {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  if (Number.isNaN(at)) return 'Архив ещё не загружали.';
  return 'Последний загруженный архив: ' + new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Madrid'}).format(at).replace(/\s*г\.$/, '');
}

// The bar follows the time, not the film count (AIR-1080): identification and ratings take seconds, checking the films not in the catalog takes
// nearly the whole run. So they get the first IMPORT_RATINGS_SHARE percent and the checks the rest. Phases only move forward and both counts only grow.
const IMPORT_RATINGS_SHARE = 5;
function importPercent(job) {
  if (job.phase === 'identify') return 0;
  if (job.phase === 'done') return 100;
  const checks = importCount(job.newFilms?.total);
  if (job.phase === 'admit' && checks) return IMPORT_RATINGS_SHARE + Math.floor(Math.min(importCount(job.newFilms?.done), checks) * (100 - IMPORT_RATINGS_SHARE) / checks);
  // The write phase: filmsDone of the films already known. With nothing to check, the bar is full once they are written.
  const known = Math.max(importCount(job.filmsTotal) - checks, 0), written = Math.min(importCount(job.filmsDone), known);
  if (written === known) return checks ? IMPORT_RATINGS_SHARE : 100;
  return Math.floor(written * IMPORT_RATINGS_SHARE / known);
}

function importProgressHtml(job, {enabled = true, offline = false} = {}) {
  const percent = importPercent(job);
  const counted = job.phase !== 'identify';
  const newTotal = importCount(job.newFilms?.total), newDone = Math.min(importCount(job.newFilms?.done), newTotal);
  const ratings = job.phase === 'admit' || job.phase === 'done' ? 'готово' : 'идёт';
  const films = !counted ? 'ещё не начали' : newTotal ? newDone + ' из ' + newTotal : 'нет';
  const note = !enabled ? 'Импорт выключен и сейчас не идёт.'
    : offline ? 'Нет связи с сервером. Пробуем снова.'
      : job.state === 'paused' ? 'Пауза, продолжим сами.' : '';
  return '<h2 id="import-title">Импортируем. Страницу можно закрыть.</h2>'
    + '<div class="import-bar" role="progressbar" aria-label="Ход импорта" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + percent + '"><span style="width:' + percent + '%"></span></div>'
    + '<dl class="import-rows"><div><dt>Оценки и история просмотров</dt><dd>' + ratings + '</dd></div>'
    + '<div><dt>Проверяем фильмы</dt><dd>' + films + '</dd></div></dl>'
    + (note ? '<p class="admin-state admin-state-stale" role="status">' + note + '</p>' : '');
}

function importUnrecognisedHtml(list) {
  if (!Array.isArray(list) || !list.length) return '';
  const rows = list.map(item => {
    const title = item.name ? item.name + (item.year ? ' (' + item.year + ')' : '')
      : (item.file || 'Файл архива') + (Number.isInteger(item.record) ? ', строка ' + item.record : '');
    const link = item.url ? '<a href="' + importEscape(item.url) + '" target="_blank" rel="noopener noreferrer">Открыть в Letterboxd</a>' : '';
    return '<li><b>' + importEscape(title) + '</b><span>' + importEscape(item.message) + '</span>' + link + '</li>';
  }).join('');
  return '<div class="import-unknown"><p>Не удалось распознать: ' + list.length + '</p><details><summary>Показать список</summary><ul>' + rows + '</ul></details></div>';
}

// ADR 0311: removed Films of the archive have their own line; their facts are stored and they stay hidden.
function importRemovedHtml(list) {
  if (!Array.isArray(list) || !list.length) return '';
  const rows = list.map(item => '<li><b>' + importEscape(item.name + (item.year ? ' (' + item.year + ')' : '')) + '</b>'
    + (item.url ? '<a href="' + importEscape(item.url) + '" target="_blank" rel="noopener noreferrer">Открыть в Letterboxd</a>' : '') + '</li>').join('');
  return '<div class="import-unknown"><p>Убранные из каталога: ' + list.length + '</p><details><summary>Показать список</summary><ul>' + rows + '</ul></details></div>';
}

// AIR-1224: what the archive no longer holds. The counts and the films, nothing else.
function importMarksHtml(job) {
  const block = (title, list, detail) => Array.isArray(list) && list.length
    ? '<div class="import-unknown"><p>' + title + ': ' + list.length + '</p><details><summary>Показать список</summary><ul>' + list.map(item => '<li><b>'
      + importEscape((item.name || 'Без названия') + (item.year ? ' (' + item.year + ')' : '')) + '</b>' + detail(item)
      + (item.url ? '<a href="' + importEscape(item.url) + '" target="_blank" rel="noopener noreferrer">Открыть в Letterboxd</a>' : '') + '</li>').join('') + '</ul></details></div>'
    : '';
  const was = item => '<span>' + importEscape('Было: ' + [item.rating !== null && item.rating !== undefined ? 'оценка ' + String(item.rating).replace('.', ',') : '',
    item.watched ? 'просмотрен' : '', item.viewings ? 'записей о просмотре: ' + importCount(item.viewings) : ''].filter(Boolean).join(', ')) + '</span>';
  const why = {
    no_watched: 'в нём нет просмотренных фильмов.',
    unreadable_rows: 'в нём есть нечитаемые строки.',
    too_many: 'в нём не хватает слишком многих фильмов (' + importCount(job.marksUncheckedCount) + '). Проверь, тот ли это архив.',
    account: 'это архив другого аккаунта Letterboxd.',
  }[job.marksUnchecked];
  const unchecked = why ? '<p class="import-note">Отметки с отсутствующих в архиве фильмов не снимали: ' + why + '</p>' : '';
  return unchecked + block('Нет в архиве, отметки сняты', job.marksRemoved, was)
    + block('Отметки оставлены: не все фильмы архива распознаны', job.marksKept, () => '');
}

// A job that stopped after it had already removed marks still says from which Films.
function importFailedHtml(job) {
  return '<h2 id="import-title">Импорт не закончен</h2><p>' + IMPORT_FAILED_TEXT + '</p>' + importMarksHtml(job)
    + '<div class="import-actions"><button type="button" class="admin-more" data-import-again>Загрузить другой архив</button></div>';
}

function importDoneHtml(job) {
  const counts = job.counts || {};
  const rows = [
    ['Оценки добавлены', counts.ratingsAdded],
    ['Оценки изменены', counts.ratingsChanged],
    ['Оценки сняты', counts.ratingsRemoved],
    ['Отмечено просмотренными', counts.watchedMarked],
    ['Просмотры добавлены', counts.viewingsAdded],
    ['Новые фильмы', job.newFilms?.added],
  ].map(([label, value]) => '<div><dt>' + label + '</dt><dd>' + importCount(value) + '</dd></div>').join('');
  return '<h2 id="import-title">Успешно импортировано</h2><dl class="import-rows">' + rows + '</dl>'
    + importMarksHtml(job)
    + importUnrecognisedHtml(job.unrecognised)
    + importRemovedHtml(job.removed)
    + '<div class="import-actions"><button type="button" class="admin-more" data-import-again>Загрузить другой архив</button></div>';
}
