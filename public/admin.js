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

// The section of the page: «Фильмы» or «Люди». An old `/admin?kind=…&id=…` link opens the section of its record;
// the queue and population parameters of the former catalogue are ignored.
function adminState() {
  const url = new URL(window.location.href);
  const view = url.pathname === '/admin/people' || (url.pathname !== '/admin/films' && url.searchParams.get('kind') === 'person') ? 'people' : 'films';
  return {
    view,
    q: url.searchParams.get('q') ?? '',
    kind: view === 'people' ? 'person' : 'film',
    id: url.searchParams.get('id') ?? '',
    sort: url.searchParams.get('sort') === 'alphabetical' ? 'alphabetical' : '',
    // «Убранные» (AIR-1195): a screen of «Фильмы» with no search and no card.
    ...(view === 'films' && ['1', 'policy'].includes(url.searchParams.get('removed')) && !url.searchParams.get('q') && !url.searchParams.get('id') ? {removed: url.searchParams.get('removed') === '1' ? true : 'policy'} : {}),
  };
}

// A link to a record goes to its own section; a search query belongs to the section it was typed in.
function adminUrl(state) {
  const params = new URLSearchParams();
  const section = state.kind === 'person' ? 'people' : 'films';
  const same = !state.view || state.view === section;
  if (same && state.q) params.set('q', state.q);
  if (same && state.sort === 'alphabetical') params.set('sort', 'alphabetical');
  if (state.id) params.set('id', state.id);
  if (state.removed && section === 'films' && !state.id && !state.q) params.set('removed', state.removed === 'policy' ? 'policy' : '1');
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

// The Film card (AIR-936 facts): poster, titles, year, TMDB and Letterboxd links, the title form of the review record, director and cast.
function adminFilmPoster(metadata, title) {
  const url = metadata && typeof metadata.poster === 'string' && metadata.poster.startsWith('https://') ? metadata.poster : '';
  return url ? `<figure class="pc-photo"><img src="${adminEscape(url)}" alt="Постер: ${adminEscape(title)}" width="112" height="168" decoding="async" referrerpolicy="no-referrer"></figure>` : '';
}
function adminFilmTmdbLink(claims) {
  const ids = [...new Set((claims || []).filter(item => item && item.scheme === 'tmdb' && /^[1-9]\d{0,11}$/.test(String(item.value))).map(item => String(item.value)))];
  return ids.length === 1 ? `<a href="https://www.themoviedb.org/movie/${ids[0]}" target="_blank" rel="noopener noreferrer">TMDB ↗</a>` : '';
}
// `letterboxdTarget` is the film card rule of public/app.js (build.mjs puts it into this bundle): the stored film page, else the Letterboxd code, else the TMDB redirect.
function adminFilmLetterboxdLink(claims, url) {
  const one = scheme => { const values = [...new Set((claims || []).filter(item => item && item.scheme === scheme && item.value != null).map(item => String(item.value)))]; return values.length === 1 ? values[0] : ''; };
  const tmdbId = one('tmdb');
  const target = typeof letterboxdTarget === 'function' ? letterboxdTarget({letterboxdUrl: url, letterboxdLid: one('letterboxd'), tmdbId, canonicalIdentity: 'tmdb:' + tmdbId}, {catalog: true}) : null;
  return target ? `<a href="${adminEscape(target.href)}" target="_blank" rel="noopener noreferrer">Letterboxd ↗</a>` : '';
}
const adminIcon = shape => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shape}</svg>`;
// The house marks the main name: filled on it, outlined on the button that moves it to another one.
const ADMIN_ICON_HOME = adminIcon('<path d="M3.5 11 12 4l8.5 7"/><path d="M5.5 9.6V20h13V9.6"/><path d="M10 20v-5.5h4V20"/>');
const ADMIN_ICON_EDIT = adminIcon('<path d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17z"/><path d="m14.5 7.5 3 3"/>');
const ADMIN_ICON_HOME_MAIN = adminIcon('<path d="M12 3 2.6 10.8l1.3 1.5 1.1-.9V21h5.2v-5.8h3.6V21H19v-9.6l1.1.9 1.3-1.5z" stroke="none" fill="currentColor"/>');
// The first line of the list of names. A Film without a Russian title has no main one: its original stands there without the mark.
function adminMainName(heading, titled, tools = null) {
  const mark = titled ? `<span class="fc-home is-main" role="img" aria-label="Главное название" title="Главное название">${ADMIN_ICON_HOME_MAIN}</span>` : '<span class="fc-home"></span>';
  return `<div class="fc-main">${mark}<h2 id="admin-detail-title" tabindex="-1">${adminEscape(heading)}</h2>${tools === null ? '' : `<span class="fc-tools" data-title-main-tools>${tools}</span>`}</div>`;
}
function adminFilmTitlesButton(tmdb) {
  return tmdb ? '<button type="button" class="pc-link" data-film-titles-toggle aria-expanded="false">Названия на других языках</button>' : '';
}
function adminFilmTitlesSlot(tmdb) {
  return tmdb ? '<div class="fc-all" data-film-titles role="status" hidden></div>' : '';
}
const ADMIN_CAST_SHOWN = 6;
function adminFilmFact(label, html) {
  return html ? `<div><dt>${label}</dt><dd>${html}</dd></div>` : '';
}
// Genres, countries, director and cast. A fact that is not known has no row.
function adminFilmFacts(metadata, credits) {
  const genres = (Array.isArray(metadata.genres) ? metadata.genres : []).filter(value => typeof value === 'string' && value.trim())
    .map(value => adminEscape(value.trim().charAt(0).toLocaleUpperCase('ru') + value.trim().slice(1))).join(', ');
  const codes = Array.isArray(metadata.countries) ? metadata.countries : [];
  const countries = codes.length && typeof Countries !== 'undefined' ? adminEscape(Countries.all(codes)) : '';
  const read = credits && credits.state === 'resolved' && Array.isArray(credits.people);
  const personName = person => [person?.name?.value ?? person?.name, person?.originalName, person?.original].find(value => typeof value === 'string' && value.trim());
  const people = read ? ['director', 'actor'].map(role => {
    const names = credits.people.filter(person => person?.role === role).map(person => {
      const name = personName(person);
      if (!name) return '';
      const text = adminEscape(name.trim());
      // Only a canonical Person id makes a link; a name is never matched to an identity.
      return typeof person.personId === 'string' && person.personId ? `<a href="${adminEscape(ReturnHome.personPath(person.personId, person.path))}">${text}</a>` : text;
    }).filter(Boolean);
    const label = role === 'actor' ? 'В ролях' : (names.length > 1 ? 'Режиссёры' : 'Режиссёр');
    const rest = role === 'actor' && names.length > ADMIN_CAST_SHOWN ? ` и ещё ${names.length - ADMIN_CAST_SHOWN}` : '';
    return adminFilmFact(label, (rest ? names.slice(0, ADMIN_CAST_SHOWN) : names).join(', ') + rest);
  }).join('') : '';
  const rows = adminFilmFact('Жанры', genres) + adminFilmFact('Страны', countries) + people;
  return (rows ? `<dl class="pc-credits">${rows}</dl>` : '') + (credits && !read ? '<p class="pl-note">Режиссёр и актёры не прочитаны.</p>' : '');
}
function adminFilmAbout(metadata) {
  const text = typeof metadata.synopsis === 'string' ? metadata.synopsis.trim() : '';
  return text ? `<p class="fc-about" data-film-about>${adminEscape(text)}</p><button type="button" class="pc-link fc-more" data-film-more aria-expanded="false" hidden>ещё</button>` : '';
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

// `record` is the review record of an editable card: its names are then the title form, else the list is read only.
function adminCanonicalPanel(detail, record = null, navigation = null) {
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
  const meta = [metadata.year ? adminEscape(metadata.year) : '', metadata.runtime ? adminEscape(metadata.runtime) + ' мин' : '', adminFilmTmdbLink(detail.claims), adminFilmLetterboxdLink(detail.claims, metadata.url)].filter(Boolean).join('<span aria-hidden="true">·</span>');
  const conflict = display.state === 'title_conflict' && display.conflict ? `<p class="pc-warn">Варианты названия: ${(display.conflict.candidates || []).map(item => adminEscape(item.value)).join(' · ')}</p>` : '';
  const redirected = detail.redirectedFrom && detail.redirectedFrom.length ? '<p class="pc-warn">Открыт фильм, с которым объединили запрошенный.</p>' : '';
  const tmdb = !!adminFilmTmdbLink(detail.claims);
  const main = adminMainName(heading, !!title, record && record.titleReview ? adminMainTools(record.titleReview) : null);
  let names = record ? adminTitleForm(record, navigation, main, tmdb) : '';
  if (!names) {
    const others = (Array.isArray(metadata.otherTitles) ? metadata.otherTitles : []).map(value => `<li class="pc-other"><span class="fc-home"></span><span class="fc-name">${adminEscape(value)}</span></li>`).join('');
    names = `${main}${others ? `<ul class="fc-names" data-film-variants>${others}</ul>` : ''}${tmdb ? `<div class="fc-under">${adminFilmTitlesButton(tmdb)}</div>` : ''}${adminFilmTitlesSlot(tmdb)}${adminTitleClosed(detail)}`;
  }
  const head = `<header class="pc-head fc-head">${adminFilmPoster(metadata, heading)}<div class="fc-title">${names}</div><div class="fc-meta"><p class="pc-original" data-film-original${original && original !== heading ? '' : ' hidden'}>${adminEscape(original || '')}</p><p class="pc-meta">${meta}</p>${redirected}${conflict}</div><div class="fc-cred">${adminFilmFacts(metadata, detail.sections && detail.sections.credits)}${adminFilmAbout(metadata)}</div></header>`;
  return `<section data-admin-canonical="found">${head}</section>`;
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
    const mark = editor.querySelector && editor.querySelector('.fc-main .fc-home');
    if (mark && person.name && person.name.value) mark.outerHTML = adminPersonMainMark(true);
    const others = editor.querySelector && editor.querySelector('[data-owner-variants]');
    if (others) {
      const html = adminPersonNameRows(person, '', person.extraVariants);
      others.hidden = !html;
      others.innerHTML = html;
    }
    const merge = document.querySelector('[data-merge-editor]');
    if (merge) merge.setAttribute('data-merge-revision', person.revision);
    // After a delete (AIR-1320) there may be no Russian name: the original takes the heading and the list row.
    const name = (person.name && person.name.value) || person.originalName;
    const title = document.querySelector('#admin-detail-title');
    if (name && title) title.textContent = name;
    const original = document.querySelector('[data-person-original]');
    if (original) original.hidden = !original.textContent || original.textContent === (title && title.textContent);
    if (typeof adminMergeShown !== 'undefined' && adminMergeShown && adminMergeShownId === person.personId && adminMergeShown.journal) adminMergeShown.journal();
    const row = name && document.querySelector('#admin-results [data-admin-id="' + person.personId.replace(/["\\]/g, '\\$&') + '"] .pl-name');
    if (row) row.textContent = name;
    return view;
  });
}
// A name is saved: the Person leaves the list without a name. The next one is opened only when the owner has done nothing since the press and the saved card is still the open one; otherwise that card is only refreshed.
function adminNameSaved(person, outcome, untouched, action, edited) {
  // AIR-1320: a deleted or edited name keeps the owner on the card.
  if (action === 'remove_name' || edited) {
    adminNote((action === 'remove_name' ? 'Имя удалено: ' : 'Сохранено: ') + outcome.value);
    return adminState().id === person.personId ? adminRefreshSaved(person) : null;
  }
  // A variant leaves the name as it is: the Person stays where they are.
  if (action === 'add_alias') {
    adminNote('Вариант добавлен: ' + outcome.value);
    return adminState().id === person.personId ? adminRefreshSaved(person) : null;
  }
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
    saved: (outcome, untouched, action, edited) => adminNameSaved(detail.person, outcome, untouched, action, edited)});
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
  adminMergeShown = adminPersonMergeMount(host, detail.person, {initial, touched: () => adminTouched,
    different: typeof adminDuplicatesDismiss === 'function' ? adminDuplicatesDismiss : null, removed: adminPairRemoved, lost: text => adminNote('«' + adminPersonLabel(detail.person) + '»: ' + text, true),
    reload: (preview, untouched) => (preview ? adminMergeApplied(detail.person, preview, untouched) : adminRender())});
  adminMergeShownId = detail.person.personId;
  // AIR-1113: a pair was chosen in «Возможные дубли», so this card opens with its confirmation.
  const wanted = adminMergeWanted;
  if (wanted && wanted.id === detail.person.personId) {
    adminMergeWanted = null;
    adminMergeShown.offer(wanted.partner);
  }
}
// AIR-1119: the pair was told apart on its comparison. The page goes back to the list, where the pair is gone and «Вернуть» stands.
function adminPairRemoved() {
  adminWrite({view: 'people', q: '', kind: 'person', id: '', sort: ''}, 'push');
  adminClearCard();
  return adminRender().then(view => {
    const block = document.querySelector('#admin-duplicates');
    if (block && block.scrollIntoView) block.scrollIntoView({block: 'nearest'});
    return view;
  });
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
    host.innerHTML = `<div class="pc" data-film-card="${adminEscape(own ? own.canonicalId : '')}">${adminCanonicalPanel(view.canonicalDetail)}${own && view.kind !== 'person' ? adminTmdbReplaceSlot(own.canonicalId) + adminFilmActions(own.canonicalId) : ''}</div>`;
    adminBindFilmCard(host);
    adminBindTmdbReplace(host);
    adminBindFilmCheck(host);
    if (own && view.kind !== 'person' && typeof adminBindPrediction === 'function') adminBindPrediction(host);
    if (own && view.kind !== 'person' && typeof adminBindRemoval === 'function') adminBindRemoval(host);
    adminPlaceCatalog();
    return;
  }
  if (!view.entity) {
    host.innerHTML = '<h2 id="admin-detail-title" tabindex="-1">Запись не найдена</h2><p>Такой записи нет.</p>';
    adminPlaceCatalog();
    return;
  }
  const record = view.entity;
  const navigation = adminNavigation(view);
  const head = view.canonicalDetail ? adminCanonicalPanel(view.canonicalDetail, record, navigation)
    : adminTitleForm(record, navigation, adminMainName(record.preferred || record.originalTitle || 'без названия', !!adminFilmCurrentTitle(record.titleReview))) || adminMainName(record.preferred || record.originalTitle || 'без названия', false);
  host.innerHTML = `<div class="pc pc-film-card" data-film-card="${adminEscape(navigation ? navigation.canonicalId : '')}">${head}${navigation ? adminTmdbReplaceSlot(navigation.canonicalId) : ''}${adminTitleJournal(record)}${navigation ? adminFilmActions(navigation.canonicalId) : ''}</div>`;
  adminBindTitleReview(host);
  adminBindFilmCard(host);
  adminBindTmdbReplace(host);
  adminBindFilmCheck(host);
  if (navigation && typeof adminBindPrediction === 'function') adminBindPrediction(host);
  if (navigation && typeof adminBindRemoval === 'function') adminBindRemoval(host);
  adminPlaceCatalog();
}

// The actions on the Film itself, apart from its names: a wrong match and removal from the catalogue.
function adminFilmActions(filmId) {
  return `<section class="fc-pred" data-film-prediction="${adminEscape(filmId)}" hidden></section><div class="fc-actions">${adminFilmCheckSlot(filmId)}${adminRemovalSlot(filmId)}</div>`;
}
// «ещё» of a long description and «Названия на других языках», which are read from TMDB on a press and kept only on this card.
const ADMIN_TITLES_SHOW = 'Названия на других языках';
function adminLanguageName(code) {
  // TMDB's own code for Cantonese, and its code for no language.
  if (code === 'cn') return 'Кантонский';
  if (!code || code === 'xx') return 'Без языка';
  let name = code;
  try { name = new Intl.DisplayNames(['ru'], {type: 'language'}).of(code) || code; } catch { /* the code stays */ }
  return name.charAt(0).toLocaleUpperCase('ru') + name.slice(1);
}
function adminFilmTitleRows(body) {
  const country = code => (code && typeof Countries !== 'undefined' ? Countries.name(code) : code || '');
  const translations = Array.isArray(body.translations) ? body.translations : [];
  const rows = body.original && body.original.title ? [[adminLanguageName(body.original.language), body.original.title]] : [];
  for (const item of translations) {
    // A region is named only when one language has several of them.
    const several = translations.filter(other => other.language === item.language).length > 1;
    rows.push([adminLanguageName(item.language) + (several && item.region ? ' (' + country(item.region) + ')' : ''), item.title]);
  }
  // An alternative title names a country, not a language.
  for (const item of Array.isArray(body.alternatives) ? body.alternatives : []) rows.push([country(item.region), item.title]);
  const seen = new Set();
  return rows.filter(row => !seen.has(row.join('\n')) && seen.add(row.join('\n')));
}
function adminBindFilmCard(host) {
  const about = host.querySelector && host.querySelector('[data-film-about]');
  const more = host.querySelector && host.querySelector('[data-film-more]');
  if (about && more && about.classList) {
    if (about.scrollHeight > about.clientHeight) more.hidden = false;
    more.addEventListener('click', () => {
      const open = more.getAttribute('aria-expanded') !== 'true';
      about.classList.toggle('is-open', open);
      more.setAttribute('aria-expanded', String(open));
      more.textContent = open ? 'свернуть' : 'ещё';
    });
  }
  const toggle = host.querySelector && host.querySelector('[data-film-titles-toggle]');
  const slot = host.querySelector && host.querySelector('[data-film-titles]');
  const card = host.querySelector && host.querySelector('[data-film-card]');
  if (!toggle || !slot || !card) return;
  let held = null, open = false, busy = false;
  const show = html => {
    slot.innerHTML = open ? html : '';
    slot.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? 'Скрыть названия на других языках' : ADMIN_TITLES_SHOW;
  };
  toggle.addEventListener('click', () => {
    if (busy) return;
    open = !open;
    if (!open || held) return show(held || '');
    busy = true;
    show('<p class="pl-note">Читаем TMDB…</p>');
    adminCall('/films/' + encodeURIComponent(card.getAttribute('data-film-card')) + '/titles', {}).then(answer => {
      busy = false;
      // A failed read is not kept: the next press asks again.
      if (!answer.ok || !answer.body || answer.body.state !== 'ready') return show('<p class="pl-note">TMDB сейчас не отвечает. Нажми ещё раз позже.</p>');
      const rows = adminFilmTitleRows(answer.body);
      held = rows.length ? `<dl>${rows.map(([name, title]) => `<div><dt>${adminEscape(name)}</dt><dd>${adminEscape(title)}</dd></div>`).join('')}</dl>` : '<p class="pl-note">TMDB не знает других названий.</p>';
      show(held);
    });
  });
}

function adminRemovalSlot(filmId) {
  return `<section class="pc-check" data-film-removal="${adminEscape(filmId)}" hidden></section>`;
}

function adminTmdbReplaceSlot(filmId) {
  return `<section class="pc-check" data-tmdb-replace="${adminEscape(filmId)}" hidden></section>`;
}

function adminFilmCheckSlot(filmId) {
  return `<section class="pc-check" data-film-check="${adminEscape(filmId)}" hidden></section>`;
}

// preferredTitle falls back to the original when localization is missing. That fallback is not a
// Russian title: only a substantive localization (provisional or reviewed) fills the field.
function adminFilmCurrentTitle(review) {
  const preferred = review && review.preferred;
  if (!preferred || preferred.status === 'missing') return '';
  const value = typeof preferred.value === 'string' ? preferred.value.trim() : '';
  return value;
}

// The stored audit keeps the original UTC instant. The card shows the Madrid date only.
function adminMadridDay(value) {
  if (value == null || value === '') return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('ru-RU', {timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', year: 'numeric'}).format(date);
}

// One row per stored change, the newest first: the date and what changed, old → new.
function adminTitleHistory(review) {
  return ((review && review.reviews) || []).slice().reverse().map(entry => {
    const from = entry.from && entry.from.value;
    const to = entry.to && entry.to.value || '';
    const change = entry.effect === 'alias_removed' ? `Удалено название «${adminEscape(to)}»`
      : entry.effect === 'alias_added' ? `Добавлено название «${adminEscape(to)}»`
        : 'Название: ' + (from && from !== to ? `${adminEscape(from)} → ${adminEscape(to)}` : adminEscape(to));
    const basis = entry.basis ? ' · ' + adminEscape(entry.basis) : '';
    return `<li><time>${adminEscape(adminMadridDay(entry.at))}</time><span>${change}${basis}</span></li>`;
  }).join('');
}

// The audit is not part of the form. An empty trail shows nothing; its place stays for the first change.
function adminTitleJournal(record) {
  const review = record && record.titleReview;
  const rows = adminTitleHistory(review);
  return `<section class="fc-log" data-title-journal${rows ? '' : ' hidden'}>${rows ? `<h3>Журнал</h3><ol>${rows}</ol>` : ''}</section>`;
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
  // A title a source brought, also one that arrived after the owner's: it is listed, never swapped in.
  const imported = options.filter(option => option.provenance && option.provenance.imported).flatMap(option => take(option.value, ADMIN_NAME_SOURCE_TEXT[option.provenance.imported] || 'из базы'));
  const rest = marked.flatMap(option => take(option.value, option.provenance.source === 'dictionary' || option.provenance.authority === 'dictionary' ? 'словарь' : 'твой'));
  // Every variant the owner added or a source brought is shown (an owner's one is edited and removed from here); the cap only trims the rest.
  const own = new Set(options.filter(option => adminOwnerWrote(option.provenance)).map(option => option.value));
  // Whatever holds the owner's authority is never cut.
  const mine = new Set(options.filter(option => option.provenance && option.provenance.authority === 'owner').map(option => option.value));
  let room = Math.max(0, ADMIN_VARIANTS_SHOWN - added.length);
  return previous.concat(added, imported, rest.filter(item => mine.has(item.value) || room-- > 0)).map(item => own.has(item.value) ? {...item, remove: true} : item);
}
// The same rule as the writer's (AIR-1160): a variant the owner added, or a title of theirs that another one replaced.
function adminOwnerWrote(provenance) {
  return !!provenance && provenance.authority === 'owner' && (provenance.added === 'alias' || provenance.previousPreferred === true);
}
function adminTitleTools(value, noun) {
  const text = adminEscape(value);
  return `<button type="button" class="pc-other-x" data-title-edit="${text}" aria-label="Изменить ${noun} «${text}»" title="Изменить ${noun}">${ADMIN_ICON_EDIT}</button><button type="button" class="pc-other-x" data-title-remove="${text}" aria-label="Удалить ${noun} «${text}»" title="Удалить ${noun}"><span aria-hidden="true">×</span></button>`;
}
// The main title is edited and removed on its own line, only while it is the owner's.
function adminMainTools(review) {
  const current = adminFilmCurrentTitle(review);
  return current && review.preferred.authority === 'owner' ? adminTitleTools(current, 'название') : '';
}
// `extra`: a title the owner tried to add that the Film already had without being listed.
function adminTitleRows(review, extra = []) {
  const items = adminRussianChoices(review);
  for (const value of extra) if (value !== adminFilmCurrentTitle(review) && !items.some(item => item.value === value)) items.push({value});
  return items.map(item => {
    const value = adminEscape(item.value);
    const remove = item.remove ? adminTitleTools(item.value, 'вариант') : '';
    return `<li class="pc-other"><button type="button" class="fc-home" data-title-variant="${value}" aria-label="Сделать главным «${value}»" title="Сделать главным">${ADMIN_ICON_HOME}</button><span class="fc-name">${value}${item.mark ? ` <small>${adminEscape(item.mark)}</small>` : ''}</span>${remove}</li>`;
  }).join('');
}

// The list of names with its two controls. A Film without a Russian title shows the field at once: typing it is what the card is opened for.
function adminTitleForm(record, navigation, main = '', tmdb = false) {
  const review = record.titleReview;
  if (!review || !review.version || !record.storedId) return '';
  const current = adminFilmCurrentTitle(review);
  const label = current || record.originalTitle || 'без названия';
  const rows = adminTitleRows(review);
  const hint = current ? 'Ещё одно название' : 'Название по-русски';
  return `<section class="title-review"><form data-title-review data-film-id="${adminEscape(review.filmId || '')}"${navigation ? ` data-canonical-id="${adminEscape(navigation.canonicalId)}" data-nav-ids="${adminEscape(navigation.ids.join(' '))}"` : ''} data-stored-id="${adminEscape(record.storedId)}" data-version="${adminEscape(review.version)}" data-current="${adminEscape(current)}" data-original="${adminEscape(record.originalTitle || '')}" data-label="${adminEscape(label)}">${main}<ul class="fc-names" data-title-variants${rows ? '' : ' hidden'}>${rows}</ul><div class="fc-under"><button type="button" class="pc-link" data-title-open${current ? '' : ' hidden'}>+ Добавить название</button><div class="pc-field fc-add" data-title-field${current ? ' hidden' : ''}><input class="pc-input" type="text" maxlength="200" autocomplete="off" enterkeyhint="done" placeholder="${hint}" aria-label="Новое название по-русски" data-title-manual><button class="pc-button" type="submit" data-title-add>Добавить</button><button type="button" class="pc-link" data-title-cancel hidden>Отмена</button></div>${adminFilmTitlesButton(tmdb)}</div>${adminFilmTitlesSlot(tmdb)}<p class="title-review-result" data-title-result role="status"></p></form></section>`;
}
// «+ Добавить название»: the field takes the place of the link.
function adminTitleOpenField(form) {
  const field = form.querySelector('[data-title-field]');
  if (!field) return;
  field.hidden = false;
  const link = form.querySelector('[data-title-open]');
  if (link) link.hidden = true;
}

// «Изменить»: the same field, holding the old text; «Сохранить» replaces it. An empty `value` ends the edit.
function adminTitleEdit(form, value) {
  const input = form.querySelector('[data-title-manual]');
  const button = form.querySelector('[data-title-add]');
  const cancel = form.querySelector('[data-title-cancel]');
  if (value) {
    form.dataset.replaces = value;
    adminTitleOpenField(form);
  } else delete form.dataset.replaces;
  if (input) input.value = value;
  if (button) button.textContent = value ? 'Сохранить' : 'Добавить';
  if (cancel) cancel.hidden = !value;
  if (!value && form.dataset.current) {
    const field = form.querySelector('[data-title-field]');
    const link = form.querySelector('[data-title-open]');
    if (field) field.hidden = true;
    if (link) link.hidden = false;
  }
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

// One field: «Добавить». A Film with a title gets one more variant to find it by; a Film without one gets its title. «Сделать главным» sends a listed variant.
function adminTitleTyped(form) {
  const input = form.querySelector('[data-title-manual]');
  return input ? input.value.replace(/\s+/g, ' ').trim() : '';
}

function adminTitleAddEffect(form) {
  if (form.dataset.replaces) return form.dataset.replaces === form.dataset.current ? 'promote' : 'add_alias';
  return form.dataset.current ? 'add_alias' : 'promote';
}

function adminTitleBlocked(form) {
  const typed = adminTitleTyped(form);
  if (!typed) return 'Впиши название по-русски.';
  if (typed === form.dataset.replaces) return 'Название не изменено.';
  return typed === (form.dataset.current || '') ? 'Это уже главное название.' : '';
}

function adminTitleSync(form) {
  if (!form) return;
  const frozen = form.dataset.requestId ? adminTitleFrozen(form.dataset.storedId, form.dataset.requestId) : null;
  const busy = form.dataset.busy === '1';
  const button = form.querySelector('[data-title-add]');
  if (button) {
    const blocked = adminTitleBlocked(form);
    button.disabled = busy || (!(frozen && frozen.value === adminTitleTyped(form) && frozen.effect === adminTitleAddEffect(form)) && !!blocked);
    if (blocked) button.setAttribute('title', blocked);
    else adminClearAttr(button, 'title');
  }
  if (form.querySelectorAll) for (const selector of ['[data-title-variant]', '[data-title-edit]', '[data-title-remove]']) for (const item of form.querySelectorAll(selector)) item.disabled = busy;
}

function adminClearAttr(node, name) {
  if (!node) return;
  if (typeof node.removeAttribute === 'function') node.removeAttribute(name);
  else if (node.attrs) delete node.attrs[name];
}

const ADMIN_TITLE_UNKNOWN_TEXT = 'Неизвестно, записалось ли название. Нажми ту же кнопку ещё раз: это будет та же запись, без второй правки.';
const ADMIN_ALIAS_UNKNOWN_TEXT = 'Неизвестно, записался ли вариант. Нажми ту же кнопку ещё раз: это будет та же запись, без второй правки.';
function adminTitleUnknownText(command) { return command.effect === 'add_alias' ? ADMIN_ALIAS_UNKNOWN_TEXT : ADMIN_TITLE_UNKNOWN_TEXT; }

function adminTitleRequestId(){return globalThis.crypto&&crypto.randomUUID?crypto.randomUUID():'film-title-'+Date.now()+'-'+Math.random().toString(36).slice(2);}
// No proof either way: the same command must be kept and sent again.
function adminTitleUnknown(response){return response.error==='network'||response.status>=500&&response.error!=='writes_held';}
function adminTitleRefusalText(reason){
 if(reason==='version_conflict')return 'Название этого фильма уже изменилось. Проверь и нажми кнопку ещё раз.';
 if(reason==='invalid_title')return 'Такое название не подходит: нужна одна строка до 200 знаков. Название не изменено.';
 if(reason==='missing_film'||reason==='film_mismatch'||reason==='ambiguous_review_subject')return 'Сейчас изменить название этого фильма нельзя. Название не изменено.';
 if(reason==='writes_held')return 'Запись сейчас приостановлена. Название не изменено, повтори позже.';
 return 'Записать не удалось. Название не изменено.';
}

function adminRestoreTitleAttempt(form, kept) {
  if (!form || !kept || !kept.requestId) return;
  const input = form.querySelector('[data-title-manual]');
  if (input && !kept.picked) {
    if (kept.replaces) adminTitleEdit(form, kept.replaces);
    input.value = kept.value || '';
    adminTitleOpenField(form);
  }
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
    const input = form.querySelector('[data-title-manual]');
    if (input && !kept.picked && adminTitleTyped(form) === kept.value) input.value = '';
    adminTitleSync(form);
    if (result) {
      result.textContent = kept.effect === 'add_alias' ? 'Вариант добавлен.' : 'Название сохранено.';
    }
    // The shown title and the variants are read again: the answer of the write never came.
    return adminTitleRefreshSaved(form, null);
  }
  // Text typed over the sent one is the owner's newer choice: the old command is not repeated over it.
  const typed = kept.picked ? '' : adminTitleTyped(form);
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
  const main = value === form.dataset.current;
  const removed = (main ? 'Название удалено: ' : 'Вариант удалён: ') + value;
  if (form.dataset.replaces) adminTitleEdit(form, '');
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
    if (!response || !response.ok) adminNote((main ? 'Название «' : 'Вариант «') + value + '» не удалено.', true);
    else adminNote(removed);
    return;
  }
  shown.dataset.busy = '0';
  adminTitleSync(shown);
  if (!response) return adminTitleSay(shown, 'Карточка не прочитана. Нажми × ещё раз.', true);
  if (response.ok) return adminTitleSay(shown, removed);
  if (response.error === 'version_conflict') return adminTitleSay(shown, 'Карточка уже изменилась. Проверь и нажми × ещё раз.', true);
  adminTitleSay(shown, adminTitleUnknown(response) ? 'Неизвестно, удалилось ли название. Нажми × ещё раз: это будет та же запись, без второй правки.' : 'Удалить не удалось. Название осталось.', true);
}
// Only an outcome of this very command releases the held one.
function adminTitleRelease(form, requestId) {
  if (form) delete form.dataset.requestId;
  if (adminTitlePending && adminTitlePending.command.requestId === requestId) adminTitleDrop();
}
// Would leaving the card lose something the owner typed on it, or an opened block of it?
function adminTitleDraftElsewhere(form, sent = '') {
  const typed = adminTitleTyped(form);
  return !!typed && typed !== sent;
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
  const original = form.dataset.original || '';
  if (review) {
    form.dataset.version = review.version;
    adminLive.entity = view.entity;
  }
  form.dataset.current = current;
  const field = form.querySelector('[data-title-manual]');
  if (field && kept && !kept.picked && adminTitleTyped(form) === kept.value) field.value = '';
  const detail = document.querySelector('#admin-detail');
  const heading = detail.querySelector('#admin-detail-title');
  // A removed main title leaves the original, as everywhere else.
  const shownTitle = current || (before ? original || 'нет названия' : '');
  if (heading && shownTitle) {
    heading.textContent = shownTitle;
    const mark = detail.querySelector('.fc-main .fc-home');
    if (mark && !before !== !current) mark.outerHTML = current ? `<span class="fc-home is-main" role="img" aria-label="Главное название" title="Главное название">${ADMIN_ICON_HOME_MAIN}</span>` : '<span class="fc-home"></span>';
    const line = detail.querySelector('[data-film-original]');
    if (line && line.textContent) line.hidden = line.textContent === shownTitle;
    const row = document.querySelector('#admin-results [data-admin-id="' + String(form.dataset.canonicalId || form.dataset.filmId).replace(/["\\]/g, '\\$&') + '"] .pl-name');
    if (row) row.textContent = shownTitle;
  }
  const tools = detail.querySelector('[data-title-main-tools]');
  if (tools && review) tools.innerHTML = adminMainTools(review);
  if (before && !current) adminTitleOpenField(form);
  const others = detail.querySelector('[data-title-variants]');
  if (others && review) {
    const html = adminTitleRows(review, form.adminExtra);
    others.hidden = !html;
    others.innerHTML = html;
  }
  const journal = detail.querySelector('[data-title-journal]');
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
    if (form && kept.replaces && form.dataset.replaces === kept.replaces && adminTitleTyped(form) === kept.value) adminTitleEdit(form, '');
    const duplicate = response.body && response.body.reason === 'duplicate_alias';
    adminTitleRelease(form, kept.requestId);
    if (duplicate || (response.body && response.body.changed === false && !response.body.idempotent)) {
      // A title the Film already has, perhaps one the list leaves out: it is listed, so it can be made the main one.
      if (duplicate && form) {
        form.adminExtra = [...(form.adminExtra || []), kept.value];
        const review = adminLive.entity && adminLive.entity.titleReview;
        const others = form.querySelector('[data-title-variants]');
        const field = form.querySelector('[data-title-manual]');
        if (field && adminTitleTyped(form) === kept.value) field.value = '';
        if (others && review) { others.innerHTML = adminTitleRows(review, form.adminExtra); others.hidden = !others.innerHTML; }
      }
      adminTitleSync(form);
      adminTitleSay(form, duplicate ? 'Такой вариант уже есть.' : 'Это название уже сохранено.');
      return;
    }
    const saved = promoted ? 'Сохранено: ' + kept.value : (kept.replaces ? 'Вариант сохранён: ' : 'Вариант добавлен: ') + kept.value;
    const ids = [kept.filmId, sentForm.dataset.canonicalId].concat(adminFormNavIds(sentForm)).filter(Boolean);
    // An edit of the title stays on its card.
    let next = promoted ? adminMissingDrop(ids) : null;
    if (kept.replaces) next = null;
    if (next && next.then) {
      // The next page is being read: the sent version must not go out again meanwhile.
      if (form) { form.dataset.busy = '1'; adminTitleSync(form); }
      next = await next;
      form = adminTitleOnScreen(storedId);
      if (form) form.dataset.busy = '0';
    }
    if (!form) return adminNote(saved);
    if (next && form === sentForm && since === adminTouched && !adminState().q && !adminTitleDraftElsewhere(form, kept.value)) {
      adminNote(saved);
      return adminOpenFilm(next.id);
    }
    // Until the new version is read, the old one must not be sent.
    form.dataset.busy = '1';
    adminTitleSync(form);
    await adminTitleRefreshSaved(form, kept);
    form.dataset.busy = '0';
    adminTitleSay(form, promoted ? 'Название сохранено.' : kept.replaces ? 'Вариант сохранён.' : 'Вариант добавлен.');
    adminTitleSync(form);
    return;
  }
  const unknown = adminTitleUnknown(response);
  const text = !unknown ? adminTitleRefusalText(response.error) : response.error === 'network' ? 'Нет ответа от сервера. Нажми ту же кнопку ещё раз: это будет та же запись, без второй правки.' : adminTitleUnknownText(kept);
  if (!form) {
    if (!unknown) adminTitleRelease(null, kept.requestId);
    lost(text);
    return;
  }
  const edited = !kept.picked && adminTitleTyped(form) !== kept.value;
  if (edited || !unknown) adminTitleRelease(form, kept.requestId);
  if (response.error === 'version_conflict') {
    form.dataset.busy = '1';
    adminTitleSync(form);
    await adminTitleRefreshSaved(form, null);
    form.dataset.busy = '0';
  }
  adminTitleSync(form);
  adminTitleSay(form, edited && unknown ? 'Поле изменено. Отправь ещё раз.' : text, true);
  if (response.error === 'readback_failed' && !edited) await adminFinishUnknownTitle(kept, await adminTitleReadCard(form));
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
  form.addEventListener('click', event => {
    if (event.target && event.target.closest && event.target.closest('[data-title-open]')) {
      adminTitleOpenField(form);
      const input = form.querySelector('[data-title-manual]');
      if (input && input.focus) input.focus();
      return;
    }
    const pencil = event.target && event.target.closest ? event.target.closest('[data-title-edit]') : null;
    if (pencil) {
      adminTitleEdit(form, pencil.getAttribute('data-title-edit'));
      edited();
      const input = form.querySelector('[data-title-manual]');
      if (input && input.focus) input.focus();
      return;
    }
    if (event.target && event.target.closest && event.target.closest('[data-title-cancel]')) {
      adminTitleEdit(form, '');
      return edited();
    }
    const cross = event.target && event.target.closest ? event.target.closest('[data-title-remove]') : null;
    if (cross) return void adminTitleRemove(form, cross.getAttribute('data-title-remove'));
    const pick = event.target && event.target.closest ? event.target.closest('[data-title-variant]') : null;
    if (pick) send(pick.getAttribute('data-title-variant'));
  });
  const frozen = adminTitlePending && adminTitleFrozen(form.dataset.storedId, adminTitlePending.command.requestId);
  const kept = frozen && {...frozen, picked: !!adminTitlePending.picked};
  if (adminTitleFlights.has(form.dataset.storedId)) {
    form.dataset.busy = '1';
    adminTitleSay(form, 'Записываем…');
    adminTitleSync(form);
  } else if (kept) adminRestoreTitleAttempt(form, kept);
  else adminTitleSync(form);
  // `chosen` is a listed variant («Сделать главным»); without it the field is added.
  function send(chosen) {
    const storedId = form.dataset.storedId;
    if (form.dataset.busy === '1' || adminTitleFlights.has(storedId)) return;
    if (form.dataset.stale) return void reread(chosen);
    const picked = typeof chosen === 'string';
    const effect = picked ? 'promote' : adminTitleAddEffect(form);
    const value = picked ? chosen : adminTitleTyped(form);
    // The command of an unknown outcome is sent again as it was, whatever the card says now.
    let body = adminTitleFrozen(storedId, form.dataset.requestId);
    const replaces = picked ? '' : form.dataset.replaces || '';
    if (!body || body.value !== value || body.effect !== effect || (body.replaces || '') !== replaces) {
      const blocked = picked ? '' : adminTitleBlocked(form);
      if (blocked) return adminTitleSay(form, blocked, true);
      body = {filmId: form.dataset.filmId, requestId: adminTitleRequestId(), mode: 'manual', value, expectedVersion: form.dataset.version, effect, ...(replaces ? {replaces} : {})};
      adminTitleHold(storedId, body);
      if (picked) adminTitlePending.picked = true;
      body = adminTitleFrozen(storedId, body.requestId);
    }
    form.dataset.requestId = body.requestId;
    form.dataset.busy = '1';
    adminTitleFlights.add(storedId);
    adminTitleSync(form);
    adminTitleSay(form, 'Записываем…');
    const kept = {...JSON.parse(JSON.stringify(body)), picked: !!(adminTitlePending && adminTitlePending.picked)};
    const since = adminTouched;
    adminSaveFilmTitle(storedId, body).then(response => adminTitleSettle(form, storedId, kept, response, since));
  }
  // The version on screen is old: read the card, then send. A title changed elsewhere is shown first and not overwritten.
  async function reread(chosen) {
    const shown = form.dataset.current || '';
    form.dataset.busy = '1';
    adminTitleSync(form);
    adminTitleSay(form, 'Читаем карточку…');
    const read = await adminTitleRefreshSaved(form, null);
    form.dataset.busy = '0';
    if (adminTitleOnScreen(form.dataset.storedId) !== form) return;
    adminTitleSync(form);
    if (!read) return adminTitleSay(form, 'Карточка не прочитана. Нажми кнопку ещё раз.', true);
    if ((form.dataset.current || '') !== shown) return adminTitleSay(form, adminTitleRefusalText('version_conflict'), true);
    send(chosen);
  }
  // «Добавить» and Enter in the field.
  form.addEventListener('submit', event => {
    event.preventDefault();
    send();
  });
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
    description: 'Страница владельца: поиск фильмов по всему каталогу и карточка фильма. Название по-русски добавляется кнопкой «Добавить».',
    search: 'Название фильма',
    empty: 'Такого фильма нет.',
  },
  people: {
    section: 'Люди',
    description: 'Страница владельца: поиск людей по всему каталогу и карточка человека. Русское имя добавляется кнопкой «Добавить».',
    search: 'Имя человека',
    empty: 'Никого не нашлось.',
  },
};

function adminApplyChrome(view) {
  const root = document.documentElement;
  if (root && root.classList) {
    root.classList.toggle('admin-is-people', view === 'people');
  }
  const chrome = ADMIN_CHROME[view];
  PageTitle.set(PageTitle.admin(chrome.section));
  const meta = document.querySelector('meta[name="description"]');
  if (meta) meta.setAttribute('content', chrome.description);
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
  for (const name of ['films', 'people']) {
    const link = document.querySelector('#admin-view-' + name);
    if (link) link.setAttribute('aria-current', view === name ? 'page' : 'false');
  }
}

// Every render reads the section's list from its first page, and the opened record.
function adminRender() {
  const state = adminState();
  adminLive.state = state;
  adminShowView(state.view);
  if (typeof adminDuplicatesSync === 'function') adminDuplicatesSync(state);
  if (typeof adminNamelessSync === 'function') adminNamelessSync(state);
  if (typeof adminMissingSync === 'function') adminMissingSync(state);
  if (typeof adminStuckSync === 'function') adminStuckSync(state);
  if (typeof adminRemovedSync === 'function') adminRemovedSync(state);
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
    // ADR 0243 decision 5: a card opened by another spelling of the Film (an old link) takes the Film's own `film.id` address, in place.
    const canonicalId = state.kind === 'film' && state.id && view.mode === 'ready' ? (adminNavigation(view) || {}).canonicalId : null;
    if (canonicalId && canonicalId !== state.id && canonicalId.indexOf('film:') === 0) {
      state.id = canonicalId;
      adminWrite(state, 'replace');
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
  // A search leaves «Убранные» and hides its link.
  delete state.removed;
  if (typeof adminRemovedSync === 'function') adminRemovedSync(state);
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
  if (link.closest && link.closest('#admin-stuck') && !adminNarrow()) return adminOpenFilm(link.getAttribute('data-admin-id'));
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
  if (event.target && event.target.closest && (event.target.closest('[data-title-review]') || event.target.closest('[data-merge-query]'))) return;
  const state = adminState();
  if (!state.q) return;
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
    after: typeof adminDuplicatesSettled === 'function' ? adminDuplicatesSettled : null,
    // On a wide screen the first line is opened at once, without moving the caret.
    ready: row => {
      const state = adminState();
      if (state.view !== 'people' || state.q || state.id || !window.matchMedia || adminNarrow()) return;
      adminWrite({view: 'people', q: '', kind: 'person', id: row.id, sort: ''}, 'replace');
      adminRender();
    },
  });
  if (typeof adminDuplicatesBind === 'function') adminDuplicatesBind(document.querySelector('#admin-duplicates'), adminOfferMerge);
  if (typeof adminStuckBind === 'function') adminStuckBind(document.querySelector('#admin-stuck'), onAdminResult);
  if (typeof adminMissingBind === 'function') adminMissingBind(document.querySelector('#admin-title-queue'), onAdminResult, row => {
    const state = adminState();
    if (state.view !== 'films' || state.removed || state.q || state.id || !window.matchMedia || adminNarrow()) return;
    adminWrite({view: 'films', q: '', kind: 'film', id: row.id, sort: ''}, 'replace');
    adminRender();
  });
  const catalog = document.querySelector('#admin-catalog');
  if (catalog) for (const type of ['click', 'input', 'focusin', 'keydown']) catalog.addEventListener(type, adminTouch, true);
  document.querySelector('#admin-detail').addEventListener('click', onAdminDetailClick);
  if (typeof adminBindRemovedList === 'function') adminBindRemovedList(document.querySelector('#admin-removed'));
  const catalogBack = document.querySelector('#admin-detail-back');
  if (catalogBack) catalogBack.addEventListener('click', onAdminDetailBack);
  document.querySelector('.admin-views').addEventListener('click', onAdminView);
  if (window.matchMedia) {
    const narrowMedia = window.matchMedia('(max-width: 800px)');
    if (narrowMedia.addEventListener) narrowMedia.addEventListener('change', () => adminPlaceCatalog());
  }
  window.addEventListener('keydown', onAdminKey);
  window.addEventListener('popstate', onAdminHistory);
  adminWrite(adminState(), 'replace');
  adminRender();
}

startAdmin();
