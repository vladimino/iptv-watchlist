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
const ADMIN_PERSON_TIER_TEXT = {owner: 'имя подтверждено тобой', external: 'имя не проверено', ai: 'имя не проверено'};
const ADMIN_PERSON_MATCH_TEXT = {preferred: 'имя', name_fact: 'имя', original: 'оригинальное имя', alias: 'другое имя'};
// Image bytes only: commons.wikimedia.org serves file pages, not images, so it stays a text reference.
const ADMIN_PERSON_PORTRAIT_HOSTS = ['image.tmdb.org', 'upload.wikimedia.org'];

function adminPersonReason(reason) {
  return ADMIN_PERSON_REASON_TEXT[reason] || (reason ? 'Не получилось прочитать. Повторите позже.' : '');
}
function adminPersonRoles(roles) {
  return (roles || []).map(role => `<span class="admin-status admin-status-plain">${adminEscape(ADMIN_PERSON_ROLE_TEXT[role] || 'участник')}</span>`).join('');
}
// The one display name of a Person card or row: the canonical name; the original-alphabet name only as a labelled fallback when none exists; a conflict or a missing name shows its state, never a lower tier.
function adminPersonTitle(card) {
  if (card.name) return {text: card.name, note: ''};
  if (card.nameState === 'name_missing' && card.nameFallback) return {text: card.nameFallback, note: 'Имени по-русски нет: показано оригинальное.'};
  return {text: ADMIN_PERSON_NAME_STATE_TEXT[card.nameState] || 'без имени', note: ''};
}
function adminPersonNameBadges(card) {
  const badges = [];
  if (card.nameState && ADMIN_PERSON_NAME_STATE_TEXT[card.nameState]) badges.push(`<span class="admin-status admin-status-conflict">${adminEscape(ADMIN_PERSON_NAME_STATE_TEXT[card.nameState])}${card.nameState === 'name_missing' && card.nameFallback ? ' · показано имя в оригинале' : ''}</span>`);
  if (card.nameConflict && card.nameConflict.length) badges.push(`<span class="admin-status admin-status-conflict">варианты: ${card.nameConflict.map(item => adminEscape(item.value)).join(' · ')}</span>`);
  return badges;
}

// A row of the canonical Person search. Every row is one canonical person.id; a typed verdict without a Person is a row with no link and no competing id.
function adminPersonHit(row, state) {
  const verdictText = ADMIN_PERSON_VERDICT_TEXT[row.verdict] || ADMIN_PERSON_VERDICT_TEXT.unavailable;
  const verdict = row.verdict && row.verdict !== 'found' && row.verdict !== 'resolved' ? `<span class="admin-status admin-status-${row.verdict === 'redirected' ? 'plain' : 'conflict'}">${adminEscape(verdictText)}</span>` : '';
  if (!row.id) {
    const reason = row.reason ? ' · ' + adminPersonReason(row.reason) : '';
    return `<div class="admin-hit admin-hit-typed" data-admin-person-verdict="${adminEscape(row.verdict)}"><span class="admin-hit-title">${adminEscape(row.requested || 'Запрос')}</span><span class="admin-hit-meta">${adminEscape(verdictText)}${adminEscape(reason)}</span></div>`;
  }
  const title = adminPersonTitle(row);
  const badges = [verdict, ...adminPersonNameBadges(row), adminPersonRoles(row.roles)];
  if (row.matched) {
    const kind = ADMIN_PERSON_MATCH_TEXT[row.matched.kind] || 'имя';
    badges.push(row.matchedStale
      ? `<span class="admin-status admin-status-conflict">совпало с прежним именем «${adminEscape(row.matched.term || '')}» (сейчас человека зовут иначе)</span>`
      : `<span class="admin-status admin-status-plain">совпало: ${adminEscape(kind)}</span>`);
  }
  const meta = row.originalName && row.originalName !== title.text && !adminPersonCyrillic(row.originalName) ? 'оригинал: ' + row.originalName : '';
  const current = state.kind === 'person' && state.id === row.id ? ' aria-current="true"' : '';
  const next = adminUrl({...state, kind: 'person', id: row.id});
  return adminPersonHitLink(row, next, current, title, badges, meta) + adminMergePickButton(row, typeof adminMergePick === 'object' ? adminMergePick : null);
}
function adminPersonHitLink(row, next, current, title, badges, meta) {
  return `<a class="admin-hit" href="${adminEscape(next)}" data-admin-kind="person" data-admin-id="${adminEscape(row.id)}"${current}><span class="admin-hit-title">${adminEscape(title.text)}</span><span class="admin-hit-meta">${adminEscape(meta)}</span><span class="admin-badges">${badges.join('')}</span></a>`;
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
  if (!group || group.state === 'unavailable') return `<section class="admin-group" data-admin-group="person"><h3>Люди</h3>${adminPersonUnavailable(group || {})}</section>`;
  if (group.state === 'error' || group.state === 'stale_cursor') return `<section class="admin-group" data-admin-group="person"><h3>Люди</h3>${adminPersonNotice(group.state === 'stale_cursor' ? 'stale_cursor' : (group.reason || group.code || 'person_search_unavailable'))}</section>`;
  const more = next ? '<button type="button" class="admin-more" data-admin-more="person">Показать ещё</button>' : '';
  const pending = !rows.length
    ? (next ? '<p class="muted admin-continues" role="status">На этой странице совпадений нет, поиск продолжается: нажмите «Показать ещё».</p>' : '<p class="muted admin-continues" role="status" data-admin-exhausted="true">Людей по этому запросу нет: обход завершён.</p>')
    : '';
  const lag = group.indexLag || group.indexDropped ? `<p class="muted admin-person-lag" data-admin-person-lag="${adminEscape(group.indexLag)}">Часть имён ещё обновляется: не все результаты могут быть показаны.</p>` : '';
  return `<section class="admin-group" data-admin-group="person"><h3>Люди <small>${rows.length}${next ? '+' : ''}</small></h3><div data-admin-person-notice>${adminPersonNotice(group.notice)}</div>${lag}${pending}<div class="admin-group-items">${rows.map(row => adminPersonHit(row, state)).join('')}</div>${more}</section>`;
}

// ---- the Person card ---------------------------------------------------------------------------------------------------------------------------------
function adminPersonPortraitUrl(reference) {
  if (typeof reference !== 'string' || /[\s"'<>\\]/.test(reference) || !/^https:\/\//.test(reference)) return null;
  let url;
  try { url = new URL(reference); } catch (error) { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname === '/' || !ADMIN_PERSON_PORTRAIT_HOSTS.includes(url.hostname)) return null;
  return reference;
}
// Only a portrait that can be shown is on the card; its licence and attribution stay: they are the terms under which the image is shown.
function adminPersonPortrait(portrait, name) {
  if (!portrait) return `<section class="admin-person-portrait" data-admin-person-portrait="unknown"><h3>Портрет</h3><p class="muted">Портрет не прочитан.</p></section>`;
  const license = [portrait.license, portrait.attribution].filter(Boolean).map(adminEscape).join(' · ');
  const licenseLink = portrait.licenseUrl && /^https:\/\//.test(portrait.licenseUrl) ? ` · <a href="${adminEscape(portrait.licenseUrl)}" rel="noopener noreferrer" target="_blank">лицензия</a>` : '';
  const terms = license || licenseLink ? `<p class="admin-provenance">${license}${licenseLink}</p>` : '';
  if (portrait.status === 'present') {
    const url = adminPersonPortraitUrl(portrait.reference);
    const image = url
      ? `<img src="${adminEscape(url)}" alt="Портрет: ${adminEscape(name)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" width="160" height="240">`
      : '<p class="muted">Портрет есть, но показать его нельзя.</p>';
    return `<section class="admin-person-portrait" data-admin-person-portrait="present"><h3>Портрет</h3><figure>${image}</figure>${terms}</section>`;
  }
  const text = portrait.status === 'unusable' ? 'Портрет не используется: лицензия не позволяет показ.' : 'Портрета нет.';
  return `<section class="admin-person-portrait" data-admin-person-portrait="${adminEscape(portrait.status)}"><h3>Портрет</h3><p class="muted">${text}</p>${terms}</section>`;
}
// The original name is shown in Latin letters. Some records keep a Russian spelling as the original: then a Latin name of the Person is taken instead, and with none there is no original to show.
const adminPersonCyrillic = value => /\p{Script=Cyrillic}/u.test(String(value || ''));
function adminPersonLatinName(original, aliases) {
  if (original && !adminPersonCyrillic(original)) return original;
  const latin = (aliases || []).filter(item => item && (item.kind || 'name') === 'name' && typeof item.value === 'string' && /\p{Script=Latin}/u.test(item.value) && !adminPersonCyrillic(item.value));
  const found = latin.find(item => item.type !== 'aka') || latin[0];
  return found ? found.value : null;
}

// One film row of the back-filmography: a link to the canonical Film (the Film card of the same page), its roles, and the typed title state.
function adminPersonFilmRow(film, state) {
  if (!film.readable) return `<li><div class="admin-hit admin-hit-typed" data-admin-person-film="unreadable"><span class="admin-hit-title">Фильм сейчас не открывается</span><span class="admin-badges">${adminPersonRoles(film.roles)}</span></div></li>`;
  const missing = film.titleState === 'title_missing';
  const conflict = film.titleState === 'title_conflict';
  const title = film.title || (missing && film.titleFallback ? film.titleFallback : (conflict ? 'спорное название' : (film.originalTitle || 'без названия')));
  const badges = [adminPersonRoles(film.roles)];
  if (conflict) badges.push(`<span class="admin-status admin-status-conflict">спорное название${film.titleConflict ? ': ' + film.titleConflict.map(item => adminEscape(item.value)).join(' · ') : ''}</span>`);
  if (missing) badges.push(`<span class="admin-status admin-status-conflict">нет названия по-русски${film.titleFallback ? ' · показано оригинальное' : ''}</span>`);
  if (film.inWatchlist) badges.push('<span class="admin-status admin-status-plain">в списке</span>');
  const meta = [film.year ? String(film.year) : null, film.originalTitle && film.originalTitle !== title ? 'оригинал: ' + film.originalTitle : null].filter(Boolean).join(' · ');
  return `<li><a class="admin-hit admin-person-film" href="${adminEscape(adminUrl({...state, kind: 'film', id: film.filmId}))}" data-admin-kind="film" data-admin-id="${adminEscape(film.filmId)}"><span class="admin-hit-title">${adminEscape(title)}</span><span class="admin-hit-meta">${adminEscape(meta)}</span><span class="admin-badges">${badges.join('')}</span></a></li>`;
}
// A filmography answer that is a typed stop (first page or a later one): the reason, the retired Film when there is one, and a restart.
function adminPersonFilmsStop(films) {
  const reason = films.state === 'error' ? films.code : films.reason;
  const stale = reason === 'person_cursor_stale';
  return `<div class="admin-state ${stale ? 'admin-state-stale' : 'admin-state-error'} admin-person-state" role="alert" data-admin-person-films-stop="${adminEscape(reason || films.verdict || '')}"><span>${adminEscape(adminPersonReason(reason))}</span><button type="button" class="admin-refresh" data-admin-person-films-restart>Начать список заново</button></div>`;
}
function adminPersonFilmography(model, state) {
  const films = model.films;
  const head = '<h3 id="admin-person-films-title">Фильмография';
  if (!films) return '';
  if (films.state === 'typed' || films.state === 'error') {
    const reason = films.state === 'error' ? films.code : films.reason;
    return `<section class="admin-person-films" data-admin-person-films="typed" data-admin-person-films-reason="${adminEscape(reason || films.verdict || '')}" aria-labelledby="admin-person-films-title">${head}</h3>${adminPersonFilmsStop(films)}</section>`;
  }
  const shown = model.shown || [];
  const stopped = model.stopped ? adminPersonFilmsStop(model.stopped) : '';
  const more = model.next && !model.stopped ? '<button type="button" class="admin-more" data-admin-person-films-more>Показать ещё фильмы</button>' : '';
  const status = model.stopped ? 'Показана часть фильмографии: продолжение остановлено.' : model.next ? 'Показана часть фильмографии.' : (shown.length ? 'Показана вся фильмография.' : 'Фильмов у этого человека нет.');
  return `<section class="admin-person-films" data-admin-person-films="ready" aria-labelledby="admin-person-films-title">${head} <small>${shown.length}${model.next ? '+' : ''}</small></h3><p class="muted">Все фильмы человека, в том числе вне текущей программы.</p><ul class="admin-film-list" data-admin-person-film-items>${shown.map(film => adminPersonFilmRow(film, state)).join('')}</ul><p class="muted" role="status" aria-live="polite" data-admin-person-films-status>${adminEscape(status)}</p>${stopped}${more}</section>`;
}

// The typed states of the card that carry no Person.
function adminPersonDetailTyped(detail) {
  const text = {
    absent: ['Такого человека нет', 'В каталоге нет такой записи.'],
    ambiguous: ['Подходит несколько людей', 'Ничего не выбрано.'],
    invalid: ['Запрос не распознан', 'Найдите человека по имени.'],
    unavailable: ['Чтение недоступно', 'Карточка не показана и ничем не заменена.'],
  }[detail.verdict] || ['Чтение недоступно', 'Карточка не показана.'];
  const reason = detail.reason ? `<p class="muted">${adminEscape(adminPersonReason(detail.reason))}</p>` : '';
  return `<section class="admin-canonical admin-person-card" data-admin-person-detail="${adminEscape(detail.verdict)}"><p class="eyebrow">ЧЕЛОВЕК</p><h2 id="admin-detail-title" tabindex="-1">${adminEscape(text[0])}</h2><p class="muted">${adminEscape(text[1])}</p>${reason}</section>`;
}
function adminPersonDetailPanel(model, state) {
  const detail = model.detail;
  if (!detail || !detail.person) return adminPersonDetailTyped(detail || {verdict: 'unavailable', reason: 'person_read_unavailable'});
  const person = detail.person;
  // The name editor and the merge are offered only on the canonical, non-redirected card: a redirected id is a former Person, and a legacy catalogue has no canonical Person to decide on.
  const editable = detail.authority && detail.authority.mode === 'canonical' && (detail.verdict === 'found' || detail.verdict === 'conflict') && Number.isSafeInteger(person.revision);
  const latin = adminPersonLatinName(person.originalName, person.aliases);
  const title = adminPersonTitle({name: person.name && person.name.value, nameState: person.nameState, nameFallback: latin || (person.nameFallback && person.nameFallback.value), id: person.personId});
  const tier = person.name && ADMIN_PERSON_TIER_TEXT[person.name.tier] ? `<span class="admin-status admin-status-plain">${adminEscape(ADMIN_PERSON_TIER_TEXT[person.name.tier])}</span>` : '';
  const verdictBadge = detail.verdict === 'redirected' ? `<span class="admin-status admin-status-plain">${adminEscape(ADMIN_PERSON_VERDICT_TEXT.redirected)}</span>` : '';
  const badges = [verdictBadge, tier, ...adminPersonNameBadges({nameState: person.nameState, nameFallback: person.nameFallback && person.nameFallback.value, nameConflict: detail.conflicts && detail.conflicts.name ? detail.conflicts.name.candidates : null}), adminPersonRoles(person.roles)].join('');
  const redirected = detail.verdict === 'redirected' && detail.redirectedFrom
    ? '<p class="admin-provenance" data-admin-person-redirect>Открыт человек, с которым объединили запрошенного.</p>' : '';
  const nameConflict = detail.conflicts && detail.conflicts.name
    ? `<p class="admin-provenance" data-admin-person-name-conflict>Есть несколько вариантов имени: ${detail.conflicts.name.candidates.map(item => adminEscape(item.value)).join(' · ')}. Основное не выбрано.</p>` : '';
  const original = latin && latin !== title.text ? `<p class="admin-original">Оригинал: ${adminEscape(latin)}</p>` : '';
  const head = `<p class="eyebrow">ЧЕЛОВЕК</p><h2 id="admin-detail-title" tabindex="-1">${adminEscape(title.text)}</h2>${title.note ? `<p class="admin-provenance">${adminEscape(title.note)}</p>` : ''}${original}<div class="admin-badges">${badges}</div>`;
  const portrait = detail.portrait && detail.portrait.status === 'present' ? adminPersonPortrait(detail.portrait, title.text) : '';
  return `<section class="admin-canonical admin-person-card" data-admin-person-detail="${adminEscape(detail.verdict)}">${head}${redirected}${nameConflict}${editable ? adminPersonOwnerEditor(person, {phase: 'idle'}) : '<p class="muted admin-outside-note">Здесь ничего изменить нельзя.</p>'}${portrait}`
    + `${adminPersonFilmography(model, state)}${editable ? adminPersonMergeEditor(person, undefined, {pick: typeof adminMergePick === 'object' ? adminMergePick : null}) : ''}</section>`;
}
