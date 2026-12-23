// AIR-982 S5 (ADR 0270 decision 5): the pure markup of the canonical Person group and Person card of Admin. Strings in, strings out: no DOM, no fetch, no state of its own. It renders ONLY the read side: there is no
// form, no submit and no write control here (the owner editor is the separate S6a module src/admin/person-owner-view.js, mounted into the card). Every typed state of the client view model is a distinct visible state with a text and a `data-` marker; none is shown as an empty list.
// `adminEscape` and `adminUrl` come from the page script (public/admin.js) that is bundled after this file.
const ADMIN_PERSON_REASON_TEXT = {
  person_search_index_unbuilt: 'Поиск людей по имени ещё не построен: индекс не открыт. Поиск по id и ключу, карточка и фильмография работают.',
  person_authority_legacy: 'Каталог людей ещё не переведён в канонический режим. Поиск и карточка не подменяются списком людей программы.',
  person_search_hydration_budget: 'Страница слишком велика для одного чтения: имена не показаны, чтобы не обрезать выдачу. Уточните запрос.',
  person_generation_moved: 'Каталог людей обновился во время запроса. Повторите поиск.',
  person_search_unavailable: 'Канонический поиск людей сейчас недоступен. Результаты не загружены.',
  person_read_unavailable: 'Чтение каталога людей сейчас недоступно. Ничего не подменено и не исправлено.',
  film_person_held: 'Каталог людей временно удержан. Повторите позже: пустой список вместо этого не показывается.',
  film_person_unavailable: 'Каталог людей сейчас не отвечает. Повторите позже.',
  canonical_person_schema: 'Схема канонических людей не готова. Чтение остановлено.',
  person_redirect_unresolvable: 'Перенаправление id не удалось довести до человека (цикл или слишком длинная цепочка).',
  person_not_readable: 'Человек найден, но его карточка сейчас не читается.',
  person_cursor_stale: 'Состав записей человека изменился между страницами (слияние или разделение). Список не продолжается: начните его заново.',
  person_cursor_invalid: 'Продолжение списка не распознано. Начните список заново.',
  person_filmography_noncanonical: 'В кредитах есть фильм, снятый с использования. Страница не показана и ничем не исправлена на чтении.',
  film_display_unavailable: 'Названия фильмов сейчас не читаются. Страница не показана.',
  invalid_person_segment: 'Этот id не похож на id человека, ключ (tmdb_person:…, letterboxd_person:…, wikidata:Q…) или roleId.',
  person_read_invalid: 'Карточка человека записана в неожиданном виде и не показана.',
  person_has_no_record: 'У этого id нет ни одной записи человека.',
  no_person_for_input: 'Ни одна запись не несёт этот id или ключ.',
  identity_unavailable: 'Id или ключ сейчас не удалось сопоставить.',
  bad_envelope: 'Сервер ответил в неожиданном виде. Результаты не показаны.',
  invalid_limit: 'Некорректный размер страницы.',
  invalid_role: 'Неизвестная роль.',
  invalid_cursor: 'Продолжение списка не распознано. Откройте запрос заново.',
  authority_moved: 'Каталог обновился. Откройте запрос заново.',
};
const ADMIN_PERSON_VERDICT_TEXT = {
  found: 'найден', redirected: 'перенаправлен на текущего человека', conflict: 'конфликт: ничего не выбрано', absent: 'такого человека нет',
  ambiguous: 'ключ неоднозначен', invalid: 'неверный формат id', unknown: 'такого человека нет', unavailable: 'чтение недоступно', resolved: 'найден',
};
const ADMIN_PERSON_ROLE_TEXT = {director: 'режиссёр', actor: 'актёр'};
const ADMIN_PERSON_NAME_STATE_TEXT = {name_missing: 'нет имени', name_conflict: 'конфликт имени', owner_name_conflict: 'конфликт имени владельца'};
const ADMIN_PERSON_TIER_TEXT = {owner: 'решение владельца', external: 'внешний источник', ai: 'черновое имя (ИИ)', historical_bridge: 'историческое имя'};
const ADMIN_PERSON_MATCH_TEXT = {preferred: 'имя', name_fact: 'имя', original: 'оригинальное имя', alias: 'альтернативное имя'};
const ADMIN_PERSON_UNAFFECTED_TEXT = {id: 'id человека', key: 'внешний ключ', roleId: 'roleId', detail: 'карточка', filmography: 'фильмография'};
// Image bytes only: commons.wikimedia.org serves file pages, not images, so it stays a text reference.
const ADMIN_PERSON_PORTRAIT_HOSTS = ['image.tmdb.org', 'upload.wikimedia.org'];
const ADMIN_PERSON_SCHEME_TEXT = {tmdb_person: 'TMDB', letterboxd_person: 'Letterboxd', wikidata: 'Wikidata'};

function adminPersonReason(reason) {
  return ADMIN_PERSON_REASON_TEXT[reason] || (reason ? 'Причина: ' + reason + '.' : 'Причина не указана.');
}
function adminPersonRoles(roles) {
  return (roles || []).map(role => `<span class="admin-status admin-status-plain">${adminEscape(ADMIN_PERSON_ROLE_TEXT[role] || role)}</span>`).join('');
}
// The one display name of a Person card or row: the canonical name; the original-alphabet name only as a labelled fallback when none exists; a conflict or a missing name shows its state, never a lower tier.
function adminPersonTitle(card) {
  if (card.name) return {text: card.name, note: ''};
  if (card.nameState === 'name_missing' && card.nameFallback) return {text: card.nameFallback, note: 'Канонического имени нет: показано имя в оригинале.'};
  return {text: ADMIN_PERSON_NAME_STATE_TEXT[card.nameState] || card.id || 'нет имени', note: ''};
}
function adminPersonNameBadges(card) {
  const badges = [];
  if (card.nameState && ADMIN_PERSON_NAME_STATE_TEXT[card.nameState]) badges.push(`<span class="admin-status admin-status-conflict">${adminEscape(ADMIN_PERSON_NAME_STATE_TEXT[card.nameState])}${card.nameState === 'name_missing' && card.nameFallback ? ' · показано имя в оригинале' : ''}</span>`);
  if (card.nameConflict && card.nameConflict.length) badges.push(`<span class="admin-status admin-status-conflict">кандидаты: ${card.nameConflict.map(item => adminEscape(item.value)).join(' · ')}</span>`);
  return badges;
}

// A row of the canonical Person search. Every row is one canonical person.id; a typed verdict without a Person is a row with no link and no competing id.
function adminPersonHit(row, state) {
  const verdictText = ADMIN_PERSON_VERDICT_TEXT[row.verdict] || row.verdict;
  const verdict = row.verdict && row.verdict !== 'found' && row.verdict !== 'resolved' ? `<span class="admin-status admin-status-${row.verdict === 'redirected' ? 'plain' : 'conflict'}">${adminEscape(verdictText)}</span>` : '';
  if (!row.id) {
    const reason = row.reason ? ' · ' + adminPersonReason(row.reason) : '';
    return `<div class="admin-hit admin-hit-typed" data-admin-person-verdict="${adminEscape(row.verdict)}"><span class="admin-hit-title">${adminEscape(row.requested || 'id')}</span><span class="admin-hit-meta">${adminEscape(verdictText)}${adminEscape(reason)}</span></div>`;
  }
  const title = adminPersonTitle(row);
  const badges = [verdict, ...adminPersonNameBadges(row), adminPersonRoles(row.roles)];
  if (row.verdict === 'redirected' && row.redirectedFrom) badges.push(`<span class="admin-status admin-status-plain">перенаправлен с ${adminEscape(row.redirectedFrom)}</span>`);
  if (row.matched) {
    const kind = ADMIN_PERSON_MATCH_TEXT[row.matched.kind] || row.matched.kind || '';
    badges.push(row.matchedStale
      ? `<span class="admin-status admin-status-conflict">совпало с прежним именем «${adminEscape(row.matched.term || '')}» (сейчас человека зовут иначе)</span>`
      : `<span class="admin-status admin-status-plain">совпало: ${adminEscape(kind)}</span>`);
  }
  if (row.indexed === 'partial') badges.push('<span class="admin-status admin-status-outside">индекс имён неполный</span>');
  const meta = [row.originalName && row.originalName !== title.text ? 'оригинал: ' + row.originalName : null, row.id].filter(Boolean).join(' · ');
  const current = state.kind === 'person' && state.id === row.id ? ' aria-current="true"' : '';
  const next = adminUrl({...state, kind: 'person', id: row.id});
  return adminPersonHitLink(row, next, current, title, badges, meta) + adminMergePickButton(row, typeof adminMergePick === 'object' ? adminMergePick : null);
}
function adminPersonHitLink(row, next, current, title, badges, meta) {
  return `<a class="admin-hit" href="${adminEscape(next)}" data-admin-kind="person" data-admin-id="${adminEscape(row.id)}"${current}><span class="admin-hit-title">${adminEscape(title.text)}</span><span class="admin-hit-meta">${adminEscape(meta)}</span><span class="admin-badges">${badges.join('')}</span></a>`;
}

function adminPersonUnavailable(group) {
  if (group.reason === 'person_search_index_unbuilt') {
    const works = (group.unaffected || []).map(item => ADMIN_PERSON_UNAFFECTED_TEXT[item] || item);
    return `<div class="admin-state admin-state-error admin-person-state" role="alert" data-admin-person-unavailable="person_search_index_unbuilt"><b>Поиск людей по имени ещё не построен.</b><span>${adminEscape(adminPersonReason(group.reason))}</span>${works.length ? `<span>Работает без индекса: ${works.map(adminEscape).join(', ')}. Введите, например, <code>person:…</code>, <code>tmdb_person:123</code>, <code>letterboxd_person:…</code> или <code>wikidata:Q…</code>.</span>` : ''}<span>Список людей программы взамен не показывается.</span></div>`;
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
  // `indexLag` counts both kinds of lag; `indexDropped` is the part that is not on the page.
  const dropped = group.indexDropped || 0, former = (group.indexLag || 0) - dropped;
  const lagText = [former > 0 ? `${former} запис. показано по прежнему имени` : '', dropped > 0 ? `${dropped} запис. не показано` : ''].filter(Boolean).join(', ');
  const lag = lagText ? `<p class="muted admin-person-lag" data-admin-person-lag="${adminEscape(group.indexLag)}">Индекс отстаёт от каталога до пересборки: ${adminEscape(lagText)}.</p>` : '';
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
function adminPersonPortrait(portrait, name, enrichment) {
  const rows = enrichment && Array.isArray(enrichment.portrait) ? enrichment.portrait : [];
  const state = rows.length ? '<ul class="admin-person-enrichment">' + rows.map(row => `<li>портрет · ${adminEscape(row.source)} · ${adminEscape(row.status)}${row.reason ? ' · ' + adminEscape(row.reason) : ''}</li>`).join('') + '</ul>' : '';
  if (!portrait) return `<section class="admin-person-portrait" data-admin-person-portrait="unknown"><h3>Портрет</h3><p class="muted">Портрет не прочитан.</p>${state}</section>`;
  const license = [portrait.license, portrait.attribution].filter(Boolean).map(adminEscape).join(' · ');
  const licenseLink = portrait.licenseUrl && /^https:\/\//.test(portrait.licenseUrl) ? ` · <a href="${adminEscape(portrait.licenseUrl)}" rel="noopener noreferrer" target="_blank">лицензия</a>` : '';
  const provenance = `<p class="admin-provenance">Источник: ${adminEscape(portrait.source || 'нет')}${portrait.recordId ? ' · запись ' + adminEscape(portrait.recordId) : ''}${license ? ' · ' + license : ''}${licenseLink}</p>`;
  if (portrait.status === 'present') {
    const url = adminPersonPortraitUrl(portrait.reference);
    const image = url
      ? `<img src="${adminEscape(url)}" alt="Портрет: ${adminEscape(name)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" width="160" height="240">`
      : `<p class="muted">Портрет записан, но адрес не показан: ${adminEscape(portrait.reference || 'нет адреса')}.</p>`;
    return `<section class="admin-person-portrait" data-admin-person-portrait="present"><h3>Портрет</h3><figure>${image}</figure>${provenance}${state}</section>`;
  }
  const text = portrait.status === 'unusable' ? 'Портрет не используется: лицензия не позволяет показ.' : 'Портрета нет.';
  return `<section class="admin-person-portrait" data-admin-person-portrait="${adminEscape(portrait.status)}"><h3>Портрет</h3><p class="muted">${text}</p>${provenance}${state}</section>`;
}
function adminPersonKeys(person, state) {
  const items = person.externalIds || [];
  if (!items.length) return '<p class="muted">Внешних ключей нет.</p>';
  const rows = items.map(item => {
    const states = [];
    if (item.native) states.push('родной');
    states.push(item.effective ? 'держит этот человек' : item.holder === 'other' ? 'держит другой человек' : item.holder === 'ambiguous' ? 'неоднозначно' : 'без держателя');
    if ((item.assertions || []).some(entry => entry.conflicting)) states.push('конфликт');
    else if ((item.assertions || []).some(entry => entry.trusted)) states.push('подтверждён');
    const other = item.holder === 'other' && item.holderPersonId ? ` · <a href="${adminEscape(adminUrl({...state, kind: 'person', id: item.holderPersonId}))}" data-admin-kind="person" data-admin-id="${adminEscape(item.holderPersonId)}">${adminEscape(item.holderPersonId)}</a>` : '';
    const bad = item.holder === 'ambiguous' || item.holder === 'other' || (item.assertions || []).some(entry => entry.conflicting);
    return `<li${bad ? ' class="admin-person-conflict"' : ''}><b>${adminEscape(ADMIN_PERSON_SCHEME_TEXT[item.scheme] || item.scheme)}</b> ${adminEscape(item.value)} · ${states.map(adminEscape).join(' · ')}${other}</li>`;
  }).join('');
  const more = person.partial && person.partial.externalIds ? '<p class="muted">Показаны не все ключи.</p>' : '';
  return `<ul class="admin-person-list">${rows}</ul>${more}`;
}
function adminPersonAliases(person) {
  const list = person.aliases || [];
  if (!list.length) return '<p class="muted">Альтернативных имён нет.</p>';
  const rows = list.map(item => `<li>${adminEscape(item.value)}${item.preferred ? ' · основное' : ''}${item.type ? ' · ' + adminEscape(item.type) : ''}${item.source ? ' · ' + adminEscape(item.source) : ''}${item.accepted === false ? ' · не принято как имя' : ''}</li>`).join('');
  return `<ul class="admin-person-list">${rows}</ul>${person.partial && person.partial.aliases ? '<p class="muted" data-admin-person-partial="aliases">Показаны не все алиасы.</p>' : ''}`;
}
function adminPersonRecords(person) {
  const list = person.records || [];
  const rows = list.map(item => `<li>${adminEscape(item.recordId)}${item.native ? ' · родной ключ ' + adminEscape((ADMIN_PERSON_SCHEME_TEXT[item.native.scheme] || item.native.scheme) + ' ' + item.native.value) : ''}</li>`).join('');
  const former = (person.formerIds || []).map(id => `<li>${adminEscape(id)}</li>`).join('');
  return `<h4>Записи (${list.length}${person.partial && person.partial.records ? '+' : ''})</h4><ul class="admin-person-list">${rows || '<li class="muted">Записей нет.</li>'}</ul>`
    + `<h4>Прежние id, ведущие сюда</h4>${former ? `<ul class="admin-person-list">${former}</ul>${person.partial && person.partial.formerIds ? '<p class="muted">Показаны не все.</p>' : ''}` : '<p class="muted">Перенаправлений на этого человека нет.</p>'}`;
}
function adminPersonEnrichment(enrichment) {
  if (!enrichment) return '';
  if (enrichment.state === 'unavailable') return `<p class="muted" data-admin-person-enrichment="unavailable">Состояние обогащения недоступно (${adminEscape(enrichment.reason || '')}).</p>`;
  const rows = (enrichment.name || []);
  if (!rows.length) return '<p class="muted">Обогащение имени: записей состояния нет.</p>';
  return '<ul class="admin-person-enrichment">' + rows.map(row => `<li>имя · ${adminEscape(row.source)} · ${adminEscape(row.status)}${row.reason ? ' · ' + adminEscape(row.reason) : ''}</li>`).join('') + '</ul>' + (enrichment.truncated ? '<p class="muted">Показаны не все строки состояния.</p>' : '');
}

// One film row of the back-filmography: a link to the canonical Film (the Film card of the same page), its roles, and the typed title state.
function adminPersonFilmRow(film, state) {
  if (!film.readable) return `<li><div class="admin-hit admin-hit-typed" data-admin-person-film="unreadable"><span class="admin-hit-title">${adminEscape(film.filmId)}</span><span class="admin-hit-meta">карточка фильма сейчас не читается</span><span class="admin-badges">${adminPersonRoles(film.roles)}</span></div></li>`;
  const missing = film.titleState === 'title_missing';
  const conflict = film.titleState === 'title_conflict';
  const title = film.title || (missing && film.titleFallback ? film.titleFallback : (conflict ? 'конфликт названия' : (film.originalTitle || film.filmId)));
  const badges = [adminPersonRoles(film.roles)];
  if (conflict) badges.push(`<span class="admin-status admin-status-conflict">конфликт названия${film.titleConflict ? ': ' + film.titleConflict.map(item => adminEscape(item.value)).join(' · ') : ''}</span>`);
  if (missing) badges.push(`<span class="admin-status admin-status-conflict">нет названия${film.titleFallback ? ' · показано оригинальное название' : ''}</span>`);
  if (film.inWatchlist) badges.push('<span class="admin-status admin-status-plain">в списке</span>');
  const meta = [film.year ? String(film.year) : null, film.originalTitle && film.originalTitle !== title ? 'оригинал: ' + film.originalTitle : null, film.filmId].filter(Boolean).join(' · ');
  return `<li><a class="admin-hit admin-person-film" href="${adminEscape(adminUrl({...state, kind: 'film', id: film.filmId}))}" data-admin-kind="film" data-admin-id="${adminEscape(film.filmId)}"><span class="admin-hit-title">${adminEscape(title)}</span><span class="admin-hit-meta">${adminEscape(meta)}</span><span class="admin-badges">${badges.join('')}</span></a></li>`;
}
// A filmography answer that is a typed stop (first page or a later one): the reason, the retired Film when there is one, and a restart.
function adminPersonFilmsStop(films) {
  const reason = films.state === 'error' ? films.code : films.reason;
  const stale = reason === 'person_cursor_stale';
  return `<div class="admin-state ${stale ? 'admin-state-stale' : 'admin-state-error'} admin-person-state" role="alert" data-admin-person-films-stop="${adminEscape(reason || films.verdict || '')}"><span>${adminEscape(adminPersonReason(reason))}</span>${films.filmId ? `<span>Фильм: ${adminEscape(films.filmId)}${films.redirectedTo ? ' → ' + adminEscape(films.redirectedTo) : ''}</span>` : ''}<button type="button" class="admin-refresh" data-admin-person-films-restart>Начать список заново</button></div>`;
}
function adminPersonFilmography(model, state) {
  state = {...state, queue: ''};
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
  const redirect = films.redirectedFrom ? `<p class="admin-provenance" data-admin-person-films-redirect>Список прочитан у текущего человека; запрошен id ${adminEscape(films.redirectedFrom)}.</p>` : '';
  return `<section class="admin-person-films" data-admin-person-films="ready" aria-labelledby="admin-person-films-title">${head} <small>${shown.length}${model.next ? '+' : ''}</small></h3><p class="muted">Все фильмы человека по каноническому каталогу, в том числе вне текущей программы.</p>${redirect}<ul class="admin-film-list" data-admin-person-film-items>${shown.map(film => adminPersonFilmRow(film, state)).join('')}</ul><p class="muted" role="status" aria-live="polite" data-admin-person-films-status>${adminEscape(status)}</p>${stopped}${more}</section>`;
}

// The typed states of the card that carry no Person.
function adminPersonDetailTyped(detail) {
  const text = {
    absent: ['Такого человека нет', 'Ни одна запись каталога не несёт этот id или ключ.'],
    ambiguous: ['Ключ неоднозначен', 'Этот внешний ключ держат несколько записей: конкурирующие id здесь не показываются и ничего не выбрано.'],
    invalid: ['Неверный формат id', 'Нужен id человека, ключ (tmdb_person:…, letterboxd_person:…, wikidata:Q…) или roleId.'],
    unavailable: ['Чтение недоступно', 'Карточка не показана и ничем не заменена.'],
  }[detail.verdict] || ['Чтение недоступно', 'Карточка не показана.'];
  const reason = detail.reason ? `<p class="muted">${adminEscape(adminPersonReason(detail.reason))}</p>` : '';
  const requested = detail.requestedId ? `<p class="admin-provenance">Запрошено: ${adminEscape(detail.requestedId)}</p>` : '';
  return `<section class="admin-canonical admin-person-card" data-admin-person-detail="${adminEscape(detail.verdict)}"><p class="eyebrow">ЧЕЛОВЕК</p><h2 id="admin-detail-title" tabindex="-1">${adminEscape(text[0])}</h2><p class="muted">${adminEscape(text[1])}</p>${requested}${reason}</section>`;
}
function adminPersonDetailPanel(model, state) {
  const detail = model.detail;
  // Links of the card leave a quality queue: a queue reads snapshot ids only, and the card names canonical ids.
  state = {...state, queue: ''};
  if (!detail || !detail.person) return adminPersonDetailTyped(detail || {verdict: 'unavailable', reason: 'person_read_unavailable'});
  const person = detail.person;
  // The owner editor (S6a) is offered only on the canonical, non-redirected card: a redirected id is a former Person, and a legacy catalogue has no canonical Person to decide on.
  const editable = detail.authority && detail.authority.mode === 'canonical' && (detail.verdict === 'found' || detail.verdict === 'conflict') && Number.isSafeInteger(person.revision);
  const title = adminPersonTitle({name: person.name && person.name.value, nameState: person.nameState, nameFallback: person.nameFallback && person.nameFallback.value, id: person.personId});
  const tier = person.name && ADMIN_PERSON_TIER_TEXT[person.name.tier] ? `<span class="admin-status admin-status-plain">${adminEscape(ADMIN_PERSON_TIER_TEXT[person.name.tier])}${person.name.source ? ' · ' + adminEscape(person.name.source) : ''}</span>` : '';
  const verdictBadge = detail.verdict === 'found' ? '' : `<span class="admin-status admin-status-${detail.verdict === 'redirected' ? 'plain' : 'conflict'}">${adminEscape(ADMIN_PERSON_VERDICT_TEXT[detail.verdict])}</span>`;
  const badges = [verdictBadge, tier, ...adminPersonNameBadges({nameState: person.nameState, nameFallback: person.nameFallback && person.nameFallback.value, nameConflict: detail.conflicts && detail.conflicts.name ? detail.conflicts.name.candidates : null}), adminPersonRoles(person.roles)].join('');
  const redirected = detail.verdict === 'redirected' && detail.redirectedFrom
    ? `<p class="admin-provenance" data-admin-person-redirect>Запрошенный id ${adminEscape(detail.requestedId || detail.redirectedFrom)} перенаправлен на текущего человека: ${adminEscape(detail.personId)}. Это слияние: прежний id сохранён как перенаправление.</p>` : '';
  const nameConflict = detail.conflicts && detail.conflicts.name
    ? `<p class="admin-provenance" data-admin-person-name-conflict>Кандидаты имени: ${detail.conflicts.name.candidates.map(item => adminEscape(item.value) + (item.source ? ' (' + adminEscape(item.source) + ')' : '')).join(' · ')}. Выбор не сделан: ни одно имя не объявлено основным.</p>` : '';
  const keyConflicts = detail.conflicts && detail.conflicts.keys && detail.conflicts.keys.length
    ? `<p class="admin-provenance" data-admin-person-key-conflict>Конфликт ключей: ${detail.conflicts.keys.map(item => adminEscape((ADMIN_PERSON_SCHEME_TEXT[item.scheme] || item.scheme) + ' ' + item.value)).join(' · ')}.</p>` : '';
  const original = person.originalName && person.originalName !== title.text ? `<p class="admin-original">Оригинал: ${adminEscape(person.originalName)}</p>` : '';
  const authority = detail.authority ? `<p class="admin-provenance">Каталог людей: режим ${adminEscape(detail.authority.mode)}, поколение ${adminEscape(detail.authority.generation)}.</p>` : '';
  const head = `<p class="eyebrow">ЧЕЛОВЕК · ${adminEscape(ADMIN_PERSON_VERDICT_TEXT[detail.verdict] || detail.verdict)}</p><h2 id="admin-detail-title" tabindex="-1">${adminEscape(title.text)}</h2>${title.note ? `<p class="admin-provenance">${adminEscape(title.note)}</p>` : ''}${original}<div class="admin-badges">${badges}</div>`;
  const facts = `<dl><div><dt>person.id</dt><dd>${adminEscape(person.personId)}</dd></div></dl>`;
  return `<section class="admin-canonical admin-person-card" data-admin-person-detail="${adminEscape(detail.verdict)}">${head}${redirected}${nameConflict}${keyConflicts}${facts}${adminPersonPortrait(detail.portrait, title.text, detail.enrichment)}`
    + `<h3>Имена</h3>${adminPersonAliases(person)}${adminPersonEnrichment(detail.enrichment)}<h3>Внешние ключи</h3>${adminPersonKeys(person, state)}<h3>Записи и перенаправления</h3>${adminPersonRecords(person)}${authority}`
    + `${adminPersonFilmography(model, state)}${editable ? adminPersonOwnerEditor(person, {phase: 'idle'}) : ''}${editable ? adminPersonMergeEditor(person, undefined, {pick: typeof adminMergePick === 'object' ? adminMergePick : null}) : ''}<p class="muted admin-outside-note">${editable ? 'Карточка читает каталог и ничего не запускает; записывают только блоки «Решение владельца» и «Слияние и отмена», и только после подтверждения.' : 'ТОЛЬКО ЧТЕНИЕ. Эта карточка ничего не меняет и не запускает.'}</p></section>`;
}
