// AIR-1027: a stand-in for `readAdminLiveReview` for the Worker-scope tests that run over an R2 programme without D1. It answers the facts shape of the real reader from the fixture's films.
// The real reader is covered over the real migration chain by tests/admin-live-review.mjs.
export function standinLiveReader(filmsOf, {titleOf, aliasesOf = () => []} = {}) {
  return {
    async readAdminLiveReview(_env, {storedId = null, filmId = null}) {
      const key = storedId ?? String(filmId).replace(/^film:/, '');
      const film = filmsOf().find(item => item.id === key);
      if (!film) return {state: 'not_member'};
      const claim = (scheme, value) => ({scheme, value: String(value), trusted: true, conflicting: false});
      return {state: 'member', key, filmId: 'film:' + key, aliases: aliasesOf(film), facts: {
        title: titleOf(film), originalTitle: film.original || null, year: film.year || null, localizationConflicts: [],
        externalIds: [claim('letterboxd', key), ...(film.tmdbId ? [claim('tmdb', film.tmdbId)] : [])],
        identity: {status: film.tmdbId ? 'resolved' : 'unresolved'}, metadata: {status: film.metadataAt ? 'present' : 'missing'},
      }};
    },
  };
}

// AIR-1030: the same for `readAdminLiveProgramme` as Limbo and identity work call it: the Film records of a fixture programme with the run and its publication time.
// `world()` answers {runId, publishedAt, films} of the current run, or null without one. The real reader is covered by tests/admin-live-health.mjs and tests/admin-live-limbo.mjs.
export function standinProgramme(world) {
  const claim = (scheme, value) => ({scheme, value: String(value), trusted: true, conflicting: false});
  const liveFilm = item => ({id: 'film:' + item.id, storedId: item.id, filmId: 'film:' + item.id, mapping: 'mapped', preferred: item.titleRu || null, originalTitle: item.original || null, year: item.year ?? null,
    externalIds: [claim('letterboxd', item.id), ...(item.tmdbId ? [claim('tmdb', item.tmdbId)] : [])],
    metadata: {status: item.metadataAt ? 'present' : 'missing', failed: false}, localizationConflicts: item.titleConflicts || [],
    ...(item.metadataAt ? {stored: {peopleVersion: item.peopleVersion ?? null, synopsisPresent: !!item.synopsis, creditsPresent: item.peopleVersion === 1, genres: item.genres}} : {})});
  return {
    async readAdminLiveProgramme() {
      const current = await world();
      if (!current) throw Object.assign(new Error('programme_unavailable'), {code: 'programme_unavailable'});
      return {kind: 'film', runId: current.runId, readAt: new Date().toISOString(), publishedAt: current.publishedAt ?? null, unavailable: {}, items: current.films.map(liveFilm)};
    },
  };
}
