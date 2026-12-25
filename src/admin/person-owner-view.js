// AIR-982 S6a (ADR 0270 decision 6), AIR-1112 (ADR 0296 decisions 6 and 7): the pure markup of the NAME EDITOR on the canonical Person card of Admin. Strings in, strings out: no DOM, no fetch, no state of its own. The card
// offers the Russian name only: one press saves it (the controller runs the no-write preview and then the confirm with that digest). `adminEscape` comes from the page script that is bundled after this file.
// Every typed refusal is a text of its own. A code without a text is shown in plain words and is never turned into a success.
const ADMIN_OWNER_REFUSAL_TEXT = {
  person_owner_input_invalid: 'Проверь имя: от 1 до 200 символов без управляющих знаков.',
  person_preview_digest_invalid: 'Подтверждение повреждено. Повторите предпросмотр.',
  person_preview_digest_mismatch: 'Состояние изменилось после предпросмотра, подтверждение не принято. Ничего не записано. Повторите предпросмотр.',
  person_owner_decision_stale: 'Карточка уже изменилась после того, как ты её открыл. Ничего не записано. Перечитай карточку.',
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
  person_owner_registration_version_conflict: 'Одновременно прошла другая запись. Имя не записано: нажми «Сохранить» ещё раз.',
  preview_network: 'Нет ответа от сервера. Имя не записано: нажми «Сохранить» ещё раз.',
  skipped: 'Запись имён сейчас закрыта. Имя не записано.',
  network: 'Нет ответа от сервера. Неизвестно, записалось ли имя: сначала проверь.',
  aborted: 'Запрос прерван. Неизвестно, записалось ли имя: сначала проверь.',
};
const ADMIN_OWNER_RESULT_TEXT = {
  applied: 'Имя сохранено.',
  replayed: 'Это имя уже было записано раньше.',
  noop: 'Это имя уже стоит. Ничего не изменено.',
};
function adminOwnerRefusalText(code) { return ADMIN_OWNER_REFUSAL_TEXT[code] || 'Не получилось. Ничего не записано.'; }
const ADMIN_OWNER_UNKNOWN_TEXT = 'Нет ясного ответа: неизвестно, записалось ли имя. Сначала проверь.';
// Refusals after which the card on screen may be out of date.
const ADMIN_OWNER_REREAD = ['person_owner_decision_stale', 'person_preview_digest_mismatch', 'film_person_precondition', 'film_person_fence'];

// Other Russian names to choose from: accepted name facts and names stored as Russian. Script is not a mark.
const ADMIN_NAME_SOURCE_TEXT = {owner: 'твой', tmdb: 'TMDB', wikidata: 'Wikidata', dictionary: 'словарь'};
const ADMIN_NAME_VARIANTS_SHOWN = 6;
function adminPersonNameChips(person, lock = '') {
  const current = (person.name && person.name.value) || '';
  return (person.aliases || []).filter(item => item && (item.kind || 'name') === 'name' && item.value && item.value !== current && !item.preferred && (item.accepted || /^ru/i.test(item.language || '')))
    .slice(0, ADMIN_NAME_VARIANTS_SHOWN)
    .map(item => `<button type="button" class="pc-chip" data-owner-variant="${adminEscape(item.value)}"${lock}><span>${adminEscape(item.value)}</span>${ADMIN_NAME_SOURCE_TEXT[item.source] ? `<small>${ADMIN_NAME_SOURCE_TEXT[item.source]}</small>` : ''}</button>`).join('');
}

// state: {phase: idle|busy|result|refused|unknown, result?, error?: {code}, draft?: {value}}.
function adminPersonOwnerEditor(person, state) {
  const st = state || {phase: 'idle'};
  const lock = st.phase === 'busy' ? ' disabled' : '';
  const value = st.draft && typeof st.draft.value === 'string' ? st.draft.value : (person.name && person.name.value) || '';
  const reread = ' <button type="button" class="pc-link" data-owner-act="reload">Проверить</button>';
  let panel = '';
  if (st.phase === 'result') panel = `<p class="pc-ok" data-owner-state="result" tabindex="-1" data-owner-result="${adminEscape(st.result.state)}" role="status">${adminEscape(ADMIN_OWNER_RESULT_TEXT[st.result.state] || 'Готово.')}</p>`;
  else if (st.phase === 'refused') panel = `<p class="pc-error" data-owner-state="refused" tabindex="-1" data-owner-code="${adminEscape(st.error.code)}" role="alert">${adminEscape(adminOwnerRefusalText(st.error.code))}${ADMIN_OWNER_REREAD.includes(st.error.code) ? reread : ''}</p>`;
  else if (st.phase === 'unknown') panel = `<p class="pc-error" data-owner-state="unknown" tabindex="-1" role="alert">${adminEscape(ADMIN_OWNER_UNKNOWN_TEXT)}${reread}</p>`;
  else if (st.phase === 'busy') panel = '<p class="pl-note" data-owner-state="busy" role="status">Сохраняю…</p>';
  const chips = adminPersonNameChips(person, lock);
  return `<section class="pc-name" data-owner-editor data-owner-person="${adminEscape(person.personId)}" data-owner-revision="${adminEscape(person.revision)}">`
    + `<label for="admin-owner-value">Имя по-русски</label><div class="pc-field"><input id="admin-owner-value" class="pc-input" type="text" maxlength="200" autocomplete="off" enterkeyhint="done" data-owner-value value="${adminEscape(value)}"${lock}><button type="button" class="pc-button" data-owner-act="save"${lock}>Сохранить</button></div><div class="pc-chips" data-owner-variants${chips ? '' : ' hidden'}>${chips}</div><div aria-live="polite">${panel}</div></section>`;
}
