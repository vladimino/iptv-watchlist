// AIR-808 (ADR 0243 decision 2/3): the ONE dependency-free descriptor of the title policy that read, write, receipt, reconcile and the derived Film search index share.
// Historical `FILM_TITLE_POLICY` is the fixed-order resolver (`fixed_order/v1`) over the automatic localization sources. The active Film selector is
// `FILM_TITLE_POLICY_RUSSIAN_FIRST` (`film_russian_first/v1`). Nothing here imports anything, so every consumer (the localization sources, the projection and its
// receipts, the reconciler, the search index seam, a display-title reader) can take it without a circular import in the hand-assembled Worker bundle. Any wire-format version string is DERIVED
// from a descriptor (`filmTitlePolicyId`), never kept separately.
// The shape {version, order} of the historical fixed-order descriptor is the resolver identity bound into existing projection digests: it must stay byte-identical so those receipts keep their digests.
export const FILM_TITLE_POLICY=Object.freeze({version:1,order:Object.freeze(['letterboxd','tmdb','wikidata','epg','discovery'])});
// AIR-935 (ADR 0243 decision 2, AIR-781): the Film-only Russian-first policy as a descriptor of its own. Its identity differs from fixed order in `name`, so a receipt digest bound to it is never a
// replay of a fixed-order receipt. The source order is the same fallback order: where no verified Russian value exists the fixed order decides.
export const FILM_TITLE_POLICY_RUSSIAN_FIRST=Object.freeze({name:'film_russian_first',version:1,order:FILM_TITLE_POLICY.order});
// The single selector. Every Film title consumer takes the policy it uses from here unless a caller (an offline test, a rollback rehearsal) passes one explicitly.
// The active policy is `film_russian_first/v1`. Stored projections and index rows of untouched Films stay on the previous unit until ordinary writers or a separately authorized bounded reconciliation converge them.
export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY_RUSSIAN_FIRST;
export const FILM_TITLE_POLICIES=Object.freeze([FILM_TITLE_POLICY,FILM_TITLE_POLICY_RUSSIAN_FIRST]);
export const filmTitlePolicyName=policy=>policy?.name||'fixed_order';
export const filmTitlePolicyId=policy=>filmTitlePolicyName(policy)+'/v'+policy.version;
// The resolver identity bound into a projection digest or an operation content: the historical fixed-order descriptor stays byte-identical, any other policy by its full descriptor.
export const filmTitleResolverIdentity=policy=>policy===FILM_TITLE_POLICY?FILM_TITLE_POLICY:policy;
export const knownFilmTitlePolicy=policy=>FILM_TITLE_POLICIES.includes(policy);
// The inverse of `filmTitleResolverIdentity`: the known policy a stored resolver identity (a receipt / intent / projection-input `resolver`) names, or null. A null is an unknown or foreign
// identity: a consumer refuses it (typed) instead of replaying or resolving under another policy, so a mixed policy/version can never be applied.
export const filmTitlePolicyOfIdentity=identity=>FILM_TITLE_POLICIES.find(policy=>identity&&typeof identity==='object'&&filmTitlePolicyName(identity)===filmTitlePolicyName(policy)&&identity.version===policy.version&&JSON.stringify(identity.order)===JSON.stringify(policy.order))||null;
