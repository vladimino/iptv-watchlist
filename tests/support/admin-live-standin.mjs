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
