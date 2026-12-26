// The Limb «Застряло» page (ADR 0306). One bounded read on open and one per «Проверить ещё»; one read per opened row or search.
// «Это он» is the existing identity confirm and execute pair, «Отменить» the existing revoke. Nothing is repeated on an unknown outcome.
const LIMB_GROUPS = [['title', 'Такого названия нигде нет'], ['year', 'Есть такой фильм, но другого года'], ['runtime', 'Есть такой фильм, но длина не та'],
  ['same', 'Несколько одинаковых, не различить'], ['held', 'Фильм найден, ждёт подтверждения'], ['other', 'Другое']];
const LIMB_PAGE = 20;
const LIMB_BASIS = 'Выбрано владельцем в Лимбе';
const LIMB_REFUSALS = {
  film_absent: 'Нет в каталоге: привязать пока нельзя',
  already_current: 'Уже привязан',
};
const LIMB_ERRORS = {
  writer_active: 'Сейчас идёт проверка программы. Попробуй чуть позже.',
  lease_held: 'Сейчас идёт проверка программы. Попробуй чуть позже.',
  series_unknown: 'Сейчас нельзя проверить состояние. Попробуй позже.',
  record_changed: 'Запись успела измениться. Открой её заново.',
  stale_pin: 'Запись успела измениться. Попробуй ещё раз.',
  not_found: 'Этой записи уже нет в программе.',
  network: 'Ответа не было. Неизвестно, сохранилось ли: обнови страницу, прежде чем повторять.',
  in_progress: 'Неизвестно, сохранилось ли: обнови страницу, прежде чем повторять.',
};
const limbState = {rows: [], next: null, open: null, shown: {}, opened: new Set(['title']), detail: null, solved: new Map(), failed: new Map(), busy: false, turn: 0, loaded: false};
const limbEl = selector => document.querySelector(selector);
function limbEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
}
const limbErrorText = code => LIMB_ERRORS[code] || 'Не получилось. Ничего не изменено.';
const limbMeta = (year, minutes) => [year, minutes && minutes.length ? minutes.join(', ') + ' мин' : null].filter(Boolean).join(' · ');
function limbCountry(code) {
  try { return new Intl.DisplayNames(['ru'], {type: 'region'}).of(code) || code; } catch { return code; }
}

// Only a clear contradiction is named: the two years differ by more than one.
function limbYearWarning(item) {
  const aired = Number(limbState.detail?.programme?.year), year = Number(item.year);
  return aired && year && Math.abs(aired - year) > 1 ? `<em class="lb-warn">Год не совпадает: в программе ${aired}</em>` : '';
}
function limbCandidateHtml(item) {
  const id = limbEscape(item.tmdbId);
  const facts = [item.original, item.year, item.runtime ? item.runtime + ' мин' : null, item.countries.map(limbCountry).join(', ')].filter(Boolean);
  const people = [['Режиссёр', item.directors], ['В ролях', item.cast]].filter(([, list]) => list.length)
    .map(([label, list]) => `<div><dt>${label}</dt><dd>${limbEscape(list.join(', '))}</dd></div>`).join('');
  const action = item.refusal ? `<span class="lb-no">${limbEscape(LIMB_REFUSALS[item.refusal] || 'Привязать нельзя')}</span>`
    : `<button type="button" class="pc-button" data-pick="${id}"${limbState.busy ? ' disabled' : ''}>Это он</button>`;
  return `<article class="lb-film">
    ${item.poster ? `<img src="${limbEscape(item.poster)}" alt="" width="62" height="93" loading="lazy">` : '<span class="lb-poster"></span>'}
    <div class="lb-body"><b>${limbEscape(item.title)}</b><small>${limbEscape(facts.join(' · '))}</small>${item.refusal ? '' : limbYearWarning(item)}
      ${people ? `<dl>${people}</dl>` : ''}${item.overview ? `<p>${limbEscape(item.overview)}</p>` : ''}
      <div class="lb-foot"><a href="https://www.themoviedb.org/movie/${id}" target="_blank" rel="noopener">TMDB ↗</a><a href="https://letterboxd.com/tmdb/${id}" target="_blank" rel="noopener">Letterboxd ↗</a>${action}</div>
    </div></article>`;
}
function limbDetailHtml() {
  const detail = limbState.detail;
  if (!detail || detail.loading && !detail.programme) return '<p class="pl-note" role="status">Ищу…</p>';
  if (detail.error && !detail.programme) return `<p class="admin-note is-failed" role="alert">${limbEscape(detail.error)}</p>`;
  const p = detail.programme;
  const facts = [limbMeta(p.year, p.minutes), p.categories.join(', ')].filter(Boolean).join(' · ');
  const list = detail.loading ? '<p class="pl-note" role="status">Ищу…</p>'
    : detail.searchFailed ? '<p class="pl-note">Поиск сейчас не отвечает.</p>'
      : detail.candidates.length ? detail.candidates.map(limbCandidateHtml).join('') : '<p class="pl-note">Ничего не нашлось.</p>';
  return `<div class="lb-epg"><span>В программе</span><b>${limbEscape(p.title)}</b><small>${limbEscape(facts)}</small>${p.description ? `<p>${limbEscape(p.description)}</p>` : ''}</div>
    <form class="search-panel" role="search" data-search><label class="search-box"><input type="search" name="q" value="${limbEscape(detail.query)}" aria-label="Название фильма" autocomplete="off" enterkeyhint="search" maxlength="200"></label></form>
    ${detail.error ? `<p class="admin-note is-failed" role="alert">${limbEscape(detail.error)}</p>` : ''}${list}`;
}
function limbRowHtml(row) {
  const solved = limbState.solved.get(row.key);
  const key = limbEscape(row.key);
  if (solved) {
    return `<li data-key="${key}"><div class="lb-row is-solved"><span class="lb-name">✓ ${limbEscape(row.title)}<i>${limbEscape(solved.text)}</i></span>${solved.requestId ? `<button type="button" class="pc-link" data-undo${limbState.busy ? ' disabled' : ''}>Отменить</button>` : ''}</div></li>`;
  }
  const open = limbState.open === row.key;
  const failed = limbState.failed.get(row.key);
  return `<li data-key="${key}"><div class="lb-row"><span class="lb-name">${limbEscape(row.title)}<i>${limbEscape(limbMeta(row.year, row.minutes))}</i></span>
    <button type="button" class="pc-button is-quiet" data-open aria-expanded="${open}">${open ? 'Закрыть' : 'Указать фильм'}</button></div>${failed ? `<p class="admin-note is-failed" role="alert">${limbEscape(failed)}</p>` : ''}${open ? `<div class="lb-detail">${limbDetailHtml()}</div>` : ''}</li>`;
}
function limbRender() {
  limbEl('#limb-groups').innerHTML = LIMB_GROUPS.map(([group, name]) => {
    const rows = limbState.rows.filter(row => row.group === group);
    if (!rows.length) return '';
    const limit = limbState.shown[group] || LIMB_PAGE;
    const more = rows.length - limit;
    return `<details class="lb-group" data-group="${group}"${limbState.opened.has(group) ? ' open' : ''}><summary><span>${name}</span><b>${rows.length}</b></summary>
      <ul>${rows.slice(0, limit).map(limbRowHtml).join('')}</ul>${more > 0 ? `<button type="button" class="pc-link" data-more="${group}">Ещё ${more}</button>` : ''}</details>`;
  }).join('');
  // Never a total: while the walk has a next window, the numbers are only what is shown.
  const count = limbState.rows.length;
  limbEl('#limb-status').textContent = limbState.next ? `Показано ${count}, проверено не всё` : count ? `Показано ${count}, это все` : 'Ничего не застряло';
  limbEl('#limb-next').hidden = !limbState.next;
}
async function limbLoad() {
  const button = limbEl('#limb-next');
  button.disabled = true;
  const result = await adminCall('/limb/stuck', {after: limbState.next});
  button.disabled = false;
  if (!result.ok) {
    limbEl('#limb-status').textContent = result.error === 'not_authoritative' ? 'Список сейчас недоступен.' : 'Не удалось прочитать список. Обнови страницу.';
    return;
  }
  limbState.rows = limbState.rows.concat(result.body.rows);
  limbState.next = result.body.next;
  // The first non-empty group is open when the usual one is empty.
  if (!limbState.loaded) {
    const first = LIMB_GROUPS.find(([group]) => limbState.rows.some(row => row.group === group));
    if (first) limbState.opened = new Set([first[0]]);
    limbState.loaded = limbState.rows.length > 0;
  }
  limbRender();
}
async function limbSearchFor(key, query) {
  const turn = ++limbState.turn;
  limbState.detail = {...(limbState.detail || {}), loading: true, error: null};
  limbRender();
  const result = await adminCall('/limb/candidates', {key, q: query});
  if (turn !== limbState.turn || limbState.open !== key) return;
  limbState.detail = result.ok ? {...result.body, loading: false, error: null} : {...limbState.detail, loading: false, candidates: limbState.detail.candidates || [], error: limbErrorText(result.error)};
  limbRender();
}
function limbFail(key, code) {
  limbState.failed.set(key, limbErrorText(code));
}
async function limbPick(key, tmdbId) {
  if (limbState.busy) return;
  const film = limbState.detail.candidates.find(item => item.tmdbId === tmdbId);
  limbState.busy = true;
  limbState.failed.delete(key);
  limbRender();
  try {
    const read = await loadDiscoveryRecovery(key);
    if (read.mode !== 'ready') return limbFail(key, read.error);
    const confirmed = await confirmDiscoveryIdentity({key, pin: read.answer.pin, effect: 'assign', tmdbId, basis: LIMB_BASIS, manualChoice: true});
    if (!confirmed.ok) return limbFail(key, confirmed.body?.reason || confirmed.error);
    const done = await executeDiscoveryIdentity(confirmed.body.confirmation);
    if (!done.ok || done.body.state !== 'applied' && done.body.state !== 'succeeded') return limbFail(key, done.body?.reason || done.error || 'in_progress');
    limbState.solved.set(key, {text: [film.title, film.year].filter(Boolean).join(' · '), requestId: confirmed.body.confirmation.idempotencyKey});
    if (limbState.open === key) {
      limbState.open = null;
      limbState.detail = null;
    }
  } finally {
    limbState.busy = false;
    limbRender();
  }
}
async function limbUndo(key) {
  if (limbState.busy) return;
  const solved = limbState.solved.get(key);
  limbState.busy = true;
  limbRender();
  try {
    const preview = await revokePreviewGet(key, solved.requestId);
    const confirmed = preview.ok ? await revokeConfirmPost({key, requestId: solved.requestId, pin: preview.body.pin, basis: LIMB_BASIS}) : preview;
    const done = confirmed.ok ? await revokeExecutePost(confirmed.body.confirmation) : confirmed;
    if (done.ok) limbState.solved.delete(key);
    else limbState.solved.set(key, {...solved, text: limbErrorText(done.error)});
  } finally {
    limbState.busy = false;
    limbRender();
  }
}
function limbClick(event) {
  const target = selector => event.target.closest(selector);
  const key = target('li[data-key]')?.getAttribute('data-key');
  if (target('[data-open]')) {
    limbState.turn++;
    limbState.detail = null;
    limbState.open = limbState.open === key ? null : key;
    if (limbState.open) return limbSearchFor(key, '');
    return limbRender();
  }
  if (target('[data-pick]')) return limbPick(key, target('[data-pick]').getAttribute('data-pick'));
  if (target('[data-undo]')) return limbUndo(key);
  if (target('[data-more]')) {
    const group = target('[data-more]').getAttribute('data-more');
    limbState.shown[group] = (limbState.shown[group] || LIMB_PAGE) + LIMB_PAGE;
    return limbRender();
  }
}
limbEl('#limb-groups').addEventListener('click', limbClick);
limbEl('#limb-groups').addEventListener('submit', event => {
  event.preventDefault();
  if (limbState.open && !limbState.busy) limbSearchFor(limbState.open, new FormData(event.target).get('q').trim());
});
// `toggle` does not bubble: listen in the capture phase so a re-render keeps the groups the owner opened.
limbEl('#limb-groups').addEventListener('toggle', event => {
  const group = event.target.getAttribute('data-group');
  if (event.target.open) limbState.opened.add(group);
  else limbState.opened.delete(group);
}, true);
limbEl('#limb-next').addEventListener('click', limbLoad);
limbLoad();
