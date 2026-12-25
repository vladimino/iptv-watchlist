// AIR-1032 (ADR 0273 slice S9): Admin has no snapshot loader, pin or snapshot record route, and reads the run's programme document only where named below. A new read of
// that document in an Admin module fails here.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = file => fs.readFileSync(file, 'utf8');
const admin = ['src/admin-live-reader.js', ...fs.readdirSync('src/admin').filter(name => name.endsWith('.js')).map(name => 'src/admin/' + name),
  ...fs.readdirSync('src/mcp-tools').filter(name => name.startsWith('admin')).map(name => 'src/mcp-tools/' + name)].sort();
const PROGRAMME = /\breadDocument\([^()\n]*'programme'\)|\breadCompletedProgramme\(|\breadProgrammeDocument\(|['"`](?:\.\/)?programme\.json['"`]|\/programme\.json|\b(?:FROM|JOIN) published_epg_document\b/g;
const found = [];
for (const file of admin) for (const match of read(file).match(PROGRAMME) || []) found.push(file + ' ' + match);
assert.deepEqual(found.sort(), [
  // ADR 0273 amendment of 2026-12-23, point 5: search inputs and the programme stand-in name, which no owning fact holds.
  "src/admin-live-reader.js readDocument(env,runId,'programme')",
  // Not an Admin answer: the prediction queue rebuild after an owner's policy exclusion takes the report as its input.
  "src/admin/discovery-recovery.js 'programme.json'",
]);
assert.match(read('src/admin-live-reader.js'), /async function programmeCopy\(env,runId\)\{\n const body=await readDocument\(env,runId,'programme'\);/);

const readSource = read('src/admin/read.js');
assert.doesNotMatch(readSource, /adminLoadSnapshot|adminProjection|ADMIN_SNAPSHOT_CACHE|adminEncodePin|adminDecodePin|PublishedEpg\.|films\\\/|people\\\//);
for (const file of admin) assert.doesNotMatch(read(file), /adminLoadSnapshot|ADMIN_SNAPSHOT_CACHE/, file);
assert.match(read('src/worker.js'), /url\.pathname\.startsWith\('\/api\/admin\/'\)\)return await adminReadRoute\(request,env,url\)/);
const build = read('build.mjs');
assert.ok(build.indexOf('src/admin/read.js') < build.indexOf("src/worker.js','utf8'),\n].join("), 'the read module is loaded before the Worker entry');
console.log('Admin programme read guard: one search-input read, no snapshot loader or pin');
