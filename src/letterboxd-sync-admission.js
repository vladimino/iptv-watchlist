// AIR-570 / ADR 0186 decision 5, AIR-599 / ADR 0207 decision 4b, AIR-974 / ADR 0264. The bounded admission step for the Letterboxd ids a promoted snapshot added: each due row of the durable ledger
// (`watchlist_admission_pending`) is resolved with the existing same-run identity check (ADR 0166 generalized to Watchlist ids: the Letterboxd film page and the TMDB movie must agree, only a
// unanimous result admits a Film, a title or year alone never does), at most three per step, oldest first-seen version first (the queue position, never changed by a retry).
// AIR-599: ONE retry policy for both callers of the check. The check returns an explicit outcome for every id; this step charges nothing itself. The attempt count lives only in the shared Diary
// entry: the ledger COPIES the entry's `attempts` and next retry time from the outcome (idempotent, so a restart between the check and the settle charges nothing twice). A row ends only when it is
// resolved or at the owner `terminal` (`owner_dismissed`). Leaving the current snapshot does not cancel pending (ADR 0264). Age no longer ends a row: a row pending longer than AGE_REPORT_MS is REPORTED
// (`overdue`), not terminated. The membership is never rolled back by an admission failure. Collaborators are injected: the ledger repository and the identity bridge.
// AIR-673 / ADR 0217 decision 9: the typed `resolvedBy` of a Watchlist id admitted as a lid-only Film.
export const LID_ONLY_RESOLVED_BY = 'identity:lid_only';
export const STEP_LIMIT = 3;
// AIR-599: the age at which a pending row is reported (run record, Monitor). It is not a terminal rule any more.
export const AGE_REPORT_MS = 14 * 24 * 3600000;
const SLUG = /^https:\/\/letterboxd\.com\/film\/([a-z0-9-]{1,200})\/$/;
// AIR-697: `moved` counts the ledger rows a CONFIRMED settlement durably moved (resolved, terminal, or pending with a retry time or a raised attempt count written), never a check that was merely attempted: a settlement that
// failed, a row an owner changed meanwhile and a not-now answer leave the same rows due and add nothing. The Workflow's continuation relies on it as its proof of progress.
const emptyCounts = () => ({moved: 0, checked: 0, transport: 0, notNow: 0, gone: 0, definite: 0, atCap: 0, capRefused: 0, backlogFull: 0, resolved: 0, overdue: 0, overdueUnknown: 0, rowChanged: 0});

// AIR-697 (review of PR #1101): the FINAL state of the ledger as the slot reports it, read once after every admission step of the run. The step itself reads its gauges (`overdue`, `overdueUnknown`) and the pending
// total BEFORE it settles its rows, so a row it resolved (or an owner changed meanwhile) would leave an apparently drained slot reporting work that no longer exists. This is the same bounded read the step uses
// (`dueAdmissions` with one row, no writer, no guard needed): -> {pending, overdue, overdueUnknown} with a value `null` where the ledger did not answer it, or `null` when the ledger is unreadable (unknown, never a previous value).
export function admissionStatusStep({repository}) {
  return async (ctx, {now = ctx.now()} = {}) => {
    const read = await repository.dueAdmissions(ctx.env, {now, limit: 1, overdueBefore: new Date(now - AGE_REPORT_MS).toISOString()}).catch(() => null);
    if (!read || read.ok !== true) return null;
    const known = value => Number.isFinite(value) ? value : null;
    return {pending: known(read.pending), overdue: known(read.overdue), overdueUnknown: known(read.overdueUnknown)};
  };
}

export function admissionStep({repository, identity, epochGuard, fenceEnv = env => env}) {
  const onePass = async (ctx, {limit = STEP_LIMIT, now = ctx.now()} = {}, exclude = []) => {
    const guards = typeof epochGuard === 'function' && Number.isInteger(ctx?.epoch) ? [epochGuard(ctx.epoch)] : null;
    if (!guards) return {resolved: 0, pending: null, terminal: 0, error: 'epoch_guard_absent'};
    // ADR 0252 decision 10: a legacy terminal row of an id still on the Watchlist is reopened lazily (one per step, fenced on its token and the Sync epoch) and then shares the selection fairly with the healthy due rows.
    if (exclude.length === 0 && typeof repository.reopenLegacyTerminal === 'function') await repository.reopenLegacyTerminal(ctx.env, {now, limit: 1}, {guards}).catch(() => null);
    // ADR 0264: historical leave-superseded rows become pending again without a Watchlist edit, bounded under the pending cap.
    if (exclude.length === 0 && typeof repository.reopenLeaveSuperseded === 'function') await repository.reopenLeaveSuperseded(ctx.env, {now}, {guards}).catch(() => null);
    const due = await repository.dueAdmissions(ctx.env, {now, limit: Math.min(limit, STEP_LIMIT), exclude, overdueBefore: new Date(now - AGE_REPORT_MS).toISOString()});
    if (!due.ok) return {resolved: 0, pending: null, terminal: 0, error: 'ledger_unreadable'};
    const counts = emptyCounts();
    counts.overdue = Number(due.overdue) || 0;
    counts.overdueUnknown = Number(due.overdueUnknown) || 0;
    if (!due.rows.length) return {resolved: 0, pending: due.pending ?? 0, terminal: 0, counts};
    // The film slug of each id comes from the Watchlist itself, never from a title: the snapshot that first listed the id (its member URL), else the CURRENT snapshot's member of the same id (the first one may be pruned),
    // else the slug the shared entry already holds (resolve falls back to it). A read that FAILS is unavailable evidence, not absence: that row is left due and unchanged this step (no attempt); only an answered read that
    // has no slug anywhere lets the check record `slug_missing`.
    // ADR 0252 decision 10, class 5: a reopened UNKNOWN legacy row carries its obligation (`resolvedBy` mark). A check that did not ANSWER for it (no outcome, unreadable source, no attempt count, an undecided answer) keeps the
    // mark, its reason (NULL included) and its attempts, charges nothing and waits the last tier before the next natural check: never re-offered every slot, never invented movement.
    const MARK = repository.LEGACY_UNKNOWN_MARK || 'legacy_unknown_recheck';
    const marked = row => typeof repository.legacyUnknownMarked === 'function' ? repository.legacyUnknownMarked(row.resolvedBy) : row.resolvedBy === MARK || (typeof row.resolvedBy === 'string' && row.resolvedBy.startsWith(MARK + '|'));
    const deferMarked = async row => {
      const at = Math.max(now, ctx.now());
      const delay = typeof identity.reviewDelayMs === 'function' ? identity.reviewDelayMs(Math.max(row.attempts, identity.MAX_ATTEMPTS)) : 48 * 3600000;
      const done = await repository.settleAdmission(ctx.env, {lid: row.lid, now, state: 'pending', attempts: row.attempts, reason: row.lastReason, resolvedBy: row.resolvedBy, nextRetryAt: new Date(at + delay).toISOString(), expect: {attempts: row.attempts, updatedAt: row.updatedAt}}, {guards});
      if (!done.ok && done.reason === 'conflict') counts.rowChanged++;
      return done;
    };
    const items = [], unreadable = {}, needCurrent = [];
    const cache = new Map();
    for (const row of due.rows) {
      let snapshot = cache.get(row.firstSeenSnapshotId);
      if (snapshot === undefined) { const read = await repository.readSnapshot(ctx.env, row.firstSeenSnapshotId); snapshot = read.ok ? read.snapshot : read.reason === 'unavailable' ? 'unavailable' : null; cache.set(row.firstSeenSnapshotId, snapshot); }
      const member = snapshot && snapshot !== 'unavailable' ? snapshot.films.find(film => film.lid === row.lid) : null;
      const slug = member ? SLUG.exec(member.url)?.[1] ?? null : null;
      // The guard of the row's token (see `admissionRowGuard`): every write of the shared document that applies this row's budget carries it, so an owner action between this read and that write voids the stale seed.
      const guard = typeof repository.admissionRowGuard === 'function' ? repository.admissionRowGuard({lid: row.lid, attempts: row.attempts, updatedAt: row.updatedAt}) : null;
      const item = {lid: row.lid, slug, attempts: row.attempts, reason: row.lastReason ?? null, firstSeenSnapshotId: row.firstSeenSnapshotId ?? null, firstSeenVersion: row.firstSeenVersion ?? null, ...(guard ? {guard} : {}), ...(row.firstSeenAt ? {queuedAt: row.firstSeenAt} : {})};
      if (!slug) needCurrent.push(item);
      items.push(item);
      if (snapshot === 'unavailable' && !slug) unreadable[row.lid] = true;
    }
    if (needCurrent.length && typeof repository.currentMemberUrls === 'function') {
      const current = await repository.currentMemberUrls(ctx.env, needCurrent.map(item => item.lid));
      for (const item of needCurrent) {
        if (!current.ok) { unreadable[item.lid] = true; continue; }
        unreadable[item.lid] = false;
        const slug = current.urls.has(item.lid) ? SLUG.exec(current.urls.get(item.lid))?.[1] ?? null : null;
        if (slug) item.slug = slug;
      }
    }
    const offered = items.filter(item => unreadable[item.lid] !== true);
    counts.notNow += items.length - offered.length;
    for (const row of due.rows) if (unreadable[row.lid] === true && marked(row)) await deferMarked(row);
    if (!offered.length) return {resolved: 0, pending: due.pending ?? 0, terminal: 0, counts, offered: due.rows.map(row => row.lid), full: due.rows.length >= Math.min(limit, STEP_LIMIT)};
    let out;
    try { out = await identity.resolve(fenceEnv(ctx.env, ctx.epoch), offered, {clock: ctx.now, remaining: () => Math.max(0, ctx.deadline - ctx.now()), route: 'watchlist_admission'}); }
    catch {
      // A check that threw answered nothing: a row that owes its reconciliation check keeps the mark and waits the last tier (no charge, no inferred settlement); the step still reports the typed failure.
      for (const row of due.rows) if (unreadable[row.lid] !== true && marked(row)) await deferMarked(row);
      return {resolved: 0, pending: due.pending, terminal: 0, error: 'identity_check_failed', counts};
    }
    for (const key of ['capRefused', 'backlogFull']) counts[key] += Number(out?.counts?.[key]) || 0;
    const links = await identity.diaryLinks(ctx.env, offered.map(item => item.lid)).catch(() => new Map());
    // Every settle carries the row's token as read with the due list (AIR-599, review of PR #1009): a row an owner requeued or dismissed since cannot be overwritten by the outcome of a check that started before.
    // AIR-602 (review of PR #1018): a terminal or charged outcome of the check was written against an operation history; its settlement here carries that history's guard IN the ledger batch, so an attempt that
    // reserved or applied under the key between the check's own write and this settlement refuses it (the row keeps its token and is read again).
    // AIR-826: the settlement's OWN clock, read after the identity check and the link reads. The check stamps its clock as the retry of a deferral (`next = now` at its entry), which is later than the caller's `now` read before
    // the check but never later than this. A retry that is not strictly after it is already due: no backoff, and never movement.
    const settledAt = ctx.now();
    const settle = (row, fields, historyGuard = null) => repository.settleAdmission(ctx.env, {lid: row.lid, now, ...fields, expect: {attempts: row.attempts, updatedAt: row.updatedAt}}, {guards: historyGuard ? [...guards, historyGuard] : guards});
    let resolved = 0, terminal = 0;
    for (const row of due.rows) {
      if (unreadable[row.lid] === true) continue;
      const outcome = out?.outcomes instanceof Map ? out.outcomes.get(row.lid) : null;
      const tmdb = links.get(row.lid)?.tmdb;
      if (outcome?.checked) counts.checked++;
      // An owed tagged unified proof is never settled on an inferred Personal link alone: the outcome
      // must positively prove absence (`envelopePending === false` from the final-entry sweep) — a
      // missing flag on an outcome that exists, or no outcome at all, is UNKNOWN completion and fails
      // closed: only explicit absence (`false`) or an actual verified settlement (label/settled) lets the
      // row resolve through a Personal link; otherwise it stays due below.
      const owedEnvelope = outcome ? outcome.envelopePending !== false : true;
      if (out?.labels?.has(row.lid) || (tmdb && !owedEnvelope) || (outcome?.class === 'settled' && outcome.reason !== 'owner_dismissed' && !(outcome.reason === 'linked' && owedEnvelope))) {
        // Verified now, or already linked by another writer's receipt: resolved without a second write.
        // A `settled/linked` outcome rests only on a pre-existing/inferred Personal link (no S2 success of this step), so it
        // obeys the same obligation predicate: an owed or unknown envelope (failed clear, refused reservation) keeps the row due.
        // AIR-673 / ADR 0217 decision 9: a lid-only Film (a label with `lidOnly` and no TMDB movie, no linked alias) is a typed success of its own. Settlement accepts it in addition to "label or TMDB link"; it
        // never invents a TMDB alias and never writes a receipt of its own (the coordinator's `present_lid_only` settles only).
        const label = out?.labels?.get?.(row.lid);
        const by = (label?.lidOnly === true && !tmdb ? LID_ONLY_RESOLVED_BY : 'identity:' + (tmdb || 'verified')).slice(0, 200);
        // AIR-673: a lid-only success settles the row with the SAME current-ownership assertion in the ledger batch; a failed settlement leaves the row due (the row, not the label, is what the ledger trusts).
        const ownerGuard = label?.lidOnly === true && !tmdb && Array.isArray(outcome?.ownerGuard) ? outcome.ownerGuard : null;
        if (label?.lidOnly === true && !tmdb && !ownerGuard) { counts.notNow++; if (marked(row)) await deferMarked(row); continue; }
        const done = await settle(row, {state: 'resolved', attempts: row.attempts, resolvedBy: by}, ownerGuard);
        if (done.ok) { resolved++; counts.resolved++; if (!done.already) counts.moved++; } else if (done.reason === 'conflict') counts.rowChanged++;
        continue;
      }
      if (outcome?.reason === 'owner_dismissed') {
        const done = await settle(row, {state: 'terminal', attempts: row.attempts, reason: 'owner_dismissed'});
        if (done.ok) { terminal++; if (!done.already) counts.moved++; } else if (done.reason === 'conflict') counts.rowChanged++;
        continue;
      }
      // Ambiguous completion is not a charged answer: a settled/linked outcome rejected above (owed or unknown obligation)
      // keeps the pending row due for the later authoritative decision — never an attempt-cap settlement.
      if (outcome && owedEnvelope && outcome.class === 'settled' && outcome.reason === 'linked') { counts.notNow++; if (marked(row)) await deferMarked(row); continue; }
      // No outcome, or one without a count (not reached, document unreadable): the row stays due and unchanged; no attempt.
      if (!outcome || !Number.isInteger(outcome.attempts)) { counts.notNow++; if (marked(row)) await deferMarked(row); continue; }
      const cls = outcome.class === 'intent' ? 'not_now' : outcome.class;
      counts[cls === 'not_now' ? 'notNow' : cls] = (counts[cls === 'not_now' ? 'notNow' : cls] || 0) + 1;
      // The shared count, copied (never added to). ADR 0252 decision 6: NO attempt count, age or receipt exhaustion ends a row. Past the former cap the attempts keep counting for visibility (`atCap` is the legacy label of the
      // report, `needs_owner_review` of the entry), the row stays pending and is retried at the last backoff tier, repeating. The shared count, but never below the row's own: a row that already holds attempts (a legacy row, or
      // an id the other caller materialized without it) keeps them. An owner requeue resets the row AND the entry.
      const attempts = Math.max(outcome.attempts, row.attempts);
      const ambiguous = owedEnvelope && outcome.reason === 'in_flight';
      const pastCap = !ambiguous && attempts >= identity.MAX_ATTEMPTS;
      if (pastCap) counts.atCap++;
      let reason = String(outcome.reason || 'unresolved');
      let retryAt = typeof outcome.retryAt === 'string' && Number.isFinite(Date.parse(outcome.retryAt)) && Date.parse(outcome.retryAt) > Math.max(now, settledAt) ? outcome.retryAt : null;
      // Positive future retry (the rule of PR #1399): a charged outcome past the cap without its own retry time gets the last tier, strictly after the settlement clock, so the row is not re-selected in the same slot.
      if (retryAt === null && pastCap && outcome.checked === true && (outcome.class === 'gone' || outcome.class === 'definite') && typeof identity.reviewDelayMs === 'function') retryAt = new Date(Math.max(now, settledAt) + identity.reviewDelayMs(attempts)).toISOString();
      // ADR 0252 decision 10, class 5: an undecided answer (an unchecked deferral, a not-now) for a row that owes its one reconciliation check keeps the mark, reason and attempts and waits the last tier (above).
      const undecided = !(outcome.checked === true && (outcome.class === 'gone' || outcome.class === 'definite' || outcome.class === 'settled'));
      if (marked(row) && undecided) {
        await deferMarked(row);
        continue;
      }
      const result = await settle(row, {state: 'pending', attempts, reason, nextRetryAt: retryAt}, Array.isArray(outcome.historyGuard) ? outcome.historyGuard : null);
      // A pending settlement is queue movement only when it wrote a retry time or raised the attempt count; one that only restates the same due row (a `deferred` answer with no attempt and no retry time) is not.
      // AIR-826: movement is a charged attempt or a genuine future retry (strictly after the settlement clock, above); a retry that is only the check's own clock stamp was normalized to null and moves nothing.
      if (result.ok && !result.already && (retryAt !== null || attempts > row.attempts)) counts.moved++;
      if (!result.ok && result.reason === 'conflict') counts.rowChanged++; // an owner action changed the row since the due list was read: the owner's decision stands
    }
    return {resolved, pending: Math.max(0, (due.pending ?? 0) - resolved - terminal), terminal, counts, offered: due.rows.map(row => row.lid), full: due.rows.length >= Math.min(limit, STEP_LIMIT)};
  };
  // ADR 0252 decision 5: `no_progress` is AGGREGATE. A pass over the due rows that moved nothing (every answer a restatement: a deferral with no attempt and no retry time, not-now, a refused settlement) does not close
  // the step while other due, eligible rows remain: the next pass offers the rows after the ones already offered (excluded by id), within the step's own deadline. It stops when something moved, when the due rows are
  // exhausted, when the source stopped answering (a transport stop or its cooldown: the real stop is kept, never retried in a loop) or when the invocation budget is spent. Movement is only what a confirmed settlement
  // wrote (`counts.moved`, resolved, terminal); it is never manufactured here.
  // The step's resource envelope: at most PASS_MAX passes of STEP_LIMIT rows (the existing per-step limit, a small multiple of it), and never below the identity check's own budget reserve. A step that stops for either
  // reason says so (`stopped: 'budget'`), which is not a completed non-moving pass; one that drained its due rows says `drained`; a pass that failed carries its own error.
  const PASS_MAX = 4;
  return async (ctx, opts = {}) => {
    // `opts.exclude`: the ids an earlier step of the SAME slot already offered without moving them (the durable cursor the Workflow carries between continuation steps), so a large non-moving backlog is walked, not restarted.
    const carried = Array.isArray(opts.exclude) ? opts.exclude.filter(lid => typeof lid === 'string') : [];
    const first = await onePass(ctx, opts, carried);
    let total = first;
    const offered = [...carried, ...(first.offered || [])];
    const reserve = (Number(identity.STEP_BUDGET_MS) || 0) + (Number(identity.WRITE_RESERVE_MS) || 0);
    let stopped = null;
    let passes = 1;
    let pass = first;
    while (pass.full && !pass.error) {
      if (pass.counts?.moved > 0 || pass.resolved > 0 || pass.terminal > 0) { stopped = 'moved'; break; }
      if (pass.counts?.transport > 0) { stopped = 'transport'; break; }
      if (passes >= PASS_MAX || ctx.deadline - ctx.now() <= reserve) { stopped = 'budget'; break; }
      pass = await onePass(ctx, opts, offered);
      passes++;
      if (pass.error) { total = {...total, error: pass.error, pending: pass.pending ?? null, counts: total.counts}; stopped = 'error'; break; }
      if (!pass.offered?.length) { total = {...total, pending: pass.pending ?? total.pending}; stopped = 'drained'; break; }
      offered.push(...pass.offered);
      const counts = {...total.counts};
      for (const [key, value] of Object.entries(pass.counts || {})) counts[key] = key === 'overdue' || key === 'overdueUnknown' ? value : (counts[key] || 0) + value;
      total = {resolved: total.resolved + pass.resolved, pending: pass.pending, terminal: total.terminal + pass.terminal, counts, offered, full: pass.full};
    }
    if (stopped === null) stopped = first.error ? 'error' : 'drained';
    const {offered: _offered, full: _full, ...result} = total;
    // An INCOMPLETE bounded pass (the budget envelope ended it, the due rows are not exhausted) hands its cursor on; a completed pass hands none.
    return {...result, stopped, passes, ...(stopped === 'budget' ? {cursor: offered} : {})};
  };
}
