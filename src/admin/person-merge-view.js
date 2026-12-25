// AIR-982 S6b-2 (ADR 0270 decision 7): the pure markup of the OWNER MERGE and UNDO on the canonical Person card of Admin. Strings in, strings out: no DOM, no fetch, no state of its own. The state is the one the controller
// (src/admin/person-merge-client.js) holds: the merge ledger of the Person, a preview (the exact consequences, the typed blockers and the confirm step), a result or a typed refusal. Копирайт русский, как у остальной карточки. Every value that came from the server
// is escaped with `adminEscape` (the page script bundled after this file); a code without a text is shown as the code and is never turned into a success.
const ADMIN_MERGE_BLOCKER_TEXT = {
  merge_missing: 'Этого слияния уже нет в журнале.',
  not_a_merge: 'Это было разделение, а не слияние.',
  already_reverted: 'Это слияние уже отменено.',
  survivor_mismatch: 'Этот человек не тот, кто остался после слияния.',
  survivor_redirected: 'Позже этого человека слили с другим, поэтому точно отменить это слияние уже нельзя.',
  member_moved: 'Запись этого слияния потом ушла к другому человеку.',
  later_operation: 'С этим человеком связано более позднее слияние или разделение. Сначала отмени его.',
  restored_id_state: 'Человек, которого нужно вернуть, изменился: его нет, у него есть записи или он больше не перенаправляет сюда.',
  fact_spans_groups: 'Имя относится сразу к нескольким людям, поэтому точно разделить нельзя.',
  redirect_not_derivable: 'Старые адреса нельзя восстановить точно.',
  separate_differs: 'Сохранённое решение больше не совпадает с журналом.',
  restore_set_differs: 'Сохранённое решение больше не совпадает с журналом.',
};
const ADMIN_MERGE_BLOCKER_REASON = {absent: 'более раннее слияние не найдено', ambiguous: 'подходит больше одного раннего слияния', survivor_outside_set: 'раннее слияние выиграл человек вне этого набора'};
const ADMIN_MERGE_REFUSAL_TEXT = {
  person_owner_input_invalid: 'Команда некорректна. Ничего не записано.',
  person_preview_digest_invalid: 'Подтверждение повреждено. Сделай просмотр заново.',
  person_preview_digest_mismatch: 'После просмотра что-то изменилось (или команда уже сменилась), поэтому подтверждение не принято. Больше ничего не записано. Сделай просмотр заново.',
  person_owner_decision_stale: 'Человек изменился с тех пор, как ты его видел. Ничего не слито и не отменено. Перечитай карточку и сделай просмотр заново.',
  person_owner_decision_state: 'Действие не подходит к этим людям (кого-то уже нет или нет доказательств, что это один человек).',
  person_owner_decision_conflict: 'Решение владельца по этим записям противоречит команде. Ничего не записано.',
  person_owner_decision_unproven: 'Это решение уже недействительно. Сделай просмотр заново.',
  person_merge_unproven: 'Сохранённые доказательства не подтверждают, что это один человек, поэтому слияния нет.',
  person_merge_id_reused: 'Эта отправка уже использована для другого слияния.',
  person_decision_consumed: 'Это решение уже использовано.',
  person_authority_legacy: 'Каталог людей ещё не готов: слияние и отмена закрыты.',
  person_owner_unit_bound: 'Слияние слишком большое для одного раза. Ничего не записано. Сливай меньше людей.',
  film_person_bounded: 'Слишком много строк для одной атомарной записи. Ничего не записано.',
  film_person_precondition: 'Человек или его соседи изменились во время записи. Ничего не слито и не отменено. Сделай просмотр заново.',
  film_person_revision_conflict: 'Человек изменился во время записи. Ничего не слито и не отменено. Сделай просмотр заново.',
  film_person_fence: 'Состояние изменилось во время записи. Ничего не слито и не отменено. Перечитай и повтори.',
  film_person_held: 'Каталог людей временно удержан. Повтори позже.',
  film_person_unavailable: 'Каталог людей не отвечает. Повтори позже.',
  canonical_person_schema: 'Каталог людей не готов. Ничего не записано.',
  person_owner_authority_unavailable: 'Хранилище решений владельца недоступно.',
  person_owner_writes_held: 'Запись решений владельца удержана. Повтори позже.',
  person_owner_registration_version_conflict: 'Одновременно прошла другая запись владельца. Повтори то же подтверждение.',
  scope_off: 'Изменение людей сейчас выключено. Ничего не записано.',
  undo_not_exact: 'Это слияние нельзя отменить точно. Ничего не записано. Причины:',
  partner_unavailable: 'Второго человека не удалось прочитать как живого, поэтому просмотра нет.',
  partner_redirected: 'Этого человека уже объединили с другим. Найди того, с кем объединили.',
  network: 'Сервер не ответил. Результат записи неизвестен: перечитай карточку, прежде чем повторять.',
  aborted: 'Запрос прерван. Результат записи неизвестен: перечитай карточку.',
};
const ADMIN_MERGE_RESULT_TEXT = {
  applied: 'Готово. Карточка перечитана с сервера.',
  replayed: 'Эта команда уже была записана раньше. Повторно ничего не записано.',
  noop: 'Писать было нечего.',
  skipped: 'Решение принято, но запись пока закрыта. В каталог ничего не записано.',
  unknown: 'Результат записи неизвестен. Перечитай карточку, прежде чем повторять; то же подтверждение отправлять повторно безопасно.',
};
const ADMIN_MERGE_RETRIABLE = ['person_owner_writes_held', 'person_owner_registration_version_conflict', 'film_person_held', 'film_person_unavailable', 'person_owner_authority_unavailable'];
function adminMergeRefusalText(code) { return ADMIN_MERGE_REFUSAL_TEXT[code] || 'Не получилось. Больше ничего не записано.'; }
function adminMergeBlockers(list) {
  const items = (Array.isArray(list) ? list : []).map(item => {
    const text = ADMIN_MERGE_BLOCKER_TEXT[item && item.code] || 'Что-то мешает отмене.';
    const extra = item && item.reason ? ADMIN_MERGE_BLOCKER_REASON[item.reason] : null;
    return `<li data-merge-blocker="${adminEscape(item && item.code)}">${adminEscape(text)}${extra ? ' <span class="muted">(' + adminEscape(extra) + ')</span>' : ''}</li>`;
  });
  return items.length ? `<ul class="admin-person-list" data-merge-blockers>${items.join('')}</ul>` : '';
}
function adminMergeProgress(progress) {
  if (!progress) return '';
  const lines = [];
  if (progress.evidenceWritten) lines.push(progress.evidenceRemoved ? 'Записанное для этого слияния доказательство «тот же человек» снято обратно.' : 'Доказательство «тот же человек» для этого слияния сохранено; само слияние не записано.');
  if (progress.revoked) lines.push('Доказательство слияния отозвано; само слияние всё ещё действует.');
  if (progress.decisionRegistered && !progress.evidenceRemoved) lines.push('Решение зарегистрировано; повторное подтверждение с тем же просмотром продолжит его.');
  return lines.length ? `<ul class="admin-person-list" data-merge-progress>${lines.map(line => `<li>${adminEscape(line)}</li>`).join('')}</ul>` : '';
}
// «2 человека», «5 человек», «21 человек», «22 человека».
function adminMergePeople(count) {
  const last = count % 10, tail = count % 100;
  return count + (last >= 2 && last <= 4 && (tail < 12 || tail > 14) ? ' человека' : ' человек');
}
// `nameOf` turns a person id into the name the owner knows it by: this card, the picked person, or «другой человек».
function adminMergeEffects(preview, nameOf) {
  const e = preview.effects || {};
  const li = text => `<li>${adminEscape(text)}</li>`;
  const rows = [];
  if (preview.action === 'merge') {
    rows.push(li(`Останется: ${nameOf(e.survivor)}. Вольётся: ${(e.retired || []).map(nameOf).join(', ')}.`));
    rows.push(li(`Перейдёт записей: ${(e.movedRecords || []).length}, связей: ${(e.movedKeyRows || []).length}.`));
    if (((e.redirects && e.redirects.written) || []).length) rows.push(li('Старая страница влитого человека будет открывать оставшегося.'));
    if ((e.foreignSame || []).length) rows.push(li('Есть и другие решения «это тот же человек» рядом с этими людьми.'));
    rows.push(li('Ничего не копируется и не удаляется: имена, связи, фильмы и портреты остаются. Слияние можно отменить.'));
  } else {
    const restored = e.restored || [];
    rows.push(li(`Вернутся отдельно: ${restored.length === 1 ? nameOf(restored[0].personId) : adminMergePeople(restored.length)}.`));
    rows.push(li('Старые адреса страниц вернутся как были.'));
    rows.push(li('Записи, появившиеся после слияния, уходят вместе со своей записью. Больше ничего не меняется.'));
  }
  return rows.join('');
}
function adminMergePreviewPanel(state, nameOf) {
  const p = state.preview;
  const title = p.action === 'merge' ? 'Просмотр: слияние людей' : 'Просмотр: отмена слияния';
  return `<div class="admin-owner-preview" data-merge-state="preview" tabindex="-1" role="group" aria-label="${title}"><h4>${title}</h4><p class="muted">Пока ничего не записано. Запись только после подтверждения.</p><ul class="admin-person-list" data-merge-effects>${adminMergeEffects(p, nameOf)}</ul>`
    + '<div class="admin-owner-actions"><button type="button" class="admin-owner-confirm" data-merge-act="confirm">Подтвердить и записать</button> <button type="button" data-merge-act="cancel">Отмена</button></div></div>';
}
function adminMergeLedger(ledger) {
  if (!ledger || ledger.state === 'loading') return '<p class="muted" data-merge-ledger="loading">Читаю журнал слияний…</p>';
  if (ledger.state === 'error') return '<p class="muted" data-merge-ledger="error">Журнал слияний не прочитан.</p>';
  if (!ledger.items.length) return '<p class="muted" data-merge-ledger="empty">Этот человек пока ни с кем не объединялся.</p>';
  return '<ul class="admin-person-list" data-merge-ledger="ready">' + ledger.items.map(item => `<li data-merge-id="${adminEscape(item.mergeId)}">Слияние ${adminEscape(String(item.at).slice(0, 10).split('-').reverse().join('.'))}, влито записей: ${adminEscape((item.recordIds || []).length)} <button type="button" data-merge-act="undo" data-merge-id="${adminEscape(item.mergeId)}">Отменить это слияние</button></li>`).join('') + '</ul>';
}
// state: {phase: idle|busy|preview|result|refused, preview?, result?, error?: {code, status, bound?, blockers?, progress?, conflict?}, ledger, draft?: {partner}}; ctx: {pick: {personId, name}|null}.
function adminPersonMergeEditor(person, state, ctx) {
  const st = state || {phase: 'idle', ledger: {state: 'loading'}};
  const busy = st.phase === 'busy';
  const lock = busy ? ' disabled' : '';
  const pick = ctx && ctx.pick && ctx.pick.personId && ctx.pick.personId !== person.personId ? ctx.pick : null;
  const own = (person.name && person.name.value) || person.originalName || 'этот человек';
  // Two duplicates can carry the same name: the labels of the previewed merge say which is which and in what films, and stay with that preview.
  const nameOf = id => st.labels && st.labels[id] ? st.labels[id] : id === person.personId ? own : ctx && ctx.pick && id === ctx.pick.personId ? (ctx.pick.name || 'другой человек') : 'другой человек';
  let panel = '';
  if (st.phase === 'preview') panel = adminMergePreviewPanel(st, nameOf);
  else if (st.phase === 'result') panel = `<div class="admin-owner-result" data-merge-state="result" tabindex="-1" data-merge-result="${adminEscape(st.result.state)}" role="status"><p><b>${adminEscape(ADMIN_MERGE_RESULT_TEXT[st.result.state] || st.result.state)}</b></p><button type="button" data-merge-act="reload">Перечитать карточку</button></div>`;
  else if (st.phase === 'refused') {
    const err = st.error;
    const retry = ADMIN_MERGE_RETRIABLE.includes(err.code) && st.input && st.preview ? ' <button type="button" data-merge-act="confirm">Повторить то же подтверждение</button>' : '';
    panel = `<div class="admin-owner-refused" data-merge-state="refused" tabindex="-1" data-merge-code="${adminEscape(err.code)}" role="alert"><p><b>${adminEscape(adminMergeRefusalText(err.code))}</b></p>${adminMergeBlockers(err.blockers)}${adminMergeProgress(err.progress)}`
      + `${err.conflict ? '<p class="muted">Есть противоречащие решения об этих людях.</p>' : ''}<p>${retry}<button type="button" data-merge-act="reload">Перечитать карточку</button></p></div>`;
  } else if (busy) panel = '<p class="muted" data-merge-state="busy" role="status">Работаю…</p>';
  const pickRow = pick ? `<p data-merge-pick-row>Выбран в поиске: <b>${adminEscape(pick.name || 'другой человек')}</b> <button type="button" data-merge-act="merge-picked"${lock}>Слить с этим человеком</button></p>` : '<p class="muted">Найди другого человека поиском, нажми «Выбрать для слияния» и вернись сюда.</p>';
  return `<section class="admin-merge-editor" data-merge-editor data-merge-revision="${adminEscape(person.revision)}"><h3>Слияние и отмена</h3>`
    + '<p class="muted">Слияние делает две карточки одним человеком. Кто останется, решают доказательства, а не ты. Любое действие сначала показывает точные последствия и ничего не пишет; запись идёт только после твоего подтверждения.</p>'
    + `${pickRow}<h4>Прежние слияния</h4>${adminMergeLedger(st.ledger)}<div class="admin-owner-panel" data-merge-panel aria-live="polite">${panel}</div></section>`;
}
function adminMergePickButton(row, picked) {
  const on = picked && picked.personId === row.id;
  return `<button type="button" class="admin-merge-pick" data-merge-pick="${adminEscape(row.id)}" data-merge-name="${adminEscape(row.name || row.originalName || 'без имени')}" aria-pressed="${on ? 'true' : 'false'}">${on ? 'Выбран для слияния' : 'Выбрать для слияния'}</button>`;
}
