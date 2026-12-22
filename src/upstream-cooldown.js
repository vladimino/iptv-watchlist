// AIR-604 (card UC1; ADR 0211 decision 5, ADR 0207 decision 7): one shared, durable cooldown per upstream scope, adopted by every relevant caller.
// DORMANT: the mode row `upstream_coordination` is absent or `off` by default, and then this module reads nothing but that row and writes nothing, so every caller
// behaves exactly as before. It is NOT a request-rate limiter: no token bucket, no shared spacing; each caller keeps its own spacing and its own retry policy.
//
// A scope is a credential or rate-limit domain, never a producer: `tmdb`, `letterboxd` (letterboxd.com and boxd.it), `wikidata` (query.wikidata.org). A cooldown of one scope
// never blocks another scope.
//
// Signals that set a cooldown: a 429, a Cloudflare challenge, a 403. Signals that do NOT: a 404 (one entity), a 5xx, a timeout, a network error (one failing entity must not
// block the scope; they stay the caller's local retry). A skipped request costs the caller no attempt, failure or quarantine budget: the caller maps it to its own not-now path.
//
// Fail-safe (ADR 0211): an absent table, an unreadable mode row or a failed cooldown read means `off` for that call; a failed cooldown write is swallowed and the caller's
// local backoff still applies. Coordination never blocks production work and never makes a caller more aggressive than today.
//
// ADR 0260 (Accepted, option B; DORMANT): a COOLDOWN KEY is an access scope or `letterboxd:diary` / `letterboxd:watchlist`. `letterboxd` stays the GENERAL key. A class row is written only while
// the owner switch `upstream_coordination.resource_isolation` is `on`, mode is `enforce`, the request and its final URL are the same Diary page and the answer is a plain challenge; every other
// signal writes the general row. Reads (enforce only) honour every active class row regardless of the switch. ADR 0260 amendment 2026-12-20: a Watchlist admission follow of `boxd.it` or a film page
// is Watchlist work: that coordinator reads those URLs as `letterboxd:watchlist`, so a Diary-only class row does not skip them. Other general URLs stay general. Writes stay URL-bound. See docs/reference/integrations/upstream-cooldown.md.
// READ-ONLY CALLERS (the TMDB status probe) call `peek`, which never writes; only `after` writes, and only a writer path calls it.
// The module imports nothing: the Worker bundle scopes it as `UpstreamCooldown` (build.mjs), and a bundled caller cannot import. The challenge test is therefore a
// COPY of `isChallenge` in src/letterboxd-identity.js; tests/upstream-cooldown.mjs asserts the two agree on every shape.
export function isChallenge(status, headers, html = '') {
  if (String(headers?.get?.('cf-mitigated') ?? '').toLowerCase() === 'challenge') return true;
  if (status !== 200 && status !== 404 && /cf-chl|challenge-platform|just a moment\.\.\.|attention required|captcha/i.test(html)) return true;
  return status === 200 && /\/cdn-cgi\/challenge-platform\/|cf-chl-opt|<title>\s*just a moment/i.test(html);
}

export const SCOPES = Object.freeze(['tmdb', 'letterboxd', 'wikidata']);
export const MODES = Object.freeze(['off', 'observe', 'enforce']);
export const RETRY_AFTER_MIN_S = 30;
export const RETRY_AFTER_MAX_S = 3600;
export const DEFAULT_429_S = 300;
export const DEFAULT_BLOCK_S = 900;

export const CLASS_KEYS = Object.freeze(['letterboxd:diary', 'letterboxd:watchlist']);
export const COOLDOWN_KEYS = Object.freeze(['tmdb', 'letterboxd', ...CLASS_KEYS, 'wikidata']);
export const WRITABLE_CLASSES = Object.freeze(['letterboxd:diary']); // `letterboxd:watchlist` is a read-only class: a Watchlist challenge stays general (ADR 0260 decision 1)
export const ISOLATION_VALUES = Object.freeze(['off', 'on']);

const HOSTS = Object.freeze({
  'api.themoviedb.org': 'tmdb',
  'letterboxd.com': 'letterboxd',
  'www.letterboxd.com': 'letterboxd',
  'boxd.it': 'letterboxd',
  'query.wikidata.org': 'wikidata'
});

// The scope of a request URL, or null for a host outside the three scopes (EPG XMLTV, Telegram, webhooks, Access certs are out of scope).
export function scopeOfUrl(input) {
  let url;
  try {url = input instanceof URL ? input : new URL(String(input));} catch {return null;}
  if (url.protocol !== 'https:') return null;
  return HOSTS[url.hostname] || null;
}

// The Letterboxd resource class of a URL, or null (= general): only a Letterboxd HTML host and only `/<user>/diary/...` or `/<user>/watchlist/...`. boxd.it, film pages, member pages,
// lists, `/cdn-cgi/` and anything unparseable are general (ADR 0260 decision 1). The profile feed `/<user>/rss/` is a Diary URL (ADR 0275 decision 7).
const RESERVED_FIRST_SEGMENTS = new Set(['film', 'films', 'list', 'lists', 'member', 'members', 'cdn-cgi', 's', 'csi', 'ajax', 'api', 'pro', 'journal', 'settings', 'search', 'actor', 'director']);
export function classOfUrl(input) {
  let url;
  try {url = input instanceof URL ? input : new URL(String(input));} catch {return null;}
  if (url.protocol !== 'https:' || (url.hostname !== 'letterboxd.com' && url.hostname !== 'www.letterboxd.com')) return null;
  const parts = url.pathname.split('/');
  if (parts.length < 3 || parts[0] !== '' || !parts[1] || RESERVED_FIRST_SEGMENTS.has(parts[1].toLowerCase())) return null;
  if (parts[2] === 'diary' && (parts.length === 3 || parts[3] === '' || parts[3] === 'page' || parts[3] === 'for' || parts[3] === 'film')) return 'letterboxd:diary';
  if (parts[2] === 'rss' && (parts.length === 3 || (parts.length === 4 && parts[3] === ''))) return 'letterboxd:diary';
  if (parts[2] === 'watchlist' && (parts.length === 3 || parts[3] === '' || parts[3] === 'page' || parts[3] === 'by' || parts[3] === 'on')) return 'letterboxd:watchlist';
  return null;
}

// ADR 0260 amendment 2026-12-20: the Watchlist admission follow URLs. `classOfUrl` still returns null (general) for them; only a Watchlist-admission coordinator reads them as `letterboxd:watchlist`.
export function isWatchlistAdmissionFollowUrl(input) {
  let url;
  try {url = input instanceof URL ? input : new URL(String(input));} catch {return false;}
  if (url.protocol !== 'https:') return false;
  if (url.hostname === 'boxd.it') return url.pathname.length > 1;
  if (url.hostname !== 'letterboxd.com' && url.hostname !== 'www.letterboxd.com') return false;
  const parts = url.pathname.split('/');
  return parts[0] === '' && parts[1] === 'film' && Boolean(parts[2]);
}

// Retry-After as seconds: a non-negative integer of seconds or an HTTP date. Anything else is absent.
export function parseRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d{1,9}$/.test(text)) return Number(text);
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

// At most `limit` bytes of a response body as text, never more: a stream is read chunk by chunk and cancelled at the limit; a body without a stream is read whole and cut. It is
// used only where the caller has NOT read the body itself (a non-200 answer or a failed read), so nothing is consumed twice and nothing is buffered without a bound.
export async function readBodyBounded(response, limit = 32768) {
  try {
    const body = response && response.body;
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      const chunks = [];
      let total = 0;
      while (total < limit) {
        const step = await reader.read();
        if (step.done) break;
        const value = step.value || new Uint8Array(0);
        chunks.push(value.byteLength > limit - total ? value.subarray(0, limit - total) : value);
        total += Math.min(value.byteLength, limit - total);
      }
      // Disposed of, not awaited: a cancellation can depend on another reader of the same stream (a tee) and must never hold the caller.
      try {const cancelled = reader.cancel(); if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(() => {});} catch { /* the rest of the body is discarded */ }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.byteLength;}
      return new TextDecoder('utf-8', {fatal: false}).decode(bytes);
    }
    if (response && typeof response.text === 'function') return String(await response.text()).slice(0, limit);
  } catch { /* an unreadable body is an empty body: the status and the headers still classify */ }
  return '';
}

// The cooldown a response asks for, or null. headers: a Headers-like (get). html: the body text when the caller has it (challenge detection of a 200 page).
export function classifySignal({status, headers = null, html = ''}, now = Date.now()) {
  let reason = null;
  if (isChallenge(status, headers, html || '')) reason = 'challenge';
  else if (status === 403) reason = 'forbidden';
  else if (status === 429) reason = 'rate_limited';
  if (!reason) return null;
  const header = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null;
  const asked = parseRetryAfter(header, now);
  const seconds = asked === null
    ? (reason === 'rate_limited' ? DEFAULT_429_S : DEFAULT_BLOCK_S)
    : Math.min(RETRY_AFTER_MAX_S, Math.max(RETRY_AFTER_MIN_S, asked));
  return {reason, seconds, retryAfter: asked};
}

const dbOf = env => (env && env.DB && typeof env.DB.prepare === 'function') ? env.DB : null;

// The mode of the durable row; an absent table, an absent row, an unknown value or any D1 error is `off`.
export async function readMode(env) {
  const db = dbOf(env);
  if (!db) return 'off';
  try {
    const row = await db.prepare('SELECT mode FROM upstream_coordination WHERE id = 1').first();
    return row && MODES.includes(row.mode) ? row.mode : 'off';
  } catch {return 'off';}
}

// The active cooldown of one scope, or null (absent table, absent row, expired row, unreadable state).
export async function readCooldown(env, scope, now = Date.now()) {
  const db = dbOf(env);
  if (!db || !SCOPES.includes(scope)) return null;
  try {
    const row = await db.prepare('SELECT until_at, reason, retry_after_s FROM upstream_cooldown WHERE scope = ?').bind(scope).first();
    if (!row || !(Number(row.until_at) > now)) return null;
    return {scope, until: Number(row.until_at), reason: row.reason, retryAfter: row.retry_after_s ?? null};
  } catch {return null;}
}

// The owner switch, read in its OWN statement and only when the mode is `enforce` (ADR 0260 decision 7). It returns the authorization GENERATION the write fence is bound to:
// {state, revision}. `state` is `on`, `off`, `no_row`, `column_absent` (the genuine old schema: the statement names a column that does not exist) or `unknown` (any other failure: NOT proof of the old schema).
// Only `on` with a revision authorizes a class write, and only for THAT revision (a later off -> on moves the revision, so an in-flight coordinator of an earlier authorization cannot write a class row).
export async function readIsolation(env) {
  const db = dbOf(env);
  if (!db) return {state: 'unknown', revision: null};
  try {
    const row = await db.prepare('SELECT resource_isolation, revision FROM upstream_coordination WHERE id = 1').first();
    if (!row) return {state: 'no_row', revision: null};
    return ISOLATION_VALUES.includes(row.resource_isolation) ? {state: row.resource_isolation, revision: Number.isInteger(Number(row.revision)) ? Number(row.revision) : null} : {state: 'unknown', revision: null};
  } catch (error) {return {state: /no such column/i.test(String(error?.message || error)) ? 'column_absent' : 'unknown', revision: null};}
}

// ENFORCE read of the Letterboxd keys in ONE statement (at most three primary-key rows): a class request is blocked by the general row or its own class row; a general URL (or a read with no URL) by the
// general row or ANY class row. Returns the blocking row with the latest expiry as {scope:'letterboxd', key, until, reason, retryAfter} or null. Independent of the switch (ADR 0260 decision 4).
export async function readLetterboxdBlock(env, klass, now = Date.now()) {
  const db = dbOf(env);
  if (!db) return null;
  const keys = klass ? ['letterboxd', klass] : ['letterboxd', ...CLASS_KEYS];
  try {
    // One statement, at most three primary-key rows, the latest ACTIVE one first.
    const row = await db.prepare(`SELECT scope, until_at, reason, retry_after_s FROM upstream_cooldown WHERE scope IN (${keys.map(() => '?').join(', ')}) AND until_at > ? ORDER BY until_at DESC LIMIT 1`).bind(...keys, now).first();
    return row ? {scope: 'letterboxd', key: row.scope, until: Number(row.until_at), reason: row.reason, retryAfter: row.retry_after_s ?? null} : null;
  } catch {return null;}
}

// The monotonic write: commutative, so concurrent writers never shorten a cooldown; the reason and Retry-After follow the latest until_at only.
export const WRITE_SQL = `INSERT INTO upstream_cooldown (scope, until_at, reason, retry_after_s, set_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
 ON CONFLICT(scope) DO UPDATE SET
  reason = CASE WHEN excluded.until_at > until_at THEN excluded.reason ELSE reason END,
  retry_after_s = CASE WHEN excluded.until_at > until_at THEN excluded.retry_after_s ELSE retry_after_s END,
  set_by = CASE WHEN excluded.until_at > until_at THEN excluded.set_by ELSE set_by END,
  until_at = MAX(until_at, excluded.until_at),
  updated_at = MAX(updated_at, excluded.updated_at)`;

export async function writeCooldown(env, scope, signal, setBy, now = Date.now()) {
  const db = dbOf(env);
  if (!db || !SCOPES.includes(scope) || !signal) return false;
  try {
    await db.prepare(WRITE_SQL).bind(scope, now + signal.seconds * 1000, signal.reason, signal.retryAfter, String(setBy || 'unknown').slice(0, 64), now).run();
    return true;
  } catch {return false;}
}

// ADR 0260 decision 5: the ENFORCE write for the Letterboxd scope, one atomic D1 batch of at most three statements. `classKey` is a class to try; its fence is evaluated LIVE inside the statement and
// is bound to the exact authorization generation (`revision`) the coordinator read, so a later off -> on cannot be used by an earlier coordinator. Otherwise the general row is written with
// `until_at = MAX(signal deadline, every active class row)` and `reason`, `retry_after_s`, `set_by` of whichever has the longest deadline, and, when `revoke` is set, the switch is revoked in the same batch.
const CLASS_LIST_SQL = CLASS_KEYS.map(key => `'${key}'`).join(', ');
const UPSERT_TAIL = ` ON CONFLICT(scope) DO UPDATE SET
  reason = CASE WHEN excluded.until_at > until_at THEN excluded.reason ELSE reason END,
  retry_after_s = CASE WHEN excluded.until_at > until_at THEN excluded.retry_after_s ELSE retry_after_s END,
  set_by = CASE WHEN excluded.until_at > until_at THEN excluded.set_by ELSE set_by END,
  until_at = MAX(until_at, excluded.until_at),
  updated_at = MAX(updated_at, excluded.updated_at)`;
const FENCE_SQL = `EXISTS (SELECT 1 FROM upstream_coordination WHERE id = 1 AND mode = 'enforce' AND resource_isolation = 'on' AND revision = ?) AND NOT EXISTS (SELECT 1 FROM upstream_cooldown WHERE scope = 'letterboxd' AND until_at > ?)`;
const generalSql = where => `INSERT INTO upstream_cooldown (scope, until_at, reason, retry_after_s, set_by, updated_at)
 SELECT 'letterboxd', MAX(?, COALESCE(c.until_at, 0)),
  CASE WHEN COALESCE(c.until_at, 0) > ? THEN c.reason ELSE ? END,
  CASE WHEN COALESCE(c.until_at, 0) > ? THEN c.retry_after_s ELSE ? END,
  CASE WHEN COALESCE(c.until_at, 0) > ? THEN c.set_by ELSE ? END, ?
 FROM (SELECT 1 AS one) LEFT JOIN (SELECT until_at, reason, retry_after_s, set_by FROM upstream_cooldown WHERE scope IN (${CLASS_LIST_SQL}) AND until_at > ? ORDER BY until_at DESC LIMIT 1) AS c ON 1 WHERE ${where}${UPSERT_TAIL}`;
const REVOKE_SQL = `UPDATE upstream_coordination SET resource_isolation = 'off', revision = revision + 1, updated_at = ?
 WHERE id = 1 AND resource_isolation = 'on' AND EXISTS (SELECT 1 FROM upstream_cooldown WHERE scope IN (${CLASS_LIST_SQL}) AND until_at > ?)`;

// `isolation` is the {state, revision} of readIsolation. A class write needs state `on` and its revision. The revocation statement is omitted ONLY for the genuine old schema (`column_absent`):
// an `unknown` read is uncertainty, and the statement is then still sent (if the column does not exist the batch fails whole and the fallback below reports it).
export async function writeLetterboxd(env, signal, setBy, now, {classKey = null, revoke = false, isolation = {state: 'unknown', revision: null}} = {}) {
  const db = dbOf(env);
  if (!db || !signal) return {ok: false, key: null, revoked: false};
  const until = now + signal.seconds * 1000, by = String(setBy || 'unknown').slice(0, 64);
  const generalArgs = [until, until, signal.reason, until, signal.retryAfter, until, by, now, now];
  const willRevoke = revoke && isolation.state !== 'column_absent';
  try {
    if (classKey && WRITABLE_CLASSES.includes(classKey) && isolation.state === 'on' && Number.isInteger(isolation.revision)) {
      const klass = db.prepare(`INSERT INTO upstream_cooldown (scope, until_at, reason, retry_after_s, set_by, updated_at) SELECT ?, ?, ?, ?, ?, ? WHERE ${FENCE_SQL}${UPSERT_TAIL}`).bind(classKey, until, signal.reason, signal.retryAfter, by, now, isolation.revision, now);
      const fallback = db.prepare(generalSql(`NOT (${FENCE_SQL})`)).bind(...generalArgs, isolation.revision, now);
      const [first] = await db.batch([klass, fallback]);
      return first?.meta?.changes > 0 ? {ok: true, key: classKey, revoked: false} : {ok: true, key: 'letterboxd', revoked: false, fenced: true};
    }
    const statements = [db.prepare(generalSql('1')).bind(...generalArgs)];
    if (willRevoke) statements.push(db.prepare(REVOKE_SQL).bind(now, now));
    const results = await db.batch(statements);
    return {ok: true, key: 'letterboxd', revoked: willRevoke && results[1]?.meta?.changes > 0};
  } catch {
    // The ATOMIC write failed (a real D1/SQL error). Nothing here is a durable revocation and no write is promised under an outage: exactly ONE separate general-only attempt that keeps the longest
    // deadline and its provenance. If it fails too nothing else is tried (no shorter incoming-only guard). The caller reports the atomic failure separately from a fallback that landed, and
    // `revocation: 'unconfirmed'` whenever a revocation was due.
    const unresolved = willRevoke ? {revocation: 'unconfirmed'} : {};
    try {await db.prepare(generalSql('1')).bind(...generalArgs).run(); return {ok: true, key: 'letterboxd', revoked: false, fallback: 'fold', ...unresolved};} catch {return {ok: false, key: null, revoked: false, ...unresolved};}
  }
}

// Thrown by `fetch` when an enforced cooldown skips the request. The caller maps it to its own not-now path; it is never a failure of the entity.
export class UpstreamCooldownSkip extends Error {
  constructor(scope, until, reason, key = null) {
    super('upstream_cooldown');
    this.key = key || scope; // the cooldown key that blocked (an access scope or a class key)
    this.name = 'UpstreamCooldownSkip';
    this.code = 'upstream_cooldown';
    this.scope = scope;
    this.until = until;
    this.reason = reason;
  }
}

// One coordinator per caller run. The mode is read once per run (a mode change takes effect on the next run); the cooldown row is read before EACH request.
// The observable evidence of UC2 (ADR 0211 decision 5): every decision that is not a plain pass-through is counted per coordinator (caller x scope x decision, so the cardinality is
// bounded by the caller list) and written to the Worker log as one JSON line `{"event":"upstream_cooldown",...}` at the 1st, 2nd, 4th, 8th ... occurrence with the running count,
// so the log volume is logarithmic in the number of decisions. Nothing is written to storage and no GET or MCP read is involved. `off` produces no evidence at all.
function emitEvidence(entry) {
  try {console.log(JSON.stringify({event: 'upstream_cooldown', ...entry}));} catch { /* logging never fails a caller */ }
}

export function createCoordinator(env, {caller, now = () => Date.now(), traffic: trafficEvidence = true, letterboxdReadClass = null} = {}) {
  let modePromise = null;
  const mode = () => (modePromise ||= readMode(env));
  const stats = {skipped: 0, wouldSkip: 0, written: 0, writeFailed: 0, fallbackWritten: 0};
  const counts = new Map();
  const recorded = new WeakMap(); // response headers object -> the signal already recorded for that response: a response is recorded once
  // ADR 0260 decision 3: the REQUEST-BOUND context of a response, recorded by `guard`/`fetch` (never selected by a caller), keyed by the response headers object like `recorded`. `after` resolves the
  // class from it; a response without context (a caller that did not fetch through this coordinator) is general.
  const context = new WeakMap();
  // Watchlist admission follows `boxd.it/<lid>` and the film page it lands on. Those URLs stay general for `classOfUrl` and for writes; this coordinator reads only those URLs as Watchlist work.
  const readClass = CLASS_KEYS.includes(letterboxdReadClass) ? letterboxdReadClass : (String(caller || '') === 'letterboxd-identity:watchlist_admission' ? 'letterboxd:watchlist' : null);
  const readClassOf = url => (url && classOfUrl(url)) || (url && readClass && isWatchlistAdmissionFollowUrl(url) ? readClass : null);
  let isolationPromise = null;
  const isolation = () => (isolationPromise ||= readIsolation(env)); // read once per coordinator, only in enforce; the live fence of the write statement is the authority
  const remember = (url, response) => {
    try {if (response && response.headers && typeof response.headers === 'object') context.set(response.headers, {requestUrl: String(url), finalUrl: response.url ? String(response.url) : '', redirected: response.redirected === true ? true : response.redirected === false ? false : null, status: Number(response.status)});} catch { /* no context: general */ }
  };
  // The class a RESPONSE belongs to: ONLY when the request and its final URL are the same listed class on the SAME Letterboxd host (letterboxd.com to www.letterboxd.com is not the same), the response was
  // not redirected (`redirected === false`, so a manual-redirect or unknown redirect state is general) and the final URL is present. Anything else is general (null).
  const resolvedClass = key => {
    const ctx = key ? context.get(key) : null;
    if (!ctx || !ctx.finalUrl || ctx.redirected !== false || !(ctx.status >= 200 && ctx.status < 300 || ctx.status >= 400)) return null; // a raw 3xx (manual redirect) never establishes its destination
    try {if (new URL(ctx.requestUrl).hostname !== new URL(ctx.finalUrl).hostname) return null;} catch {return null;}
    const asked = classOfUrl(ctx.requestUrl);
    return asked && asked === classOfUrl(ctx.finalUrl) ? asked : null;
  };
  const record = (decision, scope, extra = {}) => {
    const key = decision + ':' + scope;
    const n = (counts.get(key) || 0) + 1;
    counts.set(key, n);
    if ((n & (n - 1)) === 0) emitEvidence({decision, caller: String(caller || 'unknown').slice(0, 64), scope, count: n, ...extra});
  };
  // AIR-951: traffic evidence for requests that WERE invoked through this coordinator's `guard` or `fetch`, for the LETTERBOXD scope only (the RCA of the repeated challenge needs no other scope, and a TMDB caller builds a coordinator
  // per request). It counts an INVOCATION and the HTTP class of its answer (2xx, 3xx, 403, 429, 4xx, 5xx, transport, other): it does not prove wire transmission, and `2xx` is an HTTP class, not a validated page or the absence of a
  // challenge. The unit is ONE COORDINATOR (`unit:'coordinator'`, `coordinator` is a short random label of it); `count` is that coordinator's own occurrence number, logged at the 1st, 2nd, 4th, 8th ..., so a caller that builds
  // a coordinator per request or per round logs one line per class per coordinator and its lines are NOT a total: a missing line is an unknown or truncated export, never zero traffic. A caller with its own exact receipt (the Diary
  // page) passes `traffic: false`. A skip is never counted (it is the `skipped` decision). No URL, query, header value, body, identity or error text; nothing is stored; a failing log never changes the request.
  const label = Math.random().toString(36).slice(2, 8);
  const traffic = (scope, answer, url = null) => {
    if (!trafficEvidence || scope !== 'letterboxd') return;
    try {
      const status = answer?.status, klass = answer === 'transport' ? 'transport' : !Number.isInteger(status) ? 'other' : status === 403 || status === 429 ? String(status) : status >= 500 ? '5xx' : status >= 400 ? '4xx' : status >= 300 ? '3xx' : status >= 200 ? '2xx' : 'other';
      const resourceClass = (url && readClassOf(url)) || 'general', key = 'traffic:' + scope + ':' + resourceClass + ':' + klass, n = (counts.get(key) || 0) + 1;
      counts.set(key, n);
      if ((n & (n - 1)) === 0) console.log(JSON.stringify({event: 'upstream_traffic', unit: 'coordinator', coordinator: label, caller: String(caller || 'unknown').slice(0, 64), scope, resourceClass, class: klass, count: n, retryAfter: answer?.headers?.get?.('retry-after') != null}));
    } catch { /* traffic evidence never fails a caller */ }
  };
  return {
    stats,
    mode,
    // The counters of this coordinator by decision, for a caller's run outcome (a plain bounded object).
    snapshot() {return {skipped: stats.skipped, wouldSkip: stats.wouldSkip, written: stats.written, writeFailed: stats.writeFailed, fallbackWritten: stats.fallbackWritten};},
    // Is coordination on for this run (observe or enforce)? A caller reads a bounded body only when it is.
    async active() {return (await mode()) !== 'off';},
    // Read-only: is the scope cooling? In `off` nothing but the mode row is read. In `observe` the decision is counted and nothing is skipped.
    // `url` (optional, ADR 0260 decision 4): the request about to be sent; without it a Letterboxd read is a GENERAL read (blocked by the general row or any class row).
    // A Watchlist admission coordinator reads `boxd.it` and film-page URLs as `letterboxd:watchlist`; every other general URL stays general.
    async peek(scope, {url = null} = {}) {
      const m = await mode();
      if (m === 'off') return {mode: m, skip: false, until: null, reason: null};
      const cooling = m === 'enforce' && scope === 'letterboxd' ? await readLetterboxdBlock(env, url ? readClassOf(url) : null, now()) : await readCooldown(env, scope, now());
      if (!cooling) return {mode: m, skip: false, until: null, reason: null};
      const key = cooling.key || scope;
      if (m === 'observe') {stats.wouldSkip++; record('would_skip', scope, {reason: cooling.reason}); return {mode: m, skip: false, wouldSkip: true, until: cooling.until, reason: cooling.reason, key};}
      stats.skipped++;
      record('skipped', scope, {reason: cooling.reason, ...(key !== scope ? {resourceClass: key} : {})});
      return {mode: m, skip: true, until: cooling.until, reason: cooling.reason, key};
    },
    // Writer paths only: record the response of a request that WAS sent. A 404, a 5xx and a success write nothing.
    async after(scope, response) {
      const m = await mode();
      if (m === 'off' || !response) return null;
      const key = response.headers && typeof response.headers === 'object' ? response.headers : null;
      const prior = key ? recorded.get(key) : undefined;
      if (prior) return prior; // already recorded for this response (the header or status signal of an earlier call); never a second write or count
      const signal = classifySignal({status: response.status, headers: response.headers, html: response.html || ''}, now());
      if (!signal) return null;
      if (key) recorded.set(key, signal);
      let result = null;
      if (m === 'enforce' && scope === 'letterboxd') {
        // ADR 0260 decisions 3 and 5. A class write needs ALL of: the switch `on` for the revision read here, an effective Diary class (request and final URL the same Diary page on the same host, not redirected), a PLAIN
        // challenge announced by the response HEADER (a body-only challenge, a 429 and a valid Retry-After are general). Everything else writes the general row, and any signal whose EFFECTIVE class is not the Diary
        // (a Watchlist, a general URL, a redirect, an unknown or missing context) revokes the switch when a class row is active.
        const iso = await isolation();
        const effective = resolvedClass(key);
        const headerChallenge = String(response.headers?.get?.('cf-mitigated') ?? '').toLowerCase() === 'challenge';
        const plainChallenge = signal.reason === 'challenge' && headerChallenge && !response.html && response.status !== 429 && signal.retryAfter === null;
        const classKey = effective === 'letterboxd:diary' && plainChallenge ? 'letterboxd:diary' : null;
        result = await writeLetterboxd(env, signal, caller, now(), {classKey, revoke: effective !== 'letterboxd:diary', isolation: iso});
      } else result = {ok: await writeCooldown(env, scope, signal, caller, now()), key: scope};
      const wroteKey = result.key || scope;
      const extra = {...(wroteKey !== scope ? {resourceClass: wroteKey} : {}), ...(result.revoked ? {revoked: true} : {}), ...(result.fenced ? {fenced: true} : {}), ...(result.revocation ? {revocation: result.revocation} : {})};
      if (result.fallback) {
        // The atomic write FAILED; a general-only fallback landed. Reported as BOTH, never as a durable escalation or revocation.
        stats.writeFailed++; record('write_failed', scope, {reason: signal.reason, ...extra});
        if (result.ok) {stats.fallbackWritten++; record('fallback_written', scope, {reason: signal.reason, seconds: signal.seconds, fallback: result.fallback, ...extra});}
      } else if (result.ok) {stats.written++; record('written', scope, {reason: signal.reason, seconds: signal.seconds, ...extra});}
      else {stats.writeFailed++; record('write_failed', scope, {reason: signal.reason, ...extra});}
      return signal;
    },
    // For callers that read the body themselves (the bounded Letterboxd/TMDB fetches): a fetch that only PEEKS (a skip throws UpstreamCooldownSkip) and carries the coordinator,
    // so the caller records the response with `after` once it has the body (a challenge page is detected from the body). The write belongs to that caller.
    guard(fetchImpl) {
      const self = this;
      const guarded = async (url, init) => {
        const scope = scopeOfUrl(url);
        if (scope) {
          const gate = await self.peek(scope, {url});
          if (gate.skip) throw new UpstreamCooldownSkip(scope, gate.until, gate.reason, gate.key);
        }
        if (!scope) return fetchImpl(url, init);
        let response;
        try {response = await fetchImpl(url, init);} catch (error) {traffic(scope, 'transport', url); throw error;}
        remember(url, response);
        traffic(scope, response, url);
        return response;
      };
      guarded.coordinator = self;
      return guarded;
    },
    // A guarded fetch for a writer path. `fetchImpl` is the caller's own (tests inject one). A skip throws UpstreamCooldownSkip; nothing else changes about the response.
    async fetch(fetchImpl, url, init, {scope = scopeOfUrl(url)} = {}) {
      if (!scope) return fetchImpl(url, init);
      const gate = await this.peek(scope, {url});
      if (gate.skip) throw new UpstreamCooldownSkip(scope, gate.until, gate.reason, gate.key);
      let response;
      try {response = await fetchImpl(url, init);} catch (error) {traffic(scope, 'transport', url); throw error;}
      remember(url, response);
      traffic(scope, response, url);
      // The status and the headers are recorded first and on their own (a known signal never waits for a body). A non-ok answer is then read as a bounded prefix of the ORIGINAL response
      // (no clone: a tee's cancellation can depend on the other, unread branch): the callers of `fetch` do not use a non-ok body, so consuming it costs them nothing. An ok answer is the
      // caller's: it reads the body once and calls `after` with it (a second call for the same response never writes twice).
      let signal = await this.after(scope, {status: response.status, headers: response.headers, html: ''});
      if (!signal && response && response.ok === false && response.status !== 404 && await this.active()) signal = await this.after(scope, {status: response.status, headers: response.headers, html: await readBodyBounded(response, 32768)});
      return response;
    }
  };
}
