// The poster coverage page: one GET, three groups of Films without a poster, no action. Every number the server did not confirm is «неизвестно», never zero.
const POSTERS_ERROR_TEXT = {
  storage_unavailable: 'Хранилище не ответило. Попробуйте перечитать.',
  network: 'Сервер недоступен. Проверьте соединение и перечитайте.',
};
const POSTERS_PROBLEM_TEXT = {
  storage_unavailable: 'база D1 не ответила',
  film_person_not_open: 'каталог фильмов сейчас закрыт для чтения',
  film_person_moved: 'каталог переключился во время чтения; перечитайте',
  catalogue_too_large: 'фильмов без постера больше, чем страница может разобрать',
  facts_unreadable: 'часть данных не прочиталась',
};
const POSTERS_GROUPS = [
  {name: 'awaitingCore', title: 'Ещё не обогащены', hint: 'постер придёт с метаданными'},
  {name: 'noPosterAtSource', title: 'Нет в источнике', hint: 'проверено, ждать нечего'},
  {name: 'unproved', title: 'Причина не доказана', hint: 'нужно разобраться'},
];
const POSTERS_REASON_TEXT = {
  core_due: 'метаданные в очереди обогащения',
  anchors_due: 'ждёт первой проверки источников',
  not_registered: 'ещё не попал в очередь обогащения',
  typed_absence: 'все источники ответили, что постера нет',
  identity_disagreement: 'источники расходятся, какой это фильм',
  core_needs_attention: 'обогащение остановилось и ждёт разбора',
  value_not_displayable: 'сохранён адрес, который нельзя показать (не https)',
  blank_value: 'вместо адреса сохранена пустая строка',
  value_wrong_type: 'сохранено значение не того типа',
  provenance_mismatch: 'происхождение постера не совпадает со значением',
  null_unproved: 'обогащение закончено, но отсутствие постера не подтверждено',
  no_metadata_row: 'обогащение закончено, а метаданных нет',
};

let postersRead = null;

function postersEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
}

function postersDate(value) {
  const parsed = Date.parse(value ?? '');
  if (!Number.isFinite(parsed)) return 'время неизвестно';
  return new Intl.DateTimeFormat('ru-RU', {timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'}).format(new Date(parsed)) + ' Madrid';
}

// The server's number, or null when the read is not complete or the field is not a count.
function postersCount(read, name) {
  return read?.complete === true && Number.isInteger(read[name]) && read[name] >= 0 ? read[name] : null;
}

function postersReason(code) {return POSTERS_REASON_TEXT[code] || `неизвестная причина (${code})`;}

function postersCoverageHtml(read, stale) {
  const card = (title, name, hint) => {
    const value = postersCount(read, name);
    return `<li class="posters-kpi${value === null ? ' posters-kpi-unknown' : ''}"><b class="posters-kpi-value">${value === null ? 'неизвестно' : value}</b><span class="posters-kpi-label">${title}</span><small>${hint}</small></li>`;
  };
  const films = postersCount(read, 'films');
  const problem = read?.complete === true ? '' : `<p class="posters-warning">Покрытие неизвестно: ${postersEscape(POSTERS_PROBLEM_TEXT[read?.problems?.[0]] || 'сервер не подтвердил числа')}.</p>`;
  return `${stale ? '<p class="posters-stale">Это прошлое чтение: новое не удалось.</p>' : ''}${problem}<ul class="posters-kpis">${card('С постером', 'withPoster', films === null ? 'из всех фильмов каталога' : `из ${films} фильмов каталога`)}${POSTERS_GROUPS.map(group => card(group.title, group.name, group.hint)).join('')}</ul>`;
}

function postersGroupHtml(read, group) {
  const total = postersCount(read, group.name);
  if (total === null) return `<h3>${group.title}: неизвестно</h3>`;
  if (!total) return `<h3>${group.title}: 0</h3>`;
  const reasons = Object.entries(read.reasons?.[group.name] || {}).sort((a, b) => b[1] - a[1]);
  const items = read.sample?.[group.name] || [];
  return `<h3>${group.title}: ${total}</h3>
    <dl class="posters-facts">${reasons.map(([code, count]) => `<div><dt>${postersEscape(postersReason(code))}</dt><dd>${postersEscape(count)}</dd></div>`).join('')}</dl>
    <details class="posters-all-counts"><summary>Примеры: ${items.length}</summary><ul class="posters-list">${items.map(item => `<li><a class="posters-tmdb" href="/admin?kind=film&amp;id=${encodeURIComponent(item.filmId)}">${postersEscape(item.title || item.filmId)}</a> — ${postersEscape(postersReason(item.reason))}</li>`).join('')}</ul></details>`;
}

function postersRender(stale) {
  document.querySelector('#posters-snapshot-text').textContent = `Прочитано из каталога ${postersDate(postersRead.observedAt)}.`;
  document.querySelector('#posters-coverage').innerHTML = postersCoverageHtml(postersRead, stale);
  document.querySelector('#posters-gaps').innerHTML = POSTERS_GROUPS.map(group => postersGroupHtml(postersRead, group)).join('');
}

async function postersLoad() {
  const loading = document.querySelector('#posters-loading'), failure = document.querySelector('#posters-error'), button = document.querySelector('#posters-recheck');
  loading.hidden = false; failure.hidden = true; button.disabled = true;
  const answer = await loadPosterCoverage();
  loading.hidden = true; button.disabled = false;
  if (answer.ok && answer.body && typeof answer.body === 'object') {postersRead = answer.body; postersRender(false); return;}
  failure.hidden = false;
  failure.textContent = POSTERS_ERROR_TEXT[answer.error] || 'Не удалось прочитать покрытие.';
  if (postersRead) postersRender(true);
}

document.querySelector('#posters-recheck').addEventListener('click', postersLoad);
postersLoad();
