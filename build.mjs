import fs from 'node:fs';
import path from 'node:path';
import {bundleAdmin} from './src/admin/bundle.js';
import {sharedDeclarations} from './src/admin/shared-declarations.js';
import {withSiteHeader} from './scripts/site-header.mjs';
import {mcpPublicationSources} from './scripts/mcp-publication-sources.mjs';
import {scoped,scopedImports,scopedReplacing,scopePersonIdentity,scopedEpgPriority,scopedDiscoveryAuthority,scopedIdentityEvidence,scopedFilmAggregate,scopedCanonicalPosters,scopedPredictionReaders,scopedPersonSearchOperator} from './scripts/bundle-scope.mjs';
const assets={};
for(const [path,file,type] of [['/','index.html','text/html'],['/styles.css','styles.css','text/css'],['/app.js','app.js','text/javascript'],['/admin','admin.html','text/html'],['/admin.css','admin.css','text/css']]) assets[path]={body:fs.readFileSync('public/'+file,'utf8'),type};
// AIR-1106: the shared filter sidebar styles and behaviour of the main page, «Фильмы», «Программа» and «Люди».
// The one comet icon of «Редкий гость», for the scripts that draw it.
const rareComet=fs.readFileSync('public/rare-comet.js','utf8');
// Appended, never prepended: 'use strict' of app.js must stay the first statement.
assets['/app.js'].body+='\n'+rareComet;
assets['/filters.css']={body:fs.readFileSync('public/filters.css','utf8'),type:'text/css'};
assets['/filters.js']={body:fs.readFileSync('public/filters.js','utf8'),type:'text/javascript'};
assets['/scenarios.js']={body:fs.readFileSync('public/scenarios.js','utf8'),type:'text/javascript'};
assets['/filter-memory.js']={body:fs.readFileSync('public/filter-memory.js','utf8'),type:'text/javascript'};
assets['/scroll-tail.js']={body:fs.readFileSync('public/scroll-tail.js','utf8'),type:'text/javascript'};
assets['/return-home.js']={body:fs.readFileSync('public/return-home.js','utf8'),type:'text/javascript'};
assets['/countries.js']={body:fs.readFileSync('public/countries.js','utf8'),type:'text/javascript'};
assets['/film-lists.js']={body:fs.readFileSync('public/film-lists.js','utf8'),type:'text/javascript'};
assets['/anticipated.js']={body:fs.readFileSync('public/anticipated.js','utf8'),type:'text/javascript'};
assets['/person-bell.js']={body:fs.readFileSync('public/person-bell.js','utf8'),type:'text/javascript'};
// AIR-433 (ADR 0114): the film availability lifecycle, one pure module for the browser and the Worker; the same source is scoped into the Worker bundle below.
assets['/film-availability.js']={body:scoped('src/domain/film-availability.js','FilmAvailability'),type:'text/javascript'};
// AIR-940 (ADR 0243 S10): the one Film-search fold, same source the Worker already scopes; the programme page loads it before app.js.
assets['/film-search.js']={body:scoped('src/domain/film-search.js','FilmSearch'),type:'text/javascript'};
assets['/status-footer.js']={body:fs.readFileSync('public/status-footer.js','utf8'),type:'text/javascript'};
// AIR-935 (ADR 0243 S7): the Main catalog search. The programme page loads it before app.js.
assets['/catalog-search.js']={body:fs.readFileSync('public/catalog-search.js','utf8'),type:'text/javascript'};
for(const name of ['person-card','person-catalog','person-page']){assets['/'+name+'.js']={body:fs.readFileSync('public/'+name+'.js','utf8'),type:'text/javascript'};assets['/'+name+'.css']={body:fs.readFileSync('public/'+name+'.css','utf8'),type:'text/css'};}
// AIR-1073 (ADR 0291): the Notification Center UI.
assets['/notifications']={body:fs.readFileSync('public/notifications.html','utf8'),type:'text/html'};
assets['/notifications.js']={body:fs.readFileSync('public/notifications.js','utf8')+'\n'+rareComet,type:'text/javascript'};
// AIR-1261: «Списки», the Collections overview. The page reads and commands /api/collections.
assets['/collections']={body:fs.readFileSync('public/collections.html','utf8'),type:'text/html'};
assets['/collections.js']={body:fs.readFileSync('public/collections.js','utf8'),type:'text/javascript'};
assets['/collections.css']={body:fs.readFileSync('public/collections.css','utf8'),type:'text/css'};
// AIR-1251: the events feed beside the notifications. The event lines are public/app.js's own renderer, taken by name with what it uses, not a second copy.
assets['/events-feed.js']={body:'(()=>{\n'+sharedDeclarations(fs.readFileSync('public/app.js','utf8'),['eventHTML','validEventRecord','KNOWN_EVENT_TYPES','watchlistPartialLines','enrichmentSourceNotes','toastPlan','commitToasts','LIVE_REFRESH_MS','rememberActivityAnchor','restoreActivityAnchor'],['openFilm'])+'\n'+fs.readFileSync('public/events-feed.js','utf8')+'})();\n',type:'text/javascript'};
assets['/notifications.css']={body:fs.readFileSync('public/notifications.css','utf8'),type:'text/css'};
assets['/card-about.js']={body:fs.readFileSync('public/card-about.js','utf8'),type:'text/javascript'};
assets['/collection-page.js']={body:fs.readFileSync('public/collection-page.js','utf8'),type:'text/javascript'};
assets['/collection-picker.js']={body:fs.readFileSync('public/collection-picker.js','utf8'),type:'text/javascript'};
assets['/collection-page.css']={body:fs.readFileSync('public/collection-page.css','utf8'),type:'text/css'};
assets['/guide-page.js']={body:fs.readFileSync('public/guide-page.js','utf8'),type:'text/javascript'};
assets['/guide-page.css']={body:fs.readFileSync('public/guide-page.css','utf8'),type:'text/css'};
assets['/admin/actions']={body:fs.readFileSync('public/admin-actions.html','utf8'),type:'text/html'};
// The guarded action demonstration: the pure contract, the in-memory fixture executor, the presentation layer, the panel and the page script. The Worker never runs them.
assets['/admin-actions.js']={body:bundleAdmin([fs.readFileSync('src/domain/admin-actions.js','utf8'),fs.readFileSync('src/admin/actions-fixture.js','utf8'),fs.readFileSync('src/admin/actions-presentation.js','utf8'),fs.readFileSync('src/admin/actions-view.js','utf8'),fs.readFileSync('public/admin-actions.js','utf8')]),type:'text/javascript'};
// The owner card links Letterboxd by the public film card's own rule: the same text of public/app.js, not a second copy of it.
const appScript=fs.readFileSync('public/app.js','utf8'),letterboxdFrom=appScript.indexOf('const LETTERBOXD_FILM_URL='),letterboxdTo=appScript.indexOf('function letterboxdHref(');
if(letterboxdFrom<0||letterboxdTo<letterboxdFrom)throw new Error('Letterboxd link rule not found in public/app.js');
assets['/admin.js']={body:bundleAdmin([appScript.slice(letterboxdFrom,letterboxdTo),fs.readFileSync('src/admin/client.js','utf8'),fs.readFileSync('src/admin/film-title-client.js','utf8'),fs.readFileSync('src/admin/film-letterboxd-check-client.js','utf8'),fs.readFileSync('src/admin/film-tmdb-replace-client.js','utf8'),fs.readFileSync('src/admin/film-removal-client.js','utf8'),fs.readFileSync('src/admin/film-prediction-client.js','utf8'),fs.readFileSync('src/admin/person-name-client.js','utf8'),fs.readFileSync('src/admin/person-client.js','utf8'),fs.readFileSync('src/admin/person-view.js','utf8'),fs.readFileSync('src/admin/person-owner-view.js','utf8'),fs.readFileSync('src/admin/person-owner-client.js','utf8'),fs.readFileSync('src/admin/person-merge-view.js','utf8'),fs.readFileSync('src/admin/person-merge-client.js','utf8'),fs.readFileSync('src/admin/person-missing-names.js','utf8'),fs.readFileSync('src/admin/person-duplicates.js','utf8'),fs.readFileSync('public/admin.js','utf8')]),type:'text/javascript'};
// AIR-1110: «Фильмы» and «Люди» are sections of one page. `/admin` itself is «Панель управления», the admin home.
assets['/admin/films']=assets['/admin'];
assets['/admin/people']=assets['/admin'];
assets['/admin']={body:fs.readFileSync('public/admin-overview.html','utf8'),type:'text/html'};
assets['/admin-overview.js']={body:bundleAdmin([fs.readFileSync('src/admin/client.js','utf8'),fs.readFileSync('src/admin/settings-client.js','utf8'),fs.readFileSync('src/admin/settings-view.js','utf8'),fs.readFileSync('src/admin/background-view.js','utf8'),fs.readFileSync('src/admin/channels-client.js','utf8'),sharedDeclarations(fs.readFileSync('public/app.js','utf8'),['EVENT_TYPE_FILTERS','eventMatchesType','eventPresentationStatus','eventToastDetail','KNOWN_EVENT_TYPES']),fs.readFileSync('public/admin-overview.js','utf8')]),type:'text/javascript'};
// ADR 0306: «Лимб» is the «Застряло» list and «Мои ответы».
assets['/admin/limb']={body:fs.readFileSync('public/admin-limb.html','utf8'),type:'text/html'};
assets['/admin-limb.js']={body:bundleAdmin([fs.readFileSync('src/admin/client.js','utf8'),fs.readFileSync('src/admin/limbo-client.js','utf8'),fs.readFileSync('src/admin/identity-revoke-client.js','utf8'),fs.readFileSync('src/admin/match-cards.js','utf8'),fs.readFileSync('public/admin-limb.js','utf8')]),type:'text/javascript'};
assets['/admin/settings']={body:fs.readFileSync('public/admin-settings.html','utf8'),type:'text/html'};
assets['/admin-settings.js']={body:fs.readFileSync('public/admin-settings.js','utf8'),type:'text/javascript'};
// Card CU (AIR-611): the settings page. The GET client, the explicit POST client of the owner control route, the pure view logic and the page script.
assets['/admin/channels']={body:fs.readFileSync('public/admin-channels.html','utf8'),type:'text/html'};
// AIR-562: the Channel page. The pure parse/validate/view module is the same source the Worker scopes; the playlist is parsed in the page and only normalized entries are sent.
assets['/admin-channels.js']={body:bundleAdmin([scoped('src/domain/epg-channel-admin.js','EpgChannelAdmin'),fs.readFileSync('src/admin/channels-client.js','utf8'),fs.readFileSync('public/admin-channels.js','utf8')]),type:'text/javascript'};
assets['/admin/letterboxd']={body:fs.readFileSync('public/admin-letterboxd.html','utf8'),type:'text/html'};
// The owner's archive import page (ADR 0292): the two requests and the pure view over the job read.
assets['/admin-letterboxd.js']={body:bundleAdmin([fs.readFileSync('src/admin/letterboxd-import-client.js','utf8'),fs.readFileSync('src/admin/letterboxd-import-view.js','utf8'),fs.readFileSync('public/admin-letterboxd.js','utf8')]),type:'text/javascript'};
// AIR-1264: the owner's section «Списки»: exclusions with restore, sources and imports, unsettled import items.
assets['/admin/collections']={body:fs.readFileSync('public/admin-collections.html','utf8'),type:'text/html'};
assets['/admin-collections.js']={body:bundleAdmin([fs.readFileSync('src/admin/match-cards.js','utf8'),fs.readFileSync('src/admin/collections-client.js','utf8'),fs.readFileSync('public/admin-collections.js','utf8')]),type:'text/javascript'};
// Every page carries the one site header (src/site-header.html); a page without its marker fails the build.
for(const asset of new Set(Object.values(assets)))if(asset.type==='text/html')asset.body=withSiteHeader(asset.body);
// Many test files run this build concurrently while others import dist/server/index.js. Each output is written to a private temporary file and renamed
// into place (an atomic replace), so a reader sees the previous complete file or the new complete one, never a missing or partial one. Anything else
// left in dist from an older layout is removed after the new files are in place.
// AIR-903: Stage A routing is in the Worker and inert until stage A is open at its flip generation. The fs/vm loader in personal-facts.js is the documented bundle seam; the Worker binds the LetterboxdFacts global that the concatenation above already defined.
function personalStageBundle(){
 const factsPreamble='const {database}=FilmPersonAuthority;const {PersonalGuardError,documentGuardsCondition,validateGuardStatements,STAGE_OPEN_SQL,STAGE_OPEN_GUARD_SQL,LID_OWNER_GUARD_SQL}=PersonalGuards;const {personalTouchStatements}=PersonalUpdated;';
 const routePreamble='const {database}=FilmPersonAuthority;const {writeObservation,publishFloor,readFilm,rowObservation}=PersonalFacts;const {guardsFromEnv,ALIAS_OWNER_GUARD_SQL}=PersonalGuards;';
 const withoutLoader=source=>source.replace("import fs from 'node:fs';\nimport vm from 'node:vm';\n",'').replace(/const retained=vm\.runInNewContext\([\s\S]*?\{crypto:globalThis\.crypto,TextEncoder\}\);/,'const retained=LetterboxdFacts;');
 const aggregatePreamble='const {database}=FilmPersonAuthority;const {deriveFilm,markerState}=PersonalFacts;const {sha256Hex}=Sha256Sync;';
 const exitsPreamble='const {database}=FilmPersonAuthority;const {markerState,STAGE_OPEN_SQL,PersonalFactsError}=PersonalFacts;';
 return scopedImports('src/personal-guards.js','PersonalGuards','',{extra:['PersonalGuardError']})+'\n'+scopedImports('src/personal-facts.js','PersonalFacts',factsPreamble,{transform:withoutLoader,extra:['PersonalFactsError','applyObservation','compareObservations','observe','validValue']})+'\n'+scopedImports('src/personal-consumer-exits.js','PersonalConsumerExits',exitsPreamble)+'\n'+scopedImports('src/personal-aggregate.js','PersonalAggregate',aggregatePreamble)+'\n'+scopedImports('src/personal-rating-history.js','PersonalRatingHistory','const {sha256Hex}=Sha256Sync;const {PERSONAL_AGGREGATE_SQL,personalReadFromRow}=PersonalAggregate;')+'\n'+scopedImports('src/personal-stage-a-route.js','PersonalStageA',routePreamble);
}
// Stage C routing is in the Worker and inert until stage C is open at its flip generation. personal-control.js loads the Diary
// classifier from letterboxd-diary-identity.js, so this bundle follows that module. The Worker binds LetterboxdDiaryIdentity.
function personalStageCBundle(){
 const withoutDiaryLoader=source=>source.replace("import fs from 'node:fs';\nimport vm from 'node:vm';\n",'').replace(/const retainedDiary=vm\.runInNewContext\([\s\S]*?\{crypto:globalThis\.crypto,TextEncoder,fetch:globalThis\.fetch\}\);/,'const retainedDiary=LetterboxdDiaryIdentity;');
 const controlPreamble='const {database}=FilmPersonAuthority;const {STAGE_OPEN_SQL,markerState,observe,validValue,compareObservations,rowObservation}=PersonalFacts;const {planAdmissionD1}=LetterboxdAdmissionD1;const {applyFailure,applyProgress,emptyBudget,BUDGET_CAPS,failureClass}=OrchestrationPolicy;';
 const routePreamble='const {database}=FilmPersonAuthority;const reasonKind=reasons=>LetterboxdIdentity.reasonKind(reasons);';
 return scopedImports('src/personal-control.js','PersonalControl',controlPreamble,{transform:withoutDiaryLoader,extra:['PersonalControlError']})+'\n'+scopedImports('src/personal-stage-c-route.js','PersonalStageC',routePreamble);
}
// Stage B routing is in the Worker and inert until stage B is open at its flip generation. personal-diary.js loads the
// retained Diary merge rules from letterboxd-diary.js, so this bundle follows that module. The Worker binds LetterboxdDiary.
// The offline cutover, freeze and import operators stay unbundled.
function personalStageBBundle(){
 const withoutDiaryLoader=source=>source.replace("import fs from 'node:fs';\nimport vm from 'node:vm';\n",'').replace(/const diarySource=fs\.readFileSync[\s\S]*?const \{keyRows,dayGroups,mergeRows,mergeCursor,emptyState\}=retainedDiary;/,'const {keyRows,dayGroups,mergeRows,mergeCursor,emptyState}=LetterboxdDiary;');
 const diaryPreamble='const {database}=FilmPersonAuthority;const {markerState,STAGE_OPEN_SQL,PersonalFactsError,validValue}=PersonalFacts;';
 const routePreamble='const {database}=FilmPersonAuthority;';
 return scopedImports('src/personal-diary.js','PersonalDiary',diaryPreamble,{transform:withoutDiaryLoader})+'\n'+scopedImports('src/personal-stage-b-route.js','PersonalStageB',routePreamble);
}
// Listing evidence, I2 consumers and the Stage A consumer route need WatchlistD1, so they are scoped after that module.
function personalConsumerBundle(){
 const listingPreamble='const {database}=FilmPersonAuthority;const {readListingCapability,guardOf,LISTING_CATALOGUE_SQL,listingObjectsExact}=WatchlistD1;';
 const consumersPreamble='const {database}=FilmPersonAuthority;const {deriveFilm,markerState,readFilms,PersonalFactsError,READ_MAX_FILMS}=PersonalFacts;const {everListed,readListingEvidenceState,EVER_LISTED_MAX_KEYS}=WatchlistListingEvidence;';
 const routePreamble='const {formerMovieIds,uncontestedFormerMovieIds}=FilmFormerIds;const {isRetiredHistoryClaim,retiredHistoryValues}=CanonicalCatalogReader;const {database,many,readAuthority}=FilmPersonAuthority;const {readFilm}=PersonalFacts;const {readPersonalConsumerAuthority,readPersonalConsumerTerms,readFindsPersonalExclusions,attachPersonalToEntries,diagnosticsRatingDisposition}=PersonalConsumers;';
 return scopedImports('src/watchlist-listing-evidence.js','WatchlistListingEvidence',listingPreamble)+'\n'+scopedImports('src/personal-consumers.js','PersonalConsumers',consumersPreamble)+'\n'+scopedImports('src/personal-consumer-route.js','PersonalConsumerRoute',routePreamble);
}
const DIST_FILES=['dist/server/index.js','dist/server/workflow-entry.js'];
const writeAtomic=(file,text)=>{const temp=file+'.'+process.pid+'.'+Date.now()+'.tmp';fs.writeFileSync(temp,text);fs.renameSync(temp,file);};
fs.mkdirSync('dist/server',{recursive:true});
// The Worker script, in order. One entry is one module; the entries are joined with a newline, and a preamble may only name scopes defined above it.
// To add a module, insert its own entry (ending with a comma) right after the last scope it needs, not at the end of the list, so that parallel PRs
// touch different lines and git merges them. A long preamble goes one `const {names}=Scope;` per line. Do not put two modules on one line.
writeAtomic('dist/server/index.js',[
 'const ASSETS='+JSON.stringify(assets)+';',
 'const FILM_TITLE_DICTIONARY='+fs.readFileSync('data/film-titles.json','utf8')+';',
 fs.readFileSync('src/domain/film-person.js','utf8'),
 fs.readFileSync('src/domain/film-title-review.js','utf8'),
 fs.readFileSync('src/domain/person-name-review.js','utf8'),
 fs.readFileSync('src/domain/tmdb-tv-identity.js','utf8'),
 fs.readFileSync('src/domain/prediction-versions.js','utf8'),
 fs.readFileSync('src/domain/film-history.js','utf8'),
 fs.readFileSync('src/domain/profile-impact.js','utf8'),
 fs.readFileSync('src/domain/prediction-compatibility.js','utf8'),
 fs.readFileSync('src/domain/fingerprint-compatibility.js','utf8'),
 fs.readFileSync('src/domain/scored-resolution.js','utf8'),
 fs.readFileSync('src/domain/resolution-acceptance.js','utf8'),
 scoped('src/upstream-cooldown.js','UpstreamCooldown'),
 fs.readFileSync('src/sources.js','utf8'),
 fs.readFileSync('src/ratings-seed.js','utf8'),
 scopedEpgPriority(),
 scoped('src/domain/discovery-observation-index.js','DiscoveryIndex'),
 scoped('src/published-epg.js','PublishedEpg'),
 // ADR 0333: the airing context the EPG scan keeps for a later correction of a title match.
 scoped('src/airing-context.js','AiringContext'),
 // ADR 0315: the stored summary of display counts.
 scoped('src/display-counts.js','DisplayCounts'),
 // ADR 0291 amendment 5: the owner-edited settings, read by the EPG fetch, the notification pass and the settings page.
 scoped('src/owner-settings.js','OwnerSettings'),
 scoped('src/film-person-authority.js','FilmPersonAuthority'),
 // AIR-1272 / ADR 0322: the shared rarity rules and the one rarity reader of the API and MCP answers.
 scopedImports('src/airing-rarity.js','AiringRarity','const {madridDayKey,madridInstant}=OrchestrationPolicy;'),
 // ADR 0333: the owner's correction of the title match of one airing; publication, the completed read and Discovery reach it late by name.
 scopedImports('src/airing-choice.js','AiringChoice'),
 scopedImports('src/airing-correction.js','AiringCorrection','const {airingTablesPresent}=AiringContext;\nconst {rarityTablesPresent}=AiringRarity;\nconst {memberLids,offeredFilms,presentableFilms}=AiringChoice;'),
 scopedImports('src/airing-rarity-read.js','AiringRarityRead','const {database}=FilmPersonAuthority;\n'+
  'const {RARITY_ARCHIVE_MS,RARITY_KEPT_DAYS,RARITY_MAX_DAYS,RARITY_WINDOW_DAYS,parseDays,rareFilterSql,readFilmRarity,readRarityReliability,windowFirstDay}=AiringRarity;'),
// ADR 0311 (AIR-1195): the removed Films, read by search, the film page and the merge.
 scoped('src/film-former-ids.js','FilmFormerIds'),
// AIR-1302: former TMDB movie ids, read by the catalog reader, the history, the Film page and the Personal consumer route.
 scopedImports('src/film-removal.js','FilmRemoval','const {database,many}=FilmPersonAuthority;',{extra:['notRemoved','removalAware']}),
// AIR-1157 (ADR 0303): the owner's pause of background work, one two-row read before any background start.
 scoped('src/background-pause.js','BackgroundPause'),
 scoped('src/background-run.js','BackgroundRun'),
 // AIR-1184 (ADR 0309): the trigger-maintained Person counts of the footer.
 scopedImports('src/person-footer-counts.js','PersonFooterCounts','const {database}=FilmPersonAuthority;'),
 // AIR-1035: film.personal_updated_at; the writers below use it.
 scopedImports('src/personal-updated.js','PersonalUpdated','const {database}=FilmPersonAuthority;'),
 // ADR 0285: the «Особо жду» preference; canonical-mutations (merge) and letterboxd-facts (manual mark) below use it.
 scopedImports('src/channel-favourites.js','ChannelFavourites','const {database}=FilmPersonAuthority;'),
 scoped('src/collection-merge.js','CollectionMerge'),
 scopedImports('src/film-anticipation.js','FilmAnticipation','const {database,many,one}=FilmPersonAuthority;\nconst madridDayKey=(...args)=>OrchestrationPolicy.madridDayKey(...args);'),
 scopedImports('src/prediction-lid-only-exclusion.js','PredictionLidOnly','const {database,failed,many}=FilmPersonAuthority;'),
 scoped('src/catalog-enrichment-plan.js','CatalogEnrichmentPlan'),
 scopedImports('src/event-authority.js','EventAuthority','const {database,failed,one,many}=FilmPersonAuthority;'),
 scopedImports('src/event-record-store.js','EventRecordStore','const {requireD1Route,d1BatchCondition,legacyBatchCondition,fenceStatement,FENCE_VIOLATION}=EventAuthority;'),
 scopedImports('src/anticipation-events.js','AnticipationEvents','const {database}=FilmPersonAuthority;\nconst {eventWitnessStatements,planEventInsert,publishEvent}=EventRecordStore;\nconst {anticipationChangeStatement,clearAnticipation,clearInertAnticipation,listAnticipated,readAnticipation}=FilmAnticipation;\nconst {personalTouchStatements,touchFilm}=PersonalUpdated;'),
 scopedImports('src/event-legacy-shape.js','EventLegacyShape',''),
 scopedImports('src/event-record-reader.js','EventRecordReader','const {eventRecordSchemaVerdict,PROBE_SQL,INLINE_MAX_REFS}=EventRecordStore;\n'+
  'const {requireD1Route}=EventAuthority;'),
 scopedImports('src/events-per-tick-cohort.js','EventsPerTickCohort',''),
 scopedImports('src/event-history-import.js','EventHistoryImport','const {readEventAuthority,eventRoute,legacyBatchCondition,fenceStatement,FENCE_VIOLATION}=EventAuthority;\n'+
  'const {legacyShape}=EventLegacyShape;\n'+
  'const {CLASS:COHORT_CLASS,EVENT_TYPE:COHORT_EVENT_TYPE,classifyObject:classifyCohortObject}=EventsPerTickCohort;\n'+
  'const {PHASE_RANK,INLINE_MAX_REFS,INLINE_MAX_SOURCES,INLINE_MAX_DETAILS_BYTES,FIELD_BYTES,REFS_PER_STATEMENT,archiveSortKey,digestOf,eventBody,eventOccurredAt,publishEvent,readEvent,validateEvent,validateEventStaged}=EventRecordStore;'),
 scopedImports('src/event-reference-d1.js','EventReferenceD1','const {requireD1Route}=EventAuthority;\n'+
  'const {PROBE_SQL,eventRecordSchemaVerdict,eventOccurredAt,legacyKeyOf,publishEvent,readEvent}=EventRecordStore;'),
 scopedImports('src/catalog-enrichment-store.js','CatalogEnrichmentStore','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {controlGuard,leaseGuard,tvAnchorSql}=CatalogEnrichmentPlan;\n'),
 scoped('src/canonical-producer-fence.js','ProducerFence'),
 scopedImports('src/film-metadata-provenance.js','FilmMetadataProvenance','const {failed,many,one}=FilmPersonAuthority;\n'+
  'const {computeAnchors,anchorSetGuard,canonicalJson}=CatalogEnrichmentPlan;'),
 scopedImports('src/canonical-person-key.js','PersonKeys','const {database,failed,many,one}=FilmPersonAuthority;'),
 scopedImports('src/canonical-person-shadow.js','PersonShadow','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const canonicalPersons=(...args)=>PersonIdentity.canonicalPersons(...args);\n'+
  'const {OBTAINED,claimsOfKeys,claimsOfList,isNativeRow,nativeKeyOf,normalizeShadowRecords,readPersonSchema,recordWriteStatements,typedLegacyKey,validKey}=PersonKeys;'),
 scoped('src/film-title-policy.js','FilmTitlePolicy'),
 scoped('src/canonical-digest.js','CanonicalDigest'),
 scopedImports('src/localization-resolution.js','LocalizationResolution','const {assertWritable,database,failed,many,readAuthority,readSource}=FilmPersonAuthority;\n'+
  'const {FILM_TITLE_POLICY,ACTIVE_FILM_TITLE_POLICY,filmTitlePolicyName,knownFilmTitlePolicy}=FilmTitlePolicy;'),
 scopedImports('src/film-owner-evidence.js','FilmOwnerEvidence','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {ownerCandidatesFromEntries}=LocalizationResolution;\n'+
  'const {digestOf}=CanonicalDigest;'),
 scoped('src/domain/film-search.js','FilmSearch'),
 scopedImports('src/domain/film-search-index.js','FilmSearchIndex','const {normalizeFilmSearchText}=FilmSearch;'),
 scoped('src/domain/person-name-policy.js','PersonNamePolicy'),
 scopedImports('src/domain/canonical-person-read-model.js','CanonicalPersonReadModel','const {candidateOfFact,compareCandidates,displayable,evidenceOf,rankOf,tierOf}=PersonNamePolicy;'),
 scopedImports('src/domain/person-search-index.js','PersonSearchIndex','const {normalizeFilmSearchText}=FilmSearch;'),
 scopedImports('src/person-search-index-writer.js','PersonSearchIndexWriter','const {failed,many,PERSON_NAME_RULES_VERSION,personNameTablePresent}=FilmPersonAuthority;\n'+
  'const {PERSON_SEARCH_MAX_NAMES,buildPersonSearchRows,planPersonSearchReplace}=PersonSearchIndex;\n'+
  'const {groupOfFact,nameFactOf,originalName,preferredName}=CanonicalPersonReadModel;\n'+
  'const {declaredLanguage}=LocalizationResolution;'),
 scopedImports('src/film-search-index-writer.js','FilmSearchIndexWriter','const {many,one}=FilmPersonAuthority;\n'+
  'const {buildFilmSearchRows,filmSearchUnitExact,planFilmSearchKeepConditions,planFilmSearchReplace,planFilmSearchReplaceMany,D1_MAX_BOUND_PARAMETERS,D1_MAX_ROW_BYTES,D1_MAX_STATEMENT_BYTES}=FilmSearchIndex;\n'+
  'const {ACTIVE_FILM_TITLE_POLICY,FILM_TITLE_POLICY}=FilmTitlePolicy;'),
 scopedImports('src/film-search-index-unit.js','FilmSearchIndexUnit','const {database,failed,many,readAuthority}=FilmPersonAuthority;\n'+
  'const {filmSearchIndexSchemaState,isMergedRowOverflow,mergedNameStatements,nameInputsAfter,planFilmIndexMaintained,planFilmIndexRemoval,planFilmIndexUnitsPacked,readFilmNameInputs,readFilmSearchStoredUnit}=FilmSearchIndexWriter;\n'+
  'const {localizationInputsFromRows,ownerCandidatesFromEntries,resolveFilmTitle}=LocalizationResolution;\n'+
  'const {EVIDENCE_PROOF_EDGES,EVIDENCE_PROOF_LINKS,EVIDENCE_READ_IDS,EVIDENCE_READ_PAGE,ownerEvidenceStatements,readOwnerReviewToken}=FilmOwnerEvidence;'),
 scopedImports('src/film-discovery-order.js','FilmDiscoveryOrder','const {database,failed,many,one}=FilmPersonAuthority;\nconst {digestOf}=CanonicalDigest;'),
 scopedImports('src/canonical-mutations.js','CanonicalMutations','const {removedFilmIds}=FilmRemoval;\n'+'const {assertWritable,database,dropGateReuse,failed,many,one,readAuthority,readBatch,readWriterGate}=FilmPersonAuthority;\n'+
  'const {bindProducerFence,fenceStatements}=ProducerFence;\n'+
  'const {readControl,reconcileMetadata}=FilmMetadataProvenance;\n'+
  'const {mergeIndexRefusal,planFilmSearchIndexUnit,planFilmSearchMergeUnit}=FilmSearchIndexUnit;\n'+
  'const {assertNoCreditConflict,creditShadowStatements,mergeFilmShadowStatements,personShadowStatements,plannedHolderOf,readCreditAdmissionModel,readShadowPlan,shadowAliasRowsOf}=PersonShadow;\n'+
  'const {personSearchIndexPresent,personSearchIndexUnplanned,planPersonSearchMaintenance}=PersonSearchIndexWriter;\n'+
  'const {discoveryOrderMergeStatement}=FilmDiscoveryOrder;\n'+
  'const {anticipationMergeStatements}=FilmAnticipation;const {collectionMergeStatements}=CollectionMerge;const {personalMergeStatements}=PersonalUpdated;'),
 scopedImports('src/letterboxd-admission-authority.js','LetterboxdAdmissionAuthority','const {database,failed,one}=FilmPersonAuthority;'),
 scopedPersonSearchOperator(),
 scopedImports('src/canonical-receipt-measure.js','CanonicalReceiptMeasure','const {failed,many,one}=FilmPersonAuthority;\nconst {fenced}=CanonicalMutations;'),
 scopedImports('src/canonical-receipts.js','CanonicalReceipts','const {assertWritable,database,dropGateReuse,failed,many,one,readAuthority,readWriterGate,reuseSchemaFact}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {isMeasuredScope,measureSchemaPresent,settledMeasure}=CanonicalReceiptMeasure;\n'+
  'const {canonicalJson,digestOf}=CanonicalDigest;'),
 scopedIdentityEvidence(),
 scopedDiscoveryAuthority(),
 scopedImports('src/discovery-event-visibility-d1.js','DiscoveryEventVisibilityD1','const {discoveryEventOfD1,publishDiscoveryEventD1}=EventReferenceD1;\n'+
  'const {admissionDigest,discoveryPlan,publishEvent,readEvent,validateEvent}=EventRecordStore;\n'+
  'const {planWorkflowWitness,readWorkflow,writeWorkflow}=DiscoveryAuthority;\n'+
  'const {requireD1Route}=EventAuthority;'),
 scopedImports('src/localization-sources.js','LocalizationSources','const {assertWritable,database,failed,many,one,readAuthority}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {planFilmSearchIndexUnit}=FilmSearchIndexUnit;\n'+
  'const {personSearchIndexPresent,planPersonSearchMaintenance}=PersonSearchIndexWriter;\n'+
  'const {LOCALIZATION_SOURCE_CAP,LOCALIZATION_READ_CHUNK,AUTOMATIC_SOURCE_ORDER,POLICY_FIXED_ORDER,POLICY_FILM_RUSSIAN_FIRST,declaredLanguage,OWNER_PROJECTION,isOwnerProjection,resolveLocalization,resolveFilmTitle,ownerCandidatesFromEntries,localizationInputsFromRows,loadLocalizationInputs,readLocalization,compareLocalization,TABLE,checkAutomatic,instant,parse,present,stable}=LocalizationResolution;'),
 scoped('src/title-source-carrier.js','TitleSourceCarrier'),
 scopedImports('src/canonical-film-writers.js','CanonicalFilmWriters','const {assertWritable,database,failed,many,one,readAuthority,readBatch,readWriterGate}=FilmPersonAuthority;\n'+
  'const {fenced,metadataLocked,MUTATION_STATEMENT_CAP}=CanonicalMutations;\n'+
  'const {resolveFilmTitle}=LocalizationSources;\n'+
  'const {planMetadataClear,planMetadataProvenance,readProvenance,emptyCounts}=FilmMetadataProvenance;\n'+
  'const {planFilmSearchIndexUnit}=FilmSearchIndexUnit;\n'+
  'const {personalTouchStatements}=PersonalUpdated;\n'+
  'const {attemptGenCapability,bumpFor,epgLineageOf,isMeasuredScope,measuredColumns,measuredTail,unmeasuredColumns}=CanonicalReceiptMeasure;\n'+
  'const {TITLE_SOURCE_ORDER,readTitleSource,titleSourceValueBound,sameTitleSourceCarrier}=TitleSourceCarrier;'),
 scopedImports('src/film-localization-projection.js','FilmLocalizationProjection','const {assertWritable,database,failed,many,one,readAuthority}=FilmPersonAuthority;\n'+
  'const {fenced,MUTATION_STATEMENT_CAP}=CanonicalMutations;\n'+
  'const {planFilmSearchIndexUnit}=FilmSearchIndexUnit;\n'+
  'const {FILM_TITLE_POLICY,ACTIVE_FILM_TITLE_POLICY,filmTitleResolverIdentity,filmTitlePolicyOfIdentity}=FilmTitlePolicy;\n'+
  'const {OWNER_PROJECTION,isOwnerProjection,ownerCandidatesFromEntries,resolveLocalization}=LocalizationSources;\n'+
  'const {canonicalJson,digestOf}=CanonicalReceipts;\n'+
  'const {PROJECTION_OWNER_ENTRY_CAP,PROJECTION_REDIRECT_DEPTH,PROJECTION_ANCESTOR_CAP,readOwnerReviewToken,ownerTokenStatements:ownerEvidenceTokenStatements}=FilmOwnerEvidence;\n'+
  'const {LOCALIZATION_ROW,readFilmSnapshot}=CanonicalFilmWriters;'),
 scopedImports('src/film-localization-reconciler.js','FilmLocalizationReconciler','const {assertWritable,database,failed,many,one,readAuthority,readBatch,readWriterGate}=FilmPersonAuthority;\n'+
  'const {fenced,MUTATION_STATEMENT_CAP}=CanonicalMutations;\n'+
  'const {canonicalJson,defineOperation,digestOf,readReceipt,receiptedWrite,requestIdOf}=CanonicalReceipts;\n'+
  'const {PROJECTION_RESOLVER,PROJECTION_UPSERT,legacyCandidate,ownerTokenStatements,projectionInputs,projectionOf,readOwnerReviewToken}=FilmLocalizationProjection;\n'+
  'const {LOCALIZATION_ROW,readLocalizationSnapshot}=CanonicalFilmWriters;\n'+
  'const {planFilmSearchIndexUnit}=FilmSearchIndexUnit;\n'+
  'const {FILM_ALIAS_SQL,filmSearchIndexSchemaState,filmSearchIndexSchemaStateOnce}=FilmSearchIndexWriter;\n'+
  'const {planFilmSearchReplace}=FilmSearchIndex;\n'+
  'const {ACTIVE_FILM_TITLE_POLICY,FILM_TITLE_POLICY,FILM_TITLE_POLICY_RUSSIAN_FIRST,filmTitlePolicyId,filmTitlePolicyOfIdentity,filmTitleResolverIdentity}=FilmTitlePolicy;\n'+
  'const {declaredLanguage}=LocalizationSources;'),
 scopedImports('src/canonical-writer-route.js','CanonicalWriterRoute','const {assertWritable,failed,readRouteGate}=FilmPersonAuthority;'),
 scopedImports('src/canonical-producer-adapters.js','CanonicalProducerAdapters','const {failed}=FilmPersonAuthority;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const {RECONCILE_LIMIT_MAX,RETRY_POLICY,defineOperation,digestOf,readReceipt,receiptedWrite,reconcileReceipts,requestIdOf}=CanonicalReceipts;\n'+
  'const {planFilmFacts,readFilmSnapshot,writeFilmFacts}=CanonicalFilmWriters;\n'+
  'const {PROJECTION_RESOLVER,filmLocalizationProjectionState,planFilmLocalizationProjection,projectionInputs,readOwnerReviewToken,witnessOf,writeFilmLocalizationProjection}=FilmLocalizationProjection;'),
 scopedImports('src/canonical-person-state.js','CanonicalPersonState','const {assertWritable,database,failed,many,one,readAuthority}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {mirroredAliasRows,readMirroredAliasRows,plannedHolderOf,readShadowPlan,stateShadowStatements}=PersonShadow;\n'+
  'const {personSearchIndexPresent,personSearchIndexUnplanned,planPersonSearchMaintenance}=PersonSearchIndexWriter;'),
 scopedImports('src/canonical-person-adapters.js','CanonicalPersonAdapters','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const {RETRY_POLICY,defineOperation,digestOf,receiptedWrite}=CanonicalReceipts;\n'+
  'const {readPersonStatePlan,recordPersonState}=CanonicalPersonState;\n'+
  'const {mutateFilm}=CanonicalMutations;\n'+
  'const {SOURCE_CHANGED,producerRequestId}=CanonicalProducerAdapters;'),
 scopedImports('src/canonical-person-mutation-producer.js','CanonicalPersonMutation','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const {RETRY_POLICY,defineOperation,digestOf,receiptedWrite}=CanonicalReceipts;\n'+
  'const {mutatePerson}=CanonicalMutations;\n'+
  'const {plannedHolderOf,readShadowPlan}=PersonShadow;\n'+
  'const {SOURCE_CHANGED,producerRequestId}=CanonicalProducerAdapters;\n'+
  'const {CONTENT_REFUSALS}=CanonicalPersonAdapters;'),
 scopedImports('src/canonical-producer-run.js','CanonicalProducerRun','const {RETRY_POLICY,backoffMs,canonicalJson,digestOf}=CanonicalReceipts;'),
 scopedImports('src/canonical-epg-producer.js','CanonicalEpgProducer','const {failed}=FilmPersonAuthority;\n'+
  'const {FILM_FACTS_OPERATION,applyFilmFacts,filmFactsOperation,producerRequestId,producerRouteOpen,reconcileOwnOrigin,resolveReleaseInput}=CanonicalProducerAdapters;'),
 scopedImports('src/canonical-epg-person-producer.js','CanonicalEpgPersonProducer','const {failed}=FilmPersonAuthority;\n'+
  'const {EPG_ORIGIN,EPG_UNIT_HARD_CAP,EPG_UNIT_LIMIT_DEFAULT,epgEvent,epgReplan,epgUnitCap}=CanonicalEpgProducer;\n'+
  'const {FILM_FACTS_OPERATION,filmFactsOperation,producerRequestId,producerRouteOpen,reconcileOwnOrigin}=CanonicalProducerAdapters;\n'+
  'const {PERSON_MUTATION_OPERATION,applyPersonMutation,personMutationContent,personMutationOperation}=CanonicalPersonMutation;\n'+
  'const {APPLY_UNIT:ADAPTER_APPLY,CREDITS_PER_UNIT_MAX,FILM_CREDITS_OPERATION,PERSON_STATE_OPERATION,filmCreditsContent,personStateContent,unitOperation}=CanonicalPersonAdapters;'),
 scopedImports('src/canonical-dictionary-producer.js','CanonicalDictionaryProducer','const {failed}=FilmPersonAuthority;\n'+
  'const {applyFilmFacts,digestOf,filmFactsOperation,producerRequestId,producerRouteOpen,readFilmSnapshot,reconcileOwnOrigin,FILM_FACTS_OPERATION}=CanonicalProducerAdapters;'),
 scopedImports('src/canonical-producer-events.js','CanonicalProducerEvents','const {PROOF_GATED_CODE,IDENTITY_RESTART_CAP}=ProducerFence;\n'+
  'const {lineageProvenanceSql}=CanonicalReceiptMeasure;\n'+
  'const {publishEvent}=EventRecordStore;\n'+
  'const {readEventAuthority,eventRoute,withLegacyEventWrite}=EventAuthority;'),
 scopedImports('src/canonical-producer-telemetry.js','CanonicalProducerTelemetry','const {ledgerStateOf}=ProducerFence;'),
 scopedImports('src/canonical-producer-chain.js','CanonicalProducerChain','const {database,failed,many,one,readAuthority}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const {recordLeaseRenewal,CHAIN_BOUNDARY_MARGIN_MS,CHAIN_CLAIM_WINDOW_MS,CHAIN_EPOCH_CAP,CHAIN_LEASE_MS,CHAIN_PROGRESS_RELAUNCH_CAP,CHAIN_QUIET_MS,CHAIN_REBASE_CAP,CHAIN_RECOVERY_ATTEMPT_CAP,CHAIN_RECOVERY_WINDOW_MS,fenceStatements,producerInstanceId,recoveryBackoffMs,recoveryClassOf,requireFence,PROOF_GATED_CODE,snapshotLabel,proofGatedRecoverable,LEDGER_PROBE_SQL,ledgerStateOf,epochAdmitted,producerDue,leaseExpired}=ProducerFence;\n'+
  'const {IN_FLIGHT_STATES,outcomeId,outcomeInsert,stopRecovery}=CanonicalProducerEvents;'),
 scopedImports('src/canonical-producer-store.js','CanonicalProducerStore','const {database,failed,many,one,readAuthority}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const {LIVE_STATES,NO_STRIKE,ORIGINS,PRODUCER_PLAN_VERSION,TERMINAL_STATES,canTransition,keyOfRow,mintDictionaryVersion,resumeDecision}=CanonicalProducerRun;\n'+
  'const {recordLeaseRenewal,fenceStatements}=ProducerFence;\n'+
  'const {completeChainStatements,leaseRenewStatements,passedOutcomeStatements,readChain}=CanonicalProducerChain;'),
 scoped('src/canonical-producer-required-children.js','CanonicalProducerRequiredChildren'),
 scopedImports('src/canonical-producer-driver.js','CanonicalProducerDriver','const {emitEpgFilmCredits,planPersonUnitsForIdentity}=CanonicalProducerRequiredChildren;\n'+
  'const {EPG_UNIT_HARD_CAP,applyEpgUnits,epgEvent,planEpgUnitsWithRefusals}=CanonicalEpgProducer;\n'+
  'const {applyEpgPersonUnits,planEpgPersonUnitsWithRefusals,reconcileEpgRun}=CanonicalEpgPersonProducer;\n'+
  'const {applyDictionaryUnits,planDictionaryUnits}=CanonicalDictionaryProducer;\n'+
  'const {FILM_FACTS_OPERATION,digestOf,filmFactsDigest,producerRouteOpen,resolveReleaseInput}=CanonicalProducerAdapters;\n'+
  'const {PERSON_MUTATION_OPERATION,personMutationDigest}=CanonicalPersonMutation;\n'+
  'const {FILM_CREDITS_OPERATION,PERSON_STATE_OPERATION,unitDigest}=CanonicalPersonAdapters;\n'+
  'const {CLASS,afterRetry,keyOfRow,buildPlanEntries,canonicalFreshness,classOfCode,classifyProducerError,dictionaryUnitDigest,failureWrite,ownerReviewGuard,planFingerprint,prereqStamp,resumeIndex,retryDecision,strikeStep}=CanonicalProducerRun;\n'+
  'const {DUE_LIMIT_MAX,SLICE_STATEMENT_CAP,commitPassComplete,commitResume,commitSlice,commitStop,commitStrike,dueResults,earlierLiveResults,epgRunForGeneration,liveCoverageObligations,liveMembershipCount,liveResult,liveRunResults,mintDictionaryRun,openEpgRun,settleResult,updateResult}=CanonicalProducerStore;'),
 scopedImports('src/canonical-producer-workflow.js','CanonicalProducerWorkflow','const {ownerRunEnv,parkWhileHeld}=BackgroundPause;\n'+'const {EPG_FILM_METADATA_RETIRED,childKindBlocksIdentitySettle,emitEpgFilmCredits,planPersonUnitsForIdentity}=CanonicalProducerRequiredChildren;\n'+
  'const {sourceNameAliases}=CanonicalPersonMutation;\n'+
  'const {database,failed,many,one,readAuthority}=FilmPersonAuthority;\n'+
  'const {readDocument,readMembers,readAuthority:readPublished}=PublishedEpg;\n'+
  'const {buildEpgPlan,runEpgProducerPass,retryEpgProducerResults,readCanonicalFreshness,classifyProducerError,createCauseRecorder,diagnoseFailure,interpretApply}=CanonicalProducerDriver;\n'+
  'const {reconcileEpgRun,applyEpgPersonUnits,planEpgPersonUnitsWithRefusals}=CanonicalEpgPersonProducer;\n'+
  'const {applyEpgUnits,planEpgUnitsWithRefusals,epgEvent}=CanonicalEpgProducer;\n'+
  'const {CHAIN_BOUNDARY_MARGIN_MS,CHAIN_CREATE_ATTEMPTS,CHAIN_FLOOR_D1_CALLS,CHAIN_FLOOR_D1_STATEMENTS,CHAIN_LEASE_MS,CHAIN_MAX_SLICES,CHAIN_QUIET_MS,CHAIN_REBASE_CAP,CHAIN_SLICE_DEADLINE_MS,CHAIN_SLICE_SIZE,successorDecision,operationCost,admitOperation,leaseRemainingMs,snapshotLabel,generationOrder,producerInstanceId,requireFence,proofGatedRecoverable,ledgerStateOf,recoveryClassOf,producerNotBefore,handoffAdmission,leaseExpired,STOP_TRIES,READBACK_MAX,REPLAY_TRIES,REPLAY_READS,FINALIZER_READS}=ProducerFence;\n'+
  'const {drainOutcomes,outcomeId,readOutcomeSchema,readOutcomeSchemaDetail}=CanonicalProducerEvents;\n'+
  'const {recoveryTransitionEvent,streakNoticeEvent,claimEvent,epochEndEvent,emitTelemetry,newProgress,noteSlice}=CanonicalProducerTelemetry;\n'+
  'const {claimChain,completeChain,handoffChain,launchChain,listNonterminalChains,markWorkEntered,parseReleasePin,pinChainReleases,renewChainLease,readChain,readChainRun,rebaseChain,recordHeldOutcome,recoverChain,recoverIdentityChain,IDENTITY_RECOVERY_CODE,relaunchChain,reopenChain,reopenRepairChain,completeRepairChain,stopChain,publishedGuards,supersedeChain,takeoverChain,yieldChain}=CanonicalProducerChain;\n'+
  'const {epgRunForGeneration,liveFilmIdentityResults,settleResult,unitResultColumnProbe}=CanonicalProducerStore;\n'+
  'const composeOwedPass=(...a)=>CanonicalProducerOwedStage.composeOwedPass(...a);\n'+
  'const owedRetryBindings=(...a)=>CanonicalProducerOwedStage.owedRetryBindings(...a);'),
 scopedImports('src/canonical-producer-admission-handoff.js','CanonicalProducerAdmissionHandoff','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {movieOf,resolveSourceIdentitiesEach}=CanonicalProducerWorkflow;\n'+
  'const {LIVE_FILM_FACTS_UNIT_CLAUSE,commitPassComplete,commitSlice,commitStop,liveResult,liveRunFilmFactsCount,liveRunResults,readResult,settleResult}=CanonicalProducerStore;\n'+
  'const {failureWrite}=CanonicalProducerRun;\n'+
  'const {digestOf}=CanonicalReceipts;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const reconcileDiscoveryMovie=(...args)=>DiscoveryUnifiedAdmission.reconcileDiscoveryMovie(...args);\n'+
  'const {applyFilmFacts}=CanonicalProducerAdapters;\n'+
  'const {readAuthority:readPublished}=PublishedEpg;\n'+
  'const {snapshotLabel}=ProducerFence;'),
 scopedImports('src/canonical-producer-owed-stage.js','CanonicalProducerOwedStage','const {database,failed,many}=FilmPersonAuthority;\n'+
  'const {earlierLiveResults,liveRunResults,readRun,settleResult,successorCoverageGuard}=CanonicalProducerStore;\n'+
  'const {movieOf,drainEpgReceipts}=CanonicalProducerWorkflow;\n'+
  'const {SYSTEMIC,OWED_CODE,OWED_LIVE_PAGE,owedShape,owedSourceOf,selectOwedAdmission,watchCandidates,handoffOwed,recoverOwedAdmission,resumeOwedFacts}=CanonicalProducerAdmissionHandoff;'),
 scopedImports('src/canonical-metadata-sync-producer.js','CanonicalMetadataSync','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const {RETRY_POLICY,defineOperation,digestOf,operationRegistry,receiptedWrite}=CanonicalReceipts;\n'+
  'const {planFilmFacts,readFilmSnapshot,writeFilmFacts}=CanonicalFilmWriters;\n'+
  'const {PROJECTION_RESOLVER,filmLocalizationProjectionState,planFilmLocalizationProjection,projectionInputs,readOwnerReviewToken,witnessOf,writeFilmLocalizationProjection}=FilmLocalizationProjection;\n'+
  'const {INLINE_RECONCILE_LIMIT,SOURCE_CHANGED,filmFactsContent,producerRequestId,producerRouteOpen,reconcileOwnOrigin}=CanonicalProducerAdapters;\n'+
  'const {compareLocalization,loadLocalizationInputs,recordLocalizationSources,resolveLocalization,resolveFilmTitle}=LocalizationSources;\n'+
  'const {planConflicts,recordLocalizationConflicts}=CanonicalPersonState;\n'+
  'const {filmTitlePolicyOfIdentity,filmTitleResolverIdentity}=FilmTitlePolicy;'),
 scopedImports('src/canonical-discovery-admission-producer.js','CanonicalDiscoveryAdmission','const {RETRY_POLICY,defineOperation,digestOf,operationRegistry,receiptedWrite}=CanonicalReceipts;\n'+
  'const {reconcileOwnOrigin,SOURCE_CHANGED,producerRequestId}=CanonicalProducerAdapters;\n'+
  'const {mutateFilm}=CanonicalMutations;\n'+
  'const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const {applyFilmLocalizationProjection,filmLocalizationProjectionOperation}=CanonicalMetadataSync;\n'+
  'const {readProjectionInputs}=FilmLocalizationProjection;\n'+
  'const reconcileDiscoveryMovie=(...args)=>DiscoveryUnifiedAdmission.reconcileDiscoveryMovie(...args);\n'+
  'const reconcileDiscoveryMovies=(...args)=>DiscoveryUnifiedAdmission.reconcileDiscoveryMovies(...args);'),
 scopedImports('src/person-path.js','PersonPath','const {database,many,PERSON_ORIGINAL_SQL,PERSON_NAME_RULES_VERSION,personNameTablePresent}=FilmPersonAuthority;\n'+
  'const {nativeIdSql}=PersonKeys;\n'+
  'const {originalName,foldName}=CanonicalPersonReadModel;'),
 scopedImports('src/canonical-person-reader.js','CanonicalPersonReader','const {createGateReuse,database,failed,many,one,readAuthority,readServedMarker}=FilmPersonAuthority;\n'+
  'const {externalIdProjection,holderSql,nativeKeyOf,readPersonSchema,resolvePersonId,SCHEMES,validKey}=PersonKeys;\n'+
  'const {declaredLanguage}=LocalizationSources;\n'+
  'const {decodeCursor,encodeCursor,effectivePortrait,mergeFilmIds,membershipDigest,nameFactOf,originalName,pageLimit,PAGE_MAX_LIMIT,preferredName,projectAliases,ROLES,topNameFact}=CanonicalPersonReadModel;',{transform:source=>source.replace(/^export \{PAGE_MAX_LIMIT as FILMOGRAPHY_MAX_LIMIT\};\r?\n/m,'')}),
 scopedReplacing('src/canonical-catalog-reader.js','CanonicalCatalogReader','const {CANONICAL_CAST_FACTS_SQL,CANONICAL_CAST_ROWS_SQL,canonicalCastFacts,canonicalCastSelection,CREDIT_SELECTION_SQL,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,CREDIT_SELECTION_NAMELESS_SQL,PERSON_STORED_HOLDERS_SQL,fillCreditNames,personNameTablePresent,storedCreditSelection,database,failed,many,one,readAuthority,readBatch,readServedMarker,readSource}=FilmPersonAuthority;\n'+
  'const {resolvePersonId}=PersonKeys;\n'+
  'const {replacedMovieSuccessor}=FilmFormerIds;\n'+
  'const {declaredLanguage}=LocalizationSources;\n'+
  'const {canonicalCreditName,dictionaryNameStatus}=CanonicalPersonReadModel;\n'+
  'const {FILMOGRAPHY_MAX_LIMIT,readCanonicalPerson,readPersonFilmography}=CanonicalPersonReader;\n'),
 scopedImports('src/canonical-read-model.js','CanonicalReadModel','const {database,failed,many,readAuthority,readServedMarker,readSource}=FilmPersonAuthority;\n'+
  'const {FILM_TITLE_POLICY,filmTitlePolicyId,ACTIVE_FILM_TITLE_POLICY}=FilmTitlePolicy;\n'+
  'const {loadLocalizationInputs,localizationInputsFromRows,ownerCandidatesFromEntries,resolveLocalization,resolveFilmTitle}=LocalizationSources;\n'+
  'const {catalogReaderGate}=CanonicalCatalogReader;'),
 scoped('src/domain/letterboxd-lid-only-digest.js','LetterboxdLidOnlyDigest'),
 scopedImports('src/film-admission.js','CanonicalFilmAdmission','const {assertWritable,database,failed,many,one,readAuthority}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {ADMISSION_READ_CHUNK,loadAdmissionRows,readAdmissions}=CanonicalCatalogReader;\n'+
  'const {admissionClosedError,admissionRoute,authorityAssertion,d1BatchCondition,legacyBatchCondition,readAdmissionAuthority}=LetterboxdAdmissionAuthority;\n'+
  'const {evidenceInsertStatement}=IdentityEvidence;\n'+
  'const {planFilmSearchIndexUnit}=FilmSearchIndexUnit;\n'+
  'const {LID_ONLY_PROOF_VERSION,lidOnlyProofDigest,normalizeFilmUrl}=LetterboxdLidOnlyDigest;'),
 scopedImports('src/canonical-rated-admission-producer.js','CanonicalRatedAdmission','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {RETRY_POLICY,defineOperation,digestOf,operationRegistry,receiptedWrite}=CanonicalReceipts;\n'+
  'const {INLINE_RECONCILE_LIMIT,SOURCE_CHANGED,producerRequestId,producerRouteOpen,reconcileOwnOrigin}=CanonicalProducerAdapters;\n'+
  'const {admitRatedFilm,advanceRetentionWatermark,readRetentionWatermark,retainFilm,verifiedAdmission,resolveAdmissionFilm,RATED_RECEIPT_KEY}=CanonicalFilmAdmission;\n'+
  'const {admissionClosedError,admissionRoute,readAdmissionAuthority}=LetterboxdAdmissionAuthority;'),
 fs.readFileSync('src/discovery.js','utf8'),
 scopedImports('src/receipt-operation-key.js','ReceiptOperationKey','const {assertWritable,database,failed,many,one,readAuthority}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {RETRY_POLICY,assertOperationKeyReady,errorClassOf,normalizeFingerprint,normalizeOperationKey,operationHistoryCondition,receiptedWrite,requestIdOf}=CanonicalReceipts;'),
 scopedImports('src/letterboxd-admission-d1.js','LetterboxdAdmissionD1','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {RETRY_POLICY,digestOf}=CanonicalReceipts;\n'+
  'const {filmWitnessSpecs,historyGuard,ownedAttemptCondition,reconcileOperationKey,runOperationKey}=ReceiptOperationKey;\n'+
  'const {admitLidOnlyFilm,admitRatedFilm,hasLidAdmissionTable,lidOnlyFilmId,resolveAdmissionFilm,verifiedAdmission}=CanonicalFilmAdmission;\n'+
  'const {FILM_ADMISSION_OPERATION,RATED_ADMISSION_ORIGIN,admissionDigestD1}=CanonicalRatedAdmission;\n'+
  'const {admissionClosedError,admissionRoute,readAdmissionAuthority}=LetterboxdAdmissionAuthority;\n'+
  'const {identityEvidenceStatus,planIdentityEvidence,readEvidence,recordIdentityEvidenceKeyed}=IdentityEvidence;'),
 scoped('src/ratings-d1.js','RatingsD1'),
 scoped('src/letterboxd-admission-documents.js','LetterboxdAdmissionDocuments'),
 fs.readFileSync('src/letterboxd-facts.js','utf8'),
 scoped('src/domain/film-availability.js','FilmAvailability'),
 scopedFilmAggregate(),
 scopedCanonicalPosters(),
 personalStageBundle(),
 scopedImports('src/film-search-reader.js','FilmSearchReader','const {personalUpdatedPresent}=PersonalUpdated;\n'+
 'const {normalizeFilmSearchText,parseFilmSearchQuery,filmSearchNameTier,filmSearchBestMatch,FILM_SEARCH_SUBSTRING_MIN}=FilmSearch;\n'+
  'const {parseTypedFilmId,resolveFilmIdentity}=FilmAggregateResolver;\n'+
  'const {readAuthority,readServedMarker}=FilmPersonAuthority;\n'+
  'const {displayTitles:canonicalDisplayTitles}=CanonicalReadModel;\n'+
  'const {listAnticipated}=FilmAnticipation;'),
 scoped('src/domain/person-search-names.js','PersonSearchNames'),
 scoped('src/domain/person-id-rule.js','PersonIdRule'),
 scoped('src/person-search-index-access.js','PersonSearchIndexAccess'),
 scopedImports('src/person-search-reader.js','PersonSearchReader','const {isPersonId}=PersonIdRule;\n'+'const {normalizeFilmSearchText,parseFilmSearchQuery,filmSearchNameTier,filmSearchBestMatch,FILM_SEARCH_SUBSTRING_MIN}=FilmSearch;\n'+
  'const {personSearchNames,PERSON_SEARCH_SOURCE,PERSON_SEARCH_MAX_NAME_LENGTH,truncateName}=PersonSearchNames;\n'+
  'const {database,many}=FilmPersonAuthority;\n'+
  'const {readFemalePersons,readPersonGate,resolvePersonByKey}=CanonicalPersonReader;\n'+
  'const {resolvePersonId,validKey}=PersonKeys;\n'+
  'const {declaredLanguage}=LocalizationSources;\n'+
  'const {groupOfFact,nameFactOf,originalName,preferredName,ROLES}=CanonicalPersonReadModel;\n'+
  'const {PersonSearchIndex,readyVerdict,NAMED_PERSONS_RELATION,READY_SQL,NO_SUCH_SCHEMA}=PersonSearchIndexAccess;',{extra:['PersonSearchError']}),
 scopedImports('src/person-detail-route.js','PersonDetailRoute','const {database,many,one}=FilmPersonAuthority;\n'+
  'const {FILMOGRAPHY_MAX_LIMIT,readCanonicalPerson,readPersonFilmography,readPersonGate}=CanonicalPersonReader;\n'+
  'const {displayTitles:canonicalDisplayTitles}=CanonicalReadModel;\n'+
  'const {decodeCursor}=CanonicalPersonReadModel;\n'+
  'const {personFaultReason,resolvePersonInput,translatePersonSearchInput}=PersonSearchReader;'),
 scopedImports('src/film-credits-reader.js','FilmCredits','const {CANONICAL_CREDIT_SELECTION_SQL,CANONICAL_CREDIT_SELECTION_NAMELESS_SQL,missingSelectedNameFacts,completeCreditNames,personNameTablePresent,storedCreditSelection,database,many,one,readBatch}=FilmPersonAuthority;\n'+
  'const {projectCastRows}=CanonicalCatalogReader;\n'+
  'const {effectivePortrait}=CanonicalPersonReadModel;'),
 scopedImports('src/film-tmdb-detail.js','FilmTmdbDetail','const {database,many,one}=FilmPersonAuthority;\nconst {holderSql}=PersonKeys;\n'),
 scopedImports('src/film-detail-route.js','FilmDetailRoute','const {removedFilmIds}=FilmRemoval;\n'+'const {replacedMovieSuccessor}=FilmFormerIds;\n'+'const {filmPageDetailSpecs,missingSchema,withFilmPageDetail}=FilmTmdbDetail;\n'+'const {parseTypedFilmId,resolveFilmIdentity,createStatementBudget,fenceFilmIdentity,IDENTITY_FENCE_STATEMENTS,identityFenceStatement,filmPagePath}=FilmAggregateResolver;\n'+
  'const {database,many,personNameTablePresent,personNameTableSpecs,readBatch}=FilmPersonAuthority;\n'+
  'const {displayTitles:canonicalDisplayTitles,readFilms:canonicalReadFilms,filmDetailRead}=CanonicalReadModel;\n'+
  'const {filmPersonPathSpecs,withPersonPaths}=PersonPath;\n'+
  'const {catalogFilmCredits,creditRoleState,filmCreditsRead,PERSON_MODE_SPEC}=FilmCredits;'),
 scopedImports('src/ratings-film-labels.js','RatingsFilmLabels','const {catalogFilmFactsById,catalogReaderGate,catalogReaderStill}=CanonicalCatalogReader;\n'+
  'const {CANONICAL_READ_MAX_IDS,displayTitles}=CanonicalReadModel;\n'+
  'const {createStatementBudget,IDENTITY_GATE_STATEMENTS,IDENTITY_MAX_ROUNDS,resolveFilmIdentityBatch}=FilmAggregateResolver;'),
 fs.readFileSync('src/domain/prediction-confidence.js','utf8'),
 scopedImports('src/prediction-migration-control.js','PredictionMigrationControl','const {sha256Hex}=Sha256Sync;'),
 scopedImports('src/prediction-recovery-intent.js','PredictionRecoveryIntent','const {isRetiredHistoryClaim,retiredHistoryValues}=CanonicalCatalogReader;\n'+
  'const {writerGuardStatement,commitHeadStatement,eventStatements}=PredictionMigrationControl;'),
 fs.readFileSync('src/enrichment.js','utf8'),
 fs.readFileSync('src/letterboxd-diary.js','utf8'),
 fs.readFileSync('src/letterboxd-diary-identity.js','utf8'),
 personalStageBBundle(),
 personalStageCBundle(),
 fs.readFileSync('src/letterboxd-ratings.js','utf8'),
 fs.readFileSync('src/ratings-orchestration.js','utf8'),
 scopedImports('src/domain/letterboxd-slots.js','LetterboxdSlots','const {madridDayKey,madridInstant}=OrchestrationPolicy;'),
 scoped('src/letterboxd-sync-watchlist.js','LetterboxdSyncWatchlist'),
 scoped('src/watchlist-mirror.js','WatchlistMirror'),
 scoped('src/letterboxd-sync-repository.js','LetterboxdSyncRepository'),
 scopedImports('src/watchlist-membership.js','WatchlistMembership',''),
 scoped('src/letterboxd-sync-effects.js','LetterboxdSyncEffects'),
 scoped('src/letterboxd-sync-ratings.js','LetterboxdSyncRatings'),
 scoped('src/letterboxd-sync-admission.js','LetterboxdSyncAdmission'),
 scopedImports('src/letterboxd-sync.js','LetterboxdSync','const {ratingsEventWithoutRemoved,withoutRemovedFilms}=FilmRemoval;\n'+'const {parkWhileHeld}=BackgroundPause;\n'+'const {applyFailure,cooldownMs}=OrchestrationPolicy;\n'+
  'const {latestDueSlot,nextSlot,previousSlot,slotInstanceId,slotEventKey,parseSlotKey}=LetterboxdSlots;\n'+
  'const {readEventAuthority,eventRoute,withLegacyEventWrite,legacyBatchCondition,fenceStatement,FENCE_VIOLATION}=EventAuthority;\n'+
  'const {planEventInsert,publishEvent}=EventRecordStore;'),
 fs.readFileSync('src/epg-orchestration.js','utf8'),
 scoped('src/domain/monitor-policy.js','MonitorPolicy'),
 scoped('src/domain/monitor-message.js','MonitorMessage'),
 fs.readFileSync('src/monitor.js','utf8'),
 fs.readFileSync('src/prediction-diagnostics.js','utf8'),
 fs.readFileSync('src/feature-flags.js','utf8'),
 fs.readFileSync('src/mcp.js','utf8'),
 // AIR-1083: the registry of /mcp/site and /mcp/ops, then every module of src/mcp-tools/ in name order. A new module needs no edit here.
 scoped('src/call-budget.js','CallBudget'),
 mcpPublicationSources(),
 fs.readFileSync('src/continuation.js','utf8'),
 fs.readFileSync('src/filter-presets.js','utf8'),
 scoped('src/enrichment-projection.js','EnrichmentProjection'),
 scopedImports('src/owner-review-d1.js','OwnerReview','const {planOwnerIndexUnits}=FilmSearchIndexUnit;'),
 scoped('src/filter-presets-d1.js','FilterPresetsD1'),
 scoped('src/started-d1.js','StartedD1'),
 scoped('src/epg-checkpoint-d1.js','EpgCheckpointD1'),
 scopedImports('src/started-events-d1.js','StartedEventsD1','const {mapLegacyObject}=EventHistoryImport;\n'+
  'const {publishEvent,legacyKeyOf}=EventRecordStore;\n'+
  'const {eventRouteNow}=EventAuthority;\n'+
  'const {commitMark}=StartedD1;'),
 scopedImports('src/run-record-event-visibility-d1.js','RunRecordEventVisibilityD1','const {admissionDigest,makeStageBudget,planStagedFinalization,stageEvent,INLINE_MAX_DETAILS_BYTES,INLINE_MAX_REFS,INLINE_MAX_SOURCES,REFS_PER_STATEMENT,STATEMENT_BYTES,classifyAgainstVisible,legacyKeyOf,planEventPublication,publishEvent,readEvent,validateEvent,eventOccurredAt}=EventRecordStore;\n'+
  'const {mapLegacyObject}=EventHistoryImport;\n'+
  'const {resolveEventRefs}=EventReferenceD1;\n'+
  'const {baseOf,loadRun:loadCheckpointRun}=EpgCheckpointD1;\n'+
  'const {FENCE_VIOLATION,d1BatchCondition,fenceStatement,requireD1Route}=EventAuthority;'),
 scoped('src/domain/watchlist-composition.js','WatchlistComposition'),
 scoped('src/watchlist-d1.js','WatchlistD1'),
 personalConsumerBundle(),
 scopedImports('src/prediction-d1.js','PredictionD1','const {sha256Hex}=Sha256Sync;\nconst {ACTIVE_PROFILE_SQL,chunkText,lineageWithPublication,readStoreHeader,readStoreProfile}=PredictionProfileStore;\nconst {writerGuardStatement,commitHeadStatement,eventStatements}=PredictionMigrationControl;'),
 // AIR-893: the diagnostics export of the relational film predictions.
 scoped('src/film-prediction-export.js','FilmPredictionExport'),
 // AIR-1192: the owner-only taste-profile store switch (MCP ops tool).
 scopedImports('src/taste-profile-store-operator.js','TasteProfileStoreOperator','const {sha256Hex}=Sha256Sync;\nconst {chunkText,readStoreHeader,readStoreProfile,storeAbsent}=PredictionProfileStore;\nconst {canonicalContentHash,commitProfileStore,readPredictionAuthority}=PredictionD1;'),
 scopedImports('src/started-finished-d1.js','StartedFinished','const {database,many}=FilmPersonAuthority;\n'+
  'const {readPersonalConsumerAuthority}=PersonalConsumers;\n'+
  'const {listMarks}=StartedD1;'),
 scopedImports('src/person-film-facts.js','PersonFilmFacts','const {database,many,one}=FilmPersonAuthority;\n'+
  'const {readPersonalConsumerAuthority,readPersonalConsumerTerms}=PersonalConsumers;\n'+
  'const {readAvailabilityByFilm,readAvailabilityWindow}=AvailabilityReader;'),
 scopedImports('src/person-filmography-reader.js','PersonFilmographyReader','const {database,failed,readBatch}=FilmPersonAuthority;\n'+
  'const {locatePerson}=CanonicalPersonReader;\n'+
  'const {decodeCursor,encodeCursor,membershipDigest,pageLimit,ROLES}=CanonicalPersonReadModel;'),
 scopedImports('src/person-page-route.js','PersonPageRoute','const {database,many,one,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,fillCreditNames,personNameTablePresent,storedCreditSelection}=FilmPersonAuthority;\n'+
  'const {rarityByFilm}=AiringRarityRead;\n'+
  'const {canonicalCreditName}=CanonicalPersonReadModel;\n'+
  'const {declaredLanguage}=LocalizationResolution;\n'+
  'const {openPersonGate,readCanonicalPerson}=CanonicalPersonReader;\n'+
  'const {PERSON_FILM_ID_SQL,readAllPersonFilms,readPersonFilmsByYear}=PersonFilmographyReader;\n'+
  'const {readCountriesByFilm,readPersonCharacters}=FilmTmdbDetail;\n'+
  'const {holderSql}=PersonKeys;\n'+
  'const {latinNameOf,nameSlug,personAddresses,personPaths,withPersonPaths}=PersonPath;\n'+
  'const {listAnticipated}=FilmAnticipation;\n'+
  'const {compareFilmSearchText,genreKey,genresOf:genreNamesOf,startedFilmsStatement}=FilmSearchReader;\n'+
  'const {normalizeFilmSearchText}=FilmSearch;\n'+
  'const {displayTitles:canonicalDisplayTitles,resolveRedirects,canonicalReaderMode}=CanonicalReadModel;\n'+
  'const {listStartedIds,readAuthority:readStartedAuthority}=StartedD1;\n'+
  'const {personFaultReason,resolvePersonInput}=PersonSearchReader;\n'+
  'const {personDetailEntry}=PersonDetailRoute;\n'+
  'const {PROGRAMME_MARKS_MAX,UNREAD_PERSONAL,filmInJsonSql,programmeState,readFactAuthorities,readPersonalMarks,readProgrammeMarks,readProgrammeSet,readWatchlistMarks,sameFactAuthorities,watchedFilmSql,watchlistFilmSql}=PersonFilmFacts;'),
 scopedImports('src/person-document-route.js','PersonDocumentRoute','const {personPageIdentity}=PersonPageRoute;'),
 // AIR-1135 (ADR 0291 stage 2): the Person bell storage; unused while its table is absent.
 scopedImports('src/person-subscriptions.js','PersonSubscriptions','const {database,many,one}=FilmPersonAuthority;'),
 scopedImports('src/person-catalog-reader.js','PersonCatalogReader','const {normalizeFilmSearchText}=FilmSearch;\n'+
  'const {personPaths}=PersonPath;\n'+
  'const {database}=FilmPersonAuthority;\n'+
  'const {personSubscriptionsPresent,readSubscribedPersons}=PersonSubscriptions;\n'+
  'const {NAMED_PERSONS_SQL,PersonSearchError,comparePersonSearchText,encodePersonSearchCursor,femalePersons,hydratePersonCards,openPersonSearchCursor,parsePersonSearchRequest,personQueryDigest,personSearchCompleteSet,personSearchContext,personSearchGate,personSearchIndexVerdict,personSearchReads,searchPersons}=PersonSearchReader;\n'+
  'const {JSON_FILM_IDS_SQL,WATCHED_FILM_IDS_SQL,WATCHLIST_FILM_IDS_SQL,filmInJsonSql,programmeState,readFactAuthorities,readProgrammeSet,sameFactAuthorities,watchedFilmSql,watchlistFilmSql}=PersonFilmFacts;\n'+
  'const {UNREAD_PORTRAIT,personPortraits}=FilmCredits;'),
 scopedImports('src/film-history-sources.js','FilmHistorySources','const {sha256Hex}=Sha256Sync;\n'+
  'const {countedDatabase}=FilmAggregate;\n'+
  'const {readRatingsAuthority}=RatingsD1;\n'+
  'const {readPredictionAuthority}=PredictionD1;\n'+
  'const {HISTORY_SOURCE_LIMITS}=FilmHistoryAggregate;\n'+
  'const {stageBMarker,readOwned:readStageBOwned}=PersonalStageB;\n'+
  'const {readStoreProfile}=PredictionProfileStore;\n'),
 scopedImports('src/prediction-aux-d1.js','PredictionAux','const {writerGuardStatement,commitHeadStatement,eventStatements}=PredictionMigrationControl;'),
 scopedPredictionReaders(),
 // AIR-1070 (ADR 0291): the reconciling step of the Notification Center.
 scopedImports('src/notification-reconciler.js','NotificationReconciler','const {database,many,one,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,personNameTablePresent,readPersonNameRows}=FilmPersonAuthority;\n'+
  'const {readOwnerSettings}=OwnerSettings;\n'+
  'const {personSubscriptionsPresent,readSubscribedPersons}=PersonSubscriptions;\n'+
  'const {readPersonGate}=CanonicalPersonReader;\n'+
  'const {canonicalCreditName}=CanonicalPersonReadModel;\n'+
  'const {declaredLanguage}=LocalizationResolution;\n'+
  'const {readGuideWindow}=AvailabilityReader;\n'+
  'const {anticipationPresent,listAnticipated}=FilmAnticipation;\n'+
  'const {readFactAuthorities,watchedFilmSql}=PersonFilmFacts;\n'+
  'const {createPredictionReadFacade,DORMANT_ROUTE,MAX_FILMS_PER_CALL}=FilmPredictionReadFacade;\n'+
  'const {RARITY_MARKED_SQL,RARITY_REDIRECT_HOPS,addDays,coveredRarityDays,parseDays,rarityActivatedAt,readRarityReliability}=AiringRarity;\n'+
  'const madridDayKey=(...args)=>OrchestrationPolicy.madridDayKey(...args);'),
 // AIR-1270 (ADR 0322): the shared Airing Rarity rules and their maintenance step.
 scopedImports('src/airing-rarity-maintenance.js','AiringRarityMaintenance','const {database}=FilmPersonAuthority;\n'+
  'const {rarityTablesPresent,RARITY_ARCHIVE_MS,RARITY_KEPT_DAYS,RARITY_MAX_DAYS,RARITY_MIN_COVERED_DAYS,RARITY_WINDOW_DAYS,RARITY_REFILL_AFTER_MS,RARITY_REDIRECT_HOPS,RARITY_MARKED_SQL,addDays,coveredRarityDays,dayStartMs,parseDays,windowFirstDay}=AiringRarity;\n'+
  'const {madridDayKey}=OrchestrationPolicy;'),
 // AIR-1072 (ADR 0291 section 9): the storage side of the Notification Center routes.
 scopedImports('src/notification-api.js','NotificationApi','const {personPaths}=PersonPath;\n'+'const {isPersonId}=PersonIdRule;\n'+'const {database,many,one}=FilmPersonAuthority;\n'+
  'const {readAvailabilityByFilm}=AvailabilityReader;\n'+
  'const {NOTIFICATION_REDIRECT_HOPS,notificationPersonNames}=NotificationReconciler;\n'+
  'const {readCountriesByFilm}=FilmTmdbDetail;\n'+
  'const {personSubscriptionsPresent}=PersonSubscriptions;\n'+
  'const {rarityActivatedAt}=AiringRarity;\n'+
  'const {showPhase,AVAILABILITY_SOON_MS}=FilmAvailability;'),
 scopedImports('src/film-page-sections.js','FilmPageSections','const {database,readBatch}=FilmPersonAuthority;\n'+
  'const {identityFenceStatement}=FilmAggregateResolver;\n'+
  'const {aliases}=FilmAggregate;\n'+
  'const {filmMembershipStatement,filmMembershipSection}=WatchlistD1;\n'+
  'const {availabilityOfResolution}=AvailabilityReader;\n'+
  'const {personalFilmStatement,personalFilmSection}=PersonalAggregate;\n'+
  'const {filmPredictionHeadStatement,filmPredictionRowsStatement,filmPredictionHead,filmPredictionItems}=PredictionD1;\n'+
  'const {filmOverlayStatement,filmOverlayOf}=PredictionRecoveryIntent;\n'+
  'const {filmViewStatements,viewFactsOfRows}=FilmPredictionRepository;\n'+
  'const {viewEntryOf}=PredictionViewReader;'),
 scopedImports('src/prediction-event-visibility-d1.js','PredictionEventVisibilityD1','const {planEventInsert,readEvent,admissionDigest,eventOccurredAt,validateEvent,parentStatementBytes,D1_STATEMENT_BYTES,INLINE_MAX_DETAILS_BYTES,STATEMENT_BYTES}=EventRecordStore;\n'+
  'const {FENCE_VIOLATION}=EventAuthority;\n'+
  'const {admissionVerdict,assertStatements,runBatch,planSettleOutbox,readOutboxRow,runNotSupersededGuard,sha256}=PredictionAux;'),
 scopedImports('src/taste-profile-event-d1.js','TasteProfileEventD1','const {publishEvent,readEvent,validateEvent,eventOccurredAt,digestOf,eventBody,INLINE_MAX_DETAILS_BYTES}=EventRecordStore;'),
 scopePersonIdentity(['src/domain/canonical-person.js','src/domain/person-identity-projection.js']),
 fs.readFileSync('src/catalog-d1.js','utf8'),
 scopedImports('src/domain/admin-query.js','AdminQuery','const {normalizeFilmSearchText:fold}=FilmSearch;'),
 // ADR 0273: the live Admin reader over the owning D1 facts; the Film queues (AIR-1024) and the review record (AIR-1027) of src/admin/read.js use it.
 scopedImports('src/admin-live-reader.js','AdminLiveReader','const readSameFilmFacts=(...args)=>PersonSameFilmFacts.readSameFilmFacts(...args);\n'+
  'const readFilmPeople=(...args)=>PersonSameFilmFacts.readFilmPeople(...args);\n'+
  'const readNamesakes=(...args)=>PersonSameFilmFacts.readNamesakes(...args);\n'+
  'const judgeSameFilmName=(...args)=>DomainPersonMembership.judgeSameFilmName(...args);\n'+
  'const {PROGRAMME_CAST_HEAD_SQL,PROGRAMME_CAST_SQL,PROGRAMME_ORDINAL_BOUND,PROGRAMME_ACTOR_LIMIT,programmeHolders,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,personNameTablePresent,readPersonNameRows,database,failed,many,readAuthority,readServedMarker,readSource}=FilmPersonAuthority;\n'+
  'const {typedClaimVerdict}=CanonicalCatalogReader;\n'+
  'const {PersonSearchIndex,readyVerdict,READY_SQL,NO_SUCH_SCHEMA}=PersonSearchIndexAccess;\n'+
  'const {displayTitles}=CanonicalReadModel;\n'+
  'const {parseTypedFilmId}=FilmAggregateResolver;\n'+
  'const {externalIdProjectionBatch,nativeKeyOf}=PersonKeys;\n'+
  'const {openPersonGate}=CanonicalPersonReader;\n'+
  'const {canonicalCreditName,dictionaryNameStatus}=CanonicalPersonReadModel;\n'+
  'const {declaredLanguage}=LocalizationResolution;\n'+
  'const {currentGeneration,readDocument,readMembers}=PublishedEpg;\n'+
  'const {loadSnapshotReviews,ownerText}=OwnerReview;'),
 fs.readFileSync('src/admin/read.js','utf8'),
 scoped('src/domain/data-health.js','DataHealth'),
 fs.readFileSync('src/admin/health.js','utf8'),
 scoped('src/letterboxd-export.js','LetterboxdExport'),
 scoped('src/letterboxd-match.js','LetterboxdMatch'),
 scopedReplacing('src/letterboxd-identity.js','LetterboxdIdentity','const normTitle=LetterboxdMatch.normTitle;\n'),
 scopedImports('src/catalog-enrichment-sources.js','CatalogEnrichmentSources','const {allowedHop,isFilmPage,isChallenge,pageEvidence}=LetterboxdIdentity;\n'+
  'const {UpstreamCooldownSkip}=UpstreamCooldown;\n'+
  'const {selectRussianTitle,selectSynopsis,selectPoster,mapGenres,mapTvGenres,readYear,readRuntime,readOriginalTitle,isTvAnchor,tvIdOf}=CatalogEnrichmentPlan;\n'+
  'const pageTmdbObservation=(...args)=>LetterboxdRatedAdmission.pageTmdbObservation(...args);\n'+
  'const {tmdbDetailOf}=FilmTmdbDetail;\n'),
 scopedImports('src/film-release.js','FilmRelease','const {database,many,one}=FilmPersonAuthority;\n'+
  'const {Plan}=CatalogEnrichmentPlan;\n'+
  'const {fetchTmdbRelease}=CatalogEnrichmentSources;\n'),
 scopedImports('src/film-source-refresh.js','FilmSourceRefresh','const {database,many,one}=FilmPersonAuthority;\n'+
  'const {Plan}=CatalogEnrichmentPlan;\n'+
  'const {madridToday,releaseReady}=FilmRelease;\n'+
  'const {fetchTmdb,fetchTmdbChanges}=CatalogEnrichmentSources;\n'+
  'const {readControl:readProvenanceControl}=FilmMetadataProvenance;\n'),
 scopedImports('src/film-russian-recheck.js','FilmRussianRecheck','const {database,many}=FilmPersonAuthority;\n'+
  'const {Plan}=CatalogEnrichmentPlan;\n'+
  'const {MISSING,hour,nextShift,rankOf,scheduleRussianStatement,yearOf}=CatalogEnrichmentStore;\n'+
  'const {releaseReady}=FilmRelease;\n'),
 scopedImports('src/catalog-enrichment-units.js','CatalogEnrichmentUnits','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const {runOperationKey}=ReceiptOperationKey;\n'+
  'const {writeFilmFacts}=CanonicalFilmWriters;\n'+
  'const {filmFactsDigest,filmFactsOperation,prePlanFilmFacts}=CanonicalProducerAdapters;\n'+
  'const {FILM_CREDITS_OPERATION,planUnit,unitDigest,unitOperation}=CanonicalPersonAdapters;\n'+
  'const {PERSON_MUTATION_OPERATION,personMutationDigest,personMutationOperation,planPersonMutation}=CanonicalPersonMutation;\n'),
 scopedImports('src/catalog-enrichment-dead-tmdb.js','CatalogEnrichmentDeadTmdb','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {mutateFilm}=CanonicalMutations;\n'+
  'const {fetchImdbFromWikidata,findTmdbByImdb,fetchImdbRedirect,fetchTmdbIdentity}=CatalogEnrichmentSources;\n'),
 scopedImports('src/catalog-enrichment-credit-removal.js','CatalogEnrichmentCreditRemoval','const {database,many}=FilmPersonAuthority;\n'),
 scopedImports('src/catalog-enrichment-producer.js','CatalogEnrichmentProducer','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {Plan}=CatalogEnrichmentPlan;\n'+
  'const {readControl,emitUpgradeStatement}=CatalogEnrichmentStore;\n'+
  'const {runUnit:runUnitRaw,unitKeys}=CatalogEnrichmentUnits;\n'+
  'const {aliasGaps,sourceNameAliases}=CanonicalPersonMutation;\n'+
  'const {mutateFilm}=CanonicalMutations;\n'+
 'const {nativeKeyOf,readPersonSchema}=PersonKeys;\n'+
 'const linkFilmCreditNames=(...args)=>CanonicalPersonNameLink.linkFilmCreditNames(...args);\n'+
 'const readTvLinkAnchor=(...args)=>CanonicalPersonNameLink.readTvLinkAnchor(...args);\n'+
  'const {fetchLetterboxd,fetchTmdb,fetchTmdbEnglishCredits,fetchTmdbTv,fetchWikidata}=CatalogEnrichmentSources;\n'+
  'const needsEnglishNames=(...args)=>DomainPersonNameLink.needsEnglishNames(...args);\n'+
  'const withEnglishNames=(...args)=>DomainPersonNameLink.withEnglishNames(...args);\n'+
  'const {DEAD_SCHEME,deadTmdbDue,followDeadTmdbId}=CatalogEnrichmentDeadTmdb;\n'+
  'const {staleTmdbCredits}=CatalogEnrichmentCreditRemoval;\n'+
  'const {writeFilmTmdbDetail,writeFilmTvCountries,missingSchema}=FilmTmdbDetail;\n'+
  'const {ensureReleaseRow,releaseAnchor,releaseReady,writeFilmRelease}=FilmRelease;\n'+
  'const {readProvenance,confidenceOf,storedValue,valueDigest,addCounts:addProvenance,emptyCounts:emptyProvenanceCounts}=FilmMetadataProvenance;\n'+
  'const {readTitleSource,classifyStoredOriginalTitleG2}=TitleSourceCarrier;\n'),
 scopedImports('src/catalog-enrichment-episode-d1.js','CatalogEnrichmentEpisodeD1','const {database,many,one,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,personNameTablePresent,readPersonNameRows}=FilmPersonAuthority;\n'+
  'const {displayTitles}=CanonicalReadModel;\n'+
  'const {canonicalCreditName}=CanonicalPersonReadModel;\n'+
  'const {declaredLanguage}=LocalizationResolution;\n'+
  'const {publishEvent}=EventRecordStore;\n'+
  'const {readEventAuthority,eventRoute}=EventAuthority;\n'+
  'const {episodeProvenance}=CanonicalReceiptMeasure;\n'),
 scopedImports('src/person-enrichment-plan.js','PersonEnrichmentPlan','const {nextClass}=CatalogEnrichmentPlan;\n'+
  'const {RANK,EVIDENCE_KEYS,hasCyrillic,clean,tierOf,rankOf,displayable,sufficient,compareCandidates,candidateOfFact,evidenceOf}=PersonNamePolicy;'),
 scopedImports('src/person-enrichment-sources.js','PersonEnrichmentSources','const {clean,causeDigest}=PersonEnrichmentPlan;'),
 scopedImports('src/person-enrichment-ai.js','PersonEnrichmentAi','const {clean,hasCyrillic,causeDigest}=PersonEnrichmentPlan;'),
 scopedImports('src/person-enrichment-store.js','PersonEnrichmentStore','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {controlGuard,leaseGuard:drainLeaseGuard,personLeaseGuard:leaseGuard}=CatalogEnrichmentPlan;'),
 scopedImports('src/person-enrichment-producer.js','PersonEnrichmentProducer','const {decideName,mayReplace,rankOf,aiEligible,candidateOfFact,clean,retryAt,recheckAt,causeDigest}=PersonEnrichmentPlan;\n'+
  'const backoff=retryAt;\n'+
  'const {declaredLanguage}=LocalizationResolution;\n'+
  'const {lookup,lookupPortrait}=PersonEnrichmentSources;\n'+
  'const {runBatch,ATTEMPT_CAP,BROKEN_CAP,PROMPT_VERSION,DEFAULT_MODEL,STRONG_MODEL,inputDigest,scriptOf}=PersonEnrichmentAi;\n'+
  'const {readScope,recordOutcome,outcomeStatement,aiOutcomeStatement,readAiState,answeredDigestOf}=PersonEnrichmentStore;'),
 scopedImports('src/person-enrichment-writer.js','PersonEnrichmentWriter','const {database,failed,many,one,assertWritable,readAuthority}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const {RETRY_POLICY,defineOperation,digestOf,receiptedWrite}=CanonicalReceipts;\n'+
  'const {producerRequestId}=CanonicalProducerAdapters;\n'+
  'const {runStatement}=PersonEnrichmentStore;\n'+
  'const {planPersonSearchMaintenance}=PersonSearchIndexWriter;'),
 scoped('src/domain/canonical-person.js','DomainCanonicalPerson'),
 scopedImports('src/canonical-person-owner.js','CanonicalPersonOwner','const {database,failed,many,one}=FilmPersonAuthority;'),
 scopedImports('src/domain/canonical-person-membership.js','DomainPersonMembership','const {canonicalPersons,nativeKey}=DomainCanonicalPerson;\n'+
  'const {stableJson}=PersonKeys;'),
 scopedImports('src/person-same-film-facts.js','PersonSameFilmFacts','const {many}=FilmPersonAuthority;\n'+
  'const {normalizeFilmSearchText}=FilmSearch;\n'+
  'const {isNativeRow,nativeKeyOf}=PersonKeys;\n'+
  'const {PersonSearchIndex}=PersonSearchIndexAccess;\n'+
  'const {AUTO_NAME_MASK,ORIGINAL_NAME_MASK,MERGE_PERSON_CAP,NAMESAKE_PAGE,PERSON_NAMESAKE_CAP,russianFold,russianVariants}=DomainPersonMembership;'),
 scopedImports('src/canonical-person-membership.js','CanonicalPersonMembership','const {assertWritable,database,failed,many,one,readWriterGate}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {PERSON_STATEMENT_CAP,claimStatements,claimsOfKeys,isNativeRow,keyParamsOf,keysOfPersonsSql,movingCreditFilmStatements,movingCreditFilms,nativeKeyOf,readPersonSchema}=PersonKeys;\n'+
  'const {canonicalPersons,filmVerified}=DomainCanonicalPerson;\n'+
  'const {OWNER_UNAVAILABLE:OWNER_AUTHORITY_UNAVAILABLE,ownerDecision,ownerIncident,ownerSnapshotStatements,readOwnerPersonSnapshot}=CanonicalPersonOwner;\n'+
  'const {KEY_JOIN,SPLIT_RECORDS,nativeRecordIds,ownerRefusalFence,readNamesakes,russianOrNone,readSameFilmFacts}=PersonSameFilmFacts;\n'+
  'const {AUTO_NAME_MASK,PERSON_NAMESAKE_CAP,MERGE_PERSON_CAP,SPLIT_GROUP_CAP,connectedStep,evidenceDigest,judgeSameFilmName,mintSplitPersonId,planFactScopes,planMerge,planSplit,stableJson}=DomainPersonMembership;\n'+
  'const {planPersonSearchMaintenance}=PersonSearchIndexWriter;'),
 scopedImports('src/canonical-person-evidence-writer.js','CanonicalPersonEvidenceWriter','const {assertWritable,database,failed,one,readWriterGate}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {personSearchIndexPresent,planPersonSearchMaintenance}=PersonSearchIndexWriter;\n'+
  'const {EVENT_STORED,PERSON_STATEMENT_CAP,creditEffectPlan,creditEffectStatements,normalizeShadowRecords,personId,readPersonSchema,recordWriteStatements,text}=PersonKeys;'),
 scopedImports('src/domain/person-name-link.js','DomainPersonNameLink','const {personFold}=PersonIdentity;'),
 scopedImports('src/canonical-person-name-link.js','CanonicalPersonNameLink','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {readPersonSchema}=PersonKeys;\n'+
  'const {writeRecordEvidence}=CanonicalPersonEvidenceWriter;\n'+
  'const {mergePersons}=CanonicalPersonMembership;\n'+
  'const {evidenceDigest}=DomainPersonMembership;\n'+
  'const {matchCreditNames}=DomainPersonNameLink;\n'+
  'const {readDifferentPersonPairs}=PersonSameFilmFacts;'),
 scopedImports('src/person-name-link-backlog.js','PersonNameLinkBacklog','const {database,many,one}=FilmPersonAuthority;\n'+
  'const {readPersonSchema}=PersonKeys;\n'+
  'const {readyVerdict,READY_SQL}=PersonSearchIndexAccess;\n'+
  'const {PersonSearchIndex}=PersonSearchIndexAccess;\n'+
  'const {PERSON_NAMESAKE_CAP}=DomainPersonMembership;\n'+
  'const {failureMessage}=PersonSameFilmFacts;\n'+
  'const {linkFilmCreditNames,readTvLinkAnchor}=CanonicalPersonNameLink;\n'+
  'const {fetchTmdbEnglishCredits,fetchTmdbTv}=CatalogEnrichmentSources;\n'+
  'const {needsEnglishNames,withEnglishNames}=DomainPersonNameLink;\n'+
  'const {backgroundHeld}=BackgroundPause;\n'+
  'const countingEnv=(...args)=>CatalogEnrichmentDrain.countingEnv(...args);'),
 scopedImports('src/person-duplicate-sweep.js','PersonDuplicateSweep','const {database,many,one}=FilmPersonAuthority;\n'+
  'const {readPersonSchema}=PersonKeys;\n'+
  'const {readyVerdict,READY_SQL}=PersonSearchIndexAccess;\n'+
  'const {mergePersons}=CanonicalPersonMembership;\n'+
  'const {failureMessage,ownerRefusalFence,readFilmPeople,readNamesakes,readSameFilmFacts,readSameTmdbGroups,russianOrNone}=PersonSameFilmFacts;\n'+
  'const {evidenceDigest,judgeSameFilmName,judgeSameTmdbId}=DomainPersonMembership;\n'+
  'const {backgroundHeld}=BackgroundPause;\n'+
  'const adminLiveFilmIds=(...args)=>AdminLiveReader.adminLiveFilmIds(...args);'),
 scopedImports('src/canonical-person-owner-registration.js','CanonicalPersonOwnerRegistration','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {readOwnerPersonSnapshot,decisionOf,ownerDecisionConflicts,ownerIncident,OWNER_UNAVAILABLE}=CanonicalPersonOwner;\n'+
  'const {previewMerge,previewRevert}=CanonicalPersonMembership;\n'+
  'const {isNativeRow}=PersonKeys;'),
 scopedImports('src/canonical-person-owner-merge.js','CanonicalPersonOwnerMerge','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {readPersonSchema}=PersonKeys;\n'+
  'const {digestOf}=CanonicalReceipts;\n'+
  'const {readOwnerPersonSnapshot,ownerIncident,OWNER_MERGE_PERSON_CAP}=CanonicalPersonOwner;\n'+
  'const {previewMerge,previewRevert}=CanonicalPersonMembership;\n'+
  'const {OWNER_MERGE_REASON,recordOwnerSameLinks,revokeOwnerDecision}=OwnerReview;'),
 scopedImports('src/canonical-person-owner-commands.js','CanonicalPersonOwnerCommands','const {database,failed,one}=FilmPersonAuthority;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const {RETRY_POLICY,defineOperation,digestOf,receiptedWrite}=CanonicalReceipts;\n'+
  'const {readOwnerPersonSnapshot,ownerDecision}=CanonicalPersonOwner;\n'+
  'const {SOURCE_CHANGED,producerRequestId}=CanonicalProducerAdapters;\n'+
  'const {mergePersons,rejectKeyRow,reverseKeyRowRejection,splitPerson}=CanonicalPersonMembership;'),
 scopedImports('src/canonical-person-owner-editor.js','CanonicalPersonOwnerEditor','const {failed}=FilmPersonAuthority;\n'+
  'const {readFenced,commit,ownerReviewRevision}=OwnerReview;\n'+
  'const {validateOwnerRegistration}=CanonicalPersonOwnerRegistration;\n'+
  'const {readOwnerPersonSnapshot,OWNER_UNAVAILABLE}=CanonicalPersonOwner;\n'+
  'const {OWNER_COMMAND_OPERATION,applyOwnerCommand,decisionDigest,ownerCommandOperation}=CanonicalPersonOwnerCommands;\n'+
  'const {operationRegistry,reconcileReceipts}=CanonicalReceipts;\n'+
  'const {producerRequestId}=CanonicalProducerAdapters;\n'+
  'const {personNameOperation,personPortraitOperation,PERSON_ENRICHMENT_ORIGIN}=PersonEnrichmentWriter;'),
 scopedImports('src/canonical-person-owner-overlay.js','CanonicalPersonOwnerOverlay','const {database,many}=FilmPersonAuthority;\n'+
  'const {readCanonicalPerson}=CanonicalPersonReader;\n'+
  'const {foldName}=CanonicalPersonReadModel;'),
 scopedImports('src/canonical-person-owner-preview.js','CanonicalPersonOwnerPreview','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {readPersonSchema,nativeKeyOf,isNativeRow}=PersonKeys;\n'+
  'const {digestOf}=CanonicalReceipts;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {readOwnerPersonSnapshot}=CanonicalPersonOwner;\n'+
  'const {planOwnerCommand}=CanonicalPersonOwnerCommands;\n'+
  'const {registerOwnerDecision,applyRegisteredDecision}=CanonicalPersonOwnerEditor;\n'+
  'const {previewSplit,legitimateTrust}=CanonicalPersonMembership;\n'+
  'const {previewMergeCommand,previewUndoCommand,confirmMergeCommand,confirmUndoCommand,readMergeLedger}=CanonicalPersonOwnerMerge;\n'+
  'const {recordPersonState,OWNER_RETRACT_MAX}=CanonicalPersonState;\n'+
  'const {readCanonicalPerson}=CanonicalPersonReader;\n'+
  'const {foldName,ownerNameRemovable}=CanonicalPersonReadModel;\n'+
  'const {planPersonSearchMaintenance}=PersonSearchIndexWriter;\n'+
  'const {measureStatements}=FilmSearchIndexWriter;\n'+
  'const {writerRoute}=CanonicalWriterRoute;\n'+
  'const {readOverlayDispositions}=CanonicalPersonOwnerOverlay;'),
 scopedImports('src/person-enrichment-lane.js','PersonEnrichmentLane','const {readScope,runnableSignals,consumeSignal,dueWork,dueAiRetries,signalsOfPersons}=PersonEnrichmentStore;\n'+
  'const {stepWork,stepAi}=PersonEnrichmentProducer;\n'+
  'const {commitPersonEnrichment}=PersonEnrichmentWriter;\n'+
  'const {settlePersonReceipts}=CanonicalPersonOwnerEditor;\n'+
  'const {readPersonForEnrichment}=CanonicalPersonReader;\n'+
  'const {personClass}=PersonEnrichmentPlan;\n'+
  'const {database,many,one}=FilmPersonAuthority;'),
 scopedImports('src/person-enrichment-priority.js','PersonEnrichmentPriority','const {database,many,one}=FilmPersonAuthority;\n'+
  'const {signalsOfPersons}=PersonEnrichmentStore;\n'+
  'const {WATCHED_FILM_IDS_SQL}=PersonFilmFacts;'),
 // AIR-1151: the «Без русского имени» list of Admin (after the priority module: it takes TOP_BILLED from it).
 scopedImports('src/admin-name-dead-end.js','AdminNameDeadEnd','const {database,many}=FilmPersonAuthority;\n'+
  'const {readFactAuthorities,sameFactAuthorities,watchedFilmSql,watchlistFilmSql,WATCHED_FILM_IDS_SQL}=PersonFilmFacts;\n'+
  'const {TOP_BILLED}=PersonEnrichmentPriority;'),
 scopedImports('src/person-enrichment-counters.js','PersonEnrichmentCounters',''),
 scopedImports('src/person-enrichment-status.js','PersonEnrichmentStatus','const {database}=FilmPersonAuthority;'),
  scopedImports('src/catalog-enrichment-availability.js','CatalogEnrichmentAvailability','const {database,one}=FilmPersonAuthority;\n'+
  'const {readAvailabilityByFilm}=AvailabilityReader;'),
 scoped('src/d1-cost.js','D1Cost'),
 scoped('src/d1-pacing.js','D1Pacing'),
 scopedImports('src/catalog-enrichment-drain.js','CatalogEnrichmentDrain','const {createPacer,PACE_STEP_WAIT_MS}=D1Pacing;\n'+
  'const {addD1Failure,addD1Meta,newD1Cost,withD1Cost}=D1Cost;\n'+
  'const {DEAD_IDS_PER_RUN}=CatalogEnrichmentDeadTmdb;\n'+
  'const {createGateReuse,database,many,one}=FilmPersonAuthority;\n'+
  'const {reportTick,admissionOpen}=CatalogEnrichmentEpisodeD1;\n'+
  'const {ANCHOR_WHERE,DISAGREES,LOCKED_CORE,OCCUPANCY_PART_WHERE,RUNNABLE_PART_WHERE,ACTIVE_SQL,acquireLease,catchupMarkedPreference,catchupStep,consumeSignal,mootPending,mootSignals,readCatchup,readControl,releaseLease,renewLease,runnableSignals,seedAhead,dueTvFilms,markTvFilms}=CatalogEnrichmentStore;\n'+
  'const {anchorDigest,applicableSources,computeAnchors,nextClass,priorityClass}=CatalogEnrichmentPlan;\n'+
  'const {usableCoreField,usableCoreReadiness}=FilmReadiness;\n'+
  'const {AVAILABILITY_PRIORITY_PAGE,availabilityPriorityFacts,openAvailabilityPriority}=CatalogEnrichmentAvailability;\n'+
  'const {processFilm,CODE_VERSION}=CatalogEnrichmentProducer;\n'+
  'const {deferRelease,dueReleaseRows,recheckRelease}=FilmRelease;\n'+
  'const {capped,clearPause,compareFilm,pauseRefresh,paused,refreshPauses,readFeedPage,refreshDue,refreshMode,refreshReport,refreshWake,reopenNotFound,runSafetyPass,FEED_PAGES_PER_RUN}=FilmSourceRefresh;\n'+
  'const {writeFilmTmdbDetail,writeFilmTvCountries,missingSchema}=FilmTmdbDetail;\n'+
  'const {fetchTmdb}=CatalogEnrichmentSources;\n'+
  'const {dueRussianFilms,reopenRussian,scheduleRussianRecheck}=FilmRussianRecheck;\n'+
  'const {filmFailure,logFilmFailure}=CatalogEnrichmentProducer;\n'+
  'const {addCounts:addProvenance,emptyCounts:emptyProvenanceCounts}=FilmMetadataProvenance;\n'),
scopedImports('src/person-enrichment-executor.js','PersonEnrichmentRunner','const {backgroundHeld,backgroundPaused,ownerRunEnv}=BackgroundPause;\n'+'const {readPersonFooterCounts}=PersonFooterCounts;\n'+'const {createGateReuse,database,many,one}=FilmPersonAuthority;\n'+
  'const {countingEnv,rateOf,epgPublicationWindow,EPG_RECHECK_MS}=CatalogEnrichmentDrain;\n'+
  'const {withD1Cost}=D1Cost;\n'+
  'const {createPacer,raisedPace,timerSleep,PACE_STEP_WAIT_MS}=D1Pacing;\n'+
  'const {readControl}=CatalogEnrichmentStore;\n'+
  'const {reportTick}=CatalogEnrichmentEpisodeD1;\n'+
  'const {scopeOn,consumeSignals,consumeSignalsOf,peekDue,settleNameReceipts,runUnit,unitKey,aiPage,runAi}=PersonEnrichmentLane;\n'+
  'const {readAiCursor,writeAiCursor,AI_REST_MS,mootSignals,closeMergedAwayWork,rearmRechecks,metrics,claimMetrics,deferThrownWork}=PersonEnrichmentStore;\n'+
  'const {nextLane}=PersonEnrichmentPlan;\n'+
  'const {priorityWork}=PersonEnrichmentPriority;\n'+
  'const {initPersonTick,tallyPersonUnit,tallyPersonAi}=PersonEnrichmentCounters;\n'),
scopedImports('src/catalog-enrichment-workflow.js','CatalogEnrichmentRunner','const {backgroundHeld,backgroundPaused,ownerRunEnv}=BackgroundPause;\n'+'const {drain,hasRunnableWork,idleProof,BUDGET,DEFER_MINUTES,countingEnv}=CatalogEnrichmentDrain;\n'+
  'const {raisedPace,timerSleep}=D1Pacing;\n'+
  'const {readControl}=CatalogEnrichmentStore;\n'+
  'const {closeHourlyEpisodeProgress,deliverEpisodes,sealEpisode,readAttemptGenChecked}=CatalogEnrichmentEpisodeD1;\n'),
 scoped('src/domain/letterboxd-rated-admission.js','LetterboxdRatedAdmission'),
 scopedImports('src/domain/letterboxd-attach-root.js','LetterboxdAttachRoot','const {agreementNorm}=LetterboxdRatedAdmission;\n'+
  'const {normalizeFilmUrl}=LetterboxdLidOnlyDigest;'),
 scopedImports('src/film-admission-unified.js','FilmAdmissionUnified','const {assertWritable,database,failed,many,one,readAuthority}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {RETRY_POLICY,digestOf,markFailedAttempt,reserveKeyedReceipts}=CanonicalReceipts;\n'+
  'const {OPERATION_KEY_ROUNDS,filmWitnessSpecs,keyedRequestIdOf,ownedAttemptCondition,reconcileOperationKey,runOperationKey}=ReceiptOperationKey;\n'+
  'const {FILM_ADMISSION_OPERATION,RATED_ADMISSION_ORIGIN}=CanonicalRatedAdmission;\n'+
  'const {admissionClosedError,admissionRoute,authorityAssertion,d1BatchCondition,readAdmissionAuthority}=LetterboxdAdmissionAuthority;\n'+
  'const {admissionOperationKey}=LetterboxdAdmissionD1;\n'+
  'const {hasLidAdmissionTable,placeIndex}=CanonicalFilmAdmission;\n'+
  'const {planFilmSearchIndexUnit}=FilmSearchIndexUnit;\n'+
  'const {PAGE_CHECK_ROUTES,evidenceInsertStatement,evidenceKeyOf,evidencePropositionCondition,evidencePropositionRecorded,identityEvidenceStatus,initialSliceShape}=IdentityEvidence;\n'+
  'const {claimLedgerEligibleProofGuard,claimLedgerGuard,claimLedgerGuardStatement,readClaimLedgerDecision}=ClaimLedgerVeto;\n'+
  'const presentedFilmPolicy=policyExcludedPresentedFilm;'),
 scopedImports('src/discovery-unified-admission.js','DiscoveryUnifiedAdmission','const {database,failed,many,one}=FilmPersonAuthority;\n'+
  'const {TMDB_MOVIE_PROOF_KIND,admitTmdbMany,admitUnified,proofFromDiscoveryRow,tmdbMovieProofDigest}=FilmAdmissionUnified;\n'+
  'const presentedFilmPolicy=policyExcludedPresentedFilm;'),
 scopedImports('src/letterboxd-diary-feed.js','LetterboxdDiaryFeed','const {database,many,one}=FilmPersonAuthority;\n'+
  'const {TMDB_DIARY_PROOF_KIND,admitUnified,tmdbDiaryProofDigest}=FilmAdmissionUnified;\n'+
  'const {replacedMovieSuccessor}=FilmFormerIds;\n'+
  'const presentedFilmPolicy=policyExcludedPresentedFilm;'),
 // ADR 0321 (AIR-1260): the Collections writer, read model, bounded import and the one command layer of /api/collections and the collection_* tools.
 scoped('src/domain/collections.js','CollectionsDomain'),
 scopedImports('src/collection-events.js','CollectionEvents','const {many,one}=FilmPersonAuthority;\nconst {publishEvent}=EventRecordStore;\nconst {sha256Hex}=Sha256Sync;'),
 scopedImports('src/collections-store.js','CollectionsStore','const {database,many,one}=FilmPersonAuthority;\nconst {sha256Hex}=Sha256Sync;\nconst {collectionEventId,collectionEventInput,publishChange,readEventFilm}=CollectionEvents;\nconst {publishEvent}=EventRecordStore;\nconst {readPersonalMarks}=PersonFilmFacts;'),
 scopedImports('src/collection-evaluator.js','CollectionEvaluator','const {database,many,one}=FilmPersonAuthority;\nconst {eventWitnessStatements,planEventInsert}=EventRecordStore;\nconst {requireD1Route}=EventAuthority;\nconst {readPersonalMarks}=PersonFilmFacts;\n'+
  'const {finishImport,readActiveMembers}=CollectionsStore;\nconst {collectionEventId,collectionEventInput}=CollectionEvents;\nconst {milestonePlan}=CollectionsDomain;'),
 scopedImports('src/collections-read.js','CollectionsRead','const {database,many}=FilmPersonAuthority;\nconst {CANONICAL_READ_MAX_IDS,displayTitles}=CanonicalReadModel;\n'+'const {rarityByFilm,rarityFilter}=AiringRarityRead;\n'+
  'const {readFilmReleaseStates,releaseReady}=FilmRelease;\n'+
  'const {readFactAuthorities,readPersonalMarks,readProgrammeSet,readWatchlistMarks}=PersonFilmFacts;\n'+
  'const {readCompletedAt}=CollectionEvents;\nconst {listAnticipated}=FilmAnticipation;\nconst {genreKey,genresOf,startedFilmsStatement}=FilmSearchReader;\nconst {normalizeFilmSearchText}=FilmSearch;\n'+
  'const {readCountriesByFilm}=FilmTmdbDetail;\nconst {listStartedIds,readAuthority:readStartedAuthority}=StartedD1;\n'+
  'const {COLLECTION_MAX,CollectionsError,getCollection,listCollectionRows,readActiveMembers}=CollectionsStore;\n'+
  'const {COLLECTION_SORTS,MEMBER_FILTERS,MEMBER_SORTS,PROGRESS_FILTERS,countUnwatchedMatches,hasUnwatchedMatch,progressOf,segmentsOf,sortCollections,sortMembers,unwatchedCounts}=CollectionsDomain;'),
 scopedImports('src/film-movie-check.js','FilmMovieCheck','const presentedFilmPolicy=policyExcludedPresentedFilm;'),
 scopedImports('src/collections-import.js','CollectionsImport','const {database,many,one}=FilmPersonAuthority;\n'+
  'const {CollectionsError,answerImportItem,finishImport,getCollection,openImport,readActiveMembers,readImport,readImportItem,registerSource,settleImportItems,survivorsOf}=CollectionsStore;\n'+
  'const {SYSTEMIC,TMDB_COLLECTIONS_PROOF_KIND,admitTmdbMany,collectionsProofDigest,excludedTmdbMovie}=FilmAdmissionUnified;\nconst {callBudget,inTmdbGroups,withOneWake}=CallBudget;\n'+
  'const {checkTmdbMovie}=FilmMovieCheck;\nconst ownerExcluded=ownerPolicyExcludedTmdb;'),
 scopedImports('src/film-owner-admit.js','FilmOwnerAdmit','const {database,many}=FilmPersonAuthority;\nconst {digestOf}=CanonicalReceipts;\n'+
  'const {TMDB_PARALLEL,callBudget,inTmdbGroups,withOneWake}=CallBudget;\nconst {survivorsOf}=CollectionsStore;\n'+
  'const {SYSTEMIC,TMDB_OWNER_PROOF_KIND,admitTmdbMany,ownerProofDigest}=FilmAdmissionUnified;\nconst {checkTmdbMovie}=FilmMovieCheck;\n'+
  'const {removedFilmIds}=FilmRemoval;\nconst {admissionRoute,readAdmissionAuthority}=LetterboxdAdmissionAuthority;\nconst ownerExcluded=ownerPolicyExcludedTmdb;'),
 scopedImports('src/collections-admin.js','CollectionsAdmin','const {database,many,one}=FilmPersonAuthority;\nconst {titlesOf}=CollectionsRead;\n'+
  'const {MATCH_KEY}=CollectionsImport;\nconst {CollectionsError,MEMBERSHIP_ROW_MAX,OPEN_ITEM_SQL,survivorsOf}=CollectionsStore;'),
 scopedImports('src/collections-api.js','CollectionsApi','const {database,one}=FilmPersonAuthority;\nconst {filmsByTmdb,readExclusionPage,readUnsettled}=CollectionsAdmin;\n'+
  'const {CollectionsError,collectionIdAt,readNumbers,addManual,applyMembers,planMembers,createCollection,deleteCollection,excludeGlobal,excludeLocal,finishImport,moveExclusion,readImportItem,readExclusions,readFilmMemberships,readImportList,readStanding,readSources,renameCollection,restoreGlobal,restoreLocal}=CollectionsStore;\n'+
  'const {listCollections,readCollection,readSelection,titlesOf}=CollectionsRead;\nconst {readCollectionLimits}=OwnerSettings;\nconst {dismissImportItem,importReport,matchImportItem,runImportRun,runImportStep,startImport}=CollectionsImport;\nconst {MEMBER_FILTERS,PREDICTION_PRESETS,PROGRESS_FILTERS,RATING_FILTERS}=CollectionsDomain;\nconst {evaluateCollection,evaluateForFilms}=CollectionEvaluator;'),
 fs.readFileSync('src/collections-route.js','utf8'),
 scopedImports('src/identity-evidence-refusal.js','IdentityEvidenceRefusal','const {assertWritable,database,failed,one,readAuthority}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {ownedAttemptCondition}=ReceiptOperationKey;\n'+
  'const {admissionClosedError,admissionRoute,authorityAssertion,d1BatchCondition,readAdmissionAuthority}=LetterboxdAdmissionAuthority;\n'+
  'const {RELEASE,UNIFIED_ADMISSION_ORIGIN,keyOfScheme,releasedOk}=FilmAdmissionUnified;\n'+
  'const {LOOKUP_ANSWER_CLASS,LOOKUP_METHOD,LOOKUP_RELATION,evidenceKeyOf,identityEvidenceStatus,normalizeEvidence}=IdentityEvidence;',{transform:src=>src.replace(/^export \{releasedOk as refusalReleasedOk\};\r?\n/m,'')}),
 scopedImports('src/letterboxd-diary-admission.js','LetterboxdDiaryAdmission','const {allowedHop,isChallenge,isFilmPage,pageEvidence}=LetterboxdIdentity;\n'+
  'const {PAGE_CHECK_ROUTES,identityEvidenceStatus,planIdentityEvidence,readEvidence}=IdentityEvidence;\n'+
  'const {movieDetailAgrees,pageTmdbObservation,tvDetailAgrees}=LetterboxdRatedAdmission;\n'+
  'const {attachRoot}=LetterboxdAttachRoot;\n'+
  'const {SYSTEMIC,admitUnified,evidenceFault,keyOfScheme,verifiedPair}=FilmAdmissionUnified;\n'+
  'const {recordRefusal:recordTypedRefusal}=IdentityEvidenceRefusal;'),
 scopedImports('src/watchlist-admission-unified.js','WatchlistAdmissionUnified','const {SYSTEMIC,admitUnified,evidenceFault,keyOfScheme,verifiedPair}=FilmAdmissionUnified;\n'+
  'const {database,one}=FilmPersonAuthority;\n'+
  'const {PAGE_CHECK_ROUTES,identityEvidenceStatus,planIdentityEvidence,readEvidence}=IdentityEvidence;\n'+
  'const {recordRefusal:recordTypedRefusal}=IdentityEvidenceRefusal;\n'+
  'const pageEvidence=(...args)=>LetterboxdIdentity.pageEvidence(...args);\n'+
  'const tmdbCheckState=(...args)=>LetterboxdRatedAdmission.tmdbCheckState(...args);\n'+
  'const attachRoot=(...args)=>LetterboxdAttachRoot.attachRoot(...args);'),
 scopedImports('src/letterboxd-lid-attach.js','LetterboxdLidAttach','const {assertWritable,database,failed,many,one,readAuthority}=FilmPersonAuthority;\n'+
  'const {fenced}=CanonicalMutations;\n'+
  'const {RETRY_POLICY,digestOf}=CanonicalReceipts;\n'+
  'const {currentTargetOf,keyedRequestIdOf,runOperationKey}=ReceiptOperationKey;\n'+
  'const {hasLidAdmissionTable}=CanonicalFilmAdmission;\n'+
  'const {FILM_ADMISSION_OPERATION,RATED_ADMISSION_ORIGIN}=CanonicalRatedAdmission;\n'+
  'const {admissionClosedError,admissionRoute,authorityAssertion,d1BatchCondition,readAdmissionAuthority}=LetterboxdAdmissionAuthority;\n'+
  'const {evidenceInsertStatement,ownEvidenceRowCondition,planIdentityEvidence}=IdentityEvidence;\n'+
  'const {ATTACH_WRITER,attachWriterOnCondition,attachWriterSchemaReady,readWriter}=IdentityEvidenceWriter;\n'+
  'const {attachRoot}=LetterboxdAttachRoot;'),
 scopedImports('src/domain/letterboxd-lid-only-proof.js','LetterboxdLidOnlyProof','const {TMDB_STATES,pageTmdbObservation}=LetterboxdRatedAdmission;\n'+
  'const {LID_ONLY_PROOF_VERSION,lidOnlyProofDigest,normalizeFilmUrl}=LetterboxdLidOnlyDigest;'),
 scoped('src/domain/letterboxd-import-registry.js','LetterboxdImportRegistry'),
 scoped('src/domain/letterboxd-archive-zip.js','LetterboxdArchiveZip'),
// AIR-1076: the engine of the one-press archive import.
scopedImports('src/domain/letterboxd-archive-import.js','LetterboxdArchiveImport','const {readExportRows,CsvError}=LetterboxdExport;const {archiveGeneratedAt,readLetterboxdArchive,ArchiveError}=LetterboxdArchiveZip;const {applyObservation,compareObservations,observe}=PersonalFacts;'),
 fs.readFileSync('src/admin/letterboxd-import.js','utf8'),
 scopedImports('src/letterboxd-rated-archive-unified.js','LetterboxdRatedArchiveUnified','const {pageEvidence}=LetterboxdIdentity;\n'+
  'const {identityEvidenceStatus,planIdentityEvidence,readEvidence}=IdentityEvidence;\n'+
  'const {tmdbCheckState}=LetterboxdRatedAdmission;\n'+
  'const {attachRoot}=LetterboxdAttachRoot;\n'+
  'const {admitUnified}=FilmAdmissionUnified;\n'),
 fs.readFileSync('src/letterboxd-rated-candidates.js','utf8'),
// AIR-1224: the marks of the Films an archive no longer holds, the last step of that job.
 scopedImports('src/letterboxd-archive-reconcile.js','LetterboxdArchiveReconcile','const {readFactStates,bulkFactStatements,observe}=PersonalFacts;\nconst {viewingMarker,VIEWING_COLUMNS}=PersonalDiary;\nconst {displayTitles}=CanonicalReadModel;\nconst {normalizeFilmSearchText}=FilmSearch;'),
// AIR-1078 (ADR 0292): the import job, its Workflow body and its tick. Closed while LETTERBOXD_ARCHIVE_IMPORT is not `on`.
 scopedImports('src/letterboxd-archive-job.js','LetterboxdArchiveJob','const {database}=FilmPersonAuthority;\nconst {readImportArchive,planImport}=LetterboxdArchiveImport;\nconst {readFactStates,bulkFactStatements,rowObservation}=PersonalFacts;\nconst {viewingMarker,bulkViewingStatements,viewingRowToEntry,VIEWING_COLUMNS}=PersonalDiary;\nconst {pageEvidence}=LetterboxdIdentity;const {pageTmdbObservation,visibleTmdbLinks}=LetterboxdRatedAdmission;const {admitRatedArchiveUnified}=LetterboxdRatedArchiveUnified;const {SYSTEMIC}=FilmAdmissionUnified;\nconst {reconcileStep,MARKS_REMOVED,MARKS_KEPT,MARKS_UNCHECKED}=LetterboxdArchiveReconcile;'),
 // AIR-1121 (ADR 0300): «Это не тот фильм», one Film checked on the owner's press.
 scopedImports('src/film-letterboxd-check.js','FilmLetterboxdCheck','const {removedFilmIds}=FilmRemoval;\nconst {database,failed,many,one,readAuthority}=FilmPersonAuthority;\nconst {STAGE_OPEN_SQL,markerState,compareObservations,rowObservation,KINDS}=PersonalFacts;\nconst {letterboxdClaimMoveStatements}=CanonicalMutations;const {displayTitles}=CanonicalReadModel;\nconst {classifyRatedArchiveCheck}=LetterboxdRatedArchiveUnified;const {pageEvidence}=LetterboxdIdentity;const {pageTmdbObservation}=LetterboxdRatedAdmission;\nconst {TMDB_DIARY_PROOF_KIND,admitUnified,tmdbDiaryProofDigest}=FilmAdmissionUnified;'),
 // AIR-1190 (ADR 0305): the owner's replacement of the TMDB id of one stopped Film.
 scopedImports('src/film-tmdb-replace.js','FilmTmdbReplace','const {removedFilmIds}=FilmRemoval;\n'+'const {readProductionCountries}=FilmTmdbDetail;\n'+'const {database,failed,many,one}=FilmPersonAuthority;\nconst {fenced}=CanonicalMutations;\nconst {displayTitles}=CanonicalReadModel;\nconst {fetchTmdbIdentity}=CatalogEnrichmentSources;\nconst {FREE_SQL,freeParams,writeSuccessor,storedIdentity,comparable}=CatalogEnrichmentDeadTmdb;'),
 // AIR-1195 (ADR 0311): the owner's removal and restore.
 scopedImports('src/film-removal-owner.js','FilmRemovalOwner','const {assertWritable,database,failed,many,one,readWriterGate}=FilmPersonAuthority;\nconst {fenced}=CanonicalMutations;\nconst {planFilmSearchIndexUnit}=FilmSearchIndexUnit;\nconst {ACTIVE_ANTICIPATION_SQL}=FilmAnticipation;\nconst {CANONICAL_READ_MAX_IDS,displayTitles}=CanonicalReadModel;\nconst {readAvailabilityByFilm}=AvailabilityReader;\nconst {listRemovedFilms}=FilmRemoval;'),
 scoped('src/epg-channel-d1.js','EpgChannelD1'),
 scoped('src/domain/epg-channel-admin.js','EpgChannelAdmin'),
 scopedImports('src/guide-route.js','GuideRoute','const {airingTablesPresent}=AiringContext;\nconst {REMOVABLE_BASES}=AiringCorrection;\nconst {rareFilmsOf,rarityFilter}=AiringRarityRead;\nconst {readGuideEpoch,readGuideWindow}=AvailabilityReader;\n'+
  'const {guideFilmCards}=PersonPageRoute;\n'+
  'const {readFactAuthorities,readWatchedMarks,readWatchlistMarks,sameFactAuthorities}=PersonFilmFacts;\n'+
  'const {readSnapshot}=EpgChannelD1;'),
 fs.readFileSync('src/admin/channels.js','utf8'),
 scoped('src/domain/limbo-inventory.js','LimboInventory'),
 fs.readFileSync('src/admin/limbo.js','utf8'),
 fs.readFileSync('src/admin/limb-stuck.js','utf8'),
 scoped('src/domain/identity-work-inventory.js','IdentityWorkInventory'),
 fs.readFileSync('src/admin/identity-work.js','utf8'),
 fs.readFileSync('src/admin/identity-owner-action.js','utf8'),
 fs.readFileSync('src/admin/lid-recheck.js','utf8'),
 fs.readFileSync('src/admin/settings.js','utf8'),
 fs.readFileSync('src/admin/background.js','utf8'),
 fs.readFileSync('src/admin/dashboard.js','utf8'),
 fs.readFileSync('src/admin/posters.js','utf8'),
 fs.readFileSync('src/admin/prediction-recovery-intent.js','utf8'),
 scoped('src/domain/admin-actions.js','AdminActions'),
 scoped('src/domain/discovery-recovery.js','DiscoveryRecovery'),
 scopedImports('src/domain/discovery-identity-group.js','DiscoveryIdentityGroup','const {identityCommand,identityMovieId,identityVersion}=DiscoveryIdentity;'),
 fs.readFileSync('src/admin/discovery-recovery.js','utf8'),
 fs.readFileSync('src/admin/limb-add-film.js','utf8'),
 fs.readFileSync('src/admin/identity-group.js','utf8'),
 fs.readFileSync('src/admin/owner-reviews.js','utf8'),
 fs.readFileSync('src/admin/film-title-route.js','utf8'),
 fs.readFileSync('src/admin/film-metadata-route.js','utf8'),
 fs.readFileSync('src/admin/film-letterboxd-check.js','utf8'),
 fs.readFileSync('src/admin/film-tmdb-replace.js','utf8'),
 fs.readFileSync('src/admin/film-removal.js','utf8'),
 fs.readFileSync('src/admin/film-prediction.js','utf8'),
 fs.readFileSync('src/admin/film-titles.js','utf8'),
 fs.readFileSync('src/admin/person-name-route.js','utf8'),
 scoped('src/watchlist-discovery-ack.js','WatchlistDiscoveryAck'),
 scoped('src/watchlist-discovery-coverage.js','WatchlistDiscoveryCoverage'),
 scopedImports('src/watchlist-discovery-settle.js','WatchlistDiscoverySettle','const {readAckSchema,acknowledgeChange,withAckSchemaScope}=WatchlistDiscoveryAck;\n'+
  'const {currentShowingProof}=WatchlistDiscoveryCoverage;\n'+
  'const {usableCoreReadiness,usableCoreField}=FilmReadiness;\n'+
  'const {anchorDigest,applicableSources,computeAnchors}=CatalogEnrichmentPlan;\n'),
 fs.readFileSync('src/watchlist-discovery-intent.js','utf8'),
 scopedImports('src/watchlist-discovery-serving.js','WatchlistDiscoveryServing','const {readHandoffSummary}=WatchlistDiscoveryAck;\n'+
  'const {SETTLE_CEILING_MS}=WatchlistDiscoverySettle;\n'+
  'const {refusalFamilyStatus}=IdentityEvidenceRefusal;\n'+
  'const {readClaimLedgerLookup}=ClaimLedgerVeto;\n'),
 fs.readFileSync('src/discovery-workflow.js','utf8'),
 scopedImports('src/prediction-research-store.js','PredictionResearchStore','const {database,many,one}=FilmPersonAuthority;'),
 scoped('src/prediction-executor-prompt.js','PredictionExecutorPrompt'),
 scopedImports('src/prediction-executor-sources.js','PredictionExecutorSources','const {database,many}=FilmPersonAuthority;'),
 scopedImports('src/prediction-executor-research.js','PredictionExecutorResearch','const {USER_AGENT,readCapped}=PredictionExecutorSources;\n'+
  'const {FACTS_SYSTEM,PREDICT_SYSTEM}=PredictionExecutorPrompt;'),
scopedImports('src/prediction-executor.js','PredictionExecutor','const {backgroundHeld}=BackgroundPause;\n'+
  'const {d1ErrorClass}=D1Cost;\n'+
  'const {costOf,readReply}=PersonEnrichmentAi;\n'+
  'const {canonicalJson}=CatalogEnrichmentPlan;\n'+
  'const {sha256Hex}=Sha256Sync;\n'+
  'const {adjustSpend,recordSpend,readSeriesFilmIds,readSpend,readResearch,writeFilmCollection,writeResearch}=PredictionResearchStore;\n'+
  'const {EXECUTOR_MODEL,FACTS_SYSTEM,PREDICT_SYSTEM,buildFingerprint,buildPrediction,cleanFacts,parseAnswer,usableFacts,withoutTarget,scrubTarget,predictionFacts,verifyFacts}=PredictionExecutorPrompt;\n'+
  'const {SEARCH_USD,SourceStop,WEB_MAX_CHARS,readCollectionBacklog,readExamples,readTmdbMovie,readWikipedia,searchWeb,tmdbIdOf,within}=PredictionExecutorSources;\n'+
  'const {ARMS,ARM_FACTS_SYSTEM,ARM_FACTS_TOKENS,ARM_PREDICT_SYSTEM,ARM_REVIEW_FACTS_SYSTEM,MAX_ARM_FILMS,MIN_RELEVANT,TARGETED_LIMIT,cleanAspects,generalQuery,hasReviewObservations,missingAspects,observedBy,rankCandidates,readKinopoiskReviews,readPublications,relevantRows,reviewPage,targetedQuery,withoutPublicOpinion,withoutPublicSections}=PredictionExecutorResearch;\n'),
 'async function runPredictionExecutorWorkflow(env,payload,step,options){return PredictionExecutor.runPredictionExecutor(env,payload,step,predictionExecutorPorts(env),options);}\n'+
  'async function runProducerWorkflow(env,payload,step){return CanonicalProducerWorkflow.runProducerWorkflow(env,payload,step);}\n'+
  '// AIR-570 (ADR 0186): the dormant Letterboxd Sync Workflow. No binding names this class and no cron calls it; the phase ports are supplied by the cutover (AIR-571), so an instance without them fails closed.\n'+
  'async function runLetterboxdWorkflow(env,payload,step){return LetterboxdSync.run(env,payload,step,{ports:typeof letterboxdPorts==="function"?letterboxdPorts(env):{}});}\n'+
  'async function runLetterboxdImportWorkflow(env,payload,step){return LetterboxdArchiveJob.runImport(env,payload,step);}\n'+
  'export { runDiscoveryWorkflow, reconcileDiscoveryWorkflow, runEpgWorkflow, runProducerWorkflow, runLetterboxdWorkflow, runLetterboxdImportWorkflow, runPredictionStartWorkflow, runCatalogEnrichmentWorkflow, runPersonEnrichmentWorkflow, runPredictionExecutorWorkflow };',
 fs.readFileSync('src/event-publication.js','utf8').replace(/^export /gm,''),
 fs.readFileSync('src/catalog-enrichment-episode.js','utf8').replace(/^export /gm,''),
 fs.readFileSync('src/worker.js','utf8'),
].join('\n'));
writeAtomic('dist/server/workflow-entry.js',["import { WorkflowEntrypoint } from 'cloudflare:workers';","import worker, { runDiscoveryWorkflow, runEpgWorkflow, runProducerWorkflow, runLetterboxdWorkflow, runLetterboxdImportWorkflow, runPredictionStartWorkflow, runCatalogEnrichmentWorkflow, runPersonEnrichmentWorkflow, runPredictionExecutorWorkflow } from './index.js';",'export default worker;','export class DiscoveryWorkflow extends WorkflowEntrypoint {','  async run(event, step){','    return runDiscoveryWorkflow(this.env, event?.payload??{}, step);','  }','}','export class EpgWorkflow extends WorkflowEntrypoint {','  async run(event, step){','    return runEpgWorkflow(this.env, event?.payload??{}, step);','  }','}','export class ProducerWorkflow extends WorkflowEntrypoint {','  async run(event, step){','    return runProducerWorkflow(this.env, event?.payload??{}, { do: (name, fn) => name === \'work\' ? step.do(name, { retries: { limit: 5, delay: \'10 seconds\', backoff: \'exponential\' }, timeout: 600000 }, fn) : step.do(name, fn) });','  }','}','export class LetterboxdWorkflow extends WorkflowEntrypoint {','  async run(event, step){','    return runLetterboxdWorkflow(this.env, event?.payload??{}, step);','  }','}','export class LetterboxdImportWorkflow extends WorkflowEntrypoint {','  async run(event, step){','    return runLetterboxdImportWorkflow(this.env, event?.payload??{}, step);','  }','}','export class PredictionStartWorkflow extends WorkflowEntrypoint {','  async run(event, step){','    return runPredictionStartWorkflow(this.env, event?.payload??{}, step);','  }','}','export class CatalogEnrichmentWorkflow extends WorkflowEntrypoint {','  async run(event, step){','    return runCatalogEnrichmentWorkflow(this.env, event?.payload??{}, step);','  }','}','export class PersonEnrichmentWorkflow extends WorkflowEntrypoint {','  async run(event, step){','    return runPersonEnrichmentWorkflow(this.env, {...(event?.payload??{}), instanceId: event?.instanceId}, step);','  }','}','','export class PredictionExecutorWorkflow extends WorkflowEntrypoint {','  async run(event, step){','    return runPredictionExecutorWorkflow(this.env, event?.payload??{}, step);','  }','}'].join('\n'));
for(const entry of fs.readdirSync('dist',{recursive:true,withFileTypes:true})){
 const file=path.join(entry.parentPath??entry.path,entry.name);
 if(entry.isFile()&&!DIST_FILES.includes(file.split(path.sep).join('/'))&&!file.endsWith('.tmp'))fs.rmSync(file,{force:true});
}
