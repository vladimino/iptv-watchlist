// AIR-570 / ADR 0186. The adapter between the Letterboxd Sync Watchlist phase and the Watchlist authority repository (`WatchlistD1`, schema v31).
// It maps the phase's repository contract (src/letterboxd-sync-watchlist.js) onto the repository's functions and adds nothing to storage: no table, no SQL of its own.
// Every committing call carries the Workflow's mode-epoch guard, so a stale instance of a closed mode writes nothing (decision 3). The causal effects are applied by
// INJECTED writers (`effectWriters.scan_facts|retention|removal_enqueue`, each `(ctx, effect, snapshot) -> receipt string`); an effect with no writer holds the drain
// (`effect_writer_absent`) and the scan, it is never marked done without a receipt. The admission ledger step is injected too (`admitNew`), and is optional.
const ERROR_CLASS = /^[a-z][a-z0-9_]{0,63}$/;
// A failure class only. The D1 compound-SELECT refusal is named so the next slot is diagnosable; the message and the SQL stay off the log.
function effectErrorClass(error) {
  const text = String(error?.cause?.message || error?.message || '');
  if (/overloaded/i.test(text)) return 'd1_overloaded';
  if (/too many terms in compound SELECT/i.test(text)) return 'd1_compound_select';
  const code = typeof error?.code === 'string' ? error.code : '';
  return ERROR_CLASS.test(code) ? code : 'unclassified';
}

// The attempt counter bounds how long an effect may be held, so it must survive the outage that failed the effect: the write is tried again after a short wait.
export const ATTEMPT_RECORD_WAITS_MS = [0, 1000, 4000];

export function watchlistRepository(WatchlistD1, {epochGuard, scanGuard = null, effectWriters = {}, admitNew = null, admissionStatus = null, reconcileMembership = null, sleep = ms => new Promise(resolve => setTimeout(resolve, ms))} = {}) {
  const guards = ctx => {
    if (typeof epochGuard !== 'function' || !Number.isInteger(ctx?.epoch)) return null;
    const guard = epochGuard(ctx.epoch);
    return Array.isArray(guard) ? [guard] : null;
  };
  // AIR-571 D2: the promotion batch carries the stricter guard (mode `cloudflare`, this epoch AND scanning not stopped); every other write keeps the epoch guard so the effects drain while scanning is stopped.
  const promotionGuards = ctx => {
    if (typeof scanGuard !== 'function' || !Number.isInteger(ctx?.epoch)) return guards(ctx);
    const guard = scanGuard(ctx.epoch);
    return Array.isArray(guard) ? [guard] : null;
  };
  // -> the last answer of recordEffectAttempt. A `conflict` (a closed mode epoch) or a `shape` refusal is final.
  const countAttempt = async (ctx, effect, ctxArg) => {
    let kept = null;
    for (const wait of ATTEMPT_RECORD_WAITS_MS) {
      if (wait) await sleep(wait);
      kept = await WatchlistD1.recordEffectAttempt(ctx.env, effect, ctxArg).catch(() => null);
      if (kept?.ok || kept?.reason === 'conflict' || kept?.reason === 'shape') break;
    }
    return kept;
  };
  return {
    // Ready only for an open `d1` authority AND a Workflow epoch guard: without either, the phase is disabled and nothing is fetched.
    async ready(ctx) {
      if (!WatchlistD1 || !guards(ctx)) return {ready: false};
      try { const state = await WatchlistD1.readAuthority(ctx.env); return {ready: state?.state === 'd1' && state.writes === 'open'}; } catch { return {ready: false}; }
    },
    // The pending causal effects, oldest version first, each applied by its writer and then marked done with the receipt. A failure is counted and holds the drain.
    // `only` (an array of effect names) applies just those effects, in the same oldest-version-first order, and stops WITHOUT failure at the first pending effect that is not listed
    // (`{drained: true, held: <effect>}`). AIR-905 retired the pre-admission `scan_facts` drain; leftover pending `scan_facts` still complete through the retired writer. `retention` and
    // `removal_enqueue` keep their place after the slot's Event is recorded (the removal hand-over needs that Event). Without `only` the behaviour is unchanged.
    async drainEffects(ctx, {now, only = null}) {
      const g = guards(ctx);
      if (!g) return {drained: false, code: 'epoch_guard_absent'};
      for (let pass = 0; pass < 8; pass++) {
        const pending = await WatchlistD1.pendingEffects(ctx.env);
        if (!pending.ok) return {drained: false, code: 'effects_unreadable'};
        const next = pending.effects[0];
        if (!next) return {drained: true};
        if (Array.isArray(only) && !only.includes(next.effect)) return {drained: true, held: next.effect};
        const writer = effectWriters[next.effect];
        if (typeof writer !== 'function') return {drained: false, code: 'effect_writer_absent'};
        let receipt;
        let writerError = null;
        const started = Date.now();
        try { receipt = await writer(ctx, next); } catch (error) { receipt = null; writerError = error; }
        // One aggregate line per effect attempt, after the durable write of this attempt. `done` means completeEffect stored the receipt; `resume` means the cursor was stored; `failed` means the writer or that write did not stick. A failure adds a bounded error class and never the message or the SQL. The line covers every pending effect, including `membership` when that effect is on the snapshot. No film ids and no payloads.
        const logEffect = (outcome, error, extra = {}) => { try { console.log(JSON.stringify({event: 'letterboxd_effect', effect: next.effect, version: next.version ?? null, ms: Date.now() - started, outcome, ...(outcome === 'failed' ? {errorClass: error ? effectErrorClass(error) : 'writer_returned_nothing', ...extra} : {})})); } catch { /* logging must not change the drain */ } };
        if (receipt && typeof receipt === 'object' && typeof receipt.progress === 'string' && receipt.progress) {
          const kept = await countAttempt(ctx, {snapshotId: next.snapshotId, effect: next.effect, progress: receipt.progress}, {now, guards: g});
          if (!kept?.ok) { logEffect('failed', {code: 'progress_not_stored'}); return {drained: false, code: 'effect_failed'}; }
          logEffect(receipt.more === true ? 'resume' : 'failed', writerError || {code: 'progress_incomplete'});
          if (receipt.more === true) continue;
          return {drained: false, code: 'effect_failed'};
        }
        if (typeof receipt !== 'string' || !receipt) {
          const kept = await countAttempt(ctx, {snapshotId: next.snapshotId, effect: next.effect}, {now, guards: g});
          logEffect('failed', writerError, {attemptCounted: kept?.ok === true});
          return {drained: false, code: 'effect_failed'};
        }
        const done = await WatchlistD1.completeEffect(ctx.env, {snapshotId: next.snapshotId, effect: next.effect, receipt}, {now, guards: g});
        if (!done.ok) { logEffect('failed', {code: 'complete_' + done.reason}); return {drained: false, code: done.reason === 'out_of_order' ? 'effect_out_of_order' : 'effect_unavailable'}; }
        logEffect('done');
      }
      return {drained: false, code: 'effects_backlog'};
    },
    // One publication. `no_change` still advances `last_success_at` inside the repository. `indeterminate` is never replayed here.
    async commitScan(ctx, {members, scan}) {
      const g = promotionGuards(ctx);
      if (!g) throw Object.assign(new Error('epoch guard'), {code: 'epoch_guard_absent'});
      const publish = guards => WatchlistD1.publishSnapshot(ctx.env, members, {...scan, completedAt: scan.observedAt}, {now: ctx.now(), guards});
      const pin = await WatchlistD1.pointerPin(ctx.env);
      let result = await publish(g);
      // ONE replay, and only for a PROVEN bookkeeping-only contention: the pointer's revision moved (the mirror bookkeeping, an attempt record) while its version, snapshot id, success time and the authority generation are exactly
      // what this scan started from. The replay carries that original pin in its own batch, so it commits only if nothing else moved. A superseded scan (another promotion or a freshness-only change), an unrelated guard
      // rejection and `indeterminate` are never replayed: replaying an older list would promote it over a newer one.
      if (!result.ok && result.reason === 'conflict' && pin) {
        const after = await WatchlistD1.pointerPin(ctx.env);
        if (after && after.generation === pin.generation && after.version === pin.version && after.snapshotId === pin.snapshotId && after.lastSuccessAt === pin.lastSuccessAt && after.revision > pin.revision) {
          result = await publish([...g, WatchlistD1.pointerGuard(pin)]);
        }
      }
      if (!result.ok) throw Object.assign(new Error(result.reason), {code: String(result.reason).slice(0, 60)});
      const current = await WatchlistD1.readCurrent(ctx.env, {now: ctx.now()});
      const snapshot = current.ok ? current.snapshot : null;
      // The films of the diff keep their identity (`id`, `title`, `year`, `url`), from the scan list for the added ones and from the PREDECESSOR snapshot for the removed ones, so the Event never loses a title.
      const filmOf = (film, lid) => ({id: String(film?.id ?? film?.lid ?? lid), title: film?.title ?? '', year: film?.year ?? null, url: film?.url ?? null});
      const byLid = new Map(members.map(member => [String(member.id ?? member.lid), member]));
      const addedFilms = (result.added || []).map(lid => filmOf(byLid.get(lid), lid));
      let removedFilms = (result.removed || []).map(lid => filmOf(null, lid));
      if (removedFilms.length && result.version > 1) {
        const previousId = await WatchlistD1.snapshotIdOfVersion(ctx.env, result.version - 1);
        const previous = previousId.ok ? await WatchlistD1.readSnapshot(ctx.env, previousId.snapshotId) : {ok: false};
        if (previous.ok) { const prev = new Map(previous.snapshot.films.map(film => [film.lid, film])); removedFilms = removedFilms.map(film => filmOf(prev.get(film.id), film.id)); }
      }
      return {outcome: result.outcome, version: result.version, lastSuccessAt: snapshot?.lastSuccessAt ?? null, total: members.length, baseline: result.version === 1 && (result.removed || []).length === 0 && result.outcome === 'committed' && (result.added || []).length === members.length,
        added: addedFilms, removed: removedFilms};
    },
    async recordAttempt(ctx, {outcome, at, code}) {
      const g = guards(ctx);
      if (!g) return;
      await WatchlistD1.recordAttempt(ctx.env, {at, outcome: String(outcome).slice(0, 40), code: typeof code === 'string' ? code : null, now: ctx.now(), guards: g});
    },
    ...(typeof admitNew === 'function' ? {admitNew: (ctx, arg) => admitNew(ctx, arg)} : {}),
    ...(typeof admissionStatus === 'function' ? {admissionStatus: (ctx, arg) => admissionStatus(ctx, arg)} : {}),
    // ADR 0203: the bounded reconcile of the membership handoff ledger (a no-op until the membership marker says `sync`). Optional, like the admission step.
    ...(typeof reconcileMembership === 'function' ? {reconcileMembership: (ctx, arg) => reconcileMembership(ctx, arg)} : {})
  };
}
