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
  applied: 'Готово.',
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
// «Это разные люди» (AIR-1119) stands beside «Объединить», where the two are compared; `state.differ` says the page can store it.
function adminMergeButtons(confirm, cancel, state) {
  const off = state && state.dismissing ? ' disabled' : '';
  const differ = state && state.differ ? `<button type="button" class="pc-button is-quiet" data-merge-act="different"${off}>Это разные люди</button>` : '';
  return `<div class="pc-actions"><button type="button" class="pc-button" data-merge-act="confirm"${off}>${confirm}</button>${differ}<button type="button" class="pc-link" data-merge-act="cancel"${off}>${cancel}</button></div>`;
}
// One of the two People of a merge: photo, name, original, roles and films, so that two People of one name can be told apart.
function adminMergeSide(side, survivor) {
  const films = side.films === null ? '<p class="pl-note">Фильмы не прочитаны</p>'
    : side.films.length ? `<ul>${side.films.map(film => `<li>${adminEscape(film.title)}${film.year ? ' <span>' + adminEscape(film.year) + '</span>' : ''}</li>`).join('')}</ul>` : '<p class="pl-note">Фильмов нет</p>';
  const photo = side.portrait ? `<img src="${adminEscape(side.portrait)}" alt="" referrerpolicy="no-referrer" width="84" height="126">` : '<span class="pc-nophoto">Нет фото</span>';
  return `<div class="pc-side">${photo}<b>${adminEscape(side.name)}</b>${side.original && side.original !== side.name ? `<span>${adminEscape(side.original)}</span>` : ''}<span>${adminPersonRoles(side.roles, side.gender)}</span>${films}${survivor ? '<span class="pc-keeps">эта карточка останется</span>' : ''}</div>`;
}
// A spelling that can stand for a Person. A nickname (TMDB «also known as», a Wikidata alias) cannot: it would label Joe Russo's duplicate «Gozie Agbo».
const ADMIN_MERGE_NICKNAME_TYPES = ['aka', 'tmdb_aka', 'alias', 'unverified'];
// Who sets of merged-in records were: after a merge their names are among the aliases of the Person that stayed. A name two People share is listed once, so those without one of their own are told as people of the same name.
function adminMergeWho(person, groups) {
  const names = [];
  let same = 0;
  for (const recordIds of groups) {
    const ids = new Set(recordIds || []);
    const own = (person.aliases || []).filter(item => item && item.kind !== 'original_credit' && ids.has(item.recordId) && !ADMIN_MERGE_NICKNAME_TYPES.includes(item.type));
    const found = own.find(item => item.accepted) || own.find(item => !adminPersonCyrillic(item.value)) || own[0];
    const match = [...ids].map(id => /^person:(?:tmdb_)?(actor|director)\//.exec(String(id))).find(Boolean);
    const role = match ? ' (' + adminPersonRole(match[1], person.gender) + ')' : '';
    if (found) names.push('«' + found.value + '»' + role);
    else same += 1;
  }
  const kept = (person.name && person.name.value) || person.originalName;
  if (same) names.push((same > 1 ? adminMergePeople(same) : 'человек') + (kept ? ' с тем же именем, что «' + kept + '»' : ''));
  return names.join('; ');
}
// The duplicate a journal row names: its own spelling, else the name it shares with the Person that stayed.
function adminMergeDouble(person, recordIds) {
  const who = adminMergeWho(person, [recordIds]);
  const own = /^«(.*)»(?: \([^)]*\))?$/.exec(who);
  return own ? own[1] : (person.name && person.name.value) || person.originalName || 'без имени';
}
function adminMergeWhen(at) {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('ru-RU', {timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', year: 'numeric'}).format(date);
}
function adminMergePreviewPanel(state, person) {
  const p = state.preview, e = p.effects || {}, sides = state.sides || [];
  const nameOf = id => (sides.find(side => side.id === id) || {}).name || 'другой человек';
  if (p.action === 'merge') {
    const question = sides.length === 2 ? `Объединить ${adminEscape(sides[0].name)} и ${adminEscape(sides[1].name)}?` : 'Объединить этих людей?';
    const foreign = (e.foreignSame || []).length ? '<p class="pc-warn" data-merge-foreign>Есть и другие решения «это тот же человек» рядом с этими людьми.</p>' : '';
    return `<div class="pc-confirm" data-merge-state="preview" tabindex="-1" role="group" aria-labelledby="admin-merge-question"><h4 id="admin-merge-question">${question}</h4><div class="pc-sides">${sides.map(side => adminMergeSide(side, side.id === e.survivor)).join('')}</div>${foreign}${state.notice ? `<p class="pc-warn" role="alert">${adminEscape(state.notice)}</p>` : ''}${adminMergeButtons('Объединить', 'Отмена', state)}</div>`;
  }
  const who = adminMergeWho(person, (e.restored || []).map(group => group.recordIds));
  return `<div class="pc-confirm" data-merge-state="preview" tabindex="-1" role="group" aria-labelledby="admin-merge-question"><h4 id="admin-merge-question">Отменить объединение?</h4><p>Вернутся отдельно: ${adminEscape(who)}.</p>${adminMergeButtons('Отменить объединение', 'Оставить как есть')}</div>`;
}
// The name changes the stored names still prove: variants the owner added, and the last switch of the main name (the replaced one is stored at the same moment).
function adminPersonNameEvents(person) {
  const items = (person.aliases || []).filter(Boolean);
  const events = items.filter(item => item.addedAt).map(item => ({at: item.addedAt, text: 'Добавлено имя «' + item.value + '»'}));
  const current = items.find(item => item.preferred && item.namedAt);
  if (current) {
    const before = items.find(item => item !== current && item.previousAt === current.namedAt);
    events.push({at: current.namedAt, text: 'Имя: ' + (before ? before.value + ' → ' : '') + current.value});
  }
  return events;
}
// «Журнал»: one row per stored change, the newest first, with its date; a merge can be undone from its row.
function adminMergeLedger(ledger, person) {
  const ready = ledger && ledger.state === 'ready';
  const merges = ready ? ledger.items.map(item => ({at: item.at, mergeId: item.mergeId, text: 'Объединён дубль «' + adminMergeDouble(person, item.recordIds) + '»'})) : [];
  const rows = [...adminPersonNameEvents(person), ...merges].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const failed = ledger && ledger.state === 'error' ? '<p class="pl-note">Прежние объединения не прочитаны.</p>' : '';
  const mark = ledger && ledger.state === 'error' ? 'error' : ready ? (ledger.items.length ? 'ready' : 'empty') : 'loading';
  const list = rows.map(row => `<li${row.mergeId ? ` data-merge-id="${adminEscape(row.mergeId)}"` : ''}><time>${adminEscape(adminMergeWhen(row.at))}</time><span>${adminEscape(row.text)}</span>${row.mergeId ? `<button type="button" class="pc-link" data-merge-act="undo" data-merge-id="${adminEscape(row.mergeId)}">Отменить</button>` : ''}</li>`).join('');
  return `<section class="fc-log pj-log" data-merge-ledger="${mark}"${list || failed ? '' : ' hidden'}>${list || failed ? `<h3>Журнал</h3>${list ? `<ol>${list}</ol>` : ''}${failed}` : ''}</section>`;
}
// The People found for the second half of a merge. `found`: null (nothing typed yet) | {state: busy|ready|error, rows}.
function adminMergeFound(found) {
  if (!found) return '';
  if (found.state === 'busy') return '<p class="pl-note" role="status">Ищу…</p>';
  if (found.state === 'error') return '<p class="pl-note" role="alert">Поиск сейчас недоступен.</p>';
  if (!found.rows.length) return '<p class="pl-note" role="status">Никого не нашлось.</p>';
  return '<ul class="pl-list">' + found.rows.map(row => `<li><button type="button" class="pl-row" data-merge-act="choose" data-merge-partner="${adminEscape(row.id)}"><span class="pl-name">${adminEscape(adminPersonTitle(row))}${row.originalName && row.originalName !== adminPersonTitle(row) ? ` <i>${adminEscape(row.originalName)}</i>` : ''}${adminPersonFormerName(row)}</span><span class="pl-role">${adminPersonRoles(row.roles)}</span></button></li>`).join('') + '</ul>';
}
// A merge is shown and confirmed only when the two People on screen are exactly the two of its input. An undo names no sides.
function adminMergeSidesMatch(state) {
  if (!state.preview || state.preview.action !== 'merge') return true;
  const wanted = ((state.input && state.input.personIds) || []).slice().sort().join('\n');
  return (state.sides || []).map(side => side.id).sort().join('\n') === wanted;
}
// state: {phase: idle|busy|preview|result|refused, open?, query?, found?, sides?, preview?, result?, error?: {code, status, bound?, blockers?, progress?, conflict?}, ledger}.
const ADMIN_ICON_MERGE = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4v2.5c0 4 6 5 6 9.5v4"/><path d="M18 4v2.5c0 4-6 5-6 9.5"/><path d="m9 17 3 3 3-3"/></svg>';
function adminPersonMergeEditor(person, state) {
  const st = state || {phase: 'idle', ledger: {state: 'loading'}};
  let panel = '';
  if (st.phase === 'preview' && adminMergeSidesMatch(st)) panel = adminMergePreviewPanel(st, person);
  else if (st.phase === 'result') panel = `<div class="pc-ok" data-merge-state="result" tabindex="-1" data-merge-result="${adminEscape(st.result.state)}" role="status">${adminEscape(ADMIN_MERGE_RESULT_TEXT[st.result.state] || st.result.state)} <button type="button" class="pc-link" data-merge-act="reload">Обновить карточку</button></div>`;
  else if (st.phase === 'refused') {
    const err = st.error;
    const retry = ADMIN_MERGE_RETRIABLE.includes(err.code) && st.input && st.preview ? '<button type="button" class="pc-button" data-merge-act="confirm">Повторить то же подтверждение</button>' : '';
    panel = `<div class="pc-error" data-merge-state="refused" tabindex="-1" data-merge-code="${adminEscape(err.code)}" role="alert"><p>${adminEscape(adminMergeRefusalText(err.code))}</p>${adminMergeBlockers(err.blockers)}${adminMergeProgress(err.progress)}`
      + `${err.conflict ? '<p>Есть противоречащие решения об этих людях.</p>' : ''}<div class="pc-actions">${retry}<button type="button" class="pc-link" data-merge-act="reload">Обновить карточку</button></div></div>`;
  } else if (st.phase === 'busy') panel = '<p class="pl-note" data-merge-state="busy" role="status">Работаю…</p>';
  // The search stays under the confirmation's place: it is hidden once a second Person is chosen.
  const search = st.open && (st.phase === 'idle' || st.phase === 'refused')
    ? `<div class="pc-find"><div class="pc-field"><input class="pc-input" type="search" maxlength="200" autocomplete="off" placeholder="Имя второго человека" aria-label="Объединить с: имя второго человека" data-merge-query value="${adminEscape(st.query || '')}"><button type="button" class="pc-link" data-merge-act="close">Отмена</button></div><div data-merge-found aria-live="polite">${adminMergeFound(st.found)}</div></div>` : '';
  const open = `<div class="fc-actions"><button type="button" class="fc-act is-wrong" data-merge-act="open" aria-expanded="${Boolean(search)}"${st.phase === 'busy' ? ' disabled' : ''}>${ADMIN_ICON_MERGE}Это дубль? Объединить с…</button></div>`;
  return `<section class="admin-merge-editor" data-merge-editor data-merge-person="${adminEscape(person.personId)}" data-merge-revision="${adminEscape(person.revision)}"><div data-merge-ledger-slot>${adminMergeLedger(st.ledger, person)}</div>${open}${search}<div aria-live="polite" data-merge-panel>${panel}</div></section>`;
}
