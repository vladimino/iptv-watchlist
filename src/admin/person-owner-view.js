// AIR-982 S6a (ADR 0270 decision 6): the pure markup of the OWNER EDITOR on the canonical Person card of Admin. Strings in, strings out: no DOM, no fetch, no state of its own. The state it renders is the one the controller
// (src/admin/person-owner-client.js) holds: idle, busy, preview (the exact consequences and the confirm step), result (applied, replayed, skipped, noop) or refused (a typed refusal, in words, never a guess). The editor is the
// ONLY place of the Person card that carries a write control; the card itself stays the S5 read-only view. `adminEscape` comes from the page script that is bundled after this file.
const ADMIN_OWNER_ACTION_TEXT = {
  prefer: 'Сделать предпочтительным именем',
  add_alias: 'Добавить вариант имени',
  reject: 'Отклонить строку ключа',
  reverse: 'Вернуть отклонённую строку ключа',
  detach: 'Отделить запись от человека',
};
// Every typed refusal is a text of its own. A code without a text is shown as the code: it is never turned into a success or hidden.
const ADMIN_OWNER_REFUSAL_TEXT = {
  person_owner_input_invalid: 'Команда заполнена неверно. Проверьте имя: от 1 до 200 символов без управляющих знаков.',
  person_preview_digest_invalid: 'Подтверждение повреждено. Повторите предпросмотр.',
  person_preview_digest_mismatch: 'Состояние изменилось после предпросмотра, подтверждение не принято. Ничего не записано. Повторите предпросмотр.',
  person_owner_decision_stale: 'Карточка уже изменилась: ревизия человека другая, чем вы видели. Ничего не записано. Перечитайте карточку.',
  person_owner_already_effective: 'Это уже так: изменений нет, записывать нечего.',
  person_owner_decision_state: 'Команда не подходит к текущему состоянию человека (строка уже отклонена или не существует, запись не принадлежит человеку, или после отделения ничего не остаётся). Ничего не записано.',
  person_native_key_fixed: 'Родной ключ записи нельзя отклонить: он фиксирован самой записью.',
  person_owner_no_record: 'У человека нет записей, к которым можно применить команду.',
  person_owner_carrier_missing: 'У человека нет записи-носителя имени.',
  person_authority_legacy: 'Каталог людей ещё не переведён в канонический режим: редактор владельца закрыт.',
  person_owner_unit_bound: 'Изменение затронуло бы слишком много поисковых записей для одной атомарной записи. Ничего не записано; разбейте команду.',
  film_person_bounded: 'Слишком много строк для одной атомарной записи. Ничего не записано.',
  film_person_precondition: 'Предусловие записи не выполнено (история доверия строки нечитаема). Ничего не записано.',
  film_person_fence: 'Состояние изменилось во время записи. Ничего не записано. Перечитай и повтори.',
  film_person_held: 'Каталог людей временно удержан. Ничего не записано; повторите позже.',
  film_person_unavailable: 'Каталог людей сейчас не отвечает. Ничего не записано; повторите позже.',
  canonical_person_schema: 'Схема каталога людей не готова. Ничего не записано.',
  person_owner_authority_unavailable: 'Хранилище решений владельца недоступно. Ничего не записано.',
  person_owner_writes_held: 'Запись решений владельца удержана. Ничего не записано.',
  scope_off: 'Запись выключена: область Person Enrichment не включена. Ничего не записано.',
  name_review_snapshot_retired: 'Правка имени по снимку закрыта: в каноническом режиме имя правится на карточке человека.',
  network: 'Нет ответа от сервера. Исход неизвестен: перечитайте карточку, прежде чем повторять.',
  aborted: 'Запрос прерван. Исход неизвестен: перечитайте карточку.',
};
const ADMIN_OWNER_RESULT_TEXT = {
  applied: 'Записано. Карточка перечитана с сервера.',
  replayed: 'Эта команда уже была записана раньше. Повторной записи нет.',
  noop: 'Писатель не нашёл, что менять. Ничего не изменено.',
  skipped: 'Решение принято, но запись пока закрыта (маршрут писателя не открыт). Ничего не записано в каталог.',
};
const ADMIN_OWNER_DISPOSITION_TEXT = {
  canonical_equal: 'уже имя человека',
  owner_must_redecide: 'владелец решает заново на этой карточке',
  none: 'нет',
  canonical_present: 'уже есть у человека',
  owner_may_add_alias: 'можно добавить как вариант',
  history_retained: 'история сохранена',
  evidence_kept: 'свидетельство сохранено для слияния',
  command_authorization_kept: 'разрешения сохранены',
};
const ownerSchemeText = scheme => (typeof ADMIN_PERSON_SCHEME_TEXT === 'object' && ADMIN_PERSON_SCHEME_TEXT[scheme]) || scheme;
function adminOwnerRefusalText(code) { return ADMIN_OWNER_REFUSAL_TEXT[code] || 'Отказ: ' + code + '. Ничего не записано.'; }

function adminOwnerEffects(preview) {
  const e = preview.effects || {};
  const li = text => `<li>${adminEscape(text)}</li>`;
  const rows = [];
  if (preview.action === 'prefer') {
    rows.push(li(`Имя: ${e.name.before.value === null ? '(нет)' : e.name.before.value} (${e.name.before.tier}) → ${e.name.after.value} (решение владельца).`));
    rows.push(li(`Запись-носитель: ${e.carrier.recordId}, ревизия ${e.carrier.revision}.`));
  } else if (preview.action === 'add_alias') {
    rows.push(li(`Вариант имени «${e.alias.value}» добавляется как алиас записи ${e.carrier.recordId}; основное имя не меняется.`));
  } else if (preview.action === 'detach') {
    rows.push(li(`Остаются у человека: ${e.staying.recordIds.join(', ')} (ревизия станет ${e.staying.revisionAfter}).`));
    for (const group of e.created) rows.push(li(`Новый человек ${group.personId}: ${group.recordIds.join(', ')}.`));
    for (const row of e.movedKeyRows) rows.push(li(`Ключ ${ownerSchemeText(row.scheme)} ${row.value} уходит с записью ${row.recordId}.`));
    for (const claim of e.claims) rows.push(li(`Претензия на ключ ${ownerSchemeText(claim.scheme)} ${claim.value}: ${claim.before.holder || claim.before.state} → ${claim.after.holder || claim.after.state}.`));
    rows.push(li('Перенаправления не создаются и не снимаются.'));
  } else {
    rows.push(li(`Строка ${ownerSchemeText(e.row.scheme)} ${e.row.value} записи ${e.row.recordId}: доверие ${e.row.before.trusted}→${e.row.after.trusted}, конфликт ${e.row.before.conflicting}→${e.row.after.conflicting}.`));
    rows.push(li(`Претензия на ключ: ${e.claim.before.holder || e.claim.before.state} → ${e.claim.after.holder || e.claim.after.state} (расчёт, не запись).`));
  }
  return rows.join('');
}
function adminOwnerOverlay(overlay) {
  if (!overlay || !overlay.entries || !overlay.entries.length) return '';
  const rows = overlay.entries.map(entry => {
    const f = entry.fields;
    return `<li>${adminEscape(entry.sourceKey)}: имя в снимке — ${adminEscape(ADMIN_OWNER_DISPOSITION_TEXT[f.localization.disposition])}${f.localization.value ? ' («' + adminEscape(f.localization.value) + '»)' : ''}; варианты — ${f.aliases.length ? f.aliases.map(a => adminEscape(a.value) + ' — ' + adminEscape(ADMIN_OWNER_DISPOSITION_TEXT[a.disposition])).join(', ') : 'нет'}; история — ${adminEscape(ADMIN_OWNER_DISPOSITION_TEXT.history_retained)}.</li>`;
  }).join('');
  return `<details class="admin-folded" data-owner-overlay><summary>Прежняя правка по снимку (только чтение)</summary><ul class="admin-person-list">${rows}</ul></details>`;
}
function adminOwnerPreviewPanel(state) {
  const p = state.preview;
  const bound = p.bound && p.bound.state === 'checked' ? `Поисковые записи: ${p.bound.units}, операторов ${p.bound.statements} из ${p.bound.limit.statements}.` : p.bound && p.bound.state === 'inert' ? 'Поисковый индекс не открыт: поисковые записи не пишутся.' : '';
  return `<div class="admin-owner-preview" data-owner-state="preview" tabindex="-1" role="group" aria-label="Предпросмотр"><h4>Предпросмотр: ${adminEscape(ADMIN_OWNER_ACTION_TEXT[p.action])}</h4><p class="muted">Ничего ещё не записано. Это точный расчёт последствий; запись только после подтверждения.</p><ul class="admin-person-list">${adminOwnerEffects(p)}</ul>`
    + (bound ? `<p class="muted">${adminEscape(bound)}</p>` : '') + adminOwnerOverlay(p.overlay)
    + `<p class="admin-provenance">Ревизия человека: ${adminEscape(p.input.revision)} · отпечаток ${adminEscape(p.digest.slice(0, 12))}</p>`
    + `<div class="admin-owner-actions"><button type="button" class="admin-owner-confirm" data-owner-act="confirm">Подтвердить и записать</button> <button type="button" data-owner-act="cancel">Отмена</button></div></div>`;
}
function adminOwnerKeyButtons(person) {
  const out = [];
  for (const item of person.externalIds || []) {
    for (const entry of item.assertions || []) {
      if (item.native && (item.records || []).includes(entry.recordId)) continue;
      const rejected = entry.conflicting === true;
      const attrs = `data-owner-act="${rejected ? 'reverse' : 'reject'}" data-owner-record="${adminEscape(entry.recordId)}" data-owner-scheme="${adminEscape(item.scheme)}" data-owner-key="${adminEscape(item.value)}"`;
      out.push(`<li>${adminEscape(ownerSchemeText(item.scheme))} ${adminEscape(item.value)} · запись ${adminEscape(entry.recordId)} · ${rejected ? 'отклонена' : entry.trusted ? 'подтверждена' : 'не подтверждена'} <button type="button" ${attrs}>${rejected ? 'Вернуть' : 'Отклонить'}</button></li>`);
    }
  }
  return out.length ? `<ul class="admin-person-list" data-owner-keys>${out.join('')}</ul>` : '<p class="muted">Строк ключей, которые можно отклонить, нет (родные ключи фиксированы).</p>';
}
function adminOwnerDetachButtons(person) {
  const records = person.records || [];
  if (records.length < 2) return '<p class="muted">У человека одна запись: отделять нечего.</p>';
  return `<ul class="admin-person-list" data-owner-records>${records.map(item => `<li>${adminEscape(item.recordId)} <button type="button" data-owner-act="detach" data-owner-record="${adminEscape(item.recordId)}">Отделить</button></li>`).join('')}</ul>`;
}
// state: {phase: idle|busy|preview|result|refused, preview?, result?, error?: {code, status, bound?}, draft?: {value}}.
function adminPersonOwnerEditor(person, state) {
  const st = state || {phase: 'idle'};
  const busy = st.phase === 'busy';
  const lock = busy ? ' disabled' : '';
  const value = st.draft && typeof st.draft.value === 'string' ? st.draft.value : '';
  let panel = '';
  if (st.phase === 'preview') panel = adminOwnerPreviewPanel(st);
  else if (st.phase === 'result') panel = `<div class="admin-owner-result" data-owner-state="result" tabindex="-1" data-owner-result="${adminEscape(st.result.state)}" role="status"><p><b>${adminEscape(ADMIN_OWNER_RESULT_TEXT[st.result.state] || st.result.state)}</b></p>${st.result.reason ? `<p class="muted">${adminEscape(st.result.reason)}</p>` : ''}<p class="admin-provenance">Команда ${adminEscape(st.result.commandId)}</p></div>`;
  else if (st.phase === 'refused') panel = `<div class="admin-owner-refused" data-owner-state="refused" tabindex="-1" data-owner-code="${adminEscape(st.error.code)}" role="alert"><p><b>${adminEscape(adminOwnerRefusalText(st.error.code))}</b></p>${st.error.bound ? `<p class="muted">Измерено: ${adminEscape(st.error.bound.statements)} операторов, ${adminEscape(st.error.bound.bytes)} байт.</p>` : ''}${st.error.code === 'person_owner_decision_stale' || st.error.code === 'person_preview_digest_mismatch' || st.error.code === 'network' ? '<button type="button" data-owner-act="reload">Перечитать карточку</button>' : ''}</div>`;
  else if (busy) panel = '<p class="muted" data-owner-state="busy" role="status">Выполняется…</p>';
  return `<section class="admin-owner-editor" data-owner-editor data-owner-revision="${adminEscape(person.revision)}"><h3>Решение владельца</h3>`
    + '<p class="muted">Каждое действие сначала показывает точные последствия и ничего не пишет; запись — только после подтверждения. Кнопки «разные» нет: это отклонение строки ключа или отделение записи.</p>'
    + `<div class="admin-owner-name"><label for="admin-owner-value">Имя</label> <input id="admin-owner-value" type="text" maxlength="200" autocomplete="off" data-owner-value value="${adminEscape(value)}"${lock}> <button type="button" data-owner-act="prefer"${lock}>Предпросмотр: предпочтительное имя</button> <button type="button" data-owner-act="add_alias"${lock}>Предпросмотр: добавить вариант</button></div>`
    + `<h4>Строки ключей</h4>${adminOwnerKeyButtons(person)}<h4>Отделить запись</h4>${adminOwnerDetachButtons(person)}<div class="admin-owner-panel" data-owner-panel aria-live="polite">${panel}</div></section>`;
}
