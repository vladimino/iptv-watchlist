// AIR-819: no Worker state reads the R2 mirror `metadata.json` any more; canonical metadata comes from D1 through CanonicalCatalogReader. Test files that load the Worker sources WITHOUT the
// canonical reader and are about something else (the Finds composition, the footer blocks) keep plain metadata records in their fake bucket under FILM_METADATA_FIXTURE_KEY, a key
// that production does not have. Call one of these AFTER the Worker sources are loaded. The records then stand for the answer of `catalogMetadataFromD1`. This is a test-only seam: the
// real D1 read (identity claims, bounds, refusals, generation fence) is tested on sqlite D1 in tests/canonical-catalog-metadata.mjs and tests/canonical-footer-export.mjs. It never writes.
import vm from 'node:vm';

export const FILM_METADATA_FIXTURE_KEY='test-fixture:film_metadata';
const READ=`const read=async env=>{const object=await env.BUCKET.get(${JSON.stringify(FILM_METADATA_FIXTURE_KEY)});if(!object)return null;return typeof object.json==='function'?object.json():JSON.parse(await object.text());};`;
// Finds and the film page: the records of `catalogMetadataRead`. No fixture object is "no canonical metadata".
export function installFilmMetadataFixture(context){
 vm.runInContext(`{${READ}catalogMetadataRead=async env=>({gate:null,records:await read(env)||{}});}`,context);
 return context;
}
// The footer: an open Film/Person marker and its identity read. A missing or failing fixture object is a failed D1 read.
export function installFooterMetadataFixture(context){
 vm.runInContext(`{${READ}globalThis.CanonicalCatalogReader={
  catalogReaderGate:async()=>({mode:'d1',state:'open',generation:1}),catalogReaderStill:async()=>{},
  catalogMetadataFromD1:async env=>{const value=await read(env).catch(()=>null);if(value===null)throw Object.assign(new Error('canonical_read_unavailable'),{code:'canonical_read_unavailable',temporary:true});return value;},
 };}`,context);
 return context;
}
// The Admin snapshot: an open Film/Person marker with its provisional titles and Person names. The test owns the returned object and changes `generation`, `titles` and `people` between requests; `state:'standin'`
// is the explicit local stand-in, which has no dictionary. The real reads are tested on sqlite D1 in tests/canonical-admin-dictionaries.mjs.
export function installAdminDictionaryFixture(context){
 const fixture={state:'open',generation:1,titles:{},people:{}};
 context.__dictionaryFixture=fixture;
 vm.runInContext(`globalThis.CanonicalCatalogReader={
  catalogReaderGate:async()=>__dictionaryFixture.state==='open'?{mode:'d1',state:'open',generation:__dictionaryFixture.generation}:{mode:'existing',state:'legacy',generation:null},
  catalogReaderStill:async()=>{},
  catalogTitlesFromD1:async()=>structuredClone(__dictionaryFixture.titles),catalogPeopleFromD1:async()=>structuredClone(__dictionaryFixture.people),
  catalogMetadataFromD1:async()=>structuredClone(__dictionaryFixture.metadata||{}),
 };`,context);
 return fixture;
}
