'use strict';
// AIR-1106: the saved «Сценарии» block of the main page, «Фильмы», «Программа», «Люди» and the collection pages. The presets of all pages are one document with one ETag and
// one limit, so they are read and written here once; each mounted view lists only its own page. What a scenario holds and what applying it does
// stays in each page's script.
const Scenarios = (() => {
  const LIMIT = 30;
  // The collection scenarios are a second document (src/filter-presets.js) with its own ETag and limit. `latest` numbers the latest read or committed
  // write of a document: an answer of an earlier read is stale and is dropped.
  const storeAt = path => ({path, items: [], etag: '"none"', loading: null, loaded: false, failed: false, saving: false, latest: 0});
  const main = storeAt('/api/ui/filter-presets'), collections = storeAt('/api/ui/collection-presets');
  const storeOf = page => page === 'collection' ? collections : main;
  const views = new Set();
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  // A stored query without `page` is a main page one.
  const pageOf = query => new URLSearchParams(String(query || '')).get('page') || 'main';
  const template = (page, note) => `<div class="presets-head"><h2 id="presets-title-${page}">Сценарии</h2><button type="button" class="preset-add" data-preset-save aria-label="Сохранить текущие фильтры как сценарий">+ Сохранить</button></div>`
    + `<p class="presets-empty">Нет сценариев</p><ul class="preset-list"></ul>`
    + `<form class="preset-editor" hidden><input class="preset-name" maxlength="80" aria-label="Название сценария" placeholder="Название" autocomplete="off"><button type="submit" class="preset-primary">Сохранить</button><button type="button" class="preset-cancel" data-preset-cancel aria-label="Отмена">Отмена</button></form>`
    + `<p class="preset-status" role="status"></p>${note ? `<p class="presets-note">${escape(note)}</p>` : ''}`;
  const renderAll = () => {for (const view of views) view.render();};

  // AIR-1203: the «⋯» menu floats over the page (position: fixed), so a scrolling list, sidebar or drawer never clips it. One is open at a time;
  // a click outside, Escape or moving the focus away closes it.
  let menu = null, watching = false;
  function place() {
    const {details} = menu, box = details.querySelector?.('div'), summary = details.querySelector?.('summary');
    if (!box?.style || !summary?.getBoundingClientRect || typeof window === 'undefined') return;
    const at = summary.getBoundingClientRect(), list = details.closest?.('.preset-list')?.getBoundingClientRect();
    // A row scrolled out of the screen or of its list takes the menu with it.
    if (at.bottom <= 0 || at.top >= window.innerHeight) return closeMenu();
    if (list && (at.bottom <= list.top || at.top >= list.bottom)) return closeMenu();
    const below = at.bottom + 4, height = box.offsetHeight;
    box.style.top = Math.max(8, below + height > window.innerHeight - 8 ? at.top - 4 - height : below) + 'px';
    box.style.left = Math.max(8, at.right - box.offsetWidth) + 'px';
  }
  function closeMenu(refocus = false) {
    if (!menu) return;
    const {details, reset} = menu;
    menu = null;
    details.open = false;
    reset(details);
    if (refocus) details.querySelector?.('summary')?.focus?.();
  }
  // A menu replaced by a re-render is gone already.
  const openedMenu = () => {if (menu && menu.details.isConnected === false) menu = null; return menu;};
  function showMenu(details, reset) {
    if (openedMenu() && menu.details !== details) closeMenu();
    menu = {details, reset};
    place();
  }
  function watch() {
    if (watching || typeof document === 'undefined' || !document.addEventListener) return;
    watching = true;
    const outside = event => {if (openedMenu() && !menu.details.contains(event.target)) closeMenu();};
    const follow = () => {if (openedMenu()) place();};
    document.addEventListener('pointerdown', outside, true);
    // Only a real move: a browser that does not focus a clicked button reports no next target.
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !openedMenu()) return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    }, true);
    document.addEventListener('scroll', follow, true);
    if (typeof window !== 'undefined') window.addEventListener?.('resize', follow);
  }

  // One read at a time unless a `fresh` one is asked for; the answer replaces the shared list.
  function load(fresh = false, store = main) {
    if (store.loading && !fresh) return store.loading;
    const turn = ++store.latest;
    store.loading = (async () => {
      let read = null;
      try {
        const response = await fetch(store.path);
        if (!response.ok) throw new Error();
        const data = await response.json();
        read = {items: Array.isArray(data.presets) ? data.presets : [], etag: response.headers.get('ETag') || '"none"'};
      } catch {}
      // Whoever waits for a superseded read waits for the one that replaced it.
      if (turn !== store.latest) return store.loading;
      store.loading = null;
      if (read) Object.assign(store, read, {loaded: true, failed: false});
      else store.failed = true;
      renderAll();
    })();
    return store.loading;
  }
  // For a page shown before the background reads: asks only when nothing has been read yet.
  const ensure = page => storeOf(page).loaded ? Promise.resolve() : load(false, storeOf(page));

  // -> {ok} or {message} for the view that asked.
  async function send(store, method, path, body) {
    if (store.saving) return {ok: false};
    store.saving = true;
    try {
      const options = {method, headers: {'If-Match': store.etag}};
      if (body) {options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(body);}
      const response = await fetch(path, options);
      if (response.status === 412) {await load(true, store); return {message: 'Сценарии изменились на другом устройстве. Список обновлён — повтори действие.'};}
      if (!response.ok) {
        if (response.status !== 400) return {message: 'Не удалось сохранить сценарий.'};
        let error = '';
        try {error = (await response.json()).error;} catch {}
        return {limit: error === 'Too many filter presets', message: 'Проверь название сценария.'};
      }
      const data = await response.json();
      store.latest++;
      store.loading = null;
      if (Array.isArray(data.presets)) {store.items = data.presets; store.loaded = true; store.failed = false;}
      store.etag = response.headers.get('ETag') || store.etag;
      return {ok: true};
    } catch {return {message: 'Не удалось сохранить сценарий.'};}
    finally {store.saving = false;}
  }

  // `page` is 'main', 'guide', 'films', 'people' or 'collection'. `getQuery()` answers the filters on screen without `page`, or null while they cannot be saved.
  // `apply(query)` may answer (or resolve to) a line for the owner. `isCurrent(query)` says whether a stored query is what is on screen.
  function mount(root, {page = 'main', getQuery, apply, isCurrent, note = ''}) {
    if (!root) return null;
    root.innerHTML = template(page, note);
    root.setAttribute?.('aria-labelledby', 'presets-title-' + page);
    const $ = selector => root.querySelector(selector);
    let editor = null, prompt = null, status = '';
    const store = storeOf(page), PATH = store.path;
    const own = () => store.items.filter(item => pageOf(item.query) === page);
    const find = id => own().find(item => item.id === id);
    const current = item => {try {return !!item && !!isCurrent(item.query);} catch {return false;}};
    const stored = () => {
      const query = getQuery();
      if (query === null) return null;
      return page === 'main' ? query : 'page=' + page + (query ? '&' + query : '');
    };
    const focus = selector => $(selector)?.focus?.();
    const actionsOf = action => action ? `<p class="preset-confirm">${action === 'delete' ? 'Удалить этот сценарий?' : 'Заменить сохранённые условия текущими?'}</p><button type="button" data-preset-confirm="${action}">Да</button><button type="button" data-preset-dismiss>Нет</button>` : '<button type="button" data-preset-rename>Переименовать</button><button type="button" data-preset-update>Обновить</button><button type="button" data-preset-delete>Удалить</button>';
    // A closed menu forgets its question; only its own content changes, so the click that closed it still lands.
    const forget = details => {
      if (!prompt) return;
      prompt = null;
      const box = details.querySelector?.('div');
      if (box) box.innerHTML = actionsOf();
    };
    // The question replaces the actions of the menu that stays open.
    function ask(id, action) {
      prompt = {id, action};
      render();
      const details = $(applyButton(id))?.closest?.('.preset-row')?.querySelector('.preset-actions');
      if (!details) return;
      showMenu(details, forget);
      details.querySelector('[data-preset-confirm]')?.focus?.();
    }
    const applyButton = id => '[data-preset-apply="' + String(id).replace(/"/g, '') + '"]';
    function render() {
      const items = own(), empty = $('.presets-empty'), line = $('.preset-status'), form = $('.preset-editor'), add = $('[data-preset-save]');
      empty.hidden = items.length > 0 || !!store.loading && !store.loaded;
      line.textContent = status || (store.failed ? 'Не удалось загрузить сценарии.' : '');
      form.hidden = !editor;
      // One "save" call to action at a time: the head button gives way to the editor's own primary button.
      add.hidden = !!editor;
      $('.preset-list').innerHTML = items.map(item => {
        const asked = prompt?.id === item.id, on = current(item);
        return `<li class="preset-row${on ? ' is-current' : ''}"><button type="button" class="preset-apply" data-preset-apply="${escape(item.id)}" title="${escape(item.name)}"${on ? ' aria-current="true"' : ''}>${escape(item.name)}</button><details class="preset-actions"${asked ? ' open' : ''}><summary aria-label="Действия: ${escape(item.name)}">⋯</summary><div>${actionsOf(asked && prompt.action)}</div></details></li>`;
      }).join('');
    }
    // Only the «current» mark follows a changed filter: an open action menu stays.
    function refresh() {
      const items = own();
      if (!items.length) return;
      for (const row of $('.preset-list').querySelectorAll?.('.preset-row') || []) {
        const button = row.querySelector('[data-preset-apply]'), on = current(items.find(item => item.id === button?.dataset?.presetApply));
        row.classList.toggle('is-current', on);
        if (on) button.setAttribute('aria-current', 'true'); else button.removeAttribute?.('aria-current');
      }
    }
    async function write(method, path, body) {
      const result = await send(store, method, path, body);
      if (result.ok) {status = ''; editor = null; prompt = null;}
      // The limit counts the scenarios of every page, so it is reached while this list is shorter.
      else if (result.limit) status = `Лимит — ${LIMIT} сценариев на все ${page === 'collection' ? 'списки' : 'страницы'} вместе, он уже достигнут (здесь: ${own().length}). Удали ненужный здесь или на другой странице.`;
      else if (result.message) status = result.message;
      renderAll();
      return !!result.ok;
    }
    const withQuery = run => {
      const query = stored();
      if (query !== null) return run(query);
      status = 'Фильтры ещё загружаются. Попробуй чуть позже.';
      render();
      return Promise.resolve(false);
    };
    const create = name => withQuery(query => write('POST', PATH, {name, query}));
    const rename = (id, name) => write('PATCH', PATH + '/' + encodeURIComponent(id), {name});
    const update = id => withQuery(query => write('PATCH', PATH + '/' + encodeURIComponent(id), {query}));
    const remove = id => write('DELETE', PATH + '/' + encodeURIComponent(id));
    function close() {
      const back = editor?.mode === 'rename' ? applyButton(editor.id) : '[data-preset-save]';
      editor = null; status = ''; render(); focus(back);
    }
    async function choose(id) {
      const item = find(id);
      if (!item) return;
      status = '';
      $('.preset-status').textContent = '';
      const message = await apply(item.query);
      if (message) {status = message; render();} else refresh();
    }
    async function submit() {
      const input = $('.preset-name'), name = String(input?.value || '').trim(), mode = editor?.mode, id = editor?.id;
      if (!name) {status = 'Введи название сценария.'; render(); input?.focus?.(); return;}
      if (mode === 'rename' ? await rename(id, name) : await create(name)) focus(mode === 'rename' ? applyButton(id) : '[data-preset-save]');
      else input?.focus?.();
    }
    function openEditor(next, value) {
      editor = next; prompt = null; status = ''; render();
      const input = $('.preset-name');
      if (input) {input.value = value; input.focus?.();}
    }
    $('[data-preset-save]').addEventListener('click', () => openEditor({mode: 'create'}, ''));
    $('.preset-editor').addEventListener('submit', event => {event.preventDefault(); return submit();});
    $('.preset-editor').addEventListener('keydown', event => {if (event.key === 'Escape') {event.preventDefault(); close();}});
    $('[data-preset-cancel]').addEventListener('click', close);
    $('.preset-list').addEventListener('click', event => {
      const target = event.target, button = target.closest?.('[data-preset-apply]');
      if (button) return choose(button.dataset.presetApply);
      const id = target.closest?.('.preset-row')?.querySelector('[data-preset-apply]')?.dataset.presetApply;
      if (target.closest?.('[data-preset-rename]')) openEditor({mode: 'rename', id}, find(id)?.name || '');
      else if (target.closest?.('[data-preset-update]')) ask(id, 'update');
      else if (target.closest?.('[data-preset-delete]')) ask(id, 'delete');
      else if (target.closest?.('[data-preset-dismiss]')) {prompt = null; render(); $(applyButton(id))?.closest?.('.preset-row')?.querySelector('summary')?.focus?.();}
      else if (target.closest?.('[data-preset-confirm="update"]')) return update(id);
      else if (target.closest?.('[data-preset-confirm="delete"]')) return remove(id);
    });
    // `toggle` does not bubble.
    $('.preset-list').addEventListener('toggle', event => {
      const details = event.target;
      if (details.isConnected === false) return;
      if (details.open) showMenu(details, forget);
      else if (menu?.details === details) {menu = null; forget(details);}
    }, true);
    watch();
    const view = {render, refresh, create, rename, update, remove, items: own};
    views.add(view);
    render();
    return view;
  }
  return {mount, load, ensure, LIMIT};
})();
