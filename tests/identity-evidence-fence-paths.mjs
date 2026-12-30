// AIR-702 / ADR 0227 section 5: the closed set of fenced mutation paths, derived from the CODE and the migration, not from a literal map. A new writer of one of the fenced tables or a new transfer opener that is not
// accounted for here fails this test. SYNTHETIC; reads source text only, no database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {HISTORY_WRITER_CONTROL,FENCE_TRIGGERS} from '../src/identity-evidence-fence.js';

const sources=fs.readdirSync('src',{recursive:true}).filter(name=>String(name).endsWith('.js')).map(name=>path.join('src',String(name))).sort();
const text=new Map(sources.map(file=>[file,fs.readFileSync(file,'utf8')]));
const sitesOf=pattern=>Object.fromEntries([...text].map(([file,body])=>[file,(body.match(pattern)||[]).length]).filter(([,n])=>n>0));
const migration=fs.readFileSync('migrations/0056_identity_evidence_commit_witness_fence.sql','utf8');

// ===== 1. discovery_decision_history: every insert site, and the writers it can write =====
{
 const sites=sitesOf(/INSERT INTO discovery_decision_history/g);
 assert.deepEqual(sites,{'src/discovery-authority.js':4},'the only history insert sites');
 const body=text.get('src/discovery-authority.js');
 const writers=new Set();
 for(const match of body.matchAll(/INSERT INTO discovery_decision_history[^\n]{0,900}/g))for(const literal of match[0].matchAll(/'([a-z_]+)'/g))if(/^(resolver_chunk|owner|discovery_identity_correct|discovery_identity_revoke|discovery_reconsider|catalog_policy_exclude|import)$/.test(literal[1]))writers.add(literal[1]);

 const used=new Set();
 for(const [,source] of text)for(const m of source.matchAll(/writer:\s*'(resolver_chunk|owner|discovery_identity_correct|discovery_identity_revoke|discovery_reconsider|catalog_policy_exclude|import)'/g))used.add(m[1]);
 for(const writer of used)assert.ok(writer in HISTORY_WRITER_CONTROL,'a history writer value of the code is in the closed map: '+writer);
 // Every writer an owner step hands to the history (`{lease,writer:'…'}`), whatever its name: a new name must enter the map, and one the trigger would not consume a witness for
 // cannot be added unnoticed (the owner's «Не фильм» and «Это фильм» wrote names outside it and failed under an active writer).
 const handed=[...text.values()].flatMap(source=>[...source.matchAll(/\blease\s*,\s*writer\s*:\s*'([a-z_]+)'/g)].map(m=>m[1]));
 assert.ok(handed.length>=6,'the owner writes are found');
 for(const writer of handed)assert.ok(Object.hasOwn(HISTORY_WRITER_CONTROL,writer),'an owner write hands a history writer of the closed map: '+writer);
 // The writer vocabulary the database knows (the CHECK on the table), minus the two deliberately ungated ones, is exactly the fenced map.
 const known=[...new Set(fs.readdirSync('migrations').filter(n=>/^\d{4}_.*\.sql$/.test(n)).map(n=>fs.readFileSync('migrations/'+n,'utf8')).join('\n').match(/writer IN \('resolver_chunk'[^)]*\)/g)||[])];
 assert.ok(known.length>=1,'the history writer vocabulary is a CHECK of the schema');
 const vocabulary=[...known.at(-1).matchAll(/'([a-z_]+)'/g)].map(m=>m[1]);
 const fenced=Object.keys(HISTORY_WRITER_CONTROL).filter(name=>HISTORY_WRITER_CONTROL[name]);
 assert.deepEqual(vocabulary.filter(name=>!['catalog_policy_exclude','import'].includes(name)).sort(),fenced.sort(),'every history writer is either fenced or one of the two documented ungated ones');
 // The trigger's WHEN list and CASE mapping are the same map as the code's.
 const when=/WHEN NEW\.writer IN \(([^)]*)\)/.exec(migration)[1];
 assert.deepEqual([...when.matchAll(/'([a-z_]+)'/g)].map(m=>m[1]).sort(),fenced.sort(),'the trigger fences exactly the code map');
 assert.ok(/WHEN 'resolver_chunk' THEN 'discovery_decision' ELSE 'discovery_owner'/.test(migration));
 for(const [writer,control] of Object.entries(HISTORY_WRITER_CONTROL)){if(control)assert.equal(control,writer==='resolver_chunk'?'discovery_decision':'discovery_owner');}
 // Each site sends its fence from the same module: no history insert without a fence helper in the file.
 assert.ok(/historyFence/.test(body)&&/ownerFenceStatements/.test(body));
}

// ===== 2. film_external_id: every insert site, and which can carry the bridge-claim shape =====
{
 const sites=sitesOf(/INTO film_external_id/g);
 // ADR 0300: the third canonical-mutations site moves an existing `letterboxd` claim between Films (provenance owner_film_check); it never builds the bridge shape.
 assert.deepEqual(sites,{'src/canonical-mutations.js':3,'src/film-admission-unified.js':1,'src/film-admission.js':3,'src/letterboxd-lid-attach.js':1},'the only Film external id insert sites');
 // ADR 0295: nothing constructs the bridge-claim shape (provenance source ratings_alias_bridge with adr 0184) any more.
 const constructors=Object.entries(Object.fromEntries(text)).filter(([,body])=>/LETTERBOXD_CLAIM_SOURCE|source:\s*'ratings_alias_bridge'/.test(body)&&/adr:\s*'0184'/.test(body)).map(([file])=>file);
 assert.deepEqual(constructors,[],'no constructor of the fenced provenance');
 // Every other insert site writes another scheme, another source or another adr, so the trigger leaves it alone.
 const admission=text.get('src/film-admission.js');
 assert.ok(!/ratings_alias_bridge/.test(admission)&&!/'0184'/.test(admission));
 assert.ok(!/ratings_alias_bridge/.test(text.get('src/letterboxd-lid-attach.js')));
 // The generic upsert (canonical-mutations) carries a witness through `evidence`; the merge insert writes `trusted = 0`.
 assert.ok(/SELECT \?,scheme,value,0,conflicting,provenance_json FROM film_external_id/.test(text.get('src/canonical-mutations.js')),'the merge transfer inserts untrusted rows');
 assert.ok(/WHEN NEW\.scheme = 'letterboxd' AND NEW\.trusted = 1 AND NEW\.conflicting = 0/.test(migration));
}

// ===== 3. discovery_transfer: every opener of `loading` sends the opening witness =====
{
 const sites=sitesOf(/UPDATE discovery_transfer SET state=\\'loading\\'/g);
 assert.deepEqual(Object.keys(sites),['src/discovery-authority.js'],'the transfer openers live in one module');
 const body=text.get('src/discovery-authority.js');
 // Every opener statement is preceded, in its own batch, by the fence helper's `before` and followed by its `after`.
 const openers=[...body.matchAll(/UPDATE discovery_transfer SET state=\\'loading\\'/g)].length;
 const withFence=(body.match(/\.\.\.(opening|sealOpening|jobOpening|catalogOpening|segmentOpening|openingWitness)\.before/g)||[]).length;
 assert.equal(withFence,openers-1,'every opening batch carries the witness (the catalog opener has two statement shapes in one batch: 7 statements, 6 batches)');
 assert.ok(/UPDATE discovery_transfer SET state=\\'idle\\'/.test(body));
 assert.ok(/discovery_transfer_open_commit_fence/.test(migration)&&FENCE_TRIGGERS.includes('discovery_transfer_open_commit_fence'));
}

console.log('identity evidence fence paths: ok');
