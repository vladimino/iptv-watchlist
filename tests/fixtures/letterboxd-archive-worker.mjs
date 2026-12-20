// The Worker modules the archive preview route needs, in one vm context, over the caller's bucket, console and fetch.
import fs from 'node:fs';
import vm from 'node:vm';
import {installViewIndexFixture} from '../view-index-fixture.mjs';
import {webcrypto} from 'node:crypto';
import {scoped, scopedImports, scopedReplacing} from '../../scripts/bundle-scope.mjs';

export function loadArchiveWorker({now, console: logger, fetch}) {
  const FrozenDate = class extends Date {constructor(...args) {super(...(args.length ? args : [now]));} static now() {return now;}};
  const context = vm.createContext({Response, Request, Headers, URL, URLSearchParams, AbortSignal, AbortController, Date: FrozenDate, Intl, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, Uint32Array, DataView, ArrayBuffer, atob, btoa, crypto: webcrypto, console: logger, setTimeout, structuredClone, Number, Math,
    FormData, File, Blob, ReadableStream, DecompressionStream,
    ASSETS: {}, INITIAL_PERSONAL_RATINGS: {}, FILM_TITLE_DICTIONARY: [], PERSON_NAME_DICTIONARY: [], fetch});
  vm.runInContext(scoped('src/upstream-cooldown.js', 'UpstreamCooldown'), context); // AIR-604: in scope before any call, as in the bundle (a test gives env.DB only where it exercises the cooldown)
  vm.runInContext(scoped('src/ratings-d1.js', 'RatingsD1'), context);
  for (const file of ['src/domain/film-person.js', 'src/domain/prediction-versions.js', 'src/domain/film-history.js', 'src/domain/prediction-quality.js', 'src/domain/profile-impact.js', 'src/domain/prediction-compatibility.js', 'src/domain/fingerprint-compatibility.js', 'src/domain/scored-resolution.js', 'src/domain/resolution-acceptance.js', 'src/domain/tmdb-tv-identity.js', 'src/sources.js', 'src/ratings-seed.js', 'src/discovery.js', 'src/letterboxd-facts.js', 'src/domain/prediction-confidence.js', 'src/enrichment.js', 'src/letterboxd-diary.js', 'src/filter-presets.js']) vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+scopedImports('src/domain/admin-query.js','AdminQuery','const {normalizeFilmSearchText:fold}=FilmSearch;'), context);
  vm.runInContext(fs.readFileSync('src/admin/owner-reviews.js', 'utf8'), context);
vm.runInContext(fs.readFileSync('src/admin/read.js', 'utf8'), context);
  vm.runInContext(scoped('src/domain/data-health.js', 'DataHealth'), context);
  for (const [file, name] of [['src/letterboxd-export.js', 'LetterboxdExport'], ['src/letterboxd-match.js', 'LetterboxdMatch'], ['src/domain/letterboxd-archive-zip.js', 'LetterboxdArchiveZip'], ['src/domain/letterboxd-archive-preview.js', 'LetterboxdArchivePreview'], ['src/domain/letterboxd-archive-apply.js', 'LetterboxdArchiveApply'], ['src/domain/admin-actions.js', 'AdminActions'], ['src/domain/letterboxd-rated-admission.js', 'LetterboxdRatedAdmission'], ['src/domain/letterboxd-import-registry.js', 'LetterboxdImportRegistry']]) vm.runInContext(scoped(file, name), context);
  vm.runInContext(scopedReplacing('src/letterboxd-identity.js', 'LetterboxdIdentity', 'const normTitle=LetterboxdMatch.normTitle;\n'), context);
  vm.runInContext(fs.readFileSync('src/letterboxd-rated-candidates.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('src/admin/letterboxd-archive.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('src/admin/letterboxd-archive-apply.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('src/worker.js', 'utf8').replace('export default', 'globalThis.worker='), context);
  installViewIndexFixture(context);
  // AIR-558: the facts pipeline projects into the D1-derived view only and refuses without an owning ratings domain; this offline context has no D1, so the projection is a counted no-op that owns it.
  vm.runInContext('RatingsD1.projectView=async(env,records)=>({owned:true,changed:records.length})', context);
  return {context, worker: context.worker, facts: vm.runInContext('LetterboxdFacts', context), resetCache: () => vm.runInContext('ADMIN_SNAPSHOT_CACHE=null', context)};
}
