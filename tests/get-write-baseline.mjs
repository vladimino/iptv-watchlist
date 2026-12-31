// AIR-412: the registry behind tests/get-write-audit.mjs. Part one is the inventory (what the audit requests); part two is the baseline of the read routes that
// are KNOWN to write today, each with the exact effects per scenario, the card that removes it and why it exists. Fixing a writer means deleting its entry here:
// the audit then holds the route to "no effect" from that merge on. An entry nobody can reproduce fails the audit as stale.

// ---- inventory ----
// Every prefix (or by-path route) the dispatcher uses, with the GET samples that stand for the reads it serves. An empty list says the prefix serves no GET.
export const PREFIX_ROUTES={
 '/api/admin/':['/api/admin/overview','/api/admin/films?q=hot','/api/admin/people?queue=localization-missing','/api/admin/films?q=hot&queue=localization-missing','/api/admin/films?queue=identity-unresolved','/api/admin/films/film:w1','/api/admin/people/person:director/one','/api/admin/person-search?q=hot','/api/admin/person-id/person%3Aactor%2Fone','/api/admin/person-id/person%3Aactor%2Fone/filmography'],
 '/api/admin/films/':['/api/admin/films/film:w1/metadata','/api/admin/films/film:w1/titles','/api/admin/films/film:w1/letterboxd-check','/api/admin/films/film:w1/tmdb-replace','/api/admin/films/film:w1/removal','/api/admin/films/removed'],
 '/api/admin/films/policy-removal':['/api/admin/films/policy-removal'],
 '/api/admin/people/':[],
 '/api/admin/dashboard':['/api/admin/dashboard'],
 '/api/admin/health':['/api/admin/health'],
 '/api/admin/limb/':[], // ADR 0306, 0312: its reads are registered below
 '/api/admin/limb/stuck':['/api/admin/limb/stuck'],
 '/api/admin/limb/candidates':['/api/admin/limb/candidates?key=hot%20film%7C2020'],
 '/api/admin/limb/not-film':['/api/admin/limb/not-film'],
 '/api/admin/limb/answers':['/api/admin/limb/answers'],
 '/api/admin/limbo':['/api/admin/limbo','/api/admin/limbo?cause=backoff&subsystem=prediction&kind=film&age=14&limit=5'],
 '/api/admin/identity-work/owner-action':['/api/admin/identity-work/owner-action'],
 '/api/admin/letterboxd/lid-recheck':['/api/admin/letterboxd/lid-recheck'], // AIR-675: POST-only owner re-check; a GET answers 405 and does nothing
 '/api/admin/identity-work':['/api/admin/identity-work','/api/admin/identity-work?type=letterboxd_rated_candidate&limit=5'],
 '/api/admin/channels/':['/api/admin/channels','/api/admin/channels?q=sport&queue=unclassified&limit=5'],
 '/api/admin/background':['/api/admin/background'], // AIR-1157 (ADR 0303): the pause switches, a pure read
 '/api/admin/background/run':['/api/admin/background/run'], // ADR 0307: POST-only owner run-now; a GET answers 405 and does nothing
 '/api/admin/settings':['/api/admin/settings'],
 '/api/admin/settings/catalog-enrichment':['/api/admin/settings/catalog-enrichment'],
 '/api/admin/settings/values':['/api/admin/settings/values'], // AIR-1188: owner-verified pure read; without a credential it refuses and touches nothing
 '/api/admin/prediction-recovery-intent/':['/api/admin/prediction-recovery-intent/preview?films=w1,w2&mode=prediction_only','/api/admin/prediction-recovery-intent/preview?films=w1&mode=fingerprint_and_prediction&ttlHours=24','/api/admin/prediction-recovery-intent/cohort?id=pr_000000000000000000000000'],
 '/api/admin/discovery-recovery':['/api/admin/discovery-recovery?key=hot%20film%7C2020'],
 '/api/admin/discovery-recovery/':['/api/admin/discovery-recovery/receipt?idempotencyKey=idem-000000000000001','/api/admin/discovery-recovery/identity-receipt?idempotencyKey=idem-000000000000001','/api/admin/discovery-recovery/policy-exclude?filmId=tmdb_1'],
 '/api/admin/letterboxd-archive/':['/api/admin/letterboxd-archive/import'],
 '/api/anticipated':['/api/anticipated'],
 '/api/collections/':['/api/collections','/api/collections/collection:1','/api/collections/exclusions','/api/collections/exclusions?detail=1','/api/collections/history','/api/collections/unsettled','/api/collections/imports/k1'],
 '/api/channel-favourites':['/api/channel-favourites'],
 '/api/airing-correction':['/api/airing-correction'], // ADR 0333: POST-only owner correction of one airing; a GET answers 405 and does nothing
 '/api/airing-correction/films':['/api/airing-correction/films?q=heat'], // ADR 0333: the choice's title search, a pure read
 '/api/airing-correction/tmdb':['/api/airing-correction/tmdb'], // ADR 0333: POST-only TMDB search of the choice; a GET answers 405 and calls nothing
 '/api/notifications':['/api/notifications'], // AIR-1072: reads over a seeded store are also held to no write by tests/notification-api.mjs
 '/api/notifications/':['/api/notifications/1/read','/api/notifications/read-all'],
 '/api/notification-settings':['/api/notification-settings'],
 '/api/person-subscriptions':['/api/person-subscriptions'], // AIR-1135: the read over a seeded store is also held to no write by tests/notification-person.mjs
 '/api/d1/':['/api/d1/status','/api/d1/persons','/api/d1/persons/review','/api/d1/films/w1','/api/d1/persons/actor/one','/api/d1/persons/actor/one/identity'],
 '/api/enrichment/':[],
 // AIR-648: the internal FilmAggregateV1 read (path-only route behind the Worker-side Access check; the generic audit asks it without a credential, so it must answer 403 and touch nothing; the credentialed GET/HEAD, every verdict and every storage world are audited by tests/film-aggregate-route-audit.mjs).
 '/api/internal/film-aggregate':['/api/internal/film-aggregate?id=tmdb_5','/api/internal/film-aggregate?id=l5'],
 '/api/ui/filter-presets/':['/api/ui/filter-presets/abc'],
 '/api/ui/collection-presets/':['/api/ui/collection-presets/abc'],
};
// Reads the dispatcher serves through a pattern, not a prefix: the typed Film read, and the operational Discovery status view (AIR-430), a query variant of two audited routes.
export const SAMPLES=['/api/enrichment/pipeline/status?view=operational','/api/enrichment/discovery/status?view=operational','/api/catalog/available?anticipated=1','/api/catalog/film-id/tmdb_42?sections=watchlist,availability,personal,predictions','/api/catalog/search?limit=1','/api/catalog/countries','/api/catalog/search?sort=availability&limit=1','/api/catalog/search?soon=true&limit=1','/api/catalog/film-cards?id=film%3Aone','/api/guide/index','/api/guide/index?channel=ch001','/api/guide/cards?film=film%3Aone','/api/catalog/film-id/tmdb_11','/api/catalog/film-id/12345678',
 '/api/catalog/persons','/api/catalog/persons?role=both&watched=1&watchlist=1&programme=1&sort=watched','/api/catalog/persons?archive=1','/api/catalog/persons?soon=1&sort=name','/api/catalog/persons?q=tmdb_person%3A1',
  '/api/catalog/person/person%3Aactor%2Fone','/api/catalog/person/tmdb_person%3A1','/api/catalog/person/person%3Aactor%2Fone/filmography','/api/catalog/person/person%3Aactor%2Fone/filmography?anticipated=1&started=1&genre=%D0%94%D1%80%D0%B0%D0%BC%D0%B0&min_prediction=4&order=title','/api/catalog/person/person%3Aactor%2Fone/stats','/api/catalog/person/person%3Aactor%2Fone/to-watch','/api/catalog/person/person%3Aactor%2Fone/filmography?role=actor&status=watched&watchlist=1&programme=1&order=old&limit=5'];
// A query a route needs to reach its real code (without it the route answers 400).
export const QUERY={'/api/catalog/film-cards':'?id=film%3Aone','/api/enrichment/history':'?filmId=w1','/api/letterboxd/diary':'?filmId=w1'};
// Static pages: assets, never storage.
export const PAGES=['/','/admin','/admin/health','/admin/films','/admin/people','/admin-overview.js','/admin/limb','/admin-limb.js','/admin/limbo','/admin/channels','/admin/collections','/admin-collections.js','/admin/settings','/admin/letterboxd','/admin/actions','/events','/films','/film/w1','/styles.css','/filters.css','/filters.js','/scenarios.js','/app.js','/admin.js','/return-home.js','/anticipated.js','/countries.js','/status-footer.js','/people','/person/person%3Aactor%2Fone','/person-card.js','/person-card.css','/person-catalog.js','/person-catalog.css','/person-page.js','/person-page.css','/person-bell.js'];
// MCP: every tool in tools/list is one of these. A read tool is called with these arguments in every scenario; a write tool is never called (it writes by contract).
export const MCP_READ_TOOLS={
 probe_read:{},enrichment_schema:{},enrichment_profile:{},enrichment_runner:{},enrichment_queue:{},enrichment_status:{},
 prediction_batch_validate:{arguments:{items:[{filmId:'w1',prediction:{}}]}},prediction_batch_manifest:{arguments:{runId:'w1'}},
};
// Arguments of the /mcp/site and /mcp/ops read tools that need them, keyed "<path> <tool>".
export const MCP_PUBLICATION_ARGUMENTS={
 '/mcp/site film_get':{filmId:'tmdb_42'},'/mcp/site film_history':{filmId:'w1'},'/mcp/site film_prediction':{filmId:'tmdb_42'},
 '/mcp/site person_get':{personId:'tmdb_person:1'},'/mcp/site person_filmography':{personId:'tmdb_person:1',status:'unmarked',minPredictedRating:4},
 '/mcp/site analytics_query':{dataset:'prediction_outcomes'},
 '/mcp/site admin_inventory':{view:'health'},
 '/mcp/site limb_read':{view:'stuck'},
 '/mcp/site collection_get':{id:'collection:1'},'/mcp/site collection_import_get':{importKey:'k1'},
 '/mcp/site admin_preview':{action:'discovery_reconsider',key:'hot film|2020'},
 '/mcp/ops prediction_film_diagnostics':{filmId:'w1'},
};
export const MCP_WRITE_TOOLS=['prediction_batch_start','prediction_batch_submit','prediction_batch_hold','prediction_heartbeat','prediction_complete'];

// ---- baseline ----
// Every entry is an effect a read has today. After AIR-413 to AIR-416 no read writes storage: the only entry left is the registered outbound read. `effects` is the exact ordered effect list per scenario
// (a scenario that is not listed has none), `sql` the distinct statements the request ran, in order. `owner` is the card that removes the entry.

export const BASELINE=[
 {id:'tmdb-status-probe',owner:'(none: outbound read, documented)',kind:'outbound-read',
  summary:'The TMDB status route sends one GET to TMDB (movie 11) with the Worker secret. It changes nothing of ours and spends provider quota; it is listed so a second or a non-GET request cannot appear unnoticed.',
  routes:['GET /api/integrations/tmdb/status'],effects:Object.fromEntries(['r2','r2-pending','empty','d1','d1-mirror-missing','d1-mirror-stale','d1-held','d1-pending'].map(name=>[name,['fetch:GET https://api.themoviedb.org/3/movie/11']])),sql:{}},
];
export const MCP_BASELINE=[];
