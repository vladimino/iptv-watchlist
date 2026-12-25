const STATUS_TEXT = {
  present: 'есть',
  missing: 'нет данных',
  provisional: 'черновое',
  reviewed: 'проверено',
  unresolved: 'не сопоставлено',
  resolving: 'сопоставляется',
  resolved: 'сопоставлено',
  present: 'есть',
  ambiguous: 'неоднозначно',
  rejected: 'отклонено',
  fresh: 'свежие',
  stale: 'устарели',
  failed: 'ошибка',
  partial: 'частично',
  fetching: 'загружается',
  generating: 'считается',
  current: 'актуально',
};
const ERROR_TEXT = {
  network: 'Нет ответа от сервера. Проверьте соединение и доступ и повторите запрос.',
  storage_unavailable: 'Хранилище не ответило. Это чтение не повторяет запись и не запускает восстановление.',
  programme_unavailable: 'Опубликованная программа сейчас недоступна. Ничего не запускалось.',
  invalid_limit: 'Страница не открылась. Обновите её.',
  invalid_query: 'Слишком длинный запрос: не больше 200 символов.',
  not_found: 'Запись не найдена.',
  film_person_held: 'Каталог временно удержан. Поиск не показывает пустой список вместо этого: повторите позже.',
  film_person_unavailable: 'Каталог сейчас не отвечает. Повторите позже.',
  film_person_generation_moved: 'Каталог обновился во время запроса. Повторите поиск.',
  film_search_unavailable: 'Поиск фильмов сейчас недоступен. Результаты не загружены.',
  cursor_mismatch: 'Страница не относится к этому запросу. Откройте запрос заново.',
  authority_moved: 'Каталог обновился. Откройте запрос заново.',
  method_not_allowed: 'Этот запрос не поддерживается.',
  missing_person: 'Этого человека нет в опубликованной программе.',
  version_conflict: 'Имя уже изменилось. Обновите карточку и повторите.',
  role_version_conflict: 'Связанная роль изменилась. Обновите карточку и повторите.',
  request_id_reused: 'Эта отправка уже записана с другим содержимым.',
  unknown_alias: 'Этого варианта нет у записи.',
  unrelated_role: 'Эту роль нельзя связать: проверка не считает её тем же человеком.',
  invalid_name: 'Имя не подходит: нужна одна строка от 1 до 200 символов без управляющих знаков.',
  invalid_basis: 'Пояснение длиннее 500 символов.',
  review_incomplete: 'Связанные роли не сошлись с записью. Ничего не перезаписано.',
  storage_conflict: 'Запись одновременно изменилась. Обновите карточку и повторите.',
  origin_not_allowed: 'Запрос отклонён.',
  action_not_allowed: 'Запрос отклонён: нет подтверждения действия.',
  review_unconditional: 'Сохранённое имя нельзя перезаписать без версии объекта.',
  body_too_large: 'Запрос слишком большой.',
  review_store_unreadable: 'Хранилище имён записано в неожиданном виде. Сохранение остановлено.',
  readback_failed: 'Неизвестно, записалось ли имя. Повторите отправку: это будет та же запись, без второй правки.',
  invalid_effect: 'Команда имени не распознана. Обновите карточку и повторите.',
  roles_not_allowed: 'Добавление варианта не связывает роли. Снимите роли или нажмите «Сделать предпочтительным».',
};
const ADMIN_DEBOUNCE_MS = 200;

const adminLive = {seq: 0, controller: null, timer: null, pending: null, next: {film: null, person: null}, nextKey: null, nextPersonKey: null, shownFilms: [], person: null, personFilms: null, state: null};

function adminEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
}

// The section of the page: «Фильмы», «Люди» or data health. An old `/admin?kind=…&id=…` link opens the section of its record;
// the queue and population parameters of the former catalogue are ignored.
function adminState() {
  const url = new URL(window.location.href);
  const view = url.pathname === '/admin/health' || url.searchParams.get('view') === 'health' ? 'health'
    : url.pathname === '/admin/people' || (url.pathname !== '/admin/films' && url.searchParams.get('kind') === 'person') ? 'people' : 'films';
  return {
    view,
    q: url.searchParams.get('q') ?? '',
    kind: view === 'people' ? 'person' : 'film',
    id: url.searchParams.get('id') ?? '',
    sort: url.searchParams.get('sort') === 'alphabetical' ? 'alphabetical' : '',
  };
}

// A link to a record goes to its own section; a search query belongs to the section it was typed in.
function adminUrl(state) {
  const params = new URLSearchParams();
  const section = state.view === 'health' ? 'health' : state.kind === 'person' ? 'people' : 'films';
  const same = section === 'health' || !state.view || state.view === 'health' || state.view === section;
  if (same && state.q) params.set('q', state.q);
  if (same && state.sort === 'alphabetical') params.set('sort', 'alphabetical');
  if (state.id && section !== 'health') params.set('id', state.id);
  const path = '/admin/' + section;
  const query = params.toString();
  // The programme page this admin was opened from stays reachable: its target is part of every admin URL (AIR-380).
  return ReturnHome.keep(query ? path + '?' + query : path, window.location.search);
}

function adminWrite(state, mode) {
  const href = adminUrl(state);
  if (mode === 'push') history.pushState(state, '', href);
  else history.replaceState(state, '', href);
}

function adminErrorText(code) {
  return ERROR_TEXT[code] || 'Запрос не выполнен. Повторите позже.';
}

function adminStatus(name, value) {
  const text = STATUS_TEXT[value] || value || 'нет данных';
  const tone = value === 'reviewed' ? 'reviewed' : value === 'provisional' ? 'provisional' : value === 'ambiguous' ? 'ambiguous' : value === 'missing' || !value ? 'missing' : 'plain';
  return `<span class="admin-status admin-status-${tone}">${adminEscape(name)}: ${adminEscape(text)}</span>`;
}

function adminProvenance(provenance, seen) {
  if (!provenance || typeof provenance !== 'object') return '';
  const parts = [];
  for (const [key, value] of Object.entries(provenance)) {
    if (value === undefined || value === null) continue;
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (seen && seen.has(text)) continue;
    if (seen) seen.add(text);
    parts.push(`${key}: ${text}`);
  }
  return parts.length ? `<span class="admin-provenance">${adminEscape(parts.join(' · '))}</span>` : '';
}

function adminSource(dimension, seen) {
  const parts = [dimension?.source ? adminEscape(dimension.source) : '', adminProvenance(dimension?.provenance, seen)].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'не указано';
}

function adminDate(value) {
  if (!value) return 'нет отметки';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return String(value);
  return new Intl.DateTimeFormat('ru-RU', {timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'}).format(new Date(parsed)) + ' Madrid';
}






const ADMIN_VERDICT_TEXT = {
  found: 'найден', redirected: 'объединён с другим фильмом', absent: 'такого фильма нет', retired: 'запись снята',
  conflict: 'две записи спорят за один фильм', unverified: 'фильм не подтверждён', cycle: 'фильм не открывается', invalid: 'запрос не распознан', unavailable: 'чтение недоступно',
};
const ADMIN_TITLE_STATE_TEXT = {title_conflict: 'спорное название', title_missing: 'нет названия по-русски', unavailable: 'название недоступно'};

// One line of the canonical Film search (AIR-936): title and year. A typed verdict without a Film is a line with no link.
function adminCanonicalHit(item, state) {
  if (!item.id) {
    return `<p class="pl-note" data-admin-verdict="${adminEscape(item.verdict)}">${adminEscape(item.requested || 'Запрос')}: ${adminEscape(ADMIN_VERDICT_TEXT[item.verdict] || ADMIN_VERDICT_TEXT.unavailable)}</p>`;
  }
  // The original title stands in only when no title exists (title_missing). A conflict or an unavailable title shows its state, never a lower tier.
  const title = item.preferred || (item.titleState === 'title_missing' && item.originalTitle ? item.originalTitle : (ADMIN_TITLE_STATE_TEXT[item.titleState] || 'без названия'));
  // A hit on a former title is never shown as a normal match.
  const former = item.matchedStale ? `<small>совпало с прежним названием «${adminEscape(item.matched && item.matched.term || '')}»</small>` : '';
  const current = state.kind === 'film' && state.id === item.id ? ' aria-current="true"' : '';
  return adminFilmLine(item.id, adminUrl({...state, kind: 'film', id: item.id}), current, title, item.year, former);
}
function adminFilmLine(id, href, current, title, year, extra = '') {
  return `<a class="pl-row" href="${adminEscape(href)}" data-admin-kind="film" data-admin-id="${adminEscape(id)}"${current}><span class="pl-name">${adminEscape(title)}${extra}</span><span class="pl-role">${adminEscape(year || '')}</span></a>`;
}

function adminHit(item, kind, state) {
  return kind === 'person' ? adminPersonHit(item, state) : adminCanonicalHit(item, state);
}

function adminGroup(kind, items, next, state) {
  // A canonical page may be empty while the traversal continues (a spent work bound). That is not "no result": the group says so and offers the next page.
  const more = next ? `<button type="button" class="pc-link pl-more" data-admin-more="${kind}">Показать ещё</button>` : '';
  const pending = !items.length
    ? (next ? '<p class="pl-note admin-continues" role="status">Пока ничего, поиск продолжается.</p>' : '<p class="pl-note admin-continues" role="status" data-admin-exhausted="true">Ничего не найдено.</p>')
    : '';
  return `<section class="admin-group" data-admin-group="${kind}">${pending}<div class="admin-group-items pl-list">${items.map(item => adminHit(item, kind, state)).join('')}</div>${more}</section>`;
}

// The Film card (AIR-936 facts): poster, titles, year, TMDB link, the title form of the review record, director and cast.
function adminFilmPoster(metadata, title) {
  const url = metadata && typeof metadata.poster === 'string' && metadata.poster.startsWith('https://') ? metadata.poster : '';
  return url ? `<figure class="pc-photo"><img src="${adminEscape(url)}" alt="Постер: ${adminEscape(title)}" width="112" height="168" decoding="async" referrerpolicy="no-referrer"></figure>` : '';
}
function adminFilmTmdbLink(claims) {
  const ids = [...new Set((claims || []).filter(item => item && item.scheme === 'tmdb' && /^[1-9]\d{0,11}$/.test(String(item.value))).map(item => String(item.value)))];
  return ids.length === 1 ? `<a href="https://www.themoviedb.org/movie/${ids[0]}" target="_blank" rel="noopener noreferrer">TMDB ↗</a>` : '';
}
// The owner's own variants (AIR-1122): what «Добавить вариант» has stored.
function adminFilmVariants(metadata) {
  const values = metadata && Array.isArray(metadata.otherTitles) ? metadata.otherTitles : [];
  return values.map(adminEscape).join(' · ');
}
const ADMIN_CAST_SHOWN = 6;
function adminFilmCredits(credits) {
  if (!credits) return '';
  if (credits.state !== 'resolved' || !Array.isArray(credits.people)) return '<p class="pl-note">Режиссёр и актёры не прочитаны.</p>';
  const personName = person => [person?.name?.value ?? person?.name, person?.originalName, person?.original].find(value => typeof value === 'string' && value.trim());
  const rows = ['director', 'actor'].map(role => {
    const names = credits.people.filter(person => person?.role === role).map(person => {
      const name = personName(person);
      if (!name) return '';
      const text = adminEscape(name.trim());
      // Only a canonical Person id makes a link; a name is never matched to an identity.
      return typeof person.personId === 'string' && person.personId ? `<a href="/person/${adminEscape(encodeURIComponent(person.personId))}">${text}</a>` : text;
    }).filter(Boolean);
    if (!names.length) return '';
    const label = role === 'actor' ? 'В ролях' : (names.length > 1 ? 'Режиссёры' : 'Режиссёр');
    const rest = role === 'actor' && names.length > ADMIN_CAST_SHOWN ? ` и ещё ${names.length - ADMIN_CAST_SHOWN}` : '';
    return `<div><dt>${label}</dt><dd>${(rest ? names.slice(0, ADMIN_CAST_SHOWN) : names).join(', ')}${rest}</dd></div>`;
  }).join('');
  return rows ? `<dl class="pc-credits">${rows}</dl>` : '';
}

// Why the card has no title form. Two reasons do not go away by repeating, so they say so and what to do.
function adminTitleClosed(detail) {
  const review = detail.review;
  if (review && review.state === 'not_in_snapshot') return '<p class="pl-note">Здесь название изменить нельзя.</p>';
  if (!review || review.state !== 'unavailable') return '';
  const say = text => `<p class="pl-note" data-admin-review-unavailable>${text}</p>`;
  if (review.reason === 'two_owner_entries') return say(`У этого фильма две твои сохранённые записи названий (так бывает после объединения фильмов), и админка не выбирает за тебя, какую менять. Повтор не поможет. Выход: попроси Claude свести их в одну и назови фильм <code>${adminEscape(detail.filmId || '')}</code>.`);
  if (review.reason === 'ambiguous_review_subject') return say(`В программе этот фильм записан под двумя ключами, и админка не выбирает, какой менять. Повтор не поможет. Выход: попроси Claude разобраться и назови фильм <code>${adminEscape(detail.filmId || '')}</code>.`);
  return say('Изменить название сейчас нельзя: повторите позже.');
}

function adminCanonicalPanel(detail, form = '') {
  if (!detail) return '';
  const verdictText = ADMIN_VERDICT_TEXT[detail.verdict] || ADMIN_VERDICT_TEXT.unavailable;
  if (detail.verdict !== 'found' && detail.verdict !== 'redirected') {
    return `<section data-admin-canonical="${adminEscape(detail.verdict)}"><h2 id="admin-detail-title" tabindex="-1">${adminEscape(verdictText)}</h2><p class="pl-note">Какой это фильм, сейчас определить нельзя.</p></section>`;
  }
  const display = detail.display || {};
  const title = display.title && display.title.value;
  const metadata = detail.sections && detail.sections.metadata || {};
  const original = metadata.originalTitle;
  // The original title is the heading only when no canonical title exists; a conflict or an unavailable title keeps its own state.
  const fallback = !title && display.state === 'title_missing' && original;
  const heading = title || (fallback ? original : (ADMIN_TITLE_STATE_TEXT[display.state] || 'нет названия'));
  const meta = [metadata.year ? adminEscape(metadata.year) : '', adminFilmTmdbLink(detail.claims)].filter(Boolean).join('<span aria-hidden="true">·</span>');
  const conflict = display.state === 'title_conflict' && display.conflict ? `<p class="pc-warn">Варианты названия: ${(display.conflict.candidates || []).map(item => adminEscape(item.value)).join(' · ')}</p>` : '';
  const redirected = detail.redirectedFrom && detail.redirectedFrom.length ? '<p class="pc-warn">Открыт фильм, с которым объединили запрошенный.</p>' : '';
  const closed = adminTitleClosed(detail);
  const head = `<header class="pc-head">${adminFilmPoster(metadata, heading)}<div class="pc-who"><h2 id="admin-detail-title" tabindex="-1">${adminEscape(heading)}</h2><p class="pc-original" data-film-original${original && original !== heading ? '' : ' hidden'}>${adminEscape(original || '')}</p><p class="pc-meta">${meta}</p>${redirected}${conflict}</div></header>`;
  const variants = adminFilmVariants(metadata);
  // On an editable card the variants are chips under the title field.
  const others = !form && variants ? `<p class="pc-variants" data-film-variants>Другие названия: <span>${variants}</span></p>` : '';
  return `<section data-admin-canonical="found">${head}${form || closed}${others}${adminFilmCredits(detail.sections && detail.sections.credits)}</section>`;
}

// AIR-982 S6a: the owner editor of the canonical Person card. It is mounted only when the card rendered it; after an applied command the card is re-read from the server (never patched locally) and the result stays shown.
// A finished save never moves the caret or repaints a field the owner has turned to since: `adminTouched` counts what the owner does in the section.
let adminTouched = 0;
function adminTouch() { adminTouched += 1; }
function adminNote(text, failed) {
  const note = document.querySelector('#admin-note');
  if (!note) return;
  note.textContent = text;
  note.hidden = !text;
  if (note.classList) note.classList.toggle('is-failed', !!failed);
}
function adminNarrow() {
  return !!(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 800px)').matches);
}
// The card on screen is emptied before another read of a card: nothing typed into the old one can be lost when the new one arrives.
function adminClearCard() {
  const host = adminDetailHost();
  if (host) host.innerHTML = '<p class="pl-note" role="status">Читаем…</p>';
}
// Opens a Film of the list without a Russian title and puts the caret into the title field, unless the owner did something while it loaded.
function adminOpenFilm(id, mode) {
  adminWrite({view: 'films', q: '', kind: 'film', id, sort: ''}, mode || 'push');
  adminClearCard();
  const since = adminTouched;
  return adminRender().then(view => {
    const field = document.querySelector('[data-title-manual]');
    if (since === adminTouched && field && field.focus) field.focus();
    return view;
  });
}
// Opens a Person of the list and puts the caret into the name field.
function adminOpenPerson(id, mode) {
  adminWrite({view: 'people', q: '', kind: 'person', id, sort: ''}, mode || 'push');
  adminClearCard();
  const since = adminTouched;
  return adminRender().then(view => {
    const field = document.querySelector('[data-owner-value]');
    if (since === adminTouched && field && field.focus) field.focus();
    return view;
  });
}
// After a save that leaves the card open: its revision and title are read again. The name field is not repainted, so what the owner typed stays.
function adminRefreshSaved(person) {
  return adminCall(adminPersonPath(person.personId), {}, {}).then(answer => {
    const view = adminPersonDetailView(answer);
    if (!view.person || view.person.personId !== person.personId) return null;
    // The same object the card's controllers hold, so the next command pins the new revision.
    Object.assign(person, view.person);
    const editor = document.querySelector('[data-owner-editor]');
    if (!editor || editor.getAttribute('data-owner-person') !== person.personId) return view;
    editor.setAttribute('data-owner-revision', person.revision);
    const chips = editor.querySelector && editor.querySelector('[data-owner-variants]');
    if (chips) {
      const html = adminPersonNameChips(person);
      chips.hidden = !html;
      chips.innerHTML = html;
    }
    const merge = document.querySelector('[data-merge-editor]');
    if (merge) merge.setAttribute('data-merge-revision', person.revision);
    const name = person.name && person.name.value;
    const title = document.querySelector('#admin-detail-title');
    if (name && title) title.textContent = name;
    const row = name && document.querySelector('#admin-results [data-admin-id="' + person.personId.replace(/["\\]/g, '\\$&') + '"] .pl-name');
    if (row) row.textContent = name;
    return view;
  });
}
// A name is saved: the Person leaves the list without a name. The next one is opened only when the owner has done nothing since the press and the saved card is still the open one; otherwise that card is only refreshed.
function adminNameSaved(person, outcome, untouched) {
  adminNote('Сохранено: ' + outcome.value);
  const next = typeof adminNamelessDrop === 'function' ? adminNamelessDrop(person.personId) : null;
  const state = adminState();
  if (state.id !== person.personId) return null;
  if (untouched && next && !state.q) return adminOpenPerson(next.id);
  return adminRefreshSaved(person);
}
// The name a message uses for a Person, so it stays clear after another card is opened.
function adminPersonLabel(person) {
  return (person.name && person.name.value) || person.originalName || 'без имени';
}
function adminMountOwnerEditor(host, model) {
  const slot = host.querySelector && host.querySelector('[data-owner-editor]');
  const detail = model && model.detail;
  if (!slot || !detail || !detail.person) return;
  adminPersonOwnerMount(host, detail.person, {reload: () => adminRender(), narrow: adminNarrow, touched: () => adminTouched, lost: text => adminNote('Не сохранено («' + adminPersonLabel(detail.person) + '»): ' + text, true),
    saved: (outcome, untouched) => adminNameSaved(detail.person, outcome, untouched)});
}

// AIR-982 S6b-2: the merge and undo of the Person card. After an applied command the retired People leave the list and the card of the one that stays is read from the server.
let adminMergeKept = null;
function adminMergeApplied(person, preview, untouched) {
  const effects = (preview && preview.effects) || {};
  adminNote(preview && preview.action === 'undo' ? 'Объединение отменено' : 'Объединено');
  if (preview && preview.action === 'merge' && typeof adminNamelessDrop === 'function') for (const id of effects.retired || []) adminNamelessDrop(id);
  // The pairs have changed either way: a merge removes them, an undo brings them back.
  if (typeof adminDuplicatesRefresh === 'function') adminDuplicatesRefresh();
  const state = adminState();
  if (state.id !== person.personId || untouched === false) return null;
  if (preview && preview.action === 'merge' && effects.survivor && effects.survivor !== person.personId) return adminOpenPerson(effects.survivor, 'replace');
  adminClearCard();
  return adminRender();
}
function adminMountMergeEditor(host, model) {
  const slot = host.querySelector && host.querySelector('[data-merge-editor]');
  const detail = model && model.detail;
  if (!slot || !detail || !detail.person) return;
  const initial = adminMergeKept && adminMergeKept.personId === detail.person.personId ? {phase: 'result', result: adminMergeKept.result} : null;
  adminMergeKept = null;
  adminMergeShown = adminPersonMergeMount(host, detail.person, {initial, touched: () => adminTouched, lost: text => adminNote('«' + adminPersonLabel(detail.person) + '»: ' + text, true),
    reload: (preview, untouched) => (preview ? adminMergeApplied(detail.person, preview, untouched) : adminRender())});
  adminMergeShownId = detail.person.personId;
  // AIR-1113: a pair was chosen in «Возможные дубли», so this card opens with its confirmation.
  const wanted = adminMergeWanted;
  if (wanted && wanted.id === detail.person.personId) {
    adminMergeWanted = null;
    adminMergeShown.offer(wanted.partner);
  }
}
let adminMergeShown = null, adminMergeShownId = '', adminMergeWanted = null;
// A pair of «Возможные дубли»: the card of the first Person asks to confirm the merge with the second.
function adminOfferMerge(id, partner) {
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  if (adminState().id === id && adminMergeShownId === id && document.querySelector('[data-merge-editor]')) return adminMergeShown.offer(partner);
  const wanted = adminMergeWanted = {id, partner};
  adminWrite({view: 'people', q: '', kind: 'person', id, sort: ''}, 'push');
  adminClearCard();
  // The wish lives as long as this read: a failed one, or going elsewhere first, never leaves a confirmation waiting for a later visit.
  return adminRender().then(view => {
    if (adminMergeWanted === wanted) adminMergeWanted = null;
    return view;
  });
}

function adminDetailHost() {
  return document.querySelector('#admin-detail-body') || document.querySelector('#admin-detail');
}

function adminDetail(view) {
  const detail = document.querySelector('#admin-detail');
  const host = adminDetailHost();
  if (!detail || !host) return;
  if (view.mode !== 'ready' || !view.id) {
    detail.hidden = true;
    host.innerHTML = '';
    adminPlaceCatalog();
    return;
  }
  detail.hidden = false;
  if (view.personDetail) {
    host.innerHTML = adminPersonDetailPanel(adminLive.personFilms, adminLive.state || adminState());
    adminMountOwnerEditor(host, adminLive.personFilms);
    adminMountMergeEditor(host, adminLive.personFilms);
    adminPlaceCatalog();
    return;
  }
  if (!view.entity && view.canonicalDetail) {
    const own = adminNavigation(view);
    host.innerHTML = `<div class="pc">${adminCanonicalPanel(view.canonicalDetail)}${own && view.kind !== 'person' ? adminFilmCheckSlot(own.canonicalId) : ''}</div>`;
    adminBindFilmCheck(host);
    adminPlaceCatalog();
    return;
  }
  if (!view.entity) {
    host.innerHTML = '<h2 id="admin-detail-title" tabindex="-1">Запись не найдена</h2><p>Такой записи нет.</p>';
    adminPlaceCatalog();
    return;
  }
  const record = view.entity;
  if (view.kind === 'person') {
    host.innerHTML = adminLegacyPersonCard(record);
    const form = host.querySelector('#admin-name-form');
    if (form && adminNamePending && adminNamePending.personId === record.id) adminRestoreNameAttempt(form, adminNamePending.command);
    else if (form) adminNameSync(form, record);
    adminPlaceCatalog();
    return;
  }
  const navigation = adminNavigation(view);
  const form = adminTitleForm(record, navigation);
  const head = view.canonicalDetail ? adminCanonicalPanel(view.canonicalDetail, form) : `<h2 id="admin-detail-title" tabindex="-1">${adminEscape(record.preferred || record.originalTitle || 'без названия')}</h2>${form}`;
  host.innerHTML = `<div class="pc pc-film-card">${head}${navigation ? adminFilmCheckSlot(navigation.canonicalId) : ''}${adminTitleJournal(record)}${adminFilmMetadataSection(record, navigation && navigation.canonicalId)}</div>`;
  adminBindTitleReview(host);
  adminBindFilmCheck(host);
  adminBindFilmMetadata(host);
  adminPlaceCatalog();
}

function adminFilmCheckSlot(filmId) {
  return `<section class="pc-check" data-film-check="${adminEscape(filmId)}" hidden></section>`;
}

function adminFacts(record, kind) {
  const rows = kind === 'film'
    ? [['год', record.year], ['название в программе', record.epgTitle]]
    : [
      ['id', record.id],
      ['роль', record.roleId],
      ['предпочтительное', record.preferred],
      ['оригинал', record.original],
      ['год', record.year],
      ['canonical identity', record.canonicalIdentity],
    ];
  return rows.filter(([, value]) => value !== undefined && value !== null && value !== '').map(([name, value]) => `<div><dt>${adminEscape(name)}</dt><dd>${adminEscape(value)}</dd></div>`).join('');
}

function adminAliases(record, kind) {
  const aliases = record.aliases || [];
  const person = kind === 'person';
  if (!aliases.length) return person ? '<p class="muted">Других имён нет.</p>' : '<p class="muted">Других названий нет.</p>';
  const items = aliases.map(alias => {
    // A film row is the title text. `kind: title` is the model default, not a label. Provenance
    // and kind stay in the closed technical disclosure. A person row keeps its kind and provenance.
    const body = person
      ? `${adminEscape(alias.value ?? alias)}${alias.kind ? ' · ' + adminEscape(alias.kind) : ''} ${adminProvenance(alias.provenance)}`
      : adminEscape(alias.value ?? alias);
    return `<li>${body}</li>`;
  }).join('');
  const label = person ? 'Другие имена' : 'Другие названия';
  return `<details class="other-titles"><summary>${label} (${aliases.length})</summary><ul>${items}</ul></details>`;
}

function adminExternalIds(record, seen) {
  const ids = record.externalIds || [];
  const items = [];
  const shown = new Set();
  for (const entry of ids) {
    if (!entry) continue;
    const value = entry.value == null ? '' : String(entry.value);
    const scheme = entry.scheme || 'id';
    // The same scheme and value with the same trust and conflict marks is one row. A canonical
    // identity that contains the number is not that row: the marks live only here.
    const key = scheme + '\0' + value + '\0' + (entry.trusted === true ? '1' : entry.trusted === false ? '0' : '') + '\0' + (entry.conflicting ? '1' : '');
    if (seen && shown.has(key)) continue;
    if (seen) shown.add(key);
    items.push(`<li>${adminEscape(scheme)} ${adminEscape(value)}${entry.trusted === true ? ' · доверенный' : entry.trusted === false ? ' · не доверенный' : ''}${entry.conflicting ? ' · конфликт' : ''} ${adminProvenance(entry.provenance, seen)}</li>`);
  }
  if (!items.length) return '<p class="muted">Внешних id нет.</p>';
  return `<ul>${items.join('')}</ul>`;
}

// The legacy programme Person card (name confirmation by programme record). No section reaches it: «Люди» opens the canonical Person card.
function adminLegacyPersonCard(record) {
  const title = record.preferred || record.original || record.id;
  const conflicts = (record.localizationConflicts || []).map(conflict => `<li>${adminEscape(conflict.value || '')}${conflict.reason ? ' · ' + adminEscape(conflict.reason) : ''}${conflict.source ? ' · ' + adminEscape(conflict.source) : ''}</li>`).join('');
  const conflictBlock = `<details class="admin-conflicts"><summary>Конфликты локализации</summary>${conflicts ? `<ul>${conflicts}</ul>` : '<p class="muted">Конфликтов локализации нет. Неоднозначная идентичность и конфликт внешнего id показаны отдельно.</p>'}</details>`;
  const diagnostics = `<details class="admin-folded"><summary>Алиасы, внешние id и конфликты</summary>${adminAliases(record, 'person')}<h3>Внешние id</h3>${adminExternalIds(record)}${conflictBlock}</details>`;
  const provenance = `<p class="admin-provenance">Происхождение локализации: ${adminSource(record.localization)}. Происхождение идентичности: ${adminSource(record.identity)}.</p>`;
  return `<p class="eyebrow">ЧЕЛОВЕК</p><h2 id="admin-detail-title" tabindex="-1">${adminEscape(title)}</h2>${record.original ? `<p class="admin-original">Оригинал: ${adminEscape(record.original)}</p>` : ''}<div class="admin-badges">${adminStatus('локализация', record.localization?.status)}${adminStatus('идентичность', record.identity?.status)}</div>${provenance}${adminNameForm(record)}<h3>Сводка</h3><dl>${adminFacts(record, 'person')}</dl>${diagnostics}`;
}

// preferredTitle falls back to the original when localization is missing. That fallback is not a
// Russian title: only a substantive localization (provisional or reviewed) fills the field.
function adminFilmCurrentTitle(review) {
  const preferred = review && review.preferred;
  if (!preferred || preferred.status === 'missing') return '';
  const value = typeof preferred.value === 'string' ? preferred.value.trim() : '';
  return value;
}

// The stored audit keeps the original UTC instant. The card shows Madrid civil time only.
function adminMadridWhen(value) {
  if (value == null || value === '') return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const formatted = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Madrid',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
  return formatted.replace(/[\u00a0\u202f]/g, ' ') + ' (Мадрид)';
}

function adminTitleHistory(review) {
  return ((review && review.reviews) || []).map(entry => {
    const whenText = adminMadridWhen(entry.at);
    const when = whenText ? ' · ' + adminEscape(whenText) : '';
    const basis = entry.basis ? ' · ' + adminEscape(entry.basis) : '';
    if (entry.effect === 'alias_removed') return `<li>удалён вариант «${adminEscape(entry.to && entry.to.value || '')}»${when}${basis}</li>`;
    if (entry.effect === 'alias_added') return `<li>добавлен вариант «${adminEscape(entry.to && entry.to.value || '')}»${when}${basis}</li>`;
    const from = entry.from && entry.from.value;
    const to = entry.to && entry.to.value || '';
    const change = from && from !== to ? `${adminEscape(from)} → ${adminEscape(to)}` : adminEscape(to);
    return `<li>${change}${when}${basis}</li>`;
  }).join('');
}

// The audit is not part of the form. An empty trail adds nothing. A trail is one closed
// disclosure, and the card places it after every other film section.
function adminTitleJournal(record) {
  const review = record && record.titleReview;
  const entries = (review && review.reviews) || [];
  if (!entries.length) return '';
  return `<details class="title-review-journal"><summary>Журнал (${entries.length})</summary><ul>${adminTitleHistory(review)}</ul></details>`;
}


// The verified canonical navigation identity of the card on screen (canonical Film, the id the URL asked for, redirect lineage). It is kept apart from the command subject:
// the title command still targets the snapshot record, while readback correlation also recognises the canonical URL of that same card.
function adminNavigation(view) {
  const detail = view && view.canonicalDetail;
  if (!detail || (detail.verdict !== 'found' && detail.verdict !== 'redirected') || typeof detail.filmId !== 'string') return null;
  const ids = [view.id, detail.filmId].concat(Array.isArray(detail.redirectedFrom) ? detail.redirectedFrom : []).filter(item => typeof item === 'string' && item);
  return {canonicalId: detail.filmId, ids: Array.from(new Set(ids))};
}

// Other Russian titles to choose from: previous preferred ones, the owner's added variants and other options marked Russian. Script is not a mark.
function adminRussianMarked(provenance) {
  return !!provenance && ['source', 'authority'].some(key => provenance[key] === 'owner' || provenance[key] === 'dictionary');
}
// A promote older than previousPreferred still names the replaced title in the audit; an alias add replaces nothing.
function adminLegacyPrevious(review) {
  return ((review && review.reviews) || []).filter(entry => entry && entry.from && entry.to && entry.from.value !== entry.to.value
    && (entry.effect == null ? entry.to.status === 'reviewed' : entry.effect === 'preferred_changed')).map(entry => entry.from.value);
}
const ADMIN_VARIANTS_SHOWN = 5;
function adminRussianChoices(review) {
  const seen = new Set([adminFilmCurrentTitle(review)]);
  const take = (value, mark) => (!value || seen.has(value) ? [] : (seen.add(value), [{value, mark}]));
  const options = ((review && review.options) || []).filter(option => option && option.value);
  const previous = options.filter(option => option.provenance && option.provenance.previousPreferred === true).map(option => option.value)
    .concat(adminLegacyPrevious(review)).flatMap(value => take(value, 'было раньше'));
  const marked = options.filter(option => adminRussianMarked(option.provenance));
  const added = marked.filter(option => option.provenance.added === 'alias').flatMap(option => take(option.value, 'добавлен тобой'));
  const rest = marked.flatMap(option => take(option.value, option.provenance.source === 'dictionary' || option.provenance.authority === 'dictionary' ? 'словарь' : 'твой'));
  // Every variant the owner added is shown (it is removed from here); the cap only trims the rest.
  const own = new Set(options.filter(option => option.provenance && option.provenance.authority === 'owner' && option.provenance.added === 'alias').map(option => option.value));
  return previous.concat(added, rest.slice(0, Math.max(0, ADMIN_VARIANTS_SHOWN - added.length))).map(item => own.has(item.value) ? {...item, own: true} : item);
}
function adminTitleChips(review) {
  return adminRussianChoices(review).map(item => {
    const chip = `<button type="button" class="pc-chip" data-title-variant="${adminEscape(item.value)}"><span>${adminEscape(item.value)}</span><small>${item.mark}</small></button>`;
    if (!item.own) return chip;
    return `<span class="pc-variant">${chip}<button type="button" class="pc-variant-x" data-title-remove="${adminEscape(item.value)}" aria-label="Удалить вариант «${adminEscape(item.value)}»" title="Удалить вариант"><span aria-hidden="true">×</span></button></span>`;
  }).join('');
}

function adminTitleForm(record, navigation) {
  const review = record.titleReview;
  if (!review || !review.version || !record.storedId) return '';
  const current = adminFilmCurrentTitle(review);
  const label = current || record.originalTitle || 'без названия';
  const chips = adminTitleChips(review);
  return `<section class="title-review"><form data-title-review data-film-id="${adminEscape(review.filmId || '')}"${navigation ? ` data-canonical-id="${adminEscape(navigation.canonicalId)}" data-nav-ids="${adminEscape(navigation.ids.join(' '))}"` : ''} data-stored-id="${adminEscape(record.storedId)}" data-version="${adminEscape(review.version)}" data-current="${adminEscape(current)}" data-label="${adminEscape(label)}"><div class="pc-name"><label for="admin-film-title">Название по-русски</label><div class="pc-field"><input class="pc-input" id="admin-film-title" type="text" name="manual" maxlength="200" autocomplete="off" value="${adminEscape(current)}" data-title-manual><button class="pc-button" type="submit" data-title-save>Сохранить</button></div><div class="pc-chips" data-title-variants${chips ? '' : ' hidden'}>${chips}</div></div><div class="pc-name pc-second"><label for="admin-film-alias">Другой вариант названия</label><div class="pc-field"><input class="pc-input" id="admin-film-alias" type="text" name="alias" maxlength="200" autocomplete="off" data-title-alias><button class="pc-button" type="button" data-title-add>Добавить вариант</button></div></div><p class="title-review-result" data-title-result role="status"></p></form></section>`;
}

// The command that was posted and whose outcome is still unknown. A refresh replaces the card and
// its version token; the retry posts this object, not a command rebuilt from the new card.
let adminTitlePending = null;

function adminTitleHold(storedId, command) {
  adminTitlePending = {storedId, command: JSON.parse(JSON.stringify(command))};
}

function adminTitleDrop() {
  adminTitlePending = null;
}

function adminTitleFrozen(storedId, requestId) {
  const pending = adminTitlePending;
  if (!pending || pending.storedId !== storedId || !requestId || pending.command.requestId !== requestId) return null;
  return pending.command;
}

// «Сохранить» names the Film; «Добавить вариант» keeps the name and records one more title to find it by.
function adminTitleInput(form, effect) {
  return form.querySelector(effect === 'add_alias' ? '[data-title-alias]' : '[data-title-manual]');
}

function adminTitleTyped(form, effect) {
  const input = adminTitleInput(form, effect);
  return input ? input.value.replace(/\s+/g, ' ').trim() : '';
}

function adminTitleBlocked(form, effect) {
  const typed = adminTitleTyped(form, effect);
  if (!typed) return effect === 'add_alias' ? 'Введите другой вариант названия.' : 'Введите название по-русски.';
  if (typed !== (form.dataset.current || '')) return '';
  return effect === 'add_alias' ? 'Это уже основное название.' : 'Это название уже сохранено.';
}

function adminTitleSync(form) {
  if (!form) return;
  const frozen = form.dataset.requestId ? adminTitleFrozen(form.dataset.storedId, form.dataset.requestId) : null;
  for (const [selector, effect] of [['[data-title-save]', 'promote'], ['[data-title-add]', 'add_alias']]) {
    const button = form.querySelector(selector);
    if (!button) continue;
    const blocked = adminTitleBlocked(form, effect);
    button.disabled = form.dataset.busy === '1' || (frozen?.effect !== effect && !!blocked);
    if (blocked) button.setAttribute('title', blocked);
    else adminClearAttr(button, 'title');
  }
}

function adminClearAttr(node, name) {
  if (!node) return;
  if (typeof node.removeAttribute === 'function') node.removeAttribute(name);
  else if (node.attrs) delete node.attrs[name];
}

const ADMIN_TITLE_UNKNOWN_TEXT = 'Неизвестно, записалось ли название. Нажмите «Сохранить» ещё раз: это будет та же запись, без второй правки.';
const ADMIN_ALIAS_UNKNOWN_TEXT = 'Неизвестно, записался ли вариант. Нажмите «Добавить вариант» ещё раз: это будет та же запись, без второй правки.';
function adminTitleUnknownText(command) { return command.effect === 'add_alias' ? ADMIN_ALIAS_UNKNOWN_TEXT : ADMIN_TITLE_UNKNOWN_TEXT; }

function adminTitleRequestId(){return globalThis.crypto&&crypto.randomUUID?crypto.randomUUID():'film-title-'+Date.now()+'-'+Math.random().toString(36).slice(2);}
// No proof either way: the same command must be kept and sent again.
function adminTitleUnknown(response){return response.error==='network'||response.status>=500&&response.error!=='writes_held';}
function adminTitleRefusalText(reason){
 if(reason==='version_conflict')return 'Название этого фильма уже изменилось. Проверьте и нажмите «Сохранить» ещё раз.';
 if(reason==='invalid_title')return 'Такое название не подходит: нужна одна строка до 200 знаков. Название не изменено.';
 if(reason==='missing_film'||reason==='film_mismatch'||reason==='ambiguous_review_subject')return 'Сейчас изменить название этого фильма нельзя. Название не изменено.';
 if(reason==='writes_held')return 'Запись сейчас приостановлена. Название не изменено, повторите позже.';
 return 'Записать не удалось. Название не изменено.';
}

function adminRestoreTitleAttempt(form, kept) {
  if (!form || !kept || !kept.requestId) return;
  const input = adminTitleInput(form, kept.effect);
  if (input) input.value = kept.value || '';
  delete form.dataset.busy;
  form.dataset.requestId = kept.requestId;
  const result = form.querySelector('[data-title-result]');
  if (result) result.textContent = adminTitleUnknownText(kept);
  adminTitleSync(form);
}

// A 503 readback_failed can follow a put that already landed. The reread proves the save only when
// the audit carries this requestId, an after-token and the preferred title.
function adminTitleReviewLanded(kept, view) {
  const entity = view && view.entity;
  const review = entity && entity.titleReview;
  if (!kept || typeof kept.requestId !== 'string' || !kept.requestId || !review) return false;
  const entry = (review.reviews || []).find(item => item && item.requestId === kept.requestId);
  if (!entry || !entry.version || typeof entry.version.after !== 'string' || !entry.version.after) return false;
  if (kept.effect === 'add_alias') {
    return entry.effect === 'alias_added' && !!entry.to && entry.to.value === kept.value && (entity.aliases || []).some(alias => alias && alias.value === kept.value);
  }
  if (entry.effect === 'alias_added') return false;
  const preferred = entity.preferred || (review.preferred && review.preferred.value);
  return preferred === kept.value;
}

function adminUrlMatches(kind, ids) {
  if (typeof window === 'undefined' || !window.location) return true;
  let state;
  try { state = adminState(); } catch { return true; }
  if (!state || state.kind !== kind || !state.id) return false;
  return ids.indexOf(state.id) !== -1;
}

function adminViewMatchesRecord(view, kind, ids) {
  if (!view || view.mode !== 'ready') return false;
  if (view.kind && view.kind !== kind) return false;
  if (view.id && ids.indexOf(view.id) === -1) return false;
  const entity = view.entity;
  if (!entity) return true;
  if (entity.id && ids.indexOf(entity.id) === -1) return false;
  if (entity.storedId && ids.indexOf(entity.storedId) === -1) return false;
  return true;
}

// A readback that returns after the owner has opened another record must not paint this command
// onto that record. The command stays until its own card is on screen.
function adminFormNavIds(form) {
  const raw = form && form.dataset && form.dataset.navIds;
  return raw ? raw.split(' ').filter(Boolean) : [];
}

function adminTitleSurface(kept) {
  const pending = adminTitlePending;
  if (!pending || !kept || pending.command.requestId !== kept.requestId || pending.storedId !== (kept.storedId || pending.storedId)) return null;
  const detail = document.querySelector('#admin-detail');
  const form = detail && detail.querySelector('[data-title-review]');
  if (!form || form.dataset.storedId !== pending.storedId) return null;
  if (kept.filmId && form.dataset.filmId && form.dataset.filmId !== kept.filmId) return null;
  const ids = [pending.storedId, form.dataset.filmId, kept.filmId].concat(adminFormNavIds(form)).filter(Boolean);
  if (!adminUrlMatches('film', ids)) return null;
  return form;
}

function adminFinishUnknownTitle(kept, view) {
  const form = adminTitleSurface(kept);
  if (!form) return;
  const ids = [form.dataset.storedId, form.dataset.filmId, kept.filmId].concat(adminFormNavIds(form)).filter(Boolean);
  if (!adminViewMatchesRecord(view, 'film', ids)) return;
  // A canonical card is only the same card when the read now proves the same canonical Film; another Film's detail never paints this command's result.
  if (form.dataset.canonicalId && !(view.canonicalDetail && view.canonicalDetail.filmId === form.dataset.canonicalId)) return;
  const result = form.querySelector('[data-title-result]');
  if (adminTitleReviewLanded(kept, view)) {
    adminTitleDrop();
    delete form.dataset.requestId;
    const input = adminTitleInput(form, kept.effect);
    if (kept.effect === 'add_alias' && input && adminTitleTyped(form, kept.effect) === kept.value) input.value = '';
    adminTitleSync(form);
    if (result) {
      result.textContent = kept.effect === 'add_alias' ? 'Вариант добавлен.' : 'Название сохранено.';
    }
    return;
  }
  // Text typed over the sent one is the owner's newer choice: the old command is not repeated over it.
  const typed = adminTitleTyped(form, kept.effect);
  if (typed && typed !== kept.value) {
    adminTitleDrop();
    delete form.dataset.requestId;
    adminTitleSync(form);
  } else adminRestoreTitleAttempt(form, kept);
  if (result) {
    result.textContent = adminTitleUnknownText(kept);
  }
}

// A title command in flight, by stored key: a card drawn again meanwhile stays busy.
const adminTitleFlights = new Set();
function adminTitleOnScreen(storedId) {
  const detail = document.querySelector('#admin-detail');
  const form = detail && detail.querySelector('[data-title-review]');
  return form && form.dataset.storedId === storedId ? form : null;
}
function adminTitleSay(form, text, failed) {
  const result = form && form.querySelector('[data-title-result]');
  if (!result) return;
  result.textContent = text;
  if (result.classList) result.classList.toggle('is-failed', !!failed);
}
// The removal whose outcome is unknown, by stored key: the next press on the same × sends the same command.
const adminTitleRemovals = new Map();
// «×» on an owner's variant. It touches no field: the drafts stay, and the chips are redrawn from the card read after the answer.
async function adminTitleRemove(form, value) {
  const storedId = form.dataset.storedId;
  if (form.dataset.busy === '1' || adminTitleFlights.has(storedId)) return;
  form.dataset.busy = '1';
  adminTitleFlights.add(storedId);
  adminTitleSync(form);
  adminTitleSay(form, 'Удаляем…');
  let body = adminTitleRemovals.get(storedId);
  let response = null;
  if (!body || body.value !== value) {
    // A version that was not read is not written over.
    if (!form.dataset.stale || await adminTitleRefreshSaved(form, null)) body = {filmId: form.dataset.filmId, requestId: adminTitleRequestId(), mode: 'alias', value, expectedVersion: form.dataset.version, effect: 'remove_alias'};
    else body = null;
  }
  if (body) {
    adminTitleRemovals.set(storedId, body);
    response = await adminSaveFilmTitle(storedId, body);
    if (response.ok || !adminTitleUnknown(response)) adminTitleRemovals.delete(storedId);
    if (response.ok || response.error === 'version_conflict') await adminTitleRefreshSaved(adminTitleOnScreen(storedId) || form, null);
  }
  adminTitleFlights.delete(storedId);
  const shown = adminTitleOnScreen(storedId);
  if (!shown) {
    if (!response || !response.ok) adminNote('Вариант «' + value + '» не удалён.', true);
    else adminNote('Вариант удалён: ' + value);
    return;
  }
  shown.dataset.busy = '0';
  adminTitleSync(shown);
  if (!response) return adminTitleSay(shown, 'Карточка не прочитана. Нажмите × ещё раз.', true);
  if (response.ok) return adminTitleSay(shown, 'Вариант удалён: ' + value);
  if (response.error === 'version_conflict') return adminTitleSay(shown, 'Карточка уже изменилась. Проверьте и нажмите × ещё раз.', true);
  adminTitleSay(shown, adminTitleUnknown(response) ? 'Неизвестно, удалился ли вариант. Нажмите × ещё раз: это будет та же запись, без второй правки.' : 'Удалить не удалось. Вариант остался.', true);
}
// Only an outcome of this very command releases the held one.
function adminTitleRelease(form, requestId) {
  if (form) delete form.dataset.requestId;
  if (adminTitlePending && adminTitlePending.command.requestId === requestId) adminTitleDrop();
}
// Would leaving the card lose something the owner typed on it, or an opened block of it?
function adminTitleDraftElsewhere(form) {
  if (adminTitleTyped(form, 'add_alias')) return true;
  const detail = document.querySelector('#admin-detail');
  const metadata = detail && detail.querySelector('[data-film-metadata]');
  return !!(metadata && metadata.open);
}
async function adminTitleReadCard(form) {
  const answer = await adminCall('/film-id/' + encodeURIComponent(form.dataset.canonicalId || form.dataset.filmId), {}, {});
  const built = adminCanonicalDetailView(answer);
  return {mode: 'ready', kind: 'film', entity: built.entity, canonicalDetail: built.detail};
}
// After a save or a version conflict (`kept` null) the card stays on screen: its facts are read again and written into their own nodes. A field is changed only when it still holds what it held: a draft, its
// caret and the focus stay. False when the facts were not read: the version on screen is then old, and the next press reads again first.
async function adminTitleRefreshSaved(form, kept) {
  const view = await adminTitleReadCard(form);
  if (adminTitleOnScreen(form.dataset.storedId) !== form) return true;
  const promoted = !!kept && kept.effect !== 'add_alias';
  const review = view.entity && view.entity.titleReview;
  const before = form.dataset.current || '';
  const current = review ? adminFilmCurrentTitle(review) : (promoted ? kept.value : before);
  if (review) {
    form.dataset.version = review.version;
    adminLive.entity = view.entity;
  }
  form.dataset.current = current;
  const manual = form.querySelector('[data-title-manual]');
  const typed = adminTitleTyped(form, 'promote');
  if (manual && manual.value !== current && (typed === before || (promoted && typed === kept.value))) manual.value = current;
  const alias = form.querySelector('[data-title-alias]');
  if (alias && kept && !promoted && adminTitleTyped(form, 'add_alias') === kept.value) alias.value = '';
  const detail = document.querySelector('#admin-detail');
  const heading = detail.querySelector('#admin-detail-title');
  if (heading && current) {
    heading.textContent = current;
    const original = detail.querySelector('[data-film-original]');
    if (original && original.textContent && original.textContent !== current) original.hidden = false;
    const row = document.querySelector('#admin-results [data-admin-id="' + String(form.dataset.canonicalId || form.dataset.filmId).replace(/["\\]/g, '\\$&') + '"] .pl-name');
    if (row) row.textContent = current;
  }
  const chips = detail.querySelector('[data-title-variants]');
  if (chips && review) {
    const html = adminTitleChips(review);
    chips.hidden = !html;
    chips.innerHTML = html;
  }
  const journal = detail.querySelector('.title-review-journal');
  if (journal && view.entity) journal.outerHTML = adminTitleJournal(view.entity);
  if (review) delete form.dataset.stale;
  else form.dataset.stale = '1';
  return !!review;
}
// The answer of one press. `since` is the owner's action count at the press.
async function adminTitleSettle(sentForm, storedId, kept, response, since) {
  adminTitleFlights.delete(storedId);
  let form = adminTitleOnScreen(storedId);
  if (form) form.dataset.busy = '0';
  const label = sentForm.dataset.label || kept.value;
  const lost = text => adminNote('Не сохранено («' + label + '»): ' + text, true);
  const promoted = kept.effect !== 'add_alias';
  if (response.ok) {
    const duplicate = response.body && response.body.reason === 'duplicate_alias';
    adminTitleRelease(form, kept.requestId);
    if (duplicate || (response.body && response.body.changed === false && !response.body.idempotent)) {
      adminTitleSync(form);
      adminTitleSay(form, duplicate ? 'Такой вариант уже есть.' : 'Это название уже сохранено.');
      return;
    }
    const saved = promoted ? 'Сохранено: ' + kept.value : 'Вариант добавлен: ' + kept.value;
    const ids = [kept.filmId, sentForm.dataset.canonicalId].concat(adminFormNavIds(sentForm)).filter(Boolean);
    let next = promoted ? adminMissingDrop(ids) : null;
    if (next && next.then) {
      // The next page is being read: the sent version must not go out again meanwhile.
      if (form) { form.dataset.busy = '1'; adminTitleSync(form); }
      next = await next;
      form = adminTitleOnScreen(storedId);
      if (form) form.dataset.busy = '0';
    }
    if (!form) return adminNote(saved);
    if (next && form === sentForm && since === adminTouched && !adminState().q && !adminTitleDraftElsewhere(form)) {
      adminNote(saved);
      return adminOpenFilm(next.id);
    }
    // Until the new version is read, the old one must not be sent.
    form.dataset.busy = '1';
    adminTitleSync(form);
    await adminTitleRefreshSaved(form, kept);
    form.dataset.busy = '0';
    adminTitleSay(form, promoted ? 'Название сохранено.' : 'Вариант добавлен.');
    adminTitleSync(form);
    return;
  }
  const unknown = adminTitleUnknown(response);
  const text = !unknown ? adminTitleRefusalText(response.error) : response.error === 'network' ? 'Нет ответа от сервера. Нажмите ту же кнопку ещё раз: это будет та же запись, без второй правки.' : adminTitleUnknownText(kept);
  if (!form) {
    if (!unknown) adminTitleRelease(null, kept.requestId);
    lost(text);
    return;
  }
  const edited = adminTitleTyped(form, kept.effect) !== kept.value;
  if (edited || !unknown) adminTitleRelease(form, kept.requestId);
  if (response.error === 'version_conflict') {
    form.dataset.busy = '1';
    adminTitleSync(form);
    await adminTitleRefreshSaved(form, null);
    form.dataset.busy = '0';
  }
  adminTitleSync(form);
  adminTitleSay(form, edited && unknown ? 'Поле изменено. Отправьте ещё раз.' : text, true);
  if (response.error === 'readback_failed' && !edited) adminFinishUnknownTitle(kept, await adminTitleReadCard(form));
}

function adminBindTitleReview(detail) {
  const form = detail && detail.querySelector ? detail.querySelector('[data-title-review]') : null;
  if (!form) return;
  const edited = () => {
    // While a request is in flight its command stays held, so its outcome is still reported.
    if (form.dataset.busy === '1') return adminTitleSync(form);
    delete form.dataset.requestId;
    adminTitleDrop();
    adminTitleSay(form, '');
    adminTitleSync(form);
  };
  form.addEventListener('input', edited);
  // A variant only fills the field: «Сохранить» makes it the title.
  form.addEventListener('click', event => {
    const cross = event.target && event.target.closest ? event.target.closest('[data-title-remove]') : null;
    if (cross) return void adminTitleRemove(form, cross.getAttribute('data-title-remove'));
    const chip = event.target && event.target.closest ? event.target.closest('[data-title-variant]') : null;
    const input = chip && adminTitleInput(form, 'promote');
    if (!input) return;
    input.value = chip.getAttribute('data-title-variant');
    edited();
    if (!adminNarrow()) input.focus();
  });
  const kept = adminTitlePending && adminTitleFrozen(form.dataset.storedId, adminTitlePending.command.requestId);
  if (adminTitleFlights.has(form.dataset.storedId)) {
    form.dataset.busy = '1';
    adminTitleSay(form, 'Записываем…');
    adminTitleSync(form);
  } else if (kept) adminRestoreTitleAttempt(form, kept);
  else adminTitleSync(form);
  const send = effect => {
    const storedId = form.dataset.storedId;
    if (form.dataset.busy === '1' || adminTitleFlights.has(storedId)) return;
    if (form.dataset.stale) return reread(effect);
    let body = adminTitleFrozen(storedId, form.dataset.requestId);
    if (!body || body.effect !== effect) {
      const blocked = adminTitleBlocked(form, effect);
      if (blocked) return adminTitleSay(form, blocked, true);
      body = {filmId: form.dataset.filmId, requestId: adminTitleRequestId(), mode: 'manual', value: adminTitleTyped(form, effect), expectedVersion: form.dataset.version, effect};
      adminTitleHold(storedId, body);
      body = adminTitleFrozen(storedId, body.requestId);
    }
    form.dataset.requestId = body.requestId;
    form.dataset.busy = '1';
    adminTitleFlights.add(storedId);
    adminTitleSync(form);
    adminTitleSay(form, 'Записываем…');
    const kept = JSON.parse(JSON.stringify(body));
    const since = adminTouched;
    adminSaveFilmTitle(storedId, body).then(response => adminTitleSettle(form, storedId, kept, response, since));
  };
  // The version on screen is old: read the card, then send. A title changed elsewhere is shown first and not overwritten.
  const reread = async effect => {
    const shown = form.dataset.current || '';
    form.dataset.busy = '1';
    adminTitleSync(form);
    adminTitleSay(form, 'Читаем карточку…');
    const read = await adminTitleRefreshSaved(form, null);
    form.dataset.busy = '0';
    if (adminTitleOnScreen(form.dataset.storedId) !== form) return;
    adminTitleSync(form);
    if (!read) return adminTitleSay(form, 'Карточка не прочитана. Нажмите кнопку ещё раз.', true);
    if ((form.dataset.current || '') !== shown) return adminTitleSay(form, adminTitleRefusalText('version_conflict'), true);
    send(effect);
  };
  // Enter sends the field it was pressed in.
  form.addEventListener('submit', event => {
    event.preventDefault();
    send('promote');
  });
  const add = form.querySelector('[data-title-add]');
  if (add) add.addEventListener('click', () => send('add_alias'));
  const alias = form.querySelector('[data-title-alias]');
  if (alias) alias.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    send('add_alias');
  });
}


// The current preferred text is always a choice, including a provisional Wikidata name. Every
// other radio still needs a Russian mark: owner or dictionary authority/source, an explicit
// language "ru", or previousPreferred. Script is not a language. The full option list stays
// on the record. Showing the current name does not store another alias.
function adminNameCurrentValue(review) {
  const value = review && review.preferred && review.preferred.value;
  return typeof value === 'string' && value.trim() ? value : '';
}

function adminNameRussian(option, review) {
  const provenance = option && option.provenance;
  if (provenance && typeof provenance === 'object') {
    if (provenance.previousPreferred === true) return true;
    if (provenance.authority === 'owner' || provenance.authority === 'dictionary') return true;
    if (provenance.source === 'owner' || provenance.source === 'dictionary') return true;
    if (provenance.language === 'ru') return true;
  }
  const preferred = option && option.preferred && review && review.preferred;
  if (!preferred) return false;
  return preferred.source === 'dictionary' || preferred.source === 'owner' || preferred.authority === 'dictionary' || preferred.authority === 'owner';
}

function adminNameChoices(review) {
  const current = adminNameCurrentValue(review);
  const out = [];
  const seen = new Set();
  const push = option => {
    if (!option || !option.value || seen.has(option.value)) return;
    seen.add(option.value);
    out.push(option);
  };
  if (current) push({value: current, origin: 'preferred', preferred: true});
  for (const option of (review && review.options) || []) {
    if (option && option.value === current) {
      if (out.length && out[0].value === current) out[0] = option;
      continue;
    }
    if (adminNameRussian(option, review)) push(option);
  }
  return out;
}

function adminNameForm(record) {
  const review = record.nameReview;
  if (!review || !review.version) return '';
  const current = adminNameCurrentValue(review);
  const russian = adminNameChoices(review);
  const options = russian.map(option => {
    const isCurrent = option.value === current;
    const mark = isCurrent ? ' · текущее предпочтительное' : (option.provenance && option.provenance.previousPreferred ? ' · было предпочтительным' : '');
    return `<label class="admin-name-option"><input type="radio" name="person-name-alias" value="${adminEscape(option.value)}"> <span>${adminEscape(option.value)}</span> <small class="muted">${adminEscape(option.origin || '')}${mark}</small></label>`;
  }).join('');
  const folded = (review.options || []).map(option => `<li>${adminEscape(option.value)} · ${adminEscape(option.origin || '')} ${adminProvenance(option.provenance)}</li>`).join('');
  const audit = (review.reviews || []).map(entry => {
    const when = adminMadridWhen(entry.at);
    return `<li>${when ? adminEscape(when) + ' · ' : ''}${adminEscape(entry.mode || '')} · ${adminEscape(entry.from?.value || '—')} → ${adminEscape(entry.to?.value || '')}${entry.linkedFrom ? ' · из ' + adminEscape(entry.linkedFrom) : ''}</li>`;
  }).join('');
  const preferred = review.preferred || {};
  const roleInputs = (review.collisions || []).map(item => `<label class="admin-name-option"><input type="checkbox" name="person-name-role" value="${adminEscape(item.id)}" data-version="${adminEscape(item.version || '')}"${item.linked ? ' checked disabled' : ''}> <span>${adminEscape(item.original || item.id)}</span> <small class="muted">${adminEscape(item.id)} · ${adminEscape(item.reason || '')}${item.linked ? ' · уже связано' : ''}</small></label>`).join('');
  const roleField = roleInputs ? `<fieldset><legend>Тот же человек в другой роли</legend><p class="muted">Связь записывается только кнопкой «Сделать предпочтительным».</p><div class="admin-name-options">${roleInputs}</div></fieldset>` : '';
  const roleBlockLive = (review.collisions || []).length > 4 ? `<details class="admin-name-more"><summary>Тот же человек в другой роли (${review.collisions.length})</summary>${roleField}</details>` : roleField;
  return `<form id="admin-name-form" class="admin-name-form" data-person-id="${adminEscape(record.id)}"><h3>Имя</h3><p class="admin-name-current">Сейчас: <b>${adminEscape(preferred.value || 'нет')}</b></p><p class="admin-name-current">Оригинал: <b>${adminEscape(review.original || record.original || 'нет')}</b></p><p class="muted">«Добавить вариант» не меняет предпочтительное имя. «Сделать предпочтительным» меняет его в фильмах и поиске.</p>${options ? `<fieldset><legend>Варианты</legend><div class="admin-name-options">${options}</div></fieldset>` : '<p class="muted">Нет варианта с подтверждённым русским происхождением. Введите имя.</p>'}<label>Вариант<input id="admin-name-manual" name="person-name-manual" type="text" maxlength="200" autocomplete="off" spellcheck="true"></label><p id="admin-name-preview" class="admin-name-preview" aria-live="polite" hidden></p><label>Пояснение, необязательно<textarea id="admin-name-basis" name="person-name-basis" maxlength="500" rows="2"></textarea></label>${roleBlockLive}<details class="admin-name-more"><summary>Остальные варианты и происхождение</summary>${folded ? `<ul>${folded}</ul>` : '<p class="muted">Других вариантов нет.</p>'}</details>${audit ? `<details class="admin-name-more"><summary>Журнал</summary><ul>${audit}</ul></details>` : ''}<p id="admin-name-status" class="admin-name-status" role="status" tabindex="-1"></p><div class="admin-name-actions"><button type="submit" data-name-add data-name-effect="add_alias" aria-pressed="false">Добавить вариант</button><button type="submit" data-name-promote data-name-effect="promote" aria-pressed="false">Сделать предпочтительным</button></div></form>`;
}

function adminNameRequestId() {
  return globalThis.crypto && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : 'person-name-' + Date.now();
}

// The command that was posted and whose outcome is still unknown. A refresh may replace the card
// and its version tokens; the retry posts this object, not a command rebuilt from the new card.
var adminNamePending = null;

function adminNameHold(personId, command) {
  adminNamePending = {personId, command: JSON.parse(JSON.stringify(command))};
}

function adminNameDrop() {
  adminNamePending = null;
}

function adminNameFrozen(personId, requestId) {
  const pending = adminNamePending;
  if (!pending || pending.personId !== personId || !requestId || pending.command.requestId !== requestId) return null;
  return pending.command;
}

function adminNameChosen(form) {
  const manualNode = form.querySelector('#admin-name-manual');
  const selected = form.querySelector('input[name="person-name-alias"]:checked');
  const manual = manualNode ? manualNode.value.replace(/\s+/g, ' ').trim() : '';
  return manual || (selected && selected.value) || '';
}

function adminNameCurrentText(record) {
  const value = record && record.nameReview && record.nameReview.preferred && record.nameReview.preferred.value;
  return value || 'нет';
}

function adminNameBlocked(form, record, effect) {
  const manualNode = form.querySelector('#admin-name-manual');
  const manual = manualNode ? manualNode.value.replace(/\s+/g, ' ').trim() : '';
  const selected = form.querySelector('input[name="person-name-alias"]:checked');
  const next = manual || (selected && selected.value) || '';
  if (!next) return 'Введите вариант или выберите его.';
  const current = adminNameCurrentText(record);
  if (effect === 'promote') return next === current ? 'Это уже предпочтительное имя.' : '';
  if (!manual && selected) return 'Этот вариант уже есть. «Добавить вариант» ничего не запишет.';
  if (manual === current) return 'Это уже предпочтительное имя. Новой записи нет.';
  return '';
}

function adminNamePreviewText(form, record, effect) {
  if (adminNameBlocked(form, record, effect)) return '';
  const next = adminNameChosen(form);
  const current = adminNameCurrentText(record);
  if (effect === 'promote') return 'Сейчас: ' + current + ' → Станет: ' + next + '. Новое имя появится в фильмах и поиске.';
  return 'Сейчас: ' + current + ' → Станет: ' + current + '. Добавится вариант «' + next + '». Предпочтительное имя не изменится.';
}

function adminNameSync(form, record) {
  if (!form) return;
  const box = form.querySelector('#admin-name-preferred');
  const add = form.querySelector('[data-name-add]');
  const promote = form.querySelector('[data-name-promote]');
  if (!add && !promote) {
    const prefer = !!(box && box.checked);
    for (const input of form.querySelectorAll('input[name="person-name-role"]')) input.disabled = !prefer;
    const preview = form.querySelector('#admin-name-preview');
    if (!preview) return;
    const next = adminNameChosen(form);
    const current = adminNameCurrentText(record);
    if (!prefer || !next) {
      preview.hidden = true;
      preview.textContent = '';
      return;
    }
    preview.hidden = false;
    preview.textContent = 'Сейчас: ' + current + ' → Станет: ' + next + '. Новое имя появится в фильмах и поиске.';
    return;
  }
  const addBlocked = adminNameBlocked(form, record, 'add_alias');
  const promoteBlocked = adminNameBlocked(form, record, 'promote');
  const frozen = !!(form.dataset.requestId && record && adminNameFrozen(record.id, form.dataset.requestId));
  if (add) {
    add.disabled = !frozen && !!addBlocked;
    if (addBlocked) add.setAttribute('title', addBlocked);
    else adminClearAttr(add, 'title');
    add.setAttribute('aria-pressed', form.dataset.intent === 'add_alias' ? 'true' : 'false');
  }
  if (promote) {
    promote.disabled = !frozen && !!promoteBlocked;
    if (promoteBlocked) promote.setAttribute('title', promoteBlocked);
    else adminClearAttr(promote, 'title');
    promote.setAttribute('aria-pressed', form.dataset.intent === 'promote' ? 'true' : 'false');
  }
  const preview = form.querySelector('#admin-name-preview');
  if (!preview) return;
  const armed = form.dataset.intent === 'add_alias' || form.dataset.intent === 'promote' ? adminNamePreviewText(form, record, form.dataset.intent) : '';
  const text = armed || adminNamePreviewText(form, record, 'promote') || adminNamePreviewText(form, record, 'add_alias');
  preview.hidden = !text;
  preview.textContent = text;
}

function adminNameSubmitEffect(event, form) {
  const submitter = event && event.submitter;
  const fromButton = submitter && typeof submitter.getAttribute === 'function' ? submitter.getAttribute('data-name-effect') : '';
  if (fromButton) return fromButton;
  if (form.dataset && form.dataset.intent) return form.dataset.intent;
  const box = form.querySelector('#admin-name-preferred');
  if (box) return box.checked ? 'promote' : 'add_alias';
  const manual = form.querySelector('#admin-name-manual');
  if (manual && manual.value.replace(/\s+/g, ' ').trim()) return 'add_alias';
  return '';
}

function adminNameCommand(form, record, requestId, effect) {
  const manual = form.querySelector('#admin-name-manual').value.replace(/\s+/g, ' ').trim();
  const selected = form.querySelector('input[name="person-name-alias"]:checked');
  const basis = form.querySelector('#admin-name-basis').value.trim();
  const box = form.querySelector('#admin-name-preferred');
  const buttons = form.querySelector('[data-name-add]');
  if (!manual && !selected) return {error: 'Введите вариант или выберите его.'};
  let explicit = !!box || !!buttons;
  let prefer;
  if (buttons) {
    if (effect !== 'promote' && effect !== 'add_alias') return {error: 'Выберите «Добавить вариант» или «Сделать предпочтительным».'};
    prefer = effect === 'promote';
  } else {
    prefer = explicit ? box.checked === true : effect === 'add_alias' ? false : true;
    if (!explicit && effect === 'add_alias') explicit = true;
  }
  const blocked = buttons ? adminNameBlocked(form, record, prefer ? 'promote' : 'add_alias') : '';
  if (blocked) return {error: blocked};
  const roles = prefer ? [...form.querySelectorAll('input[name="person-name-role"]:checked')].map(input => ({id: input.value, expectedVersion: input.getAttribute('data-version')})) : [];
  const command = {personId: record.id, requestId, mode: manual ? 'manual' : 'alias', value: manual || selected.value, expectedVersion: record.nameReview.version, ...(basis ? {basis} : {}), ...(roles.length ? {roles} : {})};
  if (explicit) command.effect = prefer ? 'promote' : 'add_alias';
  return {command};
}

function adminNameRetryText(kept) {
  const value = kept && typeof kept.value === 'string' ? kept.value : '';
  const head = 'Неизвестно, записалось ли имя. Повторите отправку: это будет та же запись, без второй правки.';
  if (kept && kept.effect === 'add_alias') return head + ' Она только добавит вариант «' + value + '». Предпочтительное имя не изменится.';
  return head + ' Она сделает предпочтительным «' + value + '».';
}

function adminRestoreNameAttempt(form, kept) {
  if (!form || !kept || !kept.requestId) return;
  const manual = form.querySelector('#admin-name-manual');
  const basis = form.querySelector('#admin-name-basis');
  if (basis) basis.value = kept.basis || '';
  let shown = false;
  if (kept.mode === 'alias') {
    for (const choice of form.querySelectorAll('input[name="person-name-alias"]')) {
      choice.checked = choice.value === kept.value;
      if (choice.checked) shown = true;
    }
  }
  // A radio that the refresh removed is not a cancelled command. The variant field shows that
  // value, and the retry still posts the original command until the owner edits the form.
  if (manual) manual.value = shown ? '' : (kept.value || '');
  const wanted = new Set((kept.roles || []).map(role => role.id));
  for (const box of form.querySelectorAll('input[name="person-name-role"]')) box.checked = wanted.has(box.value);
  const prefer = form.querySelector('#admin-name-preferred');
  // A command that omits effect is the historical promote. The armed button is that same effect.
  if (prefer) prefer.checked = kept.effect !== 'add_alias';
  form.dataset.intent = kept.effect === 'add_alias' ? 'add_alias' : 'promote';
  form.dataset.requestId = kept.requestId;
  const result = form.querySelector('#admin-name-status');
  if (result) result.textContent = adminNameRetryText(kept);
  adminNameSync(form, adminLive.entity);
}

// A 503 readback_failed can follow a put that already landed. The reread proves it only when the
// primary audit carries this requestId and every requested role id is linked. The preferred text
// is not that proof: a link-only command can leave the name unchanged on a card that never stored
// the link. Anything short of that proof keeps the same command.
function adminNameReviewLanded(kept, view) {
  const review = view && view.entity && view.entity.nameReview;
  if (!kept || typeof kept.requestId !== 'string' || !kept.requestId || !review) return false;
  const entry = (review.reviews || []).find(item => item && item.requestId === kept.requestId && item.linkedFrom == null);
  if (!entry) return false;
  const linked = new Set((review.roleLinks || []).map(link => link && link.id).filter(id => typeof id === 'string'));
  const wanted = Array.isArray(kept.roles) ? kept.roles.map(role => role && role.id).filter(id => typeof id === 'string') : [];
  return wanted.every(id => linked.has(id));
}

function adminNameSurface(kept) {
  const detail = document.querySelector('#admin-detail');
  const form = detail && detail.querySelector('#admin-name-form');
  if (!form || !kept) return null;
  const personId = kept.personId || (adminNamePending && adminNamePending.command.requestId === kept.requestId ? adminNamePending.personId : '');
  if (form.dataset.personId) {
    if (!personId || form.dataset.personId !== personId) return null;
    if (!adminUrlMatches('person', [personId])) return null;
    return form;
  }
  return form;
}

function adminFinishUnknownName(kept, view) {
  const form = adminNameSurface(kept);
  if (!form) return;
  if (form.dataset.personId && !adminViewMatchesRecord(view, 'person', [form.dataset.personId])) return;
  const result = form.querySelector('#admin-name-status');
  if (adminNameReviewLanded(kept, view)) {
    adminNameDrop();
    delete form.dataset.requestId;
    if (result) {
      result.textContent = kept.effect === 'add_alias' ? 'Вариант записан. Предпочтительное имя не изменилось.' : 'Имя записано. Карточка сверена.';
      if (typeof result.focus === 'function') result.focus();
    }
    return;
  }
  if (form) adminRestoreNameAttempt(form, kept);
  if (result) {
    result.textContent = adminNameRetryText(kept);
    if (typeof result.focus === 'function') result.focus();
  }
}

function onAdminNameFocus(event) {
  const target = event.target;
  if (!target || typeof target.getAttribute !== 'function') return;
  const effect = target.getAttribute('data-name-effect');
  if (!effect) return;
  const form = target.closest ? target.closest('#admin-name-form') : null;
  if (!form || !form.dataset) return;
  const personId = form.dataset.personId || (adminLive.entity && adminLive.entity.id);
  const pending = adminNameFrozen(personId, form.dataset.requestId);
  if (pending) {
    form.dataset.intent = pending.effect === 'add_alias' ? 'add_alias' : 'promote';
    adminNameSync(form, adminLive.entity);
    return;
  }
  form.dataset.intent = effect;
  adminNameSync(form, adminLive.entity);
}

function onAdminNameEdit(event) {
  const target = event.target;
  const form = target && target.id === 'admin-name-form' ? target : target && target.closest ? target.closest('#admin-name-form') : null;
  if (!form || !form.dataset) return;
  const effect = target && typeof target.getAttribute === 'function' ? target.getAttribute('data-name-effect') : '';
  const named = target && (target.name || (typeof target.getAttribute === 'function' ? target.getAttribute('name') : ''));
  if (effect) form.dataset.intent = effect;
  else if (target && target.id === 'admin-name-manual' && form.dataset.intent !== 'promote') form.dataset.intent = 'add_alias';
  else if (named === 'person-name-alias') {
    const manual = form.querySelector('#admin-name-manual');
    if (manual) manual.value = '';
    form.dataset.intent = target.value !== adminNameCurrentText(adminLive.entity) ? 'promote' : '';
  }
  delete form.dataset.requestId;
  adminNameDrop();
  adminNameSync(form, adminLive.entity);
}

async function onAdminNameSubmit(event) {
  const form = event.target && event.target.id === 'admin-name-form' ? event.target : null;
  if (!form) return;
  event.preventDefault();
  const status = form.querySelector('#admin-name-status');
  const buttons = [...form.querySelectorAll('button[type="submit"]')];
  const button = buttons[0] || form.querySelector('button[type="submit"]');
  const entity = adminLive.entity;
  if (!entity || !entity.nameReview) return;
  const effect = adminNameSubmitEffect(event, form);
  let command = adminNameFrozen(entity.id, form.dataset.requestId);
  if (!command) {
    const requestId = form.dataset.requestId || adminNameRequestId();
    const built = adminNameCommand(form, entity, requestId, effect);
    if (built.error) {status.textContent = built.error; return;}
    command = built.command;
    adminNameHold(entity.id, command);
  }
  form.dataset.requestId = command.requestId;
  for (const item of buttons) item.disabled = true;
  if (button && !buttons.length) button.disabled = true;
  status.textContent = 'Сохраняем…';
  const kept = JSON.parse(JSON.stringify(command));
  const result = await adminPost('/people/'+encodeURIComponent(command.personId)+'/name-review', command);
  for (const item of buttons) item.disabled = false;
  if (button && !buttons.length) button.disabled = false;
  if (result.ok) {
    const duplicate = result.body && result.body.reason === 'duplicate_alias';
    const unchanged = result.body && result.body.changed === false && !result.body.idempotent;
    if (duplicate || unchanged) {
      adminNameDrop();
      delete form.dataset.requestId;
      status.textContent = duplicate ? 'Такой вариант уже есть. Новой записи нет.' : 'Имя уже такое. Новой записи нет.';
      if (typeof status.focus === 'function') status.focus();
      return;
    }
    status.textContent = 'Сверяю карточку.';
    const view = await onAdminRefresh();
    if (!adminNameFrozen(entity.id, kept.requestId)) return;
    adminFinishUnknownName(kept, view);
    return;
  }
  const stillPending = adminNameFrozen(entity.id, command.requestId);
  if (!stillPending) {
    status.textContent = 'Поле изменено. Эта карточка больше не повторяет прошлую отправку. Отправьте имя ещё раз.';
    if (typeof status.focus === 'function') status.focus();
    return;
  }
  if (result.error === 'network') {
    status.textContent = 'Нет ответа от сервера. Можно повторить: это будет та же запись, без второй правки.';
    if (typeof status.focus === 'function') status.focus();
    return;
  }
  if (result.status === 503 && result.error === 'readback_failed') {
    const kept = JSON.parse(JSON.stringify(command));
    status.textContent = 'Неизвестно, записалось ли имя. Сверяю карточку.';
    if (typeof status.focus === 'function') status.focus();
    const view = await onAdminRefresh();
    if (!adminNameFrozen(entity.id, command.requestId)) return;
    adminFinishUnknownName(kept, view);
    return;
  }
  if (!result.ok) {
    if (!adminNameCommitUnknown(result)) {
      delete form.dataset.requestId;
      adminNameDrop();
    }
    status.textContent = adminNameCommitUnknown(result) ? adminNameRetryText(command) : adminErrorText(result.error);
    if (typeof status.focus === 'function') status.focus();
  }
}


function adminShow(view, state) {
  adminLive.entity = view.entity || null;
  const error = document.querySelector('#admin-error');
  const empty = document.querySelector('#admin-empty');
  const results = document.querySelector('#admin-results');
  const resultsSection = results.closest ? results.closest('section') : null;
  document.querySelector('#admin-loading').hidden = true;
  error.hidden = view.mode !== 'error';
  error.textContent = view.mode === 'error' ? adminErrorText(view.error) : '';
  const showResults = view.mode === 'ready';
  adminLive.resultsReady = showResults;
  if (resultsSection) resultsSection.hidden = !showResults;
  if (!showResults) {
    empty.hidden = true;
    results.innerHTML = '';
    adminDetail(view);
    return;
  }
  const html = state.view === 'people' ? adminPersonGroup(view.personCanonical, adminLive.next.person, state) : adminGroup('film', view.filmResults, adminLive.next.film, state);
  // Without a search each section shows its list of records without a Russian title or name in place of the whole catalogue.
  const list = document.querySelector('#admin-results-list');
  if (list) list.hidden = !state.q;
  const partial = view.partial && view.partial.detail ? `<p class="muted" role="status" data-admin-partial>Карточка не прочитана: ${adminEscape(adminErrorText(view.partial.detail))}</p>` : '';
  empty.hidden = Boolean(html);
  results.innerHTML = partial + html;
  adminDetail(view);
}

const ADMIN_CHROME = {
  films: {
    section: 'Фильмы',
    description: 'Страница владельца: поиск фильмов по всему каталогу и карточка фильма. Название по-русски записывается кнопкой «Сохранить».',
    search: 'Название фильма',
    empty: 'Такого фильма нет.',
  },
  people: {
    section: 'Люди',
    description: 'Страница владельца: поиск людей по всему каталогу и карточка человека. Русское имя записывается по нажатию «Сохранить».',
    search: 'Имя человека',
    empty: 'Никого не нашлось.',
  },
  health: {
    section: 'Здоровье данных',
    description: 'Страница владельца: ограниченное чтение текущей программы: что требует внимания и какие источники эта страница не читает. Чтение ничего не меняет.',
  },
};

function adminApplyChrome(view) {
  const root = document.documentElement;
  if (root && root.classList) {
    root.classList.toggle('admin-is-health', view === 'health');
    root.classList.toggle('admin-is-catalog', view !== 'health');
    root.classList.toggle('admin-is-people', view === 'people');
  }
  const chrome = ADMIN_CHROME[view];
  PageTitle.set(PageTitle.admin(chrome.section));
  const meta = document.querySelector('meta[name="description"]');
  if (meta) meta.setAttribute('content', chrome.description);
  const section = document.querySelector('#admin-health');
  if (section) section.setAttribute('aria-labelledby', view === 'health' ? 'admin-health-page-title' : 'admin-health-title');
  const search = document.querySelector('#admin-search');
  if (search && search.setAttribute && chrome.search) {
    search.setAttribute('placeholder', chrome.search);
    search.setAttribute('aria-label', 'Найти: ' + chrome.search.toLowerCase());
  }
  const empty = document.querySelector('#admin-empty-text');
  if (empty && chrome.empty) empty.textContent = chrome.empty;
}

function adminShowView(view) {
  adminApplyChrome(view);
  const health = document.querySelector('#admin-health');
  const catalog = document.querySelector('#admin-catalog');
  health.hidden = view !== 'health';
  catalog.hidden = view === 'health';
  const snapshot = document.querySelector('#admin-snapshot');
  if (snapshot && view !== 'health') snapshot.hidden = true;
  for (const name of ['films', 'people', 'health']) {
    const link = document.querySelector('#admin-view-' + name);
    if (link) link.setAttribute('aria-current', view === name ? 'page' : 'false');
  }
}

const adminHealth = {seq: 0, pending: null, body: null};

// One GET /api/admin/health, a live read of the run published now (no pin, ADR 0273). The last answer stays on screen while the next one loads.
function adminRenderHealth() {
  const seq = ++adminHealth.seq;
  healthState('loading');
  const pending = adminCall('/health', {}, {}).then(result => {
    if (seq !== adminHealth.seq) return result;
    if (!result.ok) {
      healthState('error', adminErrorText(result.error));
      return result;
    }
    adminHealth.body = result.body;
    const line = document.querySelector('#admin-snapshot-text');
    if (line && result.body.filmRead) line.textContent = 'Поколение ' + String(result.body.filmRead.runId || '').slice(0, 8) + ' · прочитано ' + adminDate(result.body.filmRead.readAt) + '.';
    const banner = document.querySelector('#admin-snapshot');
    if (banner && result.body.filmRead) banner.hidden = false;
    banner?.setAttribute('data-admin-skew', 'false');
    healthState('ready');
    renderAdminHealth(result.body);
    return result;
  });
  adminHealth.pending = pending;
  return pending;
}

function onAdminHealthRefresh() {
  return adminRenderHealth();
}

// Every render reads the section's list from its first page, and the opened record.
function adminRender() {
  const state = adminState();
  adminLive.state = state;
  adminShowView(state.view);
  if (typeof adminDuplicatesSync === 'function') adminDuplicatesSync(state);
  if (typeof adminNamelessSync === 'function') adminNamelessSync(state);
  if (typeof adminMissingSync === 'function') adminMissingSync(state);
  if (state.view === 'health') {
    const pending = adminRenderHealth();
    adminLive.pending = pending;
    return pending;
  }
  if (!state.id) adminDismissDetail();
  const seq = ++adminLive.seq;
  if (adminLive.controller) adminLive.controller.abort();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  adminLive.controller = controller;
  const search = document.querySelector('#admin-search');
  if (search.value !== state.q) search.value = state.q;
  document.querySelector('#admin-loading').hidden = false;
  const pending = loadAdminLive(state, {signal: controller ? controller.signal : undefined}).then(view => {
    if (seq !== adminLive.seq || view.mode === 'aborted') return view;
    if (view.mode === 'ready') {
      adminLive.next = {film: view.filmNext, person: view.personNext};
      adminLive.nextKey = view.canonicalKey || null;
      adminLive.shownFilms = view.filmResults.slice();
      adminLive.nextPersonKey = view.personCanonical ? adminPersonKey(state) : null;
      adminLive.person = view.personCanonical || null;
      adminLive.personFilms = view.personDetail ? {segment: state.id, detail: view.personDetail.detail, films: view.personDetail.films, shown: view.personDetail.shown, next: view.personDetail.next, busy: false} : null;
    }
    adminShow(view, state);
    return view;
  });
  adminLive.pending = pending;
  return pending;
}

function adminSchedule() {
  if (adminLive.timer) clearTimeout(adminLive.timer);
  adminLive.timer = setTimeout(() => {
    adminLive.timer = null;
    adminRender();
  }, ADMIN_DEBOUNCE_MS);
}

// The right-hand card is the record in the URL. Leaving that record hides it at once. An unknown
// owner-review command stays on its film or person and is not posted again from here.
function adminDismissDetail() {
  const detail = document.querySelector('#admin-detail');
  const host = adminDetailHost();
  if (host) host.innerHTML = '';
  if (detail) detail.hidden = true;
  adminLive.entity = null;
  adminPlaceCatalog();
}

function adminCancelCatalogueRead() {
  adminLive.seq += 1;
  if (adminLive.controller) {
    adminLive.controller.abort();
    adminLive.controller = null;
  }
}

function adminPlaceCatalog() {
  const detail = document.querySelector('#admin-detail');
  const results = document.querySelector('#admin-results-section');
  const back = document.querySelector('#admin-detail-back');
  const layout = document.querySelector('#admin-catalog-layout');
  if (!detail) return;
  let narrow = false;
  const mediaHost = typeof window === 'undefined' ? null : window;
  if (mediaHost && mediaHost.matchMedia) {
    const media = mediaHost.matchMedia('(max-width: 800px)');
    narrow = !!(media && media.matches);
  }
  const state = adminLive.state || {id: ''};
  const focus = !!(narrow && !detail.hidden && state.id);
  if (back) back.hidden = !focus;
  if (layout && layout.classList) layout.classList.toggle('admin-catalog-focus', focus);
  if (results) results.hidden = focus ? true : !adminLive.resultsReady;
}

function onAdminDetailBack() {
  const state = adminState();
  state.id = '';
  adminWrite(state, 'push');
  return adminRender().then(view => {
    const search = document.querySelector('#admin-search');
    if (search && typeof search.focus === 'function') search.focus();
    return view;
  });
}

function onAdminRefresh() {
  adminLive.next = {film: null, person: null};
  return adminRender();
}

function onAdminMore(kind) {
  const state = adminState();
  const cursor = adminLive.next[kind];
  if (!cursor) return Promise.resolve(null);
  // The film cursor is owned by the query and order it was minted for; anything else is dropped, never sent.
  if (kind === 'film' && adminLive.nextKey !== adminCanonicalKey(state)) {
    adminDropContinuation();
    return Promise.resolve(null);
  }
  if (kind === 'person' && adminLive.nextPersonKey !== adminPersonKey(state)) {
    adminDropContinuation();
    return Promise.resolve(null);
  }
  const button = document.querySelector(`[data-admin-more="${kind}"]`);
  if (button) button.disabled = true;
  const seq = adminLive.seq;
  const pending = loadAdminMore(state, kind, cursor).then(page => {
    if (seq !== adminLive.seq) return page;
    if (page.person) return adminPersonMoreLanded(state, page, button);
    if (page.mode === 'error') {
      const error = document.querySelector('#admin-error');
      error.hidden = false;
      error.textContent = adminErrorText(page.error);
      if (button) button.disabled = false;
      return page;
    }
    adminLive.next[kind] = page.nextCursor;
    const group = document.querySelector(`[data-admin-group="${kind}"] .admin-group-items`);
    let items = page.items;
    if (kind === 'film') {
      items = adminCanonicalAppend(adminLive.shownFilms, page.items);
      adminLive.shownFilms = adminLive.shownFilms.concat(items);
      const note = document.querySelector('[data-admin-group="film"] .admin-continues');
      if (note && adminLive.shownFilms.length) note.remove();
      else if (note && !page.nextCursor) {
        note.textContent = 'Ничего не найдено.';
        note.setAttribute('data-admin-exhausted', 'true');
      }
    }
    if (group) group.insertAdjacentHTML('beforeend', items.map(item => adminHit(item, kind, state)).join(''));
    if (button && !page.nextCursor) button.remove();
    else if (button) button.disabled = false;
    return page;
  });
  adminLive.pending = pending;
  return pending;
}

// A continuation page of the canonical Person group. The whole group is drawn again from its model, so its count, notice and button can never disagree with its rows. A stale cursor ends this walk visibly
// (the shown rows stay, the button goes); another typed failure is shown and the page may be asked again.
function adminPersonMoreLanded(state, page, button) {
  const group = adminLive.person;
  if (page.mode === 'aborted' || !group) return page;
  let focusId = null;
  if (page.mode === 'person_stale') {
    group.notice = 'stale_cursor';
    adminLive.next.person = null;
  } else if (page.mode === 'error') {
    group.notice = page.error;
    if (button) button.disabled = false;
  } else {
    const fresh = adminPersonAppend(group.rows, page.items);
    group.rows = group.rows.concat(fresh);
    group.notice = null;
    adminLive.next.person = page.nextCursor;
    focusId = (fresh.find(row => row.id) || {}).id || null;
  }
  const section = document.querySelector('[data-admin-group="person"]');
  if (section) section.outerHTML = adminPersonGroup(group, adminLive.next.person, state);
  const link = focusId ? document.querySelector('[data-admin-group="person"] [data-admin-id="' + String(focusId).replace(/["\\]/g, '\\$&') + '"]') : null;
  if (link && link.focus) link.focus();
  return page;
}

// The next page of the back-filmography on the open Person card. The cursor is bound to the Person the walk started with; a moved membership (merge or split) is a typed stop, never an empty complete list.
function onAdminPersonFilmsMore() {
  const held = adminLive.personFilms;
  if (!held || !held.next || held.busy) return Promise.resolve(null);
  const seq = adminLive.seq;
  const button = document.querySelector('[data-admin-person-films-more]');
  held.busy = true;
  if (button) button.disabled = true;
  const pending = loadAdminPersonFilmography(held.segment, {cursor: held.next}).then(page => {
    if (seq !== adminLive.seq || adminLive.personFilms !== held) return page;
    held.busy = false;
    if (page.state === 'aborted') return page;
    let focusId = null;
    if (page.state !== 'ready') {
      held.stopped = page;
      held.next = null;
    } else {
      const fresh = adminPersonFilmAppend(held.shown, page.films);
      held.shown = held.shown.concat(fresh);
      held.next = page.next;
      focusId = (fresh.find(film => film.readable) || {}).filmId || null;
    }
    const state = adminLive.state || adminState();
    const section = document.querySelector('[data-admin-person-films]');
    if (section) section.outerHTML = adminPersonFilmography(held, state);
    const link = focusId ? document.querySelector('[data-admin-person-films] [data-admin-id="' + String(focusId).replace(/["\\]/g, '\\$&') + '"]') : null;
    if (link && link.focus) link.focus();
    return page;
  });
  adminLive.pending = pending;
  return pending;
}

function onAdminDetailClick(event) {
  const target = event.target && event.target.closest ? event.target : null;
  if (!target) return null;
  if (target.closest('[data-admin-person-films-more]')) {
    event.preventDefault();
    return onAdminPersonFilmsMore();
  }
  if (target.closest('[data-admin-person-films-restart]')) {
    event.preventDefault();
    return adminRender();
  }
  const link = target.closest('[data-admin-id]');
  if (link && target.closest('[data-admin-person-detail]')) return onAdminResult(event);
  return null;
}

// A cursor belongs to the query and order it was minted for. Dropping it with its button the moment either changes means no click can pair an old cursor with a new query.
function adminDropContinuation() {
  adminLive.next = {film: null, person: null};
  adminLive.nextKey = null;
  adminLive.nextPersonKey = null;
  for (const button of (document.querySelectorAll ? Array.from(document.querySelectorAll('[data-admin-more]') || []) : [])) button.remove();
}

function onAdminSearch() {
  const field = document.querySelector('#admin-search');
  const state = adminState();
  const next = field ? field.value : state.q;
  if (next === state.q) {
    adminWrite(state, 'replace');
    adminSchedule();
    return;
  }
  adminNote('');
  state.q = next;
  state.id = '';
  adminLive.state = state;
  adminWrite(state, 'replace');
  adminDismissDetail();
  adminCancelCatalogueRead();
  adminDropContinuation();
  adminSchedule();
}

function onAdminView(event) {
  const link = event.target.closest ? event.target.closest('[data-admin-view]') : null;
  if (!link) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button) return;
  event.preventDefault();
  adminNote('');
  const view = link.getAttribute('data-admin-view');
  // Each section has its own search: a section opens empty.
  const state = {view, q: '', kind: view === 'people' ? 'person' : 'film', id: '', sort: ''};
  adminWrite(state, 'push');
  return adminRender();
}

function onAdminHealthLink(event) {
  const link = event.target.closest ? event.target.closest('[data-admin-id]') : null;
  if (!link) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button) return;
  event.preventDefault();
  const kind = link.getAttribute('data-admin-kind');
  const state = {view: kind === 'person' ? 'people' : 'films', q: '', kind, id: link.getAttribute('data-admin-id'), sort: ''};
  adminWrite(state, 'push');
  return adminRender();
}

function onAdminResult(event) {
  const restart = event.target.closest ? event.target.closest('[data-admin-person-restart]') : null;
  if (restart) {
    event.preventDefault();
    return adminRender();
  }
  const more = event.target.closest ? event.target.closest('[data-admin-more]') : null;
  if (more) {
    event.preventDefault();
    onAdminMore(more.getAttribute('data-admin-more'));
    return;
  }
  const link = event.target.closest ? event.target.closest('[data-admin-id]') : null;
  if (!link) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button) return;
  event.preventDefault();
  adminNote('');
  // A line of the list without a Russian name opens with the caret in the name field (not on a phone, where that raises the keyboard).
  if (link.closest && link.closest('#admin-nameless') && !adminNarrow()) return adminOpenPerson(link.getAttribute('data-admin-id'));
  if (link.closest && link.closest('#admin-title-queue') && !adminNarrow()) return adminOpenFilm(link.getAttribute('data-admin-id'));
  const state = adminState();
  state.kind = link.getAttribute('data-admin-kind');
  state.id = link.getAttribute('data-admin-id');
  // A film of a person's filmography opens in «Фильмы», which has its own search.
  const section = state.kind === 'person' ? 'people' : 'films';
  if (state.view !== section) Object.assign(state, {view: section, q: '', sort: ''});
  adminWrite(state, 'push');
  return adminRender().then(view => {
    const title = document.querySelector('#admin-detail-title');
    if (title) title.focus();
    return view;
  });
}



function onAdminKey(event) {
  if (event.key !== 'Escape') return;
  if (event.target && event.target.closest && (event.target.closest('#admin-name-form') || event.target.closest('[data-title-review]') || event.target.closest('[data-merge-query]'))) return;
  const state = adminState();
  if (state.view === 'health' || !state.q) return;
  event.preventDefault();
  state.q = '';
  state.id = '';
  adminLive.state = state;
  adminWrite(state, 'replace');
  const search = document.querySelector('#admin-search');
  search.value = '';
  adminDismissDetail();
  adminRender();
  search.focus();
}

function onAdminHistory() {
  return adminRender();
}

function startAdmin() {
  document.querySelector('#admin-search').form.addEventListener('submit', event => {
    event.preventDefault();
    if (adminLive.timer) clearTimeout(adminLive.timer);
    adminLive.timer = null;
    adminRender();
  });
  document.querySelector('#admin-search').addEventListener('input', onAdminSearch);
  document.querySelector('#admin-results').addEventListener('click', onAdminResult);
  if (typeof adminNamelessBind === 'function') adminNamelessBind(document.querySelector('#admin-nameless'), onAdminResult, {
    // On a wide screen the first line is opened at once, without moving the caret.
    ready: row => {
      const state = adminState();
      if (state.view !== 'people' || state.q || state.id || !window.matchMedia || adminNarrow()) return;
      adminWrite({view: 'people', q: '', kind: 'person', id: row.id, sort: ''}, 'replace');
      adminRender();
    },
  });
  if (typeof adminDuplicatesBind === 'function') adminDuplicatesBind(document.querySelector('#admin-duplicates'), adminOfferMerge);
  if (typeof adminMissingBind === 'function') adminMissingBind(document.querySelector('#admin-title-queue'), onAdminResult, row => {
    const state = adminState();
    if (state.view !== 'films' || state.q || state.id || !window.matchMedia || adminNarrow()) return;
    adminWrite({view: 'films', q: '', kind: 'film', id: row.id, sort: ''}, 'replace');
    adminRender();
  });
  const catalog = document.querySelector('#admin-catalog');
  if (catalog) for (const type of ['click', 'input', 'focusin', 'keydown']) catalog.addEventListener(type, adminTouch, true);
  document.querySelector('#admin-detail').addEventListener('click', onAdminDetailClick);
  document.querySelector('#admin-detail').addEventListener('submit', onAdminNameSubmit);
  document.querySelector('#admin-detail').addEventListener('input', onAdminNameEdit);
  document.querySelector('#admin-detail').addEventListener('change', onAdminNameEdit);
  document.querySelector('#admin-detail').addEventListener('focusin', onAdminNameFocus);
  const catalogBack = document.querySelector('#admin-detail-back');
  if (catalogBack) catalogBack.addEventListener('click', onAdminDetailBack);
  document.querySelector('.admin-views').addEventListener('click', onAdminView);
  document.querySelector('#admin-health-refresh').addEventListener('click', onAdminHealthRefresh);
  document.querySelector('#admin-health-issues').addEventListener('click', onAdminHealthLink);
  document.querySelector('#admin-health-detail').addEventListener('click', onAdminHealthLink);
  document.querySelector('#admin-health').addEventListener('click', onAdminHealthSelect);
  document.querySelector('#admin-health').addEventListener('keydown', onAdminHealthOptionKey);
  if (window.matchMedia) {
    const healthMedia = window.matchMedia('(max-width: 800px)');
    const placeHealth = () => healthPlaceDetail(healthMedia.matches);
    if (healthMedia.addEventListener) healthMedia.addEventListener('change', placeHealth);
    placeHealth();
    const placeCatalog = () => adminPlaceCatalog();
    if (healthMedia.addEventListener) healthMedia.addEventListener('change', placeCatalog);
  }
  window.addEventListener('keydown', onAdminKey);
  window.addEventListener('popstate', onAdminHistory);
  adminWrite(adminState(), 'replace');
  adminRender();
}

startAdmin();
