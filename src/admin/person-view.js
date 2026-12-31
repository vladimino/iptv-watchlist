// AIR-982 S5 (ADR 0270 decision 5): the pure markup of the canonical Person group and Person card of Admin. Strings in, strings out: no DOM, no fetch, no state of its own. It renders ONLY the read side: there is no
// form, no submit and no write control here (the owner editor is the separate S6a module src/admin/person-owner-view.js, mounted into the card). Every typed state of the client view model is a distinct visible state with a text and a `data-` marker; none is shown as an empty list.
// `adminEscape` and `adminUrl` come from the page script (public/admin.js) that is bundled after this file.
const ADMIN_PERSON_REASON_TEXT = {
  person_search_index_unbuilt: 'Поиск людей по имени пока не работает.',
  person_authority_legacy: 'Каталог людей ещё не готов. Списком людей из программы он не подменяется.',
  person_search_hydration_budget: 'Слишком много результатов сразу. Уточните запрос.',
  person_generation_moved: 'Каталог людей обновился во время запроса. Повторите поиск.',
  person_search_unavailable: 'Поиск людей сейчас недоступен. Результаты не загружены.',
  person_read_unavailable: 'Карточки людей сейчас не читаются. Ничего не подменено и не исправлено.',
  film_person_held: 'Каталог людей временно удержан. Повторите позже: пустой список вместо этого не показывается.',
  film_person_unavailable: 'Каталог людей сейчас не отвечает. Повторите позже.',
  person_redirect_unresolvable: 'Человека не удаётся открыть.',
  person_not_readable: 'Человек найден, но его карточка сейчас не читается.',
  person_filmography_noncanonical: 'В фильмографии есть фильм, снятый с использования. Список не показан.',
  person_cursor_stale: 'Список этого человека изменился между страницами (слияние или разделение). Начните его заново.',
  invalid_person_segment: 'Запрос не распознан.',
  person_has_no_record: 'У этого человека нет данных.',
  no_person_for_input: 'Такого человека нет.',
  identity_unavailable: 'Человека сейчас не удалось определить.',
  invalid_cursor: 'Продолжение списка не открылось. Откройте запрос заново.',
  authority_moved: 'Каталог обновился. Откройте запрос заново.',
};
const ADMIN_PERSON_VERDICT_TEXT = {
  found: 'найден', redirected: 'объединён с другим', conflict: 'спорные данные', absent: 'такого человека нет',
  ambiguous: 'подходит несколько людей', invalid: 'запрос не распознан', unknown: 'такого человека нет', unavailable: 'чтение недоступно', resolved: 'найден',
};
const ADMIN_PERSON_ROLE_TEXT = {director: 'режиссёр', actor: 'актёр'};
const ADMIN_PERSON_NAME_STATE_TEXT = {name_missing: 'нет имени по-русски', name_conflict: 'спорное имя', owner_name_conflict: 'два разных имени от тебя'};
// Image bytes only: commons.wikimedia.org serves file pages, not images, so it stays a text reference.
const ADMIN_PERSON_PORTRAIT_HOSTS = ['image.tmdb.org', 'upload.wikimedia.org'];

function adminPersonReason(reason) {
  return ADMIN_PERSON_REASON_TEXT[reason] || (reason ? 'Не получилось прочитать. Повторите позже.' : '');
}
// «актёр, режиссёр» as quiet text.
function adminPersonRole(role, gender) {
  return role === 'actor' && gender === 'female' ? 'актриса' : ADMIN_PERSON_ROLE_TEXT[role] || 'участник';
}
function adminPersonRoles(roles, gender) {
  return adminEscape((roles || []).map(role => adminPersonRole(role, gender)).join(', '));
}
// The one display name of a Person card or row: the canonical name, else the original-alphabet name, else the state of the name.
function adminPersonTitle(card) {
  if (card.name) return card.name;
  return card.nameFallback || ADMIN_PERSON_NAME_STATE_TEXT[card.nameState] || 'без имени';
}

// The heading of the card: the Russian name, else the Latin one.
function adminPersonHeading(person) {
  const latin = adminPersonLatinName(person.originalName, person.aliases);
  return adminPersonTitle({name: person.name && person.name.value, nameState: person.nameState, nameFallback: latin || (person.nameFallback && person.nameFallback.value)});
}

// A row of the canonical Person search: one line, name and role. Every row is one canonical person.id; a typed verdict without a Person is a row with no link and no competing id.
// «2 фильма»: what tells two People of one name apart.
function adminPersonFilmCount(count) {
  const tail = count % 100, last = count % 10;
  return count + ' ' + (tail > 10 && tail < 20 ? 'фильмов' : last === 1 ? 'фильм' : last > 1 && last < 5 ? 'фильма' : 'фильмов');
}
function adminPersonHit(row, state) {
  if (!row.id) {
    const verdictText = ADMIN_PERSON_VERDICT_TEXT[row.verdict] || ADMIN_PERSON_VERDICT_TEXT.unavailable;
    const reason = row.reason ? ' · ' + adminPersonReason(row.reason) : '';
    return `<div class="pl-row pl-row-typed" data-admin-person-verdict="${adminEscape(row.verdict)}"><span class="pl-name">${adminEscape(row.requested || 'Запрос')}</span><span class="pl-role">${adminEscape(verdictText)}${adminEscape(reason)}</span></div>`;
  }
  const current = state.kind === 'person' && state.id === row.id ? ' aria-current="true"' : '';
  const next = adminUrl({...state, kind: 'person', id: row.id});
  return adminPersonRowLink(row.id, next, current, adminPersonTitle(row), row.roles, adminPersonFormerName(row), row.gender, row.films);
}
// A hit on a former name is never shown as a normal match (ADR 0270): one quiet line under the name.
function adminPersonFormerName(row) {
  if (!row.matchedStale) return '';
  const term = row.matched && row.matched.term;
  return `<small class="pl-former">совпало с прежним именем${term ? ' «' + adminEscape(term) + '»' : ''}</small>`;
}
function adminPersonRowLink(id, href, current, name, roles, former = '', gender, films) {
  return `<a class="pl-row" href="${adminEscape(href)}" data-admin-kind="person" data-admin-id="${adminEscape(id)}"${current}><span class="pl-name">${adminEscape(name)}${former}</span><span class="pl-role">${[adminPersonRoles(roles, gender), Number.isInteger(films) ? adminPersonFilmCount(films) : ''].filter(Boolean).join(' · ')}</span></a>`;
}

function adminPersonUnavailable(group) {
  if (group.reason === 'person_search_index_unbuilt') {
    return `<div class="admin-state admin-state-error admin-person-state" role="alert" data-admin-person-unavailable="person_search_index_unbuilt"><b>${adminEscape(adminPersonReason(group.reason))}</b><span>Список людей из программы взамен не показывается.</span></div>`;
  }
  return `<div class="admin-state admin-state-error admin-person-state" role="alert" data-admin-person-unavailable="${adminEscape(group.reason || 'unknown')}"><b>Люди сейчас недоступны.</b><span>${adminEscape(adminPersonReason(group.reason))}</span></div>`;
}
function adminPersonNotice(notice) {
  if (notice === 'stale_cursor') return '<div class="admin-state admin-state-stale admin-person-state" role="alert" data-admin-person-stale="true"><span>Каталог людей обновился, продолжение списка устарело. Показанные строки остаются, но дальше этот обход не идёт.</span><button type="button" class="admin-refresh" data-admin-person-restart>Начать поиск заново</button></div>';
  if (notice) return `<div class="admin-state admin-state-error admin-person-state" role="alert" data-admin-person-error="${adminEscape(notice)}"><span>${adminEscape(adminPersonReason(notice))}</span></div>`;
  return '';
}
// The Person group of the page: `group` is {state, rows, reason, unaffected, notice}, `next` the continuation cursor.
function adminPersonGroup(group, next, state) {
  const rows = group && group.rows ? group.rows : [];
  if (!group || group.state === 'unavailable') return `<section class="admin-group" data-admin-group="person">${adminPersonUnavailable(group || {})}</section>`;
  if (group.state === 'error' || group.state === 'stale_cursor') return `<section class="admin-group" data-admin-group="person">${adminPersonNotice(group.state === 'stale_cursor' ? 'stale_cursor' : (group.reason || group.code || 'person_search_unavailable'))}</section>`;
  const more = next ? '<button type="button" class="pc-link pl-more" data-admin-more="person">Показать ещё</button>' : '';
  const pending = !rows.length
    ? (next ? '<p class="pl-note" role="status">Пока никого, поиск продолжается.</p>' : '<p class="pl-note" role="status" data-admin-exhausted="true">Никого не нашлось.</p>')
    : '';
  const lag = group.indexLag || group.indexDropped ? `<p class="pl-note" data-admin-person-lag="${adminEscape(group.indexLag)}">Часть имён ещё обновляется: не все результаты могут быть показаны.</p>` : '';
  return `<section class="admin-group" data-admin-group="person"><div data-admin-person-notice>${adminPersonNotice(group.notice)}</div>${lag}${pending}<div class="admin-group-items pl-list">${rows.map(row => adminPersonHit(row, state)).join('')}</div>${more}</section>`;
}

// ---- the Person card ---------------------------------------------------------------------------------------------------------------------------------
function adminPersonPortraitUrl(reference) {
  if (typeof reference !== 'string' || /[\s"'<>\\]/.test(reference) || !/^https:\/\//.test(reference)) return null;
  let url;
  try { url = new URL(reference); } catch (error) { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname === '/' || !ADMIN_PERSON_PORTRAIT_HOSTS.includes(url.hostname)) return null;
  return reference;
}
// Only a portrait that can be shown is on the card. TMDB portraits carry no line under them (owner, 23 Dec 2026); other sources keep their licence line, the terms under which the image is shown.
function adminPersonPortrait(portrait, name) {
  const url = portrait && portrait.status === 'present' ? adminPersonPortraitUrl(portrait.reference) : null;
  if (!url) return '';
  let terms = '';
  if (new URL(url).hostname !== 'image.tmdb.org') {
    const license = [portrait.license, portrait.attribution].filter(Boolean).map(adminEscape).join(' · ');
    const link = portrait.licenseUrl && /^https:\/\//.test(portrait.licenseUrl) ? ` · <a href="${adminEscape(portrait.licenseUrl)}" rel="noopener noreferrer" target="_blank">лицензия</a>` : '';
    if (license || link) terms = `<figcaption>${license}${link}</figcaption>`;
  }
  return `<figure class="pc-photo" data-admin-person-portrait="present"><img src="${adminEscape(url)}" alt="Портрет: ${adminEscape(name)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" width="120" height="180">${terms}</figure>`;
}
// The TMDB page of the Person: only a key this Person effectively holds (never one that another or several People carry).
function adminPersonTmdbLink(externalIds) {
  const key = (externalIds || []).find(item => item && item.scheme === 'tmdb_person' && /^[1-9]\d*$/.test(String(item.value)) && item.holder !== 'other' && item.holder !== 'ambiguous');
  return key ? `<a href="https://www.themoviedb.org/person/${adminEscape(key.value)}" target="_blank" rel="noopener noreferrer">TMDB ↗</a>` : '';
}
// The original name is shown in Latin letters. Some records keep a Russian spelling as the original: then a Latin name of the Person is taken instead, and with none there is no original to show.
const adminPersonCyrillic = value => /\p{Script=Cyrillic}/u.test(String(value || ''));
function adminPersonLatinName(original, aliases) {
  if (original && !adminPersonCyrillic(original)) return original;
  const latin = (aliases || []).filter(item => item && (item.kind || 'name') === 'name' && typeof item.value === 'string' && /\p{Script=Latin}/u.test(item.value) && !adminPersonCyrillic(item.value));
  const found = latin.find(item => item.type !== 'aka') || latin[0];
  return found ? found.value : null;
}

// One compact film row of the back-filmography: title, year, role; a link to the canonical Film.
function adminPersonFilmRow(film, state) {
  if (!film.readable) return `<li><div class="pc-film" data-admin-person-film="unreadable"><span class="pc-film-title">Фильм сейчас не открывается</span><span class="pc-film-year"></span><span class="pc-film-role">${adminPersonRoles(film.roles)}</span></div></li>`;
  const title = film.title || film.titleFallback || (film.titleState === 'title_conflict' && film.titleConflict && film.titleConflict[0] ? film.titleConflict[0].value : film.originalTitle) || 'без названия';
  return `<li><a class="pc-film" href="${adminEscape(adminUrl({...state, kind: 'film', id: film.filmId}))}" data-admin-kind="film" data-admin-id="${adminEscape(film.filmId)}"><span class="pc-film-title">${adminEscape(title)}</span><span class="pc-film-year">${adminEscape(film.year || '')}</span><span class="pc-film-role">${adminPersonRoles(film.roles)}</span></a></li>`;
}
// A filmography answer that is a typed stop (first page or a later one): the reason, the retired Film when there is one, and a restart.
function adminPersonFilmsStop(films) {
  const reason = films.state === 'error' ? films.code : films.reason;
  const stale = reason === 'person_cursor_stale';
  return `<div class="admin-state ${stale ? 'admin-state-stale' : 'admin-state-error'} admin-person-state" role="alert" data-admin-person-films-stop="${adminEscape(reason || films.verdict || '')}"><span>${adminEscape(adminPersonReason(reason))}</span><button type="button" class="pc-link" data-admin-person-films-restart>Начать список заново</button></div>`;
}
function adminPersonFilmography(model, state) {
  const films = model.films;
  const head = '<h3 id="admin-person-films-title">Фильмы</h3>';
  if (!films) return '';
  if (films.state === 'typed' || films.state === 'error') {
    const reason = films.state === 'error' ? films.code : films.reason;
    return `<section class="admin-person-films" data-admin-person-films="typed" data-admin-person-films-reason="${adminEscape(reason || films.verdict || '')}" aria-labelledby="admin-person-films-title">${head}${adminPersonFilmsStop(films)}</section>`;
  }
  const shown = model.shown || [];
  const stopped = model.stopped ? adminPersonFilmsStop(model.stopped) : '';
  const more = model.next && !model.stopped ? '<button type="button" class="pc-link pl-more" data-admin-person-films-more>Показать ещё фильмы</button>' : '';
  const status = model.stopped ? 'Показана часть фильмографии: продолжение остановлено.' : model.next ? 'Показана часть фильмографии.' : (shown.length ? 'Показана вся фильмография.' : 'Фильмов у этого человека нет.');
  return `<section class="admin-person-films" data-admin-person-films="ready" aria-labelledby="admin-person-films-title">${head}<ul class="pc-films" data-admin-person-film-items>${shown.map(film => adminPersonFilmRow(film, state)).join('')}</ul><p class="${shown.length ? 'sr-only' : 'pl-note'}" role="status" aria-live="polite" data-admin-person-films-status>${adminEscape(status)}</p>${stopped}${more}</section>`;
}

// The typed states of the card that carry no Person.
function adminPersonDetailTyped(detail) {
  const text = {
    absent: ['Такого человека нет', 'В каталоге нет такой записи.'],
    ambiguous: ['Подходит несколько людей', 'Ничего не выбрано.'],
    invalid: ['Запрос не распознан', 'Найдите человека по имени.'],
    unavailable: ['Чтение недоступно', 'Карточка не показана и ничем не заменена.'],
  }[detail.verdict] || ['Чтение недоступно', 'Карточка не показана.'];
  const reason = detail.reason ? `<p class="pl-note">${adminEscape(adminPersonReason(detail.reason))}</p>` : '';
  return `<section class="admin-person-card pc" data-admin-person-detail="${adminEscape(detail.verdict)}"><h2 id="admin-detail-title" tabindex="-1">${adminEscape(text[0])}</h2><p class="pl-note">${adminEscape(text[1])}</p>${reason}</section>`;
}
// Roles and the two counts. A count that could not be read has no row.
function adminPersonFacts(person) {
  const counters = person.counters || {};
  const rows = [['Роли', adminPersonRoles(person.roles, person.gender)], ['Фильмы', counters.films], ['Ты видел', counters.watched]]
    .filter(([, value]) => value !== '' && value !== null && value !== undefined).map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join('');
  return rows ? `<dl class="pc-credits">${rows}</dl>` : '';
}
function adminPersonDetailPanel(model, state) {
  const detail = model.detail;
  if (!detail || !detail.person) return adminPersonDetailTyped(detail || {verdict: 'unavailable', reason: 'person_read_unavailable'});
  const person = detail.person;
  // The name editor and the merge are offered only on the canonical, non-redirected card: a redirected id is a former Person, and a legacy catalogue has no canonical Person to decide on.
  const editable = detail.authority && detail.authority.mode === 'canonical' && (detail.verdict === 'found' || detail.verdict === 'conflict') && Number.isSafeInteger(person.revision);
  const latin = adminPersonLatinName(person.originalName, person.aliases);
  const title = adminPersonHeading(person);
  const original = `<p class="pc-original" data-person-original${latin && latin !== title ? '' : ' hidden'}>${adminEscape(latin || '')}</p>`;
  const meta = adminPersonTmdbLink(person.externalIds);
  const redirected = detail.verdict === 'redirected' && detail.redirectedFrom
    ? '<p class="pc-warn" data-admin-person-redirect>Открыт человек, с которым объединили запрошенного.</p>' : '';
  const nameConflict = detail.conflicts && detail.conflicts.name
    ? `<p class="pc-warn" data-admin-person-name-conflict>Есть другой вариант имени: ${detail.conflicts.name.candidates.map(item => adminEscape(item.value)).join(' · ')}</p>` : '';
  const names = editable ? adminPersonOwnerEditor(person, {phase: 'idle'})
    : `<div class="fc-main">${adminPersonMainMark(Boolean(person.name && person.name.value))}<h2 id="admin-detail-title" tabindex="-1">${adminEscape(title)}</h2></div><p class="pl-note">Здесь ничего изменить нельзя.</p>`;
  const head = `<header class="pc-head fc-head">${adminPersonPortrait(detail.portrait, title)}<div class="fc-title">${names}</div><div class="fc-meta">${original}<p class="pc-meta">${meta}</p>${redirected}${nameConflict}</div><div class="fc-cred">${adminPersonFacts(person)}</div></header>`;
  return `<section class="admin-person-card pc" data-admin-person-detail="${adminEscape(detail.verdict)}">${head}${adminPersonFilmography(model, state)}${editable ? adminPersonMergeEditor(person) : ''}</section>`;
}
