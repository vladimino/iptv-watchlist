import {readPersonSearchMigrations} from '../src/person-search-migrations.js';
import fs from 'node:fs';

// The names a scope hands over: every `export function|async function|const|class`. AIR-816: a class was left out, so `UpstreamCooldownSkip` was undefined in the Worker and `error instanceof undefined` threw a TypeError.
// Not seen here: a destructured `export const {a}=…` and a renamed `export {a as b}`; tests/worker-bundle-scope-names.mjs fails when a scope is asked for a name it does not hand over.
const exportedNames=source=>[...source.matchAll(/^export\s+(?:(?:async\s+)?function|const|class)\s+([A-Za-z0-9_]+)/gm)].map(match=>match[1]);

// AIR-275 phase 2 (ADR 0056): a file shared with the offline tools runs in its own scope, so its helpers cannot collide with
// Worker names. An ES module gives its exports; a plain script names what it hands over. Neither may import anything.
// A module that imports one already-scoped binding. The replacement runs in the Worker scope, where that binding exists.
// AIR-946: `./schema-fact.js` has no imports and keeps its state on globalThis, so a scope that imports it takes the helper's own text: no preamble and no load order, in the Worker and in every test world.
const SCHEMA_FACT_IMPORT=/^import\s+\{[^}]+\}\s+from\s+'\.\/schema-fact\.js';\r?\n/m;
// AIR-1195: `./film-removal-sql.js` is pure in the same way and is taken the same way.
const REMOVAL_SQL_IMPORT=/^import\s+\{[^}]+\}\s+from\s+'\.\/film-removal-sql\.js';\r?\n/m;
// `./film-release-sql.js` likewise: the release facts and prediction selection read one definition.
const RELEASE_SQL_IMPORT=/^import\s+\{[^}]+\}\s+from\s+'\.\/film-release-sql\.js';\r?\n/m;
// The active-profile subquery is one constant: a scope that imports only it takes that line of the store, because the store's own scope is declared later in the bundle.
const ACTIVE_PROFILE_IMPORT=/^import\s+\{ACTIVE_PROFILE_SQL\}\s+from\s+'\.\/prediction-profile-store\.js';\r?\n/m;
const activeProfileLine=()=>fs.readFileSync(new URL('../src/prediction-profile-store.js',import.meta.url),'utf8').match(/^export (const ACTIVE_PROFILE_SQL=.*)$/m)[1]+'\n';
export function readScopeSource(file){
 let source=fs.readFileSync(file,'utf8');
 if(file.endsWith('published-epg.js'))source=source.replace(ACTIVE_PROFILE_IMPORT,activeProfileLine);
 source=source.replace(REMOVAL_SQL_IMPORT,()=>fs.readFileSync(new URL('../src/film-removal-sql.js',import.meta.url),'utf8').replace(/^export\s+(?=const |async function)/gm,''));
 source=source.replace(RELEASE_SQL_IMPORT,()=>fs.readFileSync(new URL('../src/film-release-sql.js',import.meta.url),'utf8').replace(/^export\s+(?=const |function)/gm,''));
 return SCHEMA_FACT_IMPORT.test(source)?source.replace(SCHEMA_FACT_IMPORT,()=>fs.readFileSync(new URL('../src/schema-fact.js',import.meta.url),'utf8').replace(/^export\s+(?=const )/gm,'').replace(/^export\s+(?=(?:async )?function)/gm,'')):source;
}
export function scopedReplacing(file,name,replacement){
 let first=true;
 let source=readScopeSource(file).replace(/^\s*import\s+\{[^}]+\}\s+from\s+['"][^'"]+['"];?\r?\n/gm,()=>{const out=first?replacement:'';first=false;return out;});
 if(/^\s*import\s/m.test(source)||/^export\s*\{/m.test(source))throw new Error(file+' cannot be bundled: it imports or re-exports');
 const exported=exportedNames(source);
 if(!exported.length)throw new Error(file+' hands over nothing');
 return 'const '+name+'=(()=>{\n'+source.replace(/^export\s+/gm,'')+'\nreturn {'+exported.join(',')+'};\n})();';
}
export function scoped(file,name,names){
 const source=readScopeSource(file);
 if(/^\s*import\s/m.test(source)||/^export\s*\{/m.test(source))throw new Error(file+' cannot be bundled: it imports or re-exports');
 const exported=names||exportedNames(source);
 if(!exported.length)throw new Error(file+' hands over nothing');
 return 'const '+name+'=(()=>{\n'+source.replace(/^export\s+/gm,'')+'\nreturn {'+exported.join(',')+'};\n})();';
}
// The person identity projection imports the canonical Person module. Both are pure. One scope
// strips the import and the exports so the Worker bundle can call them without a second copy of either name.
export function scopePersonIdentity(files=['src/domain/canonical-person.js','src/domain/person-identity-projection.js']){
 let body='';
 for(const file of files){
  let source=fs.readFileSync(file,'utf8');
  source=source.replace(/^\s*import\s+\{[^}]+\}\s+from\s+['"][^'"]+['"];?\r?\n/gm,'');
  if(/^\s*import\s/m.test(source))throw new Error(file+' cannot be bundled: it imports');
  body+=source.replace(/^export\s+/gm,'')+'\n';
 }
 return 'const PersonIdentity=(()=>{\n'+body+'return {projectPersonIdentity,resolvePersonReference,filmsForPerson,personSurfaces,personFold,canonicalPersons};\n})();\n';
}

// AIR-374 P3c: a canonical producer module that imports several already-scoped bindings. EVERY single-line import is removed and `preamble` (destructuring of the scopes already in the Worker) takes its place, so the module sees the same
// names it has offline. `export {a,b};` re-export lines are dropped and `a`/`b` are handed over too (they must be bindings of the scope or of the preamble). The scope exports every `export function|const|async function|class`.
// AIR-648: `options.transform(source)` rewrites the source BEFORE the import checks (a module with a Node-only loader supplies the Worker binding instead; any import left after it still fails the build), and
// `options.extra` names exports the declaration kinds above cannot see. Both default to nothing, so every other caller is unchanged.
export function scopedImports(file,name,preamble,options={}){
 const original=options.transform?options.transform(readScopeSource(file)):readScopeSource(file);
 // AIR-532: every name the module IMPORTS and then USES must be supplied by `preamble`, otherwise the Worker scope has no such binding and the call is a ReferenceError at runtime
 // (an ES-module test cannot see this: the real import resolves there). Checked here so a missing name fails the build, not the first production run that reaches it.
 const body=original.replace(/^\s*import\s+\{[^}]+\}\s+from\s+['"][^'"]+['"];?\r?\n/gm,'');
 const missing=[...original.matchAll(/^\s*import\s+\{([^}]+)\}\s+from\s+['"][^'"]+['"];?/gm)]
  .flatMap(match=>match[1].split(',').map(item=>item.trim()).filter(Boolean).map(item=>item.split(/\s+as\s+/).pop().trim()))
  .filter(local=>new RegExp('(?<![A-Za-z0-9_$.])'+local.replace(/\$/g,'\\$')+'(?![A-Za-z0-9_$])').test(body)&&!new RegExp('(?<![A-Za-z0-9_$.])'+local.replace(/\$/g,'\\$')+'(?![A-Za-z0-9_$])').test(preamble));
 if(missing.length)throw new Error(file+' imports and uses '+missing.join(', ')+' but the scope preamble does not provide it: it would be undefined in the Worker');
 let source=body;
 if(/^\s*import\s/m.test(source))throw new Error(file+' cannot be bundled: an import is not a single-line named import');
 const reexported=[];
 source=source.replace(/^export\s*\{([^}]+)\};?\r?\n/gm,(_,names)=>{reexported.push(...names.split(',').map(item=>item.trim()).filter(Boolean));return '';});
 const exported=[...new Set([...exportedNames(source),...reexported,...(options.extra||[])])];
 if(!exported.length)throw new Error(file+' hands over nothing');
 return 'const '+name+'=(()=>{\n'+preamble+'\n'+source.replace(/^export\s+/gm,'')+'\nreturn {'+exported.join(',')+'};\n})();';
}

// ADR 0135 (AIR-459). The pure pause contract needs the orchestration policy (Madrid day and instant); both are scoped in front of the Discovery authority, which calls the
// contract. One definition of these names serves the Worker bundle and every test that loads the authority in a vm.
export function scopedEpgPriority(){
 return scoped('src/domain/orchestration-policy.js','OrchestrationPolicy')+'\n'+scopedReplacing('src/domain/epg-priority-pause.js','EpgPriorityPause','const {EPG_SCHEDULE,madridDayKey,madridInstant}=OrchestrationPolicy;\n');
}
// ADR 0142: the per-slot evidence rule is a pure module scoped in front of the authority, which assigns slots with it.
// ADR 0178: the identity review module is scoped here too, because the owner write checks a revoke command with it.
export function scopedDiscoveryAuthority(){
 return scoped('src/domain/slot-evidence.js','SlotEvidence')+'\n'+scoped('src/domain/discovery-identity-review.js','DiscoveryIdentity')+'\n'+scopedImports('src/discovery-authority.js','DiscoveryAuthority','const {revokeWriteMatches,originalStillEffective}=DiscoveryIdentity;\nconst {discoveryAdmission,pauseRowWrite,admissionBounds,DISCOVERY_EPG_PRIORITY_POLL_MS}=EpgPriorityPause;\nconst {slotEligibility,slotScanConfirmation,decisionAnchor,slotMinutes,revalidationPlan,revalidatedDecision,REVALIDATION_LIMIT:SLOT_REVALIDATION_LIMIT}=SlotEvidence;\nconst {planDomainEvidence,domainEvidenceStatements,readWriter,WRITER_ACTIVE_SQL}=IdentityEvidenceWriter;\nconst {HISTORY_WRITER_CONTROL,historyFence,openFence,readFenceStatus}=IdentityEvidenceFence;\nconst {planOwnerEvidence,ownerFenceStatements,OWNER_WRITER}=DiscoveryOwnerEvidence;\nconst {createGateReuse,peekSchemaFact,rememberSchemaFact}=FilmPersonAuthority;\n// AIR-848: AvailabilityBinding is scoped AFTER this module, so each name is a late-bound call (never read at module evaluation).\nconst availabilityBindingApi=()=>typeof AvailabilityBinding!==\'undefined\'?AvailabilityBinding:null;\n// ADR 0267 carry pick, late-bound for the same reason: a world without PublishedEpg has no carried rows to delete.\nconst carryRunSql=run=>typeof PublishedEpg!==\'undefined\'?PublishedEpg.carryRunSql(run):null;');
}
// AIR-617 (ADR 0215): the Discovery decision write appends its identity evidence row, so the writer module and what it imports are scoped IN FRONT of the Discovery authority. `FilmPersonAuthority`, `ProducerFence`, `CanonicalMutations` and `CanonicalReceipts`
// must already be in scope (build.mjs scopes them there, ahead of this call; none of them depends on Discovery; `loadDiscoveryAuthority` below does the same for a test world).
export function scopedIdentityEvidence(){
 // AIR-847: the pure closed vocabulary is scoped here, in front of the writer that re-exports it. The film aggregate resolver (scopedFilmAggregate, later in the same bundle) reads it from the same scope.
 return scoped('src/identity-evidence-vocabulary.js','IdentityEvidenceVocabulary')+'\n'+scopedImports('src/identity-evidence.js','IdentityEvidence','const {POLARITIES,ROUTES,METHODS,ORIGINS,HISTORICAL_INFERRED_RULE}=IdentityEvidenceVocabulary;\nconst {assertWritable,database,failed,one,readAuthority}=FilmPersonAuthority;\nconst {fenced}=CanonicalMutations;\nconst {RETRY_POLICY,defineOperation,digestOf,receiptedWrite,requestIdOf}=CanonicalReceipts;')+'\n'+scopedImports('src/identity-evidence-fence.js','IdentityEvidenceFence','const {database,failed,many,one,reuseSchemaFact}=FilmPersonAuthority;')+'\n'+scopedImports('src/identity-evidence-writer.js','IdentityEvidenceWriter','const {database,failed,many,one,reuseSchemaFact}=FilmPersonAuthority;\nconst {fenced}=CanonicalMutations;\nconst {evidenceKeyOf,normalizeEvidence,KNOWN_ALIAS_SCOPES}=IdentityEvidence;\nconst {FENCED_WRITERS,readFenceDefinitions,readFenceStatus}=IdentityEvidenceFence;')+'\n'+scopedImports('src/discovery-owner-evidence.js','DiscoveryOwnerEvidence','const {evidenceKeyOf,normalizeEvidence}=IdentityEvidence;\nconst {ABSENT,domainEvidenceStatements,identityEvidenceControlStatus,planDomainEvidence}=IdentityEvidenceWriter;\nconst {HISTORY_WRITER_CONTROL,historyFence,readFenceStatus}=IdentityEvidenceFence;');
}

// AIR-982: the owner-only Person search index operator and the S3 planner it runs. `FilmPersonAuthority`, `PersonSearchIndex`, `PersonSearchIndexWriter` and `CanonicalMutations` must already be in scope.
export function scopedPersonSearchOperator(){
 // AIR-982: what the migrations of this commit write is read from the files here; the Worker has no file system.
 return scopedImports('src/person-search-schema-pin.js','PersonSearchSchemaPin','const {many}=FilmPersonAuthority;')+'\n'
  +scopedImports('src/person-search-index-reconciler.js','PersonSearchIndexReconciler','const {failed,many,one}=FilmPersonAuthority;\nconst {buildPersonSearchRows}=PersonSearchIndex;\nconst {personSearchIndexSchemaState,personSearchInputsOf,planPersonSearchUnit,readPersonSearchWorld}=PersonSearchIndexWriter;\nconst {fenced}=CanonicalMutations;')+'\n'
  +scopedImports('src/person-search-index-operator.js','PersonSearchIndexOperator','const {many,one}=FilmPersonAuthority;\nconst {fenced}=CanonicalMutations;\nconst {personSearchIndexSchemaState}=PersonSearchIndexWriter;\nconst {PERSON_SEARCH_BUILDER_VERSION}=PersonSearchIndex;\nconst {evaluatePersonSearchActivationGate,planPersonSearchBackfillPage,readPersonSearchMarker}=PersonSearchIndexReconciler;\nconst {personSearchFormerDigest,personSearchSchemaAssertion,personSearchSchemaMoveIsUnrelated,readPersonSearchSchemaPin}=PersonSearchSchemaPin;\nconst PERSON_SEARCH_MIGRATIONS='+JSON.stringify(readPersonSearchMigrations())+';');
}
// AIR-617: the Discovery authority now calls the identity evidence writer, so a test world that loads the authority needs the layers scoped in front of it. `run` is `script=>vm.runInContext(script,world)`.
// A world that already holds `FilmPersonAuthority` (it loads it for its own reasons) keeps that copy.
export function loadDiscoveryAuthority(run){
 if(run('typeof FilmPersonAuthority')==='undefined')run(scoped('src/film-person-authority.js','FilmPersonAuthority'));
 // The same three scopes, with the same preambles, as build.mjs (which a test reads as text, so it keeps its own copy).
 run(scoped('src/canonical-producer-fence.js','ProducerFence'));
 // AIR-631: the merge reads the provenance control row, so the provenance module (and the pure planner whose anchor digest it shares) is scoped in front of the mutations, as build.mjs does.
 if(run('typeof CatalogEnrichmentPlan')==='undefined')run(scoped('src/catalog-enrichment-plan.js','CatalogEnrichmentPlan'));
 run(scopedImports('src/film-metadata-provenance.js','FilmMetadataProvenance','const {failed,many,one}=FilmPersonAuthority;\nconst {computeAnchors,anchorSetGuard,canonicalJson}=CatalogEnrichmentPlan;'));
 // AIR-808 S3.2b: the writer-free leaves the canonical writers call (title policy, digest, localization resolution, owner evidence, the search index seam and its unit planner), scoped in front of the mutations as build.mjs does. A world that already holds one keeps its copy.
 const leaf=(name,source)=>{if(run('typeof '+name)==='undefined')run(source);};
 leaf('FilmTitlePolicy',scoped('src/film-title-policy.js','FilmTitlePolicy'));
 leaf('CanonicalDigest',scoped('src/canonical-digest.js','CanonicalDigest'));
 leaf('LocalizationResolution',scopedImports('src/localization-resolution.js','LocalizationResolution','const {assertWritable,database,failed,many,readAuthority,readSource}=FilmPersonAuthority;\nconst {FILM_TITLE_POLICY,ACTIVE_FILM_TITLE_POLICY,filmTitlePolicyName,knownFilmTitlePolicy}=FilmTitlePolicy;'));
 leaf('FilmOwnerEvidence',scopedImports('src/film-owner-evidence.js','FilmOwnerEvidence','const {database,failed,many,one}=FilmPersonAuthority;\nconst {ownerCandidatesFromEntries}=LocalizationResolution;\nconst {digestOf}=CanonicalDigest;'));
 leaf('FilmSearch',scoped('src/domain/film-search.js','FilmSearch'));
 leaf('FilmSearchIndex',scopedImports('src/domain/film-search-index.js','FilmSearchIndex','const {normalizeFilmSearchText}=FilmSearch;'));
 leaf('PersonNamePolicy',scoped('src/domain/person-name-policy.js','PersonNamePolicy'));
 leaf('CanonicalPersonReadModel',scopedImports('src/domain/canonical-person-read-model.js','CanonicalPersonReadModel','const {candidateOfFact,compareCandidates,displayable,evidenceOf,rankOf,tierOf}=PersonNamePolicy;'));
 leaf('PersonSearchIndex',scopedImports('src/domain/person-search-index.js','PersonSearchIndex','const {normalizeFilmSearchText}=FilmSearch;'));
 leaf('PersonSearchIndexWriter',scopedImports('src/person-search-index-writer.js','PersonSearchIndexWriter','const {failed,many,PERSON_NAME_RULES_VERSION,personNameTablePresent}=FilmPersonAuthority;\nconst {PERSON_SEARCH_MAX_NAMES,buildPersonSearchRows,planPersonSearchReplace}=PersonSearchIndex;\nconst {groupOfFact,nameFactOf,originalName,preferredName}=CanonicalPersonReadModel;\nconst {declaredLanguage}=LocalizationResolution;'));
 leaf('FilmSearchIndexWriter',scopedImports('src/film-search-index-writer.js','FilmSearchIndexWriter','const {many,one}=FilmPersonAuthority;\nconst {buildFilmSearchRows,filmSearchUnitExact,planFilmSearchKeepConditions,planFilmSearchReplace,planFilmSearchReplaceMany,D1_MAX_BOUND_PARAMETERS,D1_MAX_ROW_BYTES,D1_MAX_STATEMENT_BYTES}=FilmSearchIndex;\nconst {ACTIVE_FILM_TITLE_POLICY,FILM_TITLE_POLICY}=FilmTitlePolicy;'));
 leaf('FilmSearchIndexUnit',scopedImports('src/film-search-index-unit.js','FilmSearchIndexUnit','const {database,failed,many,readAuthority}=FilmPersonAuthority;\nconst {filmSearchIndexSchemaState,isMergedRowOverflow,mergedNameStatements,nameInputsAfter,planFilmIndexMaintained,planFilmIndexRemoval,planFilmIndexUnitsPacked,readFilmNameInputs,readFilmSearchStoredUnit}=FilmSearchIndexWriter;\nconst {localizationInputsFromRows,ownerCandidatesFromEntries,resolveFilmTitle}=LocalizationResolution;\nconst {EVIDENCE_PROOF_EDGES,EVIDENCE_PROOF_LINKS,EVIDENCE_READ_IDS,EVIDENCE_READ_PAGE,ownerEvidenceStatements,readOwnerReviewToken}=FilmOwnerEvidence;'));
 if(run('typeof PersonIdentity')==='undefined')run(scopePersonIdentity());
 if(run('typeof PersonKeys')==='undefined')run(scopedImports('src/canonical-person-key.js','PersonKeys','const {database,failed,many,one,peekSchemaFact,rememberSchemaFact}=FilmPersonAuthority;'));
 run(scopedImports('src/canonical-person-shadow.js','PersonShadow','const {database,failed,many,one}=FilmPersonAuthority;\nconst canonicalPersons=(...args)=>PersonIdentity.canonicalPersons(...args);\nconst {OBTAINED,claimsOfKeys,claimsOfList,isNativeRow,nativeKeyOf,normalizeShadowRecords,readPersonSchema,recordWriteStatements,typedLegacyKey,validKey}=PersonKeys;'));
 run(scopedImports('src/film-discovery-order.js','FilmDiscoveryOrder','const {database,failed,many,one}=FilmPersonAuthority;\nconst {digestOf}=CanonicalDigest;'));
 leaf('PersonalUpdated',scopedImports('src/personal-updated.js','PersonalUpdated','const {database}=FilmPersonAuthority;'));
 leaf('FilmRemoval',scopedImports('src/film-removal.js','FilmRemoval','const {database,many}=FilmPersonAuthority;',{extra:['notRemoved','removalAware']}));
 leaf('CollectionMerge',scoped('src/collection-merge.js','CollectionMerge'));
 leaf('FilmAnticipation',scopedImports('src/film-anticipation.js','FilmAnticipation','const {database,many,one}=FilmPersonAuthority;\nconst madridDayKey=(...args)=>OrchestrationPolicy.madridDayKey(...args);'));
 run(scopedImports('src/canonical-mutations.js','CanonicalMutations','const {removedFilmIds}=FilmRemoval;\n'+'const {assertWritable,database,dropGateReuse,failed,many,one,readAuthority,readWriterGate}=FilmPersonAuthority;\nconst {bindProducerFence,fenceStatements}=ProducerFence;\nconst {readControl,reconcileMetadata}=FilmMetadataProvenance;\nconst {mergeIndexRefusal,planFilmSearchIndexUnit,planFilmSearchMergeUnit}=FilmSearchIndexUnit;\nconst {assertNoCreditConflict,creditShadowStatements,mergeFilmShadowStatements,personShadowStatements,plannedHolderOf,readCreditAdmissionModel,readShadowPlan,shadowAliasRowsOf}=PersonShadow;\nconst {personSearchIndexPresent,personSearchIndexUnplanned,planPersonSearchMaintenance}=PersonSearchIndexWriter;\nconst {discoveryOrderMergeStatement}=FilmDiscoveryOrder;\nconst {anticipationMergeStatements}=FilmAnticipation;\nconst {collectionMergeStatements}=CollectionMerge;\nconst {personalMergeStatements}=PersonalUpdated;'));
 run(scopedPersonSearchOperator());
 run(scopedImports('src/canonical-receipt-measure.js','CanonicalReceiptMeasure','const {failed,many,one}=FilmPersonAuthority;\nconst {fenced}=CanonicalMutations;'));
 run(scopedImports('src/canonical-receipts.js','CanonicalReceipts','const {assertWritable,database,dropGateReuse,failed,many,one,readAuthority,readWriterGate,reuseSchemaFact}=FilmPersonAuthority;\nconst {fenced}=CanonicalMutations;\nconst {isMeasuredScope,measureSchemaPresent,settledMeasure}=CanonicalReceiptMeasure;\nconst {canonicalJson,digestOf}=CanonicalDigest;'));
 run(scopedIdentityEvidence());
 run(scopedDiscoveryAuthority());
}

// AIR-648: the shared Film resolver, the FilmAggregateV1 sections, the stage-5 readiness (pure derivation, prediction evidence reader, composition) and the multi-alias history, scoped into the Worker bundle (DORMANT: no route names them until the owner-approved
// activation). One definition serves the Worker and every test that loads them. All four go through scopedImports, so the AIR-532 check (a name the module imports and uses must be supplied
// by the preamble) applies to each. The history module loads two plain domain scripts through node:fs/node:vm offline; the Worker already holds those scripts as globals (film-history.js,
// prediction-versions.js), so `historyLoader` replaces exactly those declarations with bindings to the same globals and fails the build if the source stops matching.
// `export class` is not one of the declaration kinds
// scopedImports sees, so each class a module exports is handed over explicitly (FilmAggregateInvalid, the typed invalid-request error).
const exportedClasses=file=>[...fs.readFileSync(file,'utf8').matchAll(/^export\s+class\s+([A-Za-z0-9_]+)/gm)].map(match=>match[1]);
function historyLoader(source){
 const loader=/^const legacy=vm\.runInNewContext\([^\n]*\n[^\n]*compareHistoryEvents\}\)',\{\}\);\r?\nconst versionRule=vm\.runInNewContext\([^\n]*\r?\n/m;
 const alias=/^export \{eventIdOf as historyEventId\};\r?\n/m;
 for(const [pattern,label] of [[loader,'the domain-script loader'],[alias,'the historyEventId re-export'],[/^import fs from 'node:fs';\r?\n/m,"import fs"],[/^import vm from 'node:vm';\r?\n/m,"import vm"]])
  if(!pattern.test(source))throw new Error('src/film-history-aggregate.js: '+label+' no longer matches the Worker replacement');
 return source
  .replace(loader,'const legacy={historyTime,historyValue,predictionHistoryEvent,ratingHistoryEvent,legacyRatingEvent,diaryViewingEvent,compareHistoryEvents};\nconst versionRule={predictionVersionLinked};\n')
  .replace(alias,'const historyEventId=eventIdOf;\nexport {historyEventId};\n')
  .replace(/^import fs from 'node:fs';\r?\n/m,'').replace(/^import vm from 'node:vm';\r?\n/m,'');
}
// AIR-921 (ADR 0245 P17e): the Predictions readers of P17a-d and the P2 repository they read, scoped behind the ONE route seam of src/film-prediction-wiring.js. The seam is the persisted serving marker:
// every `film_id` branch is unreachable while the marker is absent or `legacy`. `PredictionMigrationControl`, `PredictionD1`, `PredictionAux`, `FilmAggregateResolver`,
// `CanonicalReadModel`, `CanonicalCatalogReader`, `TitleSourceCarrier`, `FilmMetadataProvenance`, `CatalogEnrichmentPlan`, `FilmPersonAuthority` and `Sha256Sync` must already be in scope.
// The three Worker globals the consumers test with `typeof` are defined LAST, from the one wiring object. `PREDICTION_WIRING_LINE` is the single statement that names the seam.
export const PREDICTION_WIRING_LINE='const PredictionWiring=FilmPredictionWiring.createPredictionWiring({...FilmPredictionWiring.MARKER_SEAM,...predictionSeamProviders()});';
// The providers the marker seam lacks for its `film_id` branches (P11a W5). The Worker names (profile, freshness rule) are looked up at call time.
export const PREDICTION_SEAM_PROVIDERS="function predictionSeamProviders(){return FilmPredictionRuntime.seamProviders({profileOf:env=>loadJSON(env,profileKey),ruleOf:profile=>predictionFreshnessWith(NO_RECOVERY_OVERLAY,profile,{excluded:true}),targetOf:async()=>(await predictionFreshnessWith(NO_RECOVERY_OVERLAY,null,{excluded:true})).target});}";
export const PREDICTION_READER_GLOBALS=Object.freeze([
 'const PredictionFilmState=Object.freeze({readerFor:env=>PredictionWiring.filmStateReader(env)});',
 'const PredictionComputedDiagnostics=Object.freeze({readerFor:env=>PredictionWiring.computedDiagnostics(env)});',
 'const PredictionViewRead=Object.freeze({select:env=>PredictionWiring.viewRead.select(env)});',
 'const PredictionRecoveryFacts=Object.freeze({readerFor:env=>PredictionWiring.recoveryFacts(env)});',
]);
export function scopedPredictionReaders(){
 return scopedImports('src/prediction-synopsis-change.js','PredictionSynopsisChange','const {normalizeValue,valueDigest}=FilmMetadataProvenance;')+'\n'
  +scopedImports('src/prediction-model-input.js','PredictionModelInput','const {sha256Hex,valueDigest,normalizeValue}=FilmMetadataProvenance;\nconst {canonicalJson}=CatalogEnrichmentPlan;\nconst {database,failed,many,readAuthority,readSource}=FilmPersonAuthority;\nconst {CANONICAL_READ_CHUNK,displayPersonNames,displayTitles,resolveRedirects}=CanonicalReadModel;\nconst {catalogFilmIdentityProofs}=CanonicalCatalogReader;\nconst {canonicalCreditName,originalName}=CanonicalPersonReadModel;\nconst {declaredLanguage}=LocalizationSources;\nconst {TITLE_SOURCE_ORDER,titleSourceValueBound}=TitleSourceCarrier;\nconst {synopsisDifferenceIsLanguageOnly}=PredictionSynopsisChange;',{extra:exportedClasses('src/prediction-model-input.js')})+'\n'
  +scopedImports('src/prediction-shadow-backfill.js','PredictionShadowBackfill','const {digestOf,passIdOf,startPass,advance,resumePass,readControl,readJournalPage,verifyCoverage,EVENT_TYPES,MAX_PAGE}=PredictionMigrationControl;',{extra:exportedClasses('src/prediction-shadow-backfill.js')})+'\n'
  +scopedImports('src/film-prediction-reconciler.js','FilmPredictionReconciler','const {sha256Hex}=Sha256Sync;\nconst {canonicalJson}=CatalogEnrichmentPlan;',{extra:exportedClasses('src/film-prediction-reconciler.js')})+'\n'
  +scopedImports('src/film-prediction-repository.js','FilmPredictionRepository','const {sha256Hex}=Sha256Sync;\nconst {canonicalJson}=CatalogEnrichmentPlan;\nconst {leaseGuardStatement}=PredictionD1;\nconst {chunkText,PROFILE_CHUNK_BYTES,lineageWithoutPublication}=PredictionProfileStore;\nconst {writerGuardStatement}=PredictionMigrationControl;\nconst {markerGuard,stageSettleStatements}=PredictionAux;\nconst {BASIS_COLUMNS,BASIS_VERSION}=PredictionModelInput;\nconst {verifyOperation,ACK_BATCH_STATEMENTS}=PredictionShadowBackfill;\nconst Rec=FilmPredictionReconciler;',{transform:reconcilerNamespace,extra:exportedClasses('src/film-prediction-repository.js')})+'\n'
  +scopedImports('src/film-prediction-read-facade.js','FilmPredictionReadFacade','',{extra:exportedClasses('src/film-prediction-read-facade.js')})+'\n'
  +scopedImports('src/film-prediction-film-state.js','FilmPredictionFilmState','',{extra:exportedClasses('src/film-prediction-film-state.js')})+'\n'
  +scopedImports('src/film-prediction-selection.js','FilmPredictionSelection','const {synopsisLanguageOnlyMany}=PredictionSynopsisChange;',{extra:exportedClasses('src/film-prediction-selection.js')})+'\n'
  +scopedImports('src/film-prediction-computed-diagnostics.js','FilmPredictionComputedDiagnostics','const {RETRY_BUDGET,CATEGORY_OF_TIER}=FilmPredictionSelection;\nconst {sha256Hex}=Sha256Sync;',{extra:exportedClasses('src/film-prediction-computed-diagnostics.js')})+'\n'
  +scopedImports('src/prediction-view-reader.js','PredictionViewReader','const {MAX_FILMS_PER_CALL}=FilmPredictionReadFacade;\nconst {FILM_HAS_VIEW_FACTS_SQL}=FilmPredictionRepository;\nconst {resolveFilmIdentityBatch,fenceFilmIdentities,createStatementBudget,classifyStorageKeys,IDENTITY_MAX_ROUNDS,IDENTITY_MAX_FILMS}=FilmAggregateResolver;',{extra:exportedClasses('src/prediction-view-reader.js')})+'\n'
  +scopedImports('src/film-prediction-serving.js','FilmPredictionServing','',{extra:exportedClasses('src/film-prediction-serving.js')})+'\n'
  +scopedImports('src/film-prediction-wiring.js','FilmPredictionWiring','const {readServing}=FilmPredictionServing;\nconst {createFilmPredictionRepository}=FilmPredictionRepository;\nconst {createPredictionReadFacade,ROUTES}=FilmPredictionReadFacade;\nconst {createFilmStateReader,legacySentinel}=FilmPredictionFilmState;\nconst {createComputedDiagnostics,ComputedDiagnosticsError}=FilmPredictionComputedDiagnostics;\nconst {createPredictionViewRead,resolveStorageKeys}=PredictionViewReader;',{extra:exportedClasses('src/film-prediction-wiring.js')})+'\n'
  +scopedImports('src/film-prediction-work-providers.js','FilmPredictionWorkProviders','const {BASIS_VERSION}=PredictionModelInput;')+'\n'
  +scopedImports('src/film-prediction-admission-provider.js','FilmPredictionAdmissionProvider','const {TMDB_GENRES}=CatalogEnrichmentPlan;')+'\n'
  +scopedImports('src/film-prediction-availability-provider.js','FilmPredictionAvailabilityProvider','const {IDENTITY_MAX_REDIRECT_HOPS}=FilmAggregateResolver;\nconst {AVAILABILITY_COLUMNS_PROBE_SQL}=AvailabilityReader;\nconst {effectiveRows,effectiveParams,resolveCarryOver}=PublishedEpg;\nconst {madridDayKey,madridInstant}=OrchestrationPolicy;')+'\n'
  +scoped('src/d1-read-coalescer.js','D1ReadCoalescer')+'\n'
  +scopedImports('src/film-prediction-runner-providers.js','FilmPredictionRunnerProviders','const {readModelInputs,basisFromRow,compareBasisProof}=PredictionModelInput;\nconst {canonicalJson}=CatalogEnrichmentPlan;\nconst {sha256Hex}=Sha256Sync;',{extra:exportedClasses('src/film-prediction-runner-providers.js')})+'\n'
  +scopedImports('src/film-prediction-runner.js','FilmPredictionRunner','const {sha256Hex}=Sha256Sync;\nconst {canonicalJson}=CatalogEnrichmentPlan;\nconst {assertBatchInput,compareBasisProof,inOrder,persistedBasisOf}=PredictionModelInput;\nconst {expectedFromOutcome,fingerprintIdentityOf,versionIdOf}=FilmPredictionRepository;\nconst {saveMutable}=PredictionD1;\nconst {dropStageRows,mergeStage,outboxAdmission,outboxKey,readManifest,readOutboxRow,readStage,requireAuxD1,runNotSupersededGuard,writeManifest}=PredictionAux;',{extra:exportedClasses('src/film-prediction-runner.js')})+'\n'
  +scopedImports('src/film-prediction-model-view.js','FilmPredictionModelView')+'\n'
  +scopedImports('src/film-prediction-runtime.js','FilmPredictionRuntime','const {madridDayKey}=OrchestrationPolicy;\nconst {ACTIVE_PROFILE_SQL}=PredictionProfileStore;\nconst {createSelectionPlanner}=FilmPredictionSelection;\nconst {admissionProvider,canonicalPolicyRelation}=FilmPredictionAdmissionProvider;\nconst {readAvailabilityPriority}=FilmPredictionAvailabilityProvider;\nconst {membershipProvider,watchedProvider,recoveryProvider,basisProvider,needProvider}=FilmPredictionWorkProviders;\nconst {createInputReader,createCompatibilityProvider,createObservationProvider,availabilitySource}=FilmPredictionRunnerProviders;\nconst {createFilmPredictionRunner}=FilmPredictionRunner;\nconst {createFilmPredictionRepository}=FilmPredictionRepository;\nconst {createServingCutover}=FilmPredictionServing;\nconst {coalescedReads}=D1ReadCoalescer;\nconst {DISCOVERY_ORDER_EXPR}=FilmDiscoveryOrder;\nconst {synopsisLanguageOnlyMany}=PredictionSynopsisChange;\nconst {assertBatchInput}=PredictionModelInput;\nconst {canonicalJson}=CatalogEnrichmentPlan;\nconst {sha256Hex}=Sha256Sync;',{extra:exportedClasses('src/film-prediction-runtime.js')})+'\n'
  +[PREDICTION_SEAM_PROVIDERS,PREDICTION_WIRING_LINE,...PREDICTION_READER_GLOBALS].join('\n');
}
function reconcilerNamespace(source){
 const pattern=/^import \* as Rec from '\.\/film-prediction-reconciler\.js';\r?\n/m;
 if(!pattern.test(source))throw new Error('src/film-prediction-repository.js: the reconciler namespace import no longer matches the Worker replacement');
 return source.replace(pattern,'');
}

export function scopedFilmAggregate(){
 const resolver='src/film-aggregate-resolver.js',aggregate='src/film-aggregate.js',history='src/film-history-aggregate.js';
 return scoped('src/sha256-sync.js','Sha256Sync')+'\n'
  +scopedImports('src/prediction-profile-store.js','PredictionProfileStore','const {sha256Hex}=Sha256Sync;',{extra:['PROFILE_CHUNK_BYTES']})+'\n'
  +scopedImports('src/claim-ledger-veto.js','ClaimLedgerVeto','const {failed,one}=FilmPersonAuthority;\nconst {HISTORICAL_INFERRED_RULE}=IdentityEvidenceVocabulary;')+'\n'
  +scopedImports(resolver,'FilmAggregateResolver','const {sha256Hex}=Sha256Sync;\nconst {database,many,readAuthority,readAuthorityWith,readBatch}=FilmPersonAuthority;\nconst {classifyClaimLedger}=ClaimLedgerVeto;\nconst {ledgerRowShapeValid}=IdentityEvidenceVocabulary;',{extra:exportedClasses(resolver)})+'\n'
  // AIR-848: the availability binder (publish attachment plans, Discovery late attachment) reads the resolver's guard and batch; PublishedEpg and DiscoveryAuthority, scoped earlier, late-bind it by name.
  +scopedImports('src/availability-binding.js','AvailabilityBinding','const {resolveFilmIdentityBatch,createStatementBudget,captureGuardPayload,captureGuardSql}=FilmAggregateResolver;\nconst {database,many,one}=FilmPersonAuthority;')+'\n'
  // AIR-849/AIR-853: the by-film availability reader and the aggregate's `availability` section over it, in front of the aggregate. `FilmAvailability` is scoped by build.mjs just before this call.
  +scopedImports('src/availability-reader.js','AvailabilityReader','const {database,many,one,readAuthority,readBatch}=FilmPersonAuthority;\nconst {resolveFilmIdentityBatch,createStatementBudget,parseTypedFilmId,IDENTITY_MAX_FILMS,IDENTITY_MAX_REDIRECT_HOPS,IDENTITY_MAX_ROUNDS,captureGuardPayload,captureGuardSql,heldIdentityRead,identityOfSet,identitySetSpecs,identitySetCapture,IDENTITY_GATE_STATEMENTS,IDENTITY_SET_STATEMENTS}=FilmAggregateResolver;\nconst {sha256Hex}=Sha256Sync;\nconst {filmAvailability,AVAILABILITY_ARCHIVE_MS,AVAILABILITY_SOON_MS}=FilmAvailability;\nconst {carryRunSql,effectiveRowsOf}=PublishedEpg;')+'\n'
  +scopedImports('src/availability-section.js','AvailabilitySection','const {availabilityOfResolution}=AvailabilityReader;\nconst {one}=FilmPersonAuthority;')+'\n'
  +scopedImports(aggregate,'FilmAggregate','const {sha256Hex}=Sha256Sync;\nconst {CREDIT_SELECTION_SQL,CREDIT_SELECTION_NAMELESS_SQL,CREDIT_IS_CANONICAL_SQL,missingSelectedNameFacts,completeCreditNames,personNameTablePresent,storedNameColumns,storedNameValue,database}=FilmPersonAuthority;\nconst {declaredLanguage,localizationInputsFromRows,ownerCandidatesFromEntries,resolveFilmTitle}=LocalizationSources;\nconst {canonicalCreditName}=CanonicalPersonReadModel;\nconst {readFilmAggregateIdentity,REQUEST_STATEMENT_BUDGET,FILM_AGGREGATE_CONTRACT}=FilmAggregateResolver;\nconst {COHORT_SQL,MISSING_LID_ADMISSION,predictionEligibility}=PredictionLidOnly;\nconst {availabilitySectionByFilmId}=AvailabilitySection;\n// WatchlistD1 is scoped later in the bundle, so both are bound when called.\nconst filmMembershipStatement=(...args)=>WatchlistD1.filmMembershipStatement(...args);\nconst filmMembershipSection=(...args)=>WatchlistD1.filmMembershipSection(...args);',{extra:exportedClasses(aggregate)})+'\n'
  +scoped('src/film-readiness.js','FilmReadiness')+'\n'
  +scopedImports('src/domain/film-dimension-parity.js','FilmDimensionParity','const {isOwnerProjection,resolveFilmTitle}=LocalizationSources;')+'\n'
  +scopedImports('src/film-readiness-reader.js','FilmReadinessReader','const {sha256Hex}=Sha256Sync;\nconst {database}=FilmPersonAuthority;\nconst {countedDatabase,fenceOf,row,digestOf,aliases,pointerRow}=FilmAggregate;\nconst {predictionEvidence}=FilmReadiness;\nconst {predictionFacts}=FilmDimensionParity;\nconst {ACTIVE_PROFILE_SQL}=PredictionProfileStore;')+'\n'
  +scopedImports('src/film-readiness-composition.js','FilmReadinessComposition','const {readFilmAggregate,readSections,countedDatabase,aliases}=FilmAggregate;\nconst {database}=FilmPersonAuthority;\nconst {readFilmAggregateIdentity,REQUEST_STATEMENT_BUDGET}=FilmAggregateResolver;\nconst {deriveReadiness,predictionEvidence}=FilmReadiness;\nconst {beginPredictionEvidence,finishPredictionEvidence}=FilmReadinessReader;')+'\n'
  +scoped('src/film-readiness-binding.js','FilmReadinessBinding')+'\n'
  +scopedImports('src/film-aggregate-route.js','FilmAggregateRoute','const {handleFilmAggregateRequest}=FilmAggregate;\nconst {readFilmReadiness}=FilmReadinessComposition;\nconst {workerPredictionReader}=FilmReadinessBinding;')+'\n'
  +scopedImports(history,'FilmHistoryAggregate','const {sha256Hex}=Sha256Sync;\nconst {database}=FilmPersonAuthority;\nconst {readFilmAggregateIdentity,REQUEST_STATEMENT_BUDGET}=FilmAggregateResolver;\nconst {aliases:authorizedAliases,countedDatabase,fenceOf}=FilmAggregate;\nconst {formerMovieIds,uncontestedFormerMovieIds}=FilmFormerIds;\n// The Personal scopes follow this one in the bundle, so the reader is bound when it is called.\nconst readPersonalRatingHistory=(...args)=>PersonalRatingHistory.readPersonalRatingHistory(...args);',{transform:historyLoader,extra:exportedClasses(history)});
}

// AIR-816 D8a live poster switch: scoped after FilmReadiness / FilmMetadataProvenance / CatalogEnrichmentPlan exist.
export function scopedCanonicalPosters(){
 return scopedImports('src/canonical-poster-verdict.js','CanonicalPosterVerdict','const {normalizeValue,valueDigest}=FilmMetadataProvenance;')+'\n'
  +scopedImports('src/canonical-typed-absence.js','CanonicalTypedAbsence','const {anchorDigest,applicableSources,computeAnchors}=CatalogEnrichmentPlan;')+'\n'
  +scopedImports('src/canonical-poster-read.js','CanonicalPosterRead','const {canonicalPosterVerdict,displayablePosterUrl}=CanonicalPosterVerdict;\nconst {typedPosterAbsence}=CanonicalTypedAbsence;\nconst {usableCoreField}=FilmReadiness;\nconst {database,readAuthority,readServedMarker}=FilmPersonAuthority;');
}
