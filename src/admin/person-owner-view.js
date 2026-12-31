// AIR-982 S6a (ADR 0270 decision 6), AIR-1112 (ADR 0296 decisions 6 and 7): the pure markup of the NAME EDITOR on the canonical Person card of Admin. Strings in, strings out: no DOM, no fetch, no state of its own. The card
// offers the Russian name only: the current one is read-only, «Добавить» records a variant (or the first name), «Сделать главным» switches the main one (ADR 0296 amendment). `adminEscape` comes from the page script that is bundled after this file.
// Every typed refusal is a text of its own. A code without a text is shown in plain words and is never turned into a success.
const ADMIN_OWNER_REFUSAL_TEXT = {
  person_owner_input_invalid: 'Проверь имя: от 1 до 200 символов без управляющих знаков.',
  person_preview_digest_invalid: 'Подтверждение повреждено. Повторите предпросмотр.',
  person_preview_digest_mismatch: 'Состояние изменилось после предпросмотра, подтверждение не принято. Ничего не записано. Повторите предпросмотр.',
  person_owner_decision_stale: 'Карточка уже изменилась после того, как ты её открыл. Ничего не записано. Перечитай карточку.',
  person_owner_name_not_own: 'Это имя из источника: изменить или удалить его нельзя. Ничего не записано.',
  person_owner_already_effective: 'Это уже так: изменений нет, записывать нечего.',
  person_owner_decision_state: 'Действие не подходит к тому, что сейчас есть на карточке. Ничего не записано.',
  person_owner_no_record: 'У человека нет записей, к которым можно применить команду.',
  person_owner_carrier_missing: 'Имя некуда записать. Ничего не записано.',
  person_authority_legacy: 'Каталог людей ещё не готов: изменения закрыты.',
  person_owner_unit_bound: 'Слишком большое изменение за один раз. Ничего не записано.',
  film_person_bounded: 'Слишком много строк для одной атомарной записи. Ничего не записано.',
  film_person_precondition: 'Карточка изменилась во время записи. Ничего не записано.',
  film_person_fence: 'Состояние изменилось во время записи. Ничего не записано. Перечитай и повтори.',
  film_person_held: 'Каталог людей временно удержан. Ничего не записано; повторите позже.',
  film_person_unavailable: 'Каталог людей сейчас не отвечает. Ничего не записано; повторите позже.',
  canonical_person_schema: 'Каталог людей не готов. Ничего не записано.',
  person_owner_authority_unavailable: 'Хранилище решений владельца недоступно. Ничего не записано.',
  person_owner_writes_held: 'Запись решений владельца удержана. Ничего не записано.',
  scope_off: 'Изменение людей сейчас выключено. Ничего не записано.',
  name_review_snapshot_retired: 'Имя правится на карточке человека. Ничего не записано.',
  person_owner_registration_version_conflict: 'Одновременно прошла другая запись. Имя не записано: нажми кнопку ещё раз.',
  preview_network: 'Нет ответа от сервера. Имя не записано: нажми кнопку ещё раз.',
  skipped: 'Запись имён сейчас закрыта. Имя не записано.',
  network: 'Нет ответа от сервера. Неизвестно, записалось ли имя: сначала проверь.',
  aborted: 'Запрос прерван. Неизвестно, записалось ли имя: сначала проверь.',
};
const ADMIN_OWNER_RESULT_TEXT = {
  applied: 'Имя сохранено.',
  replayed: 'Это имя уже было записано раньше.',
  noop: 'Это имя уже стоит. Ничего не изменено.',
  added: 'Вариант добавлен.',
  listed: 'Такой вариант уже есть.',
  current: 'Это уже главное имя.',
  removed: 'Имя удалено.',
  unchanged: 'Имя не изменено.',
};
function adminOwnerRefusalText(code) { return ADMIN_OWNER_REFUSAL_TEXT[code] || 'Не получилось. Ничего не записано.'; }
const ADMIN_OWNER_UNKNOWN_TEXT = 'Нет ясного ответа: неизвестно, записалось ли имя. Сначала проверь.';
// Refusals after which the card on screen may be out of date.
const ADMIN_OWNER_REREAD = ['person_owner_decision_stale', 'person_preview_digest_mismatch', 'film_person_precondition', 'film_person_fence'];

// The other Russian names to choose from: accepted name facts, names stored as Russian and everything the owner added. Script is not a mark. `extra`: a value the owner tried to add that the Person already had.
const ADMIN_NAME_SOURCE_TEXT = {owner: 'добавлен тобой', previous: 'было раньше', tmdb: 'TMDB', wikidata: 'Wikidata', ai: 'ИИ', dictionary: 'словарь'};
function adminPersonNameItems(person, extra = []) {
  const current = (person.name && person.name.value) || '';
  const items = (person.aliases || []).filter(item => item && (item.kind || 'name') === 'name' && item.value && item.value !== current && !item.preferred && (item.accepted || item.mark || item.source === 'owner' || item.source === 'previous' || /^ru/i.test(item.language || '')))
    .map(item => ({value: item.value, mark: ADMIN_NAME_SOURCE_TEXT[item.mark || item.source], removable: Boolean(item.removable)}));
  for (const value of extra) if (value !== current && !items.some(item => item.value === value)) items.push({value});
  return items;
}
// AIR-1320: the pencil and «×» of a name the owner wrote, as on the Film card.
function adminNameTools(value, noun, lock) {
  const text = adminEscape(value);
  const pencil = typeof ADMIN_ICON_EDIT === 'string' ? ADMIN_ICON_EDIT : '';
  return `<button type="button" class="pc-other-x" data-owner-edit="${text}" aria-label="Изменить ${noun} «${text}»" title="Изменить ${noun}"${lock}>${pencil}</button><button type="button" class="pc-other-x" data-owner-remove="${text}" aria-label="Удалить ${noun} «${text}»" title="Удалить ${noun}"${lock}><span aria-hidden="true">×</span></button>`;
}
// One list of names: the house on the main one is the heading, the outlined house on a row moves it there.
function adminPersonNameRows(person, lock = '', extra = []) {
  const icon = typeof ADMIN_ICON_HOME === 'string' ? ADMIN_ICON_HOME : '';
  return adminPersonNameItems(person, extra).map(item => `<li class="pc-other"><button type="button" class="fc-home" data-owner-variant="${adminEscape(item.value)}" aria-label="Сделать главным «${adminEscape(item.value)}»" title="Сделать главным"${lock}>${icon}</button><span class="fc-name">${adminEscape(item.value)}</span><small>${adminEscape(item.mark || '')}</small>${item.removable ? adminNameTools(item.value, 'вариант', lock) : ''}</li>`).join('');
}
// «Другие написания»: the spellings TMDB gave that are already on the card and are not in the list of names. Nothing is read on the press.
function adminPersonSpellings(person) {
  const shown = new Set([(person.name && person.name.value) || '', ...adminPersonNameItems(person).map(item => item.value)]);
  const values = (person.aliases || []).filter(item => item && (item.kind || 'name') === 'name' && item.value && !shown.has(item.value) && item.source !== 'owner' && item.source !== 'previous'
    && (item.source === 'tmdb' || /^person:tmdb_/.test(item.recordId || ''))).map(item => item.value);
  return [...new Set(values)];
}
function adminPersonMainMark(named) {
  return named ? `<span class="fc-home is-main" role="img" aria-label="Главное имя" title="Главное имя">${typeof ADMIN_ICON_HOME_MAIN === 'string' ? ADMIN_ICON_HOME_MAIN : ''}</span>` : '<span class="fc-home"></span>';
}

// state: {phase: idle|busy|result|refused|unknown, result?, error?: {code}, draft?: {value}, extra?: [value], open?, spellings?, editing?: the name being edited}.
function adminPersonOwnerEditor(person, state) {
  const st = state || {phase: 'idle'};
  const lock = st.phase === 'busy' ? ' disabled' : '';
  const value = st.draft && typeof st.draft.value === 'string' ? st.draft.value : '';
  const reread = ' <button type="button" class="pc-link" data-owner-act="reload">Проверить</button>';
  let panel = '';
  if (st.phase === 'result') panel = `<p class="pc-ok" data-owner-state="result" tabindex="-1" data-owner-result="${adminEscape(st.result.state)}" role="status">${adminEscape(ADMIN_OWNER_RESULT_TEXT[st.result.state] || 'Готово.')}</p>`;
  else if (st.phase === 'refused') panel = `<p class="pc-error" data-owner-state="refused" tabindex="-1" data-owner-code="${adminEscape(st.error.code)}" role="alert">${adminEscape(adminOwnerRefusalText(st.error.code))}${ADMIN_OWNER_REREAD.includes(st.error.code) ? reread : ''}</p>`;
  else if (st.phase === 'unknown') panel = `<p class="pc-error" data-owner-state="unknown" tabindex="-1" role="alert">${adminEscape(ADMIN_OWNER_UNKNOWN_TEXT)}${reread}</p>`;
  else if (st.phase === 'busy') panel = '<p class="pl-note" data-owner-state="busy" role="status">Сохраняю…</p>';
  const rows = adminPersonNameRows(person, lock, st.extra);
  const main = (person.name && person.name.value) || '';
  // A Person without a Russian name shows the field at once; anyone else gets it on a press.
  const editing = st.editing || '';
  const open = st.open || !main || Boolean(editing);
  // The main name is edited and removed on its own line, only while it is the owner's.
  const own = main && person.name.tier === 'owner' ? `<span class="fc-tools">${adminNameTools(main, 'имя', lock)}</span>` : '';
  const spellings = adminPersonSpellings(person);
  const toggle = spellings.length ? `<button type="button" class="pc-link" data-person-spellings aria-expanded="${Boolean(st.spellings)}">${st.spellings ? 'Скрыть другие написания' : 'Другие написания'}</button>` : '';
  const list = spellings.length ? `<ul class="fc-all pj-all" data-person-spellings-list${st.spellings ? '' : ' hidden'}>${spellings.map(item => `<li>${adminEscape(item)}</li>`).join('')}</ul>` : '';
  return `<section class="pj-name" data-owner-editor data-owner-person="${adminEscape(person.personId)}" data-owner-revision="${adminEscape(person.revision)}">`
    + `<div class="fc-main">${adminPersonMainMark(Boolean(main))}<h2 id="admin-detail-title" tabindex="-1">${adminEscape(adminPersonHeading(person))}</h2>${own}</div>`
    + `<ul class="fc-names" data-owner-variants${rows ? '' : ' hidden'}>${rows}</ul>`
    + `<div class="fc-under"><button type="button" class="pc-link" data-owner-act="open"${open ? ' hidden' : ''}>+ Добавить имя</button><div class="pc-field fc-add"${open ? '' : ' hidden'}><input class="pc-input" type="text" maxlength="200" autocomplete="off" enterkeyhint="done" placeholder="${main ? 'Ещё одно имя' : 'Имя по-русски'}" aria-label="Новое имя по-русски" data-owner-value value="${adminEscape(value)}"${lock}><button type="button" class="pc-button" data-owner-act="add"${lock || (String(value).trim() ? '' : ' disabled')}>${editing ? 'Сохранить' : 'Добавить'}</button>${editing ? `<button type="button" class="pc-link" data-owner-act="cancel"${lock}>Отмена</button>` : ''}</div>${toggle}</div>`
    + `${list}<div aria-live="polite">${panel}</div></section>`;
}
