// Channel admin page (AIR-562). Lists the channels, sets the policy of one or of several at once, sets the owner category of one, and imports an M3U that is
// parsed HERE: only normalized {sourceId,name,group} entries go to the server. Nothing runs on page open but one read.
const CHANNELS_PAGE_SIZE = 100;
const CHANNELS_POLICIES = [['discover', 'Искать новые'], ['known_only', 'Только известные'], ['deny_all', 'Не сканировать']];
// A write's outcome is unknown when no answer arrived or it cannot be read: a platform 5xx (a resource limit, a timeout) can follow a committed batch.
const CHANNELS_UNKNOWN = ['network', 'unreadable', 'readback_failed', 'storage_unavailable'];
const channelsUnknown = result => CHANNELS_UNKNOWN.includes(result.error) || (result.status >= 500 && result.error !== 'channel_authority_unavailable');
const CHANNELS_NOT_SEEN = 'Ответа не было, и изменения в базе не видно.';
const CHANNELS_STILL_UNKNOWN = 'Неизвестно, сохранилось ли. Обнови страницу, прежде чем повторять.';
const CHANNELS_LIST_CHANGED = 'Пока ты смотрел, список изменился. Ничего не изменено: проверь выбор и нажми политику ещё раз.';
const CHANNELS_ERROR_TEXT = {
  stale_revision: 'Пока ты смотрел, каналы изменились. Список обновлён, повтори.',
  channel_authority_unavailable: 'Каналы сейчас недоступны. Ничего не изменено.',
  storage_unavailable: 'Неизвестно, сохранилось ли. Проверь список, прежде чем повторять.',
  readback_failed: 'Неизвестно, сохранилось ли. Проверь список, прежде чем повторять.',
  network: 'Нет ответа сервера. Неизвестно, сохранилось ли: проверь список, прежде чем повторять.',
  unknown_channel: 'Такого канала больше нет. Ничего не изменено.',
  unknown_category: 'Такой категории нет. Ничего не изменено.',
  invalid_import: 'Сервер не принял плейлист. Ничего не записано.',
  body_too_large: 'Плейлист слишком большой. Ничего не записано.',
};
const channelsState = {data: null, items: [], ids: [], policy: '', sort: 'name', unclassified: false, unlisted: false, selected: new Set(), open: null, bulk: null, busy: false, load: 0,
  view: 0, pending: true, parsed: null, submission: null, sourceSha: null, importRequestId: null, preview: null};
const channelsEl = selector => document.querySelector(selector);
function channelsEscape(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
}
const channelsPolicyName = policy => (CHANNELS_POLICIES.find(item => item[0] === policy) || [null, 'Как в категории'])[1];
function channelsPlural(n, one, few, many) {
  const a = n % 10, b = n % 100;
  return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
}
const channelsCountText = n => `${n} ${channelsPlural(n, 'канал', 'канала', 'каналов')}`;
function channelsMessage(text, error) {
  const node = channelsEl('#channels-message');
  node.hidden = !text;
  node.textContent = text || '';
  node.className = 'admin-note' + (error ? ' is-failed' : '');
  if (text) node.focus();
}
function channelsErrorText(result) {
  return CHANNELS_ERROR_TEXT[result.error] || 'Не получилось (' + result.error + '). Ничего не изменено.';
}
function channelsSavedClause() {
  return EpgChannelAdmin.activationView(channelsState.data && channelsState.data.activation).saved;
}
function channelsCategoryKey(name) {return String(name).normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();}
function channelsFilters() {
  return {q: channelsEl('#channels-q').value.trim(), category: channelsEl('#channels-category').value, policy: channelsState.policy, source: channelsState.unlisted ? 'unlisted' : '', queue: channelsState.unclassified ? 'unclassified' : ''};
}

// ---- list ---------------------------------------------------------------------------------------------------------------------------------------
function channelsRenderFilters() {
  const data = channelsState.data;
  channelsEl('#channels-policy').innerHTML = [['', 'Все', data.totals.channels], ...CHANNELS_POLICIES.map(([key, name]) => [key, name, data.totals.byPolicy[key]])]
    .map(([key, name, count]) => `<button type="button" data-policy="${key}" aria-pressed="${channelsState.policy === key}">${name} <small>${count}</small></button>`).join('');
  const select = channelsEl('#channels-category');
  const current = select.value;
  select.innerHTML = '<option value="">Все категории</option><option value="none">Без категории</option>' + data.categories.map(c => `<option value="${channelsEscape(c.key)}">${channelsEscape(c.name)}</option>`).join('');
  select.value = [...select.options].some(o => o.value === current) ? current : '';
  // The queue «Панель управления» links to (`?queue=unclassified`): no category and no policy of its own. Pressed, it says how to clear it.
  const queue = channelsEl('#channels-unclassified');
  queue.innerHTML = `Без категории и своей политики <small>${data.totals.unclassified}</small>${channelsState.unclassified ? ' ✕' : ''}`;
  queue.setAttribute('aria-pressed', String(channelsState.unclassified));
  queue.hidden = !data.totals.unclassified && !channelsState.unclassified;
  channelsEl('#channels-unlisted').setAttribute('aria-pressed', String(channelsState.unlisted));
  channelsEl('#channels-unlisted').hidden = !data.totals.unlisted && !channelsState.unlisted;
}
// The short label of a category; two categories that would read the same keep their full names.
function channelsCategoryLabel(name) {
  const label = EpgChannelAdmin.categoryLabel(name);
  const twins = (channelsState.data.categories || []).filter(c => EpgChannelAdmin.categoryLabel(c.name) === label);
  return twins.length > 1 ? name : label;
}
function channelsEditorHtml(row) {
  const owner = row.ownerCategory ? row.ownerCategory.key : '';
  const provider = row.category ? 'Как в плейлисте: ' + row.category.name : 'Без категории';
  const categories = `<option value="">${channelsEscape(provider)}</option>` + channelsState.data.categories.map(c => `<option value="${channelsEscape(c.key)}"${c.key === owner ? ' selected' : ''}>${channelsEscape(c.name)}</option>`).join('');
  const notes = [row.overrideNote, row.ownerCategoryNote].filter(Boolean).map(channelsEscape).join(' · ');
  return `<div class="ch-editor">
    <div class="f-seg" role="group" aria-label="Политика канала">${[...CHANNELS_POLICIES, ['', 'Как в категории']].map(([key, name]) => `<button type="button" data-set="${key}" aria-pressed="${(row.overridePolicy || '') === key}">${name}</button>`).join('')}</div>
    <select class="ch-select" data-field="category" aria-label="Категория канала">${categories}</select>
    <small class="ch-meta">${channelsEscape(row.channelId)}${notes ? ' · ' + notes : ''}</small></div>`;
}
function channelsItemHtml(row) {
  const id = channelsEscape(row.channelId);
  const name = channelsEscape(row.name || row.channelId);
  const category = (row.ownerCategory || row.category || {}).name;
  const label = category ? channelsCategoryLabel(category) : 'Без категории';
  const open = channelsState.open === row.channelId;
  return `<li class="ch-item" data-channel="${id}">
    <div class="ch-row">
      <label class="ch-pick"><input type="checkbox" data-select aria-label="Выбрать ${name}"${channelsState.selected.has(row.channelId) ? ' checked' : ''}></label>
      <button type="button" class="pl-row" data-open aria-expanded="${open}">
        <span class="pl-name">${name}${row.listed ? '' : '<i>нет в плейлисте</i>'}</span>
        <span class="ch-cat${category ? '' : ' is-none'}">${channelsEscape(label)}</span>
        <span class="ch-policy ch-policy-${row.effective.policy}">${channelsPolicyName(row.effective.policy)}</span>
      </button>
    </div>${open ? channelsEditorHtml(row) : ''}</li>`;
}
function channelsGroupName(row, key, sort) {
  if (sort === 'policy') return channelsPolicyName(key);
  return key ? channelsCategoryLabel((row.ownerCategory || row.category).name) : 'Без категории';
}
// Rows arrive in the server's order, so a heading stands before the first row of each group; its count is the whole filtered group, not the loaded part.
function channelsListItemsHtml() {
  const {sort, groups} = channelsState.data;
  const totals = new Map((groups || []).map(group => [group.key, group.total]));
  let last = null;
  return channelsState.items.map(row => {
    if (!totals.size) return channelsItemHtml(row);
    const key = EpgChannelAdmin.groupKeyOf(row, sort);
    const head = key === last ? '' : `<li class="ch-group"><h2>${channelsEscape(channelsGroupName(row, key, sort))}<small>${totals.get(key)}</small></h2></li>`;
    last = key;
    return head + channelsItemHtml(row);
  }).join('');
}
function channelsRenderItems() {
  const data = channelsState.data;
  channelsEl('#channels-items').innerHTML = channelsListItemsHtml();
  channelsEl('#channels-items').className = 'pl-list ch-list sort-' + (data.sort || 'name');
  channelsEl('#channels-more').hidden = data.page.next === null;
  channelsRenderSelection();
}
function channelsRenderSelection() {
  const size = channelsState.selected.size, total = channelsState.ids.length;
  const all = channelsEl('#channels-all');
  all.checked = total > 0 && size === total;
  all.indeterminate = size > 0 && size < total;
  all.disabled = !total || channelsState.pending;
  channelsEl('#channels-count').textContent = channelsState.pending ? 'Обновляю список…' : total ? (size ? `Выбрано ${size} из ${total}` : `Выбрать все · ${total}`) : 'Ничего не найдено';
  channelsRenderBulk();
}
function channelsRenderBulk() {
  const bar = channelsEl('#channels-bulk');
  const size = channelsState.selected.size, bulk = channelsState.bulk;
  bar.hidden = !size;
  if (!size) {bar.innerHTML = ''; return;}
  if (!bulk) {
    bar.innerHTML = `<b>${channelsCountText(size)}</b><div class="f-seg" role="group" aria-label="Политика для выбранных">${[...CHANNELS_POLICIES, ['', 'Как в категории']].map(([key, name]) => `<button type="button" data-bulk="${key}">${name}</button>`).join('')}</div><button type="button" class="pc-link" data-bulk-clear>Снять выбор</button>`;
    return;
  }
  const p = bulk.preview, name = channelsPolicyName(bulk.policy || '');
  const text = !p.writes ? `«${name}»: у выбранных уже так.`
    : `«${name}»: политика изменится у ${p.changes} из ${p.selected}.` + (p.pinned ? ` Ещё у ${p.pinned} политика та же, но перестанет зависеть от категории.` : '');
  bar.innerHTML = `<p role="status">${channelsEscape(text)}</p><div class="ch-actions">${p.writes ? '<button type="button" class="pc-button" data-bulk-apply>Применить</button>' : ''}<button type="button" class="pc-button is-quiet" data-bulk-cancel>${p.writes ? 'Отмена' : 'Понятно'}</button></div>`;
}

async function channelsLoad({append = false, keep = 0} = {}) {
  const turn = ++channelsState.load;
  const filters = channelsFilters();
  let items = append ? channelsState.items : [];
  let want = append ? items.length + CHANNELS_PAGE_SIZE : Math.max(keep, CHANNELS_PAGE_SIZE);
  // Rows of two revisions never share a list: a change made elsewhere would repeat or skip rows, so the list is read again from its start.
  let revision = append ? channelsState.data.revision : null;
  let result;
  for (;;) {
    result = await getChannels({...filters, sort: channelsState.sort, offset: items.length, limit: want - items.length, ids: 1});
    if (turn !== channelsState.load) return false;
    if (!result.ok || !result.body.available) break;
    if (revision !== null && result.body.revision !== revision) {items = []; revision = null; continue;}
    revision = result.body.revision;
    items = items.concat(result.body.channels);
    // The open channel stays on the page wherever the new order put it.
    const at = channelsState.open ? (result.body.ids || []).indexOf(channelsState.open) : -1;
    if (at >= want) want = (Math.floor(at / CHANNELS_PAGE_SIZE) + 1) * CHANNELS_PAGE_SIZE;
    if (items.length >= want || result.body.page.next === null) break;
  }
  const loading = channelsEl('#channels-loading');
  if (!result.ok || !result.body.available) {
    loading.hidden = false;
    loading.textContent = result.ok ? 'Каналы ещё не подключены.' : 'Не удалось прочитать каналы. Обнови страницу.';
    channelsEl('#channels-content').hidden = true;
    return false;
  }
  // A selection names channels of one revision and one filter: anything else drops it.
  const sameList = channelsState.data && channelsState.data.revision === result.body.revision;
  if (!sameList) channelsState.bulk = null;
  channelsState.pending = false;
  channelsState.data = result.body;
  channelsState.items = items;
  channelsState.ids = result.body.ids || [];
  const known = new Set(channelsState.ids);
  channelsState.selected = new Set([...channelsState.selected].filter(id => known.has(id)));
  loading.hidden = true;
  channelsEl('#channels-content').hidden = false;
  channelsRenderFilters();
  channelsRenderItems();
  return true;
}
// The filter is changing: the ids on the page belong to the previous one, so nothing can be selected or previewed until the new list arrives.
function channelsInvalidate() {
  channelsState.load++;
  channelsState.view++;
  channelsState.pending = true;
  channelsState.ids = [];
  channelsState.selected.clear();
  channelsState.bulk = null;
  channelsState.open = null;
  if (channelsState.data) channelsRenderItems();
}
function channelsRefilter() {
  channelsInvalidate();
  channelsLoad({});
}

// Another order of the same channels: the selection, the open editor and the number of loaded rows stay.
function channelsResort(sort) {
  if (sort === channelsState.sort) return;
  channelsState.sort = sort;
  for (const button of channelsEl('#channels-sort').querySelectorAll('[data-sort]')) button.setAttribute('aria-pressed', String(button.dataset.sort === sort));
  // Until the new order arrives, «Показать ещё» and the checkboxes wait.
  channelsState.pending = true;
  channelsRenderSelection();
  channelsFollowOpen(() => channelsLoad({keep: channelsState.items.length}));
}
// Reloads and, when the open channel changed its place, brings it back into view.
async function channelsFollowOpen(load) {
  const id = channelsState.open;
  const place = () => channelsState.items.findIndex(item => item.channelId === id);
  const before = id ? place() : -1;
  if (await load() === false || !id || channelsState.open !== id || place() < 0 || place() === before) return;
  const node = channelsEl('#channels-items').querySelector?.(`[data-channel="${id}"]`);
  if (node) node.scrollIntoView({block: 'nearest'});
}

// ---- one channel --------------------------------------------------------------------------------------------------------------------------------
async function channelsSave(channelId, kind, value) {
  if (channelsState.busy) return;
  const row = channelsState.items.find(item => item.channelId === channelId);
  const fields = {channelId, expectedRevision: channelsState.data.revision, requestId: channelsRequestId()};
  channelsState.busy = true;
  try {
    // The stored note of this decision is sent back, so a change on this page does not erase it.
    const result = kind === 'policy'
      ? await saveChannelOverride({...fields, policy: value || null, note: value ? row.overrideNote : null})
      : await saveChannelCategory({...fields, categoryKey: value || null, note: value ? row.ownerCategoryNote : null});
    if (result.ok) channelsMessage(`${result.body.changed ? 'Сохранено' : 'Уже так'}. ${channelsSavedClause()}`, false);
    else if (channelsUnknown(result)) await channelsReadBackOne(channelId, kind, value);
    else channelsMessage(channelsErrorText(result), true);
    await channelsFollowOpen(() => channelsLoad({keep: channelsState.items.length}));
  } finally {
    channelsState.busy = false;
  }
}
async function channelsReadBackOne(channelId, kind, value) {
  const check = await getChannels({q: channelId, limit: 4000, ids: 1});
  const now = check.ok && check.body.available ? check.body.channels.find(item => item.channelId === channelId) : null;
  if (!now) return channelsMessage(CHANNELS_STILL_UNKNOWN, true);
  const stored = kind === 'policy' ? now.overridePolicy : now.ownerCategory && now.ownerCategory.key;
  if ((stored || '') === value) channelsMessage(`Сохранено. ${channelsSavedClause()}`, false);
  else channelsMessage(`${CHANNELS_NOT_SEEN} Можно повторить.`, true);
}

// ---- several channels ---------------------------------------------------------------------------------------------------------------------------
async function channelsBulkPreview(policy) {
  if (channelsState.busy || !channelsState.selected.size) return;
  channelsState.busy = true;
  const channelIds = [...channelsState.selected], view = channelsState.view;
  try {
    const result = await previewChannelBulk({channelIds, policy: policy || null});
    // The filter changed meanwhile: this answer is about channels that are no longer selected.
    if (view !== channelsState.view) return;
    if (!result.ok) {channelsMessage(result.error === 'network' ? 'Нет ответа сервера. Ничего не изменено.' : channelsErrorText(result), true); return;}
    channelsMessage('', false);
    let loaded = true;
    if (result.body.revision !== channelsState.data.revision) loaded = await channelsLoad({keep: channelsState.items.length});
    if (view !== channelsState.view) return;
    // A preview speaks about exactly the selected channels. A reload may have pruned one (classified elsewhere), failed or been overtaken: keep nothing to apply.
    if (!loaded || channelIds.length !== channelsState.selected.size || !channelIds.every(id => channelsState.selected.has(id))) {
      channelsState.bulk = null;
      channelsRenderSelection();
      channelsMessage(CHANNELS_LIST_CHANGED, true);
      return;
    }
    channelsState.bulk = {channelIds, policy: policy || null, revision: result.body.revision, preview: result.body.preview, requestId: channelsRequestId()};
    channelsRenderSelection();
  } finally {
    channelsState.busy = false;
  }
}
async function channelsBulkApply(button) {
  const bulk = channelsState.bulk;
  if (channelsState.busy || !bulk) return;
  channelsState.busy = true;
  button.disabled = true;
  const view = channelsState.view;
  try {
    const result = await saveChannelBulk({channelIds: bulk.channelIds, policy: bulk.policy, expectedRevision: bulk.revision, requestId: bulk.requestId});
    let text, failed = false, done = false;
    if (result.ok) {
      text = `${result.body.written ? 'Сохранено' : 'Уже так'}: ${channelsCountText(bulk.channelIds.length)}. ${channelsSavedClause()}`;
      done = true;
    } else if (channelsUnknown(result)) {
      // The outcome is unknown: ask the store what is left to change instead of guessing.
      const check = await previewChannelBulk({channelIds: bulk.channelIds, policy: bulk.policy});
      failed = !check.ok || check.body.preview.writes > 0;
      if (!check.ok) text = CHANNELS_STILL_UNKNOWN;
      else if (check.body.preview.writes) text = `${CHANNELS_NOT_SEEN} ${view === channelsState.view ? 'Выбор сохранён, можно повторить.' : 'Можно повторить.'}`;
      else {text = `Сохранено: ${channelsCountText(bulk.channelIds.length)}. ${channelsSavedClause()}`; done = true;}
    } else {
      text = channelsErrorText(result);
      failed = true;
    }
    if (done && view === channelsState.view) channelsState.selected.clear();
    channelsState.bulk = null;
    channelsMessage(text, failed);
    await channelsLoad({keep: channelsState.items.length});
    channelsRenderSelection();
  } finally {
    channelsState.busy = false;
  }
}

// ---- playlist -----------------------------------------------------------------------------------------------------------------------------------
function channelsStoredPolicy(name) {
  const key = channelsCategoryKey(name);
  const found = (channelsState.data.categories || []).find(c => c.key === key);
  return found ? found.policy : 'known_only';
}
function channelsRenderParsed() {
  const parsed = channelsState.parsed;
  const box = channelsEl('#channels-parsed');
  const preview = channelsEl('#channels-preview');
  preview.hidden = true;
  preview.innerHTML = '';
  if (!parsed) {box.hidden = true; box.innerHTML = ''; return;}
  const blockers = EpgChannelAdmin.importBlockers(parsed);
  const TEXT = {
    missing_tvg_id: n => `записей без tvg-id: ${n}`,
    orphan_extinf: n => `записей без адреса потока: ${n}`,
    unsafe_value: n => `названий, похожих на ссылку или пароль: ${n}`,
    truncated: () => 'файл слишком длинный',
    no_channels: () => 'в файле нет каналов',
    unreadable: () => 'файл не читается',
  };
  box.hidden = false;
  if (blockers.length) {
    box.innerHTML = `<div class="admin-state admin-state-error" role="alert"><b>Этот файл неполный или повреждён, загрузить его нельзя.</b><ul>${blockers.map(b => `<li>${channelsEscape(TEXT[b.code](b.count))}</li>`).join('')}</ul>${parsed.examples.length ? 'Строки: ' + parsed.examples.map(e => e.line).join(', ') : ''}</div>`;
    return;
  }
  box.innerHTML = `<p><b>${channelsCountText(parsed.entries.length)}</b></p><div class="ch-groups">${parsed.groups.map((g, n) => `<label><span>${channelsEscape(g)}</span><select class="ch-select" data-group="${n}">${CHANNELS_POLICIES.map(([key, name]) => `<option value="${key}"${key === channelsStoredPolicy(g) ? ' selected' : ''}>${name}</option>`).join('')}</select></label>`).join('')}</div><button type="button" id="channels-preview-btn" class="pc-button">Что изменится</button>`;
}
function channelsSubmission() {
  const parsed = channelsState.parsed;
  const groups = parsed.groups.map((name, n) => ({name, policy: channelsEl(`[data-group="${n}"]`).value}));
  return {groups, entries: parsed.entries};
}
function channelsListHtml(title, total, items, render) {
  if (!total) return '';
  return `<details><summary>${title}: ${total}</summary><ul>${items.map(x => `<li>${render(x)}</li>`).join('')}</ul></details>`;
}
function channelsRenderPreview(answer) {
  const p = answer.preview, t = p.totals, it = p.items;
  const box = channelsEl('#channels-preview');
  const name = x => channelsEscape(x.name || x.channelId);
  const categories = [...p.categories.added.map(c => `новая: ${c.name}, ${channelsPolicyName(c.policy)}`), ...p.categories.policyChanged.map(c => `${c.name}: ${channelsPolicyName(c.from)} → ${channelsPolicyName(c.to)}`), ...p.categories.removed.map(c => `нет в файле: ${c.name}`)];
  box.hidden = false;
  box.innerHTML = `<p class="ch-summary">${answer.unchanged ? 'Этот плейлист уже загружен.' : `Политика изменится: ${channelsCountText(t.effectivePolicyChanges)}. Твои решения по каналам останутся.`}</p>` +
    channelsListHtml('Новые', t.new, it.new, name) +
    channelsListHtml('Переименованы', t.renamed, it.renamed, x => `${channelsEscape(x.from || x.channelId)} → ${channelsEscape(x.to)}`) +
    channelsListHtml('Сменили категорию', t.changedCategory, it.changedCategory, x => `${name(x)}: ${channelsEscape(x.from || 'нет')} → ${channelsEscape(x.to || 'нет')}`) +
    channelsListHtml('Пропали из файла (не удаляются)', t.unlisted, it.unlisted, name) +
    channelsListHtml('Расходятся с твоими настройками (настройки остаются)', t.conflicts, it.conflicts, x => `${channelsEscape((channelsState.items.find(item => item.channelId === x.channelId) || {}).name || x.channelId)}: ${x.kind === 'override_retained' ? 'своя политика' : 'своя категория'}`) +
    channelsListHtml('Категории', categories.length, categories, channelsEscape) +
    (answer.unchanged ? '' : '<button type="button" id="channels-commit-btn" class="pc-button">Загрузить плейлист</button>');
}

async function channelsFile(file) {
  channelsState.parsed = null; channelsState.preview = null; channelsState.importRequestId = null;
  if (!file) return channelsRenderParsed();
  const text = await file.text();
  channelsState.sourceSha = await channelsSha256(text);
  channelsState.parsed = EpgChannelAdmin.parseM3u(text);
  channelsRenderParsed();
}
async function channelsPreview() {
  if (channelsState.busy) return;
  channelsState.busy = true;
  let result;
  try {
    channelsState.submission = channelsSubmission();
    result = await previewChannelImport(channelsState.submission);
  } finally {
    channelsState.busy = false;
  }
  if (!result.ok) {channelsMessage(result.error === 'network' ? 'Нет ответа сервера. Ничего не изменено.' : channelsErrorText(result), true); return;}
  channelsMessage('', false);
  channelsState.preview = result.body;
  channelsState.importRequestId = channelsState.importRequestId || channelsRequestId();
  channelsRenderPreview(result.body);
}
async function channelsCommit(button) {
  if (channelsState.busy || !channelsState.preview) return;
  channelsState.busy = true;
  button.disabled = true;
  try {
    const result = await commitChannelImport(channelsState.submission, {sourceSha256: channelsState.sourceSha, expectedRevision: channelsState.preview.revision, requestId: channelsState.importRequestId});
    if (result.ok) return channelsImported(result.body.idempotent ? 'Этот плейлист уже загружен' : 'Плейлист загружен');
    button.disabled = false;
    if (channelsUnknown(result)) {
      // Ask the store whether it now holds exactly this playlist.
      const check = await previewChannelImport(channelsState.submission);
      if (check.ok && check.body.unchanged) return channelsImported('Плейлист загружен');
      if (check.ok) {channelsState.preview = check.body; channelsRenderPreview(check.body);}
      channelsMessage(check.ok ? `${CHANNELS_NOT_SEEN} Можно повторить.` : CHANNELS_STILL_UNKNOWN, true);
      await channelsLoad({});
      return;
    }
    channelsMessage(channelsErrorText(result), true);
    if (result.error === 'stale_revision') {channelsState.preview = null; await channelsLoad({}); channelsRenderParsed();}
  } finally {
    channelsState.busy = false;
  }
}
function channelsImported(text) {
  channelsMessage(`${text}. ${channelsSavedClause()}`, false);
  channelsState.parsed = null; channelsState.preview = null; channelsState.importRequestId = null;
  channelsEl('#channels-file').value = '';
  channelsRenderParsed();
  channelsImportToggle(false);
  channelsRefilter();
}
function channelsImportToggle(open) {
  channelsEl('#channels-import').hidden = !open;
  channelsEl('#channels-import-toggle').setAttribute('aria-expanded', String(open));
}

// The queue filter lives in the URL too, so a reload keeps what the page shows; every other parameter stays.
function channelsSetQueue(on) {
  channelsState.unclassified = on;
  const url = new URL(window.location.href);
  if (on) url.searchParams.set('queue', 'unclassified'); else url.searchParams.delete('queue');
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  channelsRefilter();
}

function channelsInit() {
  let typing = null;
  channelsState.unclassified = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('queue') === 'unclassified';
  channelsEl('#channels-unclassified').addEventListener('click', () => channelsSetQueue(!channelsState.unclassified));
  channelsEl('#channels-filters').addEventListener('submit', event => {event.preventDefault(); clearTimeout(typing); channelsRefilter();});
  channelsEl('#channels-q').addEventListener('input', () => {clearTimeout(typing); channelsInvalidate(); typing = setTimeout(channelsRefilter, 250);});
  channelsEl('#channels-category').addEventListener('change', channelsRefilter);
  channelsEl('#channels-policy').addEventListener('click', event => {
    const button = event.target.closest('[data-policy]');
    if (button) {channelsState.policy = button.dataset.policy; channelsRefilter();}
  });
  channelsEl('#channels-sort').addEventListener('click', event => {
    const button = event.target.closest('[data-sort]');
    if (button && !channelsState.busy) channelsResort(button.dataset.sort);
  });
  channelsEl('#channels-unlisted').addEventListener('click', () => {channelsState.unlisted = !channelsState.unlisted; channelsRefilter();});
  channelsEl('#channels-more').addEventListener('click', () => {if (!channelsState.pending) channelsLoad({append: true});});
  channelsEl('#channels-all').addEventListener('change', event => {
    if (channelsState.busy || channelsState.pending) return channelsRenderSelection();
    channelsState.selected = new Set(event.target.checked ? channelsState.ids : []);
    channelsState.bulk = null;
    channelsRenderItems();
  });
  channelsEl('#channels-items').addEventListener('change', event => {
    const item = event.target.closest('.ch-item');
    if (event.target.matches('[data-field=category]')) return channelsSave(item.dataset.channel, 'category', event.target.value);
    if (!event.target.matches('[data-select]')) return;
    if (channelsState.busy || channelsState.pending) {event.target.checked = !event.target.checked; return;}
    channelsState.selected[event.target.checked ? 'add' : 'delete'](item.dataset.channel);
    channelsState.bulk = null;
    channelsRenderSelection();
  });
  channelsEl('#channels-items').addEventListener('click', event => {
    const set = event.target.closest('[data-set]');
    if (set) return channelsSave(set.closest('.ch-item').dataset.channel, 'policy', set.dataset.set);
    const open = event.target.closest('[data-open]');
    if (!open) return;
    const id = open.closest('.ch-item').dataset.channel;
    channelsState.open = channelsState.open === id ? null : id;
    channelsRenderItems();
  });
  channelsEl('#channels-bulk').addEventListener('click', event => {
    const target = event.target.closest('button');
    if (!target || channelsState.busy) return;
    if (target.hasAttribute('data-bulk')) return channelsBulkPreview(target.dataset.bulk);
    if (target.hasAttribute('data-bulk-apply')) return channelsBulkApply(target);
    if (target.hasAttribute('data-bulk-clear')) {channelsState.selected.clear(); return channelsRenderItems();}
    channelsState.bulk = null;
    channelsRenderBulk();
  });
  channelsEl('#channels-import-toggle').addEventListener('click', () => channelsImportToggle(channelsEl('#channels-import').hidden));
  channelsEl('#channels-file').addEventListener('change', event => channelsFile(event.target.files && event.target.files[0]));
  channelsEl('#channels-parsed').addEventListener('click', event => {if (event.target.id === 'channels-preview-btn') channelsPreview();});
  channelsEl('#channels-parsed').addEventListener('change', () => {channelsState.preview = null; channelsEl('#channels-preview').hidden = true;});
  channelsEl('#channels-preview').addEventListener('click', event => {if (event.target.id === 'channels-commit-btn') channelsCommit(event.target);});
  channelsLoad({});
}
channelsInit();
