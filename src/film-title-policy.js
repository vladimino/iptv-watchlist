// AIR-808 (ADR 0243 decision 2/3): the ONE dependency-free descriptor of the title policy that read, write, receipt, reconcile and the derived Film search index share.
// It is a fixed-order resolver (`fixed_order/v1`) over the automatic localization sources. Nothing here imports anything, so every consumer (the localization sources, the projection and its
// receipts, the reconciler, the search index seam, a display-title reader) can take it without a circular import in the hand-assembled Worker bundle. Any wire-format version string is DERIVED
// from a descriptor (`filmTitlePolicyId`), never kept separately.
// The shape {version, order} of the ACTIVE descriptor is the resolver identity bound into the projection digest: it must stay byte-identical so existing receipts keep their digests.
export const FILM_TITLE_POLICY=Object.freeze({version:1,order:Object.freeze(['letterboxd','tmdb','wikidata','epg','discovery'])});
// AIR-935 (ADR 0243 decision 2, AIR-781): the CANDIDATE Film-only Russian-first policy as a descriptor of its own. It is NOT active and nothing selects it in a deployment: it exists so that
// read, write, receipt, reconcile and the index can be exercised under one agreed policy and resolver version offline, and so a later approved activation is exactly one constant
// (`ACTIVE_FILM_TITLE_POLICY` below) plus the re-derive of the stored projections and index rows. Its identity differs from the active one in `name`, so a receipt digest bound to it is never a
// replay of a fixed-order receipt. The source order is the same fallback order: where no verified Russian value exists the fixed order decides.
export const FILM_TITLE_POLICY_RUSSIAN_FIRST=Object.freeze({name:'film_russian_first',version:1,order:FILM_TITLE_POLICY.order});
// The single selector. Every Film title consumer takes the policy it uses from here unless a caller (an offline test, the owner-approved re-derive rehearsal) passes one explicitly.
// Changing this line is the policy switch; it is a separate owner-GO commit, never part of the dark delivery.
export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY;
export const FILM_TITLE_POLICIES=Object.freeze([FILM_TITLE_POLICY,FILM_TITLE_POLICY_RUSSIAN_FIRST]);
export const filmTitlePolicyName=policy=>policy?.name||'fixed_order';
export const filmTitlePolicyId=policy=>filmTitlePolicyName(policy)+'/v'+policy.version;
// The resolver identity bound into a projection digest or an operation content: the active descriptor itself (byte-identical to the pre-AIR-935 value), a candidate by its full descriptor.
export const filmTitleResolverIdentity=policy=>policy===FILM_TITLE_POLICY?FILM_TITLE_POLICY:policy;
export const knownFilmTitlePolicy=policy=>FILM_TITLE_POLICIES.includes(policy);
// The inverse of `filmTitleResolverIdentity`: the known policy a stored resolver identity (a receipt / intent / projection-input `resolver`) names, or null. A null is an unknown or foreign
// identity: a consumer refuses it (typed) instead of replaying or resolving under another policy, so a mixed policy/version can never be applied.
export const filmTitlePolicyOfIdentity=identity=>FILM_TITLE_POLICIES.find(policy=>identity&&typeof identity==='object'&&filmTitlePolicyName(identity)===filmTitlePolicyName(policy)&&identity.version===policy.version&&JSON.stringify(identity.order)===JSON.stringify(policy.order))||null;
