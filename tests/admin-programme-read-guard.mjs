// AIR-1032 (ADR 0273 slice S9) and ADR 0273 amendment 9: Admin has no snapshot loader, pin or snapshot record route, and no Admin answer reads the published programme document. A read of it in an
// Admin module fails here.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = file => fs.readFileSync(file, 'utf8');
const admin = ['src/admin-live-reader.js', ...fs.readdirSync('src/admin').filter(name => name.endsWith('.js')).map(name => 'src/admin/' + name),
  ...fs.readdirSync('src/mcp-tools').filter(name => name.startsWith('admin')).map(name => 'src/mcp-tools/' + name)].sort();
const PROGRAMME = /(?<!LetterboxdAdmissionDocuments\.)\breadDocument(?:At)?\b|\breadCompletedShows\b|\breadCompletedProgramme\b|\breadProgrammeDocument\b|\bloadPredictionDiagnosticSnapshot\b|['"`](?:\.\/)?programme\.json['"`]|\/programme\.json|\b(?:FROM|JOIN) published_epg_document\b/g;
const found = [];
for (const file of admin) for (const match of read(file).match(PROGRAMME) || []) found.push(file + ' ' + match);
assert.deepEqual(found.sort(), []);
// The reader takes the run and its membership from the publication, nothing else.
assert.match(read('src/admin-live-reader.js'), /^import \{currentGeneration,readMembers\} from '\.\/published-epg\.js';$/m);
assert.equal(read('src/admin-live-reader.js').match(/from '\.\/published-epg\.js'|import\([^)]*published-epg/g).length, 1);

const readSource = read('src/admin/read.js');
assert.doesNotMatch(readSource, /adminLoadSnapshot|adminProjection|ADMIN_SNAPSHOT_CACHE|adminEncodePin|adminDecodePin|PublishedEpg\.|films\\\/|people\\\//);
for (const file of admin) assert.doesNotMatch(read(file), /adminLoadSnapshot|ADMIN_SNAPSHOT_CACHE/, file);
assert.match(read('src/worker.js'), /url\.pathname\.startsWith\('\/api\/admin\/'\)\)return await adminReadRoute\(request,env,url\)/);
// AIR-1298: the prediction card and list are D1 reads; the old recovery read, which loaded the programme document, is gone and no Admin module or MCP view may bring it back.
assert.ok(admin.includes('src/admin/film-prediction.js'));
assert.doesNotMatch(read('src/admin/film-prediction.js'), /loadJSON|env\.BUCKET/);
assert.doesNotMatch(read('src/worker.js') + read('src/mcp-tools/admin-reads.js'), /adminPredictionRecoveryRoute|\/api\/admin\/prediction-recovery'/);
const build = read('build.mjs');
assert.ok(build.indexOf('src/admin/read.js') < build.indexOf("src/worker.js','utf8'),\n].join("), 'the read module is loaded before the Worker entry');
console.log('Admin programme read guard: no Admin read of the programme document, no snapshot loader or pin');
