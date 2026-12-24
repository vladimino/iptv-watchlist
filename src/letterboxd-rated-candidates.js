// The bounded source reads of one Letterboxd short code: the `boxd.it` film page and the TMDB movie or TV detail. The import job (ADR 0292), the diary identity check and the one-lid
// recheck call them. Nothing here writes. A short code is never written as a Letterboxd lid.
const LetterboxdRatedCandidates = (() => {
  const PAGE_MS = 25000, PAGE_BYTES = 3000000, DETAIL_MS = 12000, DETAIL_BYTES = 1000000;

  function stopFrom(error) {
    // AIR-604: an enforced shared cooldown skipped the request. It is a transport stop that costs no attempt (ADR 0207 decision 4b), not a network failure.
    if (error && error.code === 'upstream_cooldown') return {stop: 'upstream_cooldown', until: error.until};
    const name = error && error.name;
    if (name === 'TimeoutError' || name === 'AbortError') return {stop: 'timeout'};
    // AIR-599: `network` lets the Diary check classify this as `network_error`; every other caller keeps reading `fetch_failed`.
    return {stop: 'fetch_failed', network: true};
  }
  async function readBounded(response, limit) {
    const body = response && response.body;
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const step = await reader.read();
          if (step.done) break;
          const size = step.value ? step.value.byteLength : 0;
          total += size;
          if (total > limit) {try {await reader.cancel();} catch { /* the body is discarded */ } return {oversize: true};}
          if (step.value) chunks.push(step.value);
        }
      } catch (error) {return {error};}
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.byteLength;}
      return {text: new TextDecoder('utf-8', {fatal: false}).decode(bytes)};
    }
    let text;
    try {text = await response.text();} catch (error) {return {error};}
    if (text.length > limit) return {oversize: true};
    return {text};
  }
  async function boundedFetch(fetchImpl, url, init, timeout, limit) {
    let response;
    try {response = await fetchImpl(url, {...init, signal: AbortSignal.timeout(timeout)});} catch (error) {return stopFrom(error);}
    // AIR-604 (ADR 0211 decision 5). A known 429, 403 or challenge is recorded and is a TRANSPORT stop, the existing classifier's own word for it. It takes precedence over a body that is oversized or
    // unreadable, which would otherwise be a definite answer that charges an attempt. The status and the headers are checked FIRST, before the body is read (no body is read for a known signal);
    // a challenge page behind a 200 is found in the one bounded read below. Without a coordinator, and with `off`, nothing changes: `after` records nothing and returns null.
    const scope = fetchImpl.coordinator ? UpstreamCooldown.scopeOfUrl(url) : null;
    const record = async html => {
      if (!scope) return null;
      let signal = null;
      try {signal = await fetchImpl.coordinator.after(scope, {status: response.status, headers: response.headers, html});} catch { /* coordination never fails a check */ }
      return signal ? (LetterboxdIdentity.transportStop(response.status, response.headers, html) || null) : null;
    };
    const early = await record('');
    if (early) return {stop: early};
    const read = await readBounded(response, limit);
    const late = await record(read.text || '');
    if (late) return {stop: late};
    if (read.oversize) return {stop: 'oversized'};
    if (read.error) return stopFrom(read.error);
    return {response, text: read.text || ''};
  }

  async function follow(fetchImpl, code) {
    let url = 'https://boxd.it/' + code;
    let redirect = null; // AIR-673: the FIRST hop (the boxd.it redirect), additive: only the dormant lid-only proof reads it
    for (let hop = 0; hop < 4; hop++) {
      const fetched = await boundedFetch(fetchImpl, url, {redirect: 'manual', headers: {Accept: 'text/html'}}, PAGE_MS, PAGE_BYTES);
      if (fetched.stop) return fetched.network ? {stop: fetched.stop, network: true} : {stop: fetched.stop, ...(fetched.until !== undefined ? {until: fetched.until} : {})};
      const response = fetched.response;
      const status = response.status;
      const headers = response.headers;
      if (status >= 300 && status < 400) {
        const stop = LetterboxdIdentity.transportStop(status, headers, '');
        if (stop) return {stop};
        const next = LetterboxdIdentity.allowedHop(headers.get('location'), url);
        if (!next) return {review: 'blocked_redirect'};
        if (!redirect) redirect = {status, location: next.toString()};
        url = next.toString();
        continue;
      }
      const html = fetched.text;
      const stop = LetterboxdIdentity.transportStop(status, headers, html);
      if (stop) return {stop};
      if (status !== 200) return {review: 'fetch_failed', status}; // AIR-599: the status lets the Diary check split a 404 from a 5xx
      const landing = new URL(url);
      if (!LetterboxdIdentity.isFilmPage(landing)) return {review: 'not_film_page'};
      return {html, landing, redirect};
    }
    return {review: 'too_many_hops'};
  }

  // ADR 0217 decision 3 (AIR-670): every answer also carries its typed TMDB `state`, additively. `review`, `status` and `stop` are exactly as before, so the live callers (the Diary check, the Watchlist
  // admission step) behave unchanged; the typed state is what the dormant lid-only path reads. A `404` is its own state `tmdb_missing`; any other non-200 below 500, an unparseable and an oversized document are `tmdb_failed`;
  // a 5xx, a transport stop, a cooldown and a missing token are `tmdb_unavailable`. A usable document has no state here: its id and type check is `movieDetailAgrees`.
  async function movieDetail(env, tmdb, fetchImpl) {
    if (!env || !env.TMDB_API_READ_ACCESS_TOKEN) return {stop: 'tmdb_unavailable', state: 'tmdb_unavailable'};
    const fetched = await boundedFetch(fetchImpl, 'https://api.themoviedb.org/3/movie/' + encodeURIComponent(tmdb) + '?language=en-US', {headers: {Authorization: 'Bearer ' + env.TMDB_API_READ_ACCESS_TOKEN, Accept: 'application/json'}}, DETAIL_MS, DETAIL_BYTES);
    const oversized = fetched.stop === 'oversized'; // a document over the cap is no transport stop: the classifier charges it, as a failed document
    if (fetched.stop) return fetched.network ? {stop: fetched.stop, network: true, state: 'tmdb_unavailable'} : {stop: fetched.stop, ...(fetched.until !== undefined ? {until: fetched.until} : {}), state: oversized ? 'tmdb_failed' : 'tmdb_unavailable'};
    const body = fetched.text;
    const stop = LetterboxdIdentity.transportStop(fetched.response.status, fetched.response.headers, body);
    if (stop) return {stop, state: 'tmdb_unavailable'};
    // AIR-599 keeps a TMDB 5xx a transport answer (`upstream_5xx`, no attempt), so its typed state is `tmdb_unavailable`, not `tmdb_failed`.
    if (fetched.response.status !== 200) return {review: 'tmdb_fetch_failed', status: fetched.response.status, state: fetched.response.status === 404 ? 'tmdb_missing' : fetched.response.status >= 500 ? 'tmdb_unavailable' : 'tmdb_failed'};
    try {return {detail: JSON.parse(body)};} catch {return {review: 'tmdb_fetch_failed', state: 'tmdb_failed'};}
  }

  async function tvDetail(env, tmdb, fetchImpl) {
    if (!env || !env.TMDB_API_READ_ACCESS_TOKEN) return {stop: 'tmdb_unavailable', state: 'tmdb_unavailable'};
    const fetched = await boundedFetch(fetchImpl, 'https://api.themoviedb.org/3/tv/' + encodeURIComponent(tmdb) + '?language=en-US', {headers: {Authorization: 'Bearer ' + env.TMDB_API_READ_ACCESS_TOKEN, Accept: 'application/json'}}, DETAIL_MS, DETAIL_BYTES);
    const oversized = fetched.stop === 'oversized';
    if (fetched.stop) return fetched.network ? {stop: fetched.stop, network: true, state: 'tmdb_unavailable'} : {stop: fetched.stop, ...(fetched.until !== undefined ? {until: fetched.until} : {}), state: oversized ? 'tmdb_failed' : 'tmdb_unavailable'};
    const body = fetched.text;
    const stop = LetterboxdIdentity.transportStop(fetched.response.status, fetched.response.headers, body);
    if (stop) return {stop, state: 'tmdb_unavailable'};
    if (fetched.response.status !== 200) return {review: 'tmdb_fetch_failed', status: fetched.response.status, state: fetched.response.status === 404 ? 'tmdb_missing' : fetched.response.status >= 500 ? 'tmdb_unavailable' : 'tmdb_failed'};
    try {return {detail: JSON.parse(body)};} catch {return {review: 'tmdb_fetch_failed', state: 'tmdb_failed'};}
  }

  return {PAGE_BYTES, DETAIL_BYTES, follow, movieDetail, tvDetail};
})();
