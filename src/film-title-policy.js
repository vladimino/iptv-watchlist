// AIR-808 (ADR 0243 decision 2/3): the ONE dependency-free descriptor of the title policy that read, write, receipt, reconcile and the derived Film search index share.
// It is a fixed-order resolver (`fixed_order/v1`) over the automatic localization sources; the opt-in Russian-first policy of AIR-781 stays inactive and has its own identity.
// Nothing here imports anything, so every consumer (the localization sources, the projection and its receipts, the reconciler, the search index seam, a display-title reader) can
// take it without a circular import in the hand-assembled Worker bundle. Any wire-format version string is DERIVED from this descriptor (`filmTitlePolicyId`), never kept separately.
// The shape {version, order} is the resolver identity bound into the projection digest: it must stay byte-identical so existing receipts keep their digests.
export const FILM_TITLE_POLICY=Object.freeze({version:1,order:Object.freeze(['letterboxd','tmdb','wikidata','epg','discovery'])});
export const filmTitlePolicyId=policy=>'fixed_order/v'+policy.version;
