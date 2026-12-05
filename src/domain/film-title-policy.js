// The ONE dependency-free descriptor of the Film display-title policy that read, write, receipt, reconcile and search share (ADR 0243 decision 2, AIR-809 / AIR-808).
// It has no imports, so any module (Worker, reader, index writer, tests) can derive from it without a cycle. The shape `{version, order}` is the resolver identity already bound into
// the projection receipt/digest (`PROJECTION_RESOLVER` of src/film-localization-projection.js) and is unchanged; tests bind this descriptor to `POLICY_FIXED_ORDER` and
// `AUTOMATIC_SOURCE_ORDER` of the localization source module, so a change of the policy cannot leave one consumer behind. The AIR-781 opt-in Russian-first policy is NOT active here.
export const FILM_TITLE_POLICY_NAME='fixed_order';
export const FILM_TITLE_POLICY=Object.freeze({version:1,order:Object.freeze(['letterboxd','tmdb','wikidata','epg','discovery'])});
// The wire form of the policy identity, e.g. `fixed_order/v1`: what a search answer reports as `titleResolver.version`.
export const filmTitlePolicyId=(policy=FILM_TITLE_POLICY,name=FILM_TITLE_POLICY_NAME)=>`${name}/v${policy.version}`;
