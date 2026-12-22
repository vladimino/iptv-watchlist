import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-408: the persistent sqlite3 behind the test stand-ins must behave like the one-process-per-call it replaced: same results, same failures, no state
// that survives a call, a replaced file is a new database. These cases are the contract; the suite's speed rests on them.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {approvedMigrationChain,needsOneShot,quoteToJson,sqliteSync} from './sqlite-session.mjs';
import {onPath} from '../scripts/sqlite-cli.mjs';

// JSON text with the values of the named REAL fields (outside strings) at 15 significant digits; every other token, integers included, and every string untouched.
// Used only where the shell's JSON writer itself rounds reals to 15 digits and drops `.0` (sqlite3 3.54).
function at15(text,rounds,reals=new Set(['r','big','f','one','inf','ninf'])){
 if(!rounds)return text;
 let out='',at=0,key=null,afterKey=false;
 while(at<text.length){
  const c=text[at];
  if(c==='"'){let end=at+1;while(text[end]!=='"'){if(text[end]==='\\')end++;end++;}const literal=text.slice(at,end+1);out+=literal;at=end+1;
   if(text[at]===':'){key=JSON.parse(literal);afterKey=true;out+=':';at++;}else afterKey=false;continue;}
  const number=afterKey?/^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(at,at+40)):null;
  if(number){out+=reals.has(key)?Number(number[0]).toPrecision(15):number[0];at+=number[0].length;afterKey=false;continue;}
  afterKey=false;out+=c;at++;
 }
 return out;
}
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-sqlite-session-'));
const db=name=>path.join(root,name+'.sqlite');
const once=(file,input,json=false)=>spawnSync('sqlite3',[...(json?['-json']:[]),'-bail',file],{input,encoding:'utf8'});
const session=(file,input,json=false)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input,timeoutMs:20000});
const same=(file,input,json=false)=>{
 const a=once(file,input,json),b=session(file,input,json);
 assert.equal(b.status,a.status,'same status: '+input.slice(0,60));assert.equal(b.stdout,a.stdout,'same stdout: '+input.slice(0,60));
 // The CLI counts input lines over the whole life of a connection, so a message may say "near line 24" where a fresh process says "near line 2": the number is not part of the contract.
 const text=value=>value.trim().replace(/near line \d+/g,'near line N');
 assert.equal(text(b.stderr),text(a.stderr),'same stderr: '+input.slice(0,60));
 return b;
};

// 1. Writes and reads give what a process of its own gives, text and JSON, on one database and on a second one.
{
 const file=db('basic');
 session(file,'PRAGMA foreign_keys=ON;\nCREATE TABLE parent(id INTEGER PRIMARY KEY);CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));INSERT INTO parent VALUES (1);');
 same(file,'SELECT * FROM parent;',true);
 same(file,'PRAGMA foreign_keys=ON;\nSELECT 1 AS one, \'a\' AS text, NULL AS nothing;',true);
 same(file,'SELECT count(*) FROM parent;');
 assert.equal(session(file,'SELECT 1',true).stdout.trim(),'[{"1":1}]','a statement without its final semicolon ends at the end of the script, as before');
 same(file,'SELECT 2 -- comment at the end',true);
 same(file,'SELECT 3 AS three /* block */',true);
 const other=db('other');session(other,'CREATE TABLE t(a);INSERT INTO t VALUES (7);');
 assert.equal(session(other,'SELECT a FROM t;',true).stdout.trim(),'[{"a":7}]');assert.equal(session(file,'SELECT id FROM parent;',true).stdout.trim(),'[{"id":1}]','databases do not mix');
}

// 2. A failing script reports the failure of the first bad statement and nothing after it ran; the next call has a fresh connection.
{
 const file=db('failure');
 session(file,'CREATE TABLE t(a INTEGER PRIMARY KEY, b TEXT NOT NULL);INSERT INTO t VALUES (1,\'x\');');
 const bad=session(file,'INSERT INTO t VALUES (2,\'y\');\nINSERT INTO t VALUES (1,\'dup\');\nINSERT INTO t VALUES (3,\'z\');');
 const reference=once(file.replace('failure','failure-ref'),'CREATE TABLE t(a INTEGER PRIMARY KEY, b TEXT NOT NULL);INSERT INTO t VALUES (1,\'x\');INSERT INTO t VALUES (2,\'y\');\nINSERT INTO t VALUES (1,\'dup\');\nINSERT INTO t VALUES (3,\'z\');');
 assert.notEqual(bad.status,0);assert.match(bad.stderr,/UNIQUE constraint failed/);assert.equal(reference.status,bad.status);
 assert.equal(session(file,'SELECT a FROM t ORDER BY a;',true).stdout.trim().replace(/\s+/g,''),'[{"a":1},{"a":2}]','what ran before the failure stays, nothing after it ran');
 // A failed transaction leaves no open transaction behind: the next call can write.
 const aborted=session(file,'BEGIN;INSERT INTO t VALUES (10,\'in\');INSERT INTO t VALUES (1,\'dup\');COMMIT;');assert.notEqual(aborted.status,0);
 assert.equal(session(file,'SELECT count(*) AS n FROM t WHERE a=10;',true).stdout.trim(),'[{"n":0}]','the whole transaction was rolled back');
 assert.equal(session(file,'INSERT INTO t VALUES (11,\'after\');').status,0,'the database is not left locked');
 const failure=session(file,'SELECT * FROM missing_table;');assert.notEqual(failure.status,0);assert.match(failure.stderr,/no such table/);
 assert.equal(session(file,'SELECT 1;').status,0,'a failure does not break the following call');
}

// 3. A script that could leave state in a shared connection runs in a process of its own, so nothing leaks between calls.
{
 const file=db('oneshot');
 for(const script of ['PRAGMA foreign_keys=OFF;SELECT 1;','PRAGMA user_version=3;','ATTACH DATABASE \':memory:\' AS other;','CREATE TEMP TABLE scratch(a);','CREATE TEMPORARY TABLE scratch(a);','VACUUM;','.mode json\nSELECT 1;','BEGIN;SELECT 1;'])
  assert.equal(needsOneShot(['-bail',file],script),true,'one-shot: '+script);
 for(const script of ['PRAGMA foreign_keys=ON;\nSELECT 1;','PRAGMA foreign_keys = ON ;SELECT 1;','BEGIN;SELECT 1;COMMIT;','BEGIN;SELECT 1;ROLLBACK;','SELECT 1'])
  assert.equal(needsOneShot(['-bail',file],script),false,'shared: '+script);
 assert.equal(needsOneShot(['-bail',':memory:'],'SELECT 1;'),true,'an in-memory database is a database of its own per call');
 assert.equal(needsOneShot(['-json',file,'SELECT 1'],''),true,'arguments the session does not model go to a process of their own');
 // The one-shot calls keep their old effect: a temp table does not exist in the next call.
 assert.equal(session(file,'CREATE TEMP TABLE scratch(a);INSERT INTO scratch VALUES (1);').status,0);
 const gone=session(file,'SELECT * FROM scratch;');assert.notEqual(gone.status,0);assert.match(gone.stderr,/no such table/,'no state left by an earlier call');
 // An unfinished transaction is dropped at the end of its process, as before, so it does not hold a lock either.
 assert.equal(session(file,'CREATE TABLE t(a);BEGIN;INSERT INTO t VALUES (1);').status,0);
 assert.equal(session(file,'SELECT count(*) AS n FROM t;',true).stdout.trim(),'[{"n":0}]','the unfinished transaction was rolled back');
 // Foreign keys are enforced on every call that asks for them.
 session(file,'PRAGMA foreign_keys=ON;\nCREATE TABLE p(id INTEGER PRIMARY KEY);CREATE TABLE c(pid INTEGER REFERENCES p(id));');
 const fk=session(file,'PRAGMA foreign_keys=ON;\nINSERT INTO c VALUES (99);');assert.notEqual(fk.status,0);assert.match(fk.stderr,/FOREIGN KEY constraint failed/);
}

// 3b. Foreign-key enforcement is per connection: a call that turns it on must not leave it on for the next call, as a process per call never did.
{
 const make=name=>{const file=db(name);session(file,'PRAGMA foreign_keys=ON;\nCREATE TABLE parent(id INTEGER PRIMARY KEY);CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));INSERT INTO parent VALUES (1);');return file;};
 const orphan='INSERT INTO child VALUES (100, 99);';
 // Each case is checked against an independent fresh-process baseline on its own database copy: the same sequence of calls, the same status for each.
 const sequences=[
  ['PRAGMA ON then no PRAGMA','PRAGMA foreign_keys=ON;\nINSERT INTO child VALUES (1, 1);',orphan,'accepted: the second call did not ask for foreign keys'],
  ['no PRAGMA then PRAGMA ON',orphan,'PRAGMA foreign_keys=ON;\nINSERT INTO child VALUES (101, 99);','rejected: the second call asked for them'],
  ['PRAGMA ON twice','PRAGMA foreign_keys=ON;\n'+orphan.replace('100','102'),'PRAGMA foreign_keys=ON;\n'+orphan.replace('100','103'),'both rejected'],
  ['PRAGMA ON, no PRAGMA, PRAGMA ON','PRAGMA foreign_keys=ON;\nSELECT 1;',orphan.replace('100','104'),'accepted']
 ];
 for(const [label,first,second] of sequences){
  const viaSession=make('fk-s-'+label.replace(/\W+/g,'-')),viaProcess=make('fk-p-'+label.replace(/\W+/g,'-'));
  const a=[session(viaSession,first).status,session(viaSession,second).status],b=[once(viaProcess,first).status,once(viaProcess,second).status];
  assert.deepEqual(a,b,label+': the same status for each call as a fresh process gives');
  assert.equal(session(viaSession,'SELECT count(*) AS n FROM child;',true).stdout.trim(),once(viaProcess,'SELECT count(*) AS n FROM child;',true).stdout.trim(),label+': the same rows');
 }
 // The shape the review named, spelled out: an orphan child is accepted without the PRAGMA even right after a call that enabled it.
 const file=make('fk-named');session(file,'PRAGMA foreign_keys=ON;\nSELECT 1;');
 assert.equal(session(file,orphan).status,0,'an orphan insert after a PRAGMA-ON call is accepted when the call does not enable foreign keys');
 assert.notEqual(session(file,'PRAGMA foreign_keys=ON;\nINSERT INTO child VALUES (200, 99);').status,0,'and rejected when it does');
 // A savepoint that is not released would stay open in a shared connection: it runs in a process of its own.
 assert.equal(needsOneShot(['-bail',file],'SAVEPOINT a;INSERT INTO parent VALUES (7);'),true);
 assert.equal(needsOneShot(['-bail',file],'SAVEPOINT a;INSERT INTO parent VALUES (8);RELEASE a;'),false);
 // The per-connection counters of a fresh process start at zero, so a script that reads them runs in one.
 for(const script of ['SELECT last_insert_rowid();','SELECT changes();','SELECT total_changes();'])assert.equal(needsOneShot(['-bail',file],script),true,script);
 assert.equal(session(file,'INSERT INTO parent VALUES (50);').status,0);assert.equal(session(file,'SELECT last_insert_rowid() AS id;',true).stdout.trim(),'[{"id":0}]','a later call does not see the rowid of an earlier one');
 // AIR-374: `changes()` after a complete write statement of the same script is answered by the shared connection, and gives what a fresh process gives; read before any write of its own, it stays one-shot.
 assert.equal(needsOneShot(['-bail',file],'UPDATE parent SET id=id WHERE id=-1;SELECT changes();'),false);
 assert.equal(needsOneShot(['-bail',file],'BEGIN;UPDATE parent SET id=id WHERE id=-1;UPDATE parent SET id=id WHERE id=-2 AND changes()=1;COMMIT;'),false);
 assert.equal(needsOneShot(['-bail',file],'UPDATE parent SET id=id WHERE changes()=0;'),true,'the same statement reads the counter before its own write');
 assert.equal(needsOneShot(['-bail',file],"SELECT 'x;UPDATE y;' AS t, changes();"),true,'a write that is only text inside a literal is no write');
 assert.equal(session(file,'INSERT INTO parent VALUES (51);INSERT INTO parent VALUES (52);').status,0);
 assert.equal(session(file,'UPDATE parent SET id=id WHERE id=-1;SELECT changes() AS n;',true).stdout.trim(),'[{"n":0}]','the count of the script own write, not of the earlier call that changed two rows');
 assert.equal(session(file,'UPDATE parent SET id=id WHERE id IN (51,52);SELECT changes() AS n;',true).stdout.trim(),'[{"n":2}]');
}

// 3c. AIR-948: an explicit limit tuple runs in the persistent process and answers what a process given the same `.limit` lines gives. Every other dot command stays one-shot.
{
 const lim=(limits,lines)=>({limits,lines});
 const withLimits=(file,input,limits,json=false)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input,limits,timeoutMs:20000});
 const viaDot=(file,lines,input,json=false)=>once(file,lines+input,json);
 const deep=n=>'SELECT '+Array(n).fill('1').join('+')+' AS v;';
 const wide=n=>Array.from({length:n},(_,i)=>'SELECT '+i).join(' UNION ALL ')+';';
 const D=lim({expr_depth:100},'.limit expr_depth 100\n'),C=lim({compound_select:5},'.limit compound_select 5\n'),B=lim({expr_depth:100,compound_select:5},'.limit expr_depth 100\n.limit compound_select 5\n');
 const file=db('limits');session(file,'CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT);');
 // The tuple is not a dot command of the script: a script with its own dot command is still one-shot, and the script text with a limit tuple is classified as without it.
 assert.equal(needsOneShot(['-bail',file],'.limit expr_depth 100\nSELECT 1;'),true);
 assert.equal(needsOneShot(['-bail',file],'PRAGMA foreign_keys=ON;\nSELECT 1;'),false);
 // Same status, stdout and stderr as the process that was given the dot commands, for allowed and for refused statements, text and JSON.
 for(const [name,t] of [['depth',D],['compound',C],['both',B]]){
  for(const json of [false,true]){
   for(const sqlText of ['PRAGMA foreign_keys=ON;\n'+deep(50),'PRAGMA foreign_keys=ON;\n'+deep(150),'PRAGMA foreign_keys=ON;\n'+wide(5),'PRAGMA foreign_keys=ON;\n'+wide(6)]){
    const a=viaDot(file,t.lines,sqlText,json),b=withLimits(file,sqlText,t.limits,json);
    assert.equal(b.status,a.status,name+' '+json+': same status for '+sqlText.slice(24,50));assert.equal(b.stdout,a.stdout,name+' '+json+': same stdout');
    assert.equal(b.stderr.trim().replace(/near line \d+/g,'N'),a.stderr.trim().replace(/near line \d+/g,'N'),name+' '+json+': same stderr');
   }
  }
 }
 // The limit is really applied (refusal), and it does not leak: limited then unlimited, unlimited then limited, and a different tuple on the same file.
 assert.notEqual(withLimits(file,deep(150),D.limits).status,0,'depth 150 is refused under expr_depth 100');
 assert.equal(session(file,deep(150)).status,0,'the next unlimited call on the same file accepts it');
 assert.equal(withLimits(file,deep(150),D.limits).status!==0&&withLimits(file,deep(150),{expr_depth:1000}).status===0,true,'a different tuple is its own limit, not the earlier one');
 assert.notEqual(withLimits(file,wide(6),C.limits).status,0,'six compound terms are refused under compound_select 5');
 assert.equal(withLimits(file,wide(6),D.limits).status,0,'the depth tuple does not carry the compound limit');
 assert.equal(session(file,wide(6)).status,0,'and an unlimited call after a limited one is unlimited');
 // A failed limited call leaves a fresh connection that still has its limits (the tuple is sent before every call).
 assert.notEqual(withLimits(file,'SELECT * FROM missing_table;',B.limits).status,0);
 assert.notEqual(withLimits(file,deep(150),B.limits).status,0,'after a failure the next limited call is limited again');
 // Foreign keys, the per-connection counters and a transaction behave as without a tuple; a batch that fails rolls back whole.
 assert.equal(withLimits(file,'PRAGMA foreign_keys=ON;\nINSERT INTO t VALUES (1,\'a\');',B.limits).status,0);
 assert.equal(withLimits(file,'SELECT last_insert_rowid() AS id;',B.limits,true).stdout.replace(/^[^\[]*/,'').trim(),'[{"id":0}]','a limited call does not see the rowid of an earlier call');
 const batch='BEGIN;\nINSERT INTO t VALUES (2,\'b\');\nINSERT INTO t VALUES (1,\'dup\');\nCOMMIT;';
 assert.notEqual(withLimits(file,batch,B.limits).status,0,'a duplicate key fails the batch');
 assert.equal(session(file,'SELECT count(*) AS n FROM t;',true).stdout.trim(),'[{"n":1}]','the failed batch left no row of its own');
 // A tuple is trusted only when it names the two limits with whole numbers.
 for(const bad of [{expr_depth:-1},{expr_depth:1.5},{expr_depth:'100'},{max_page:1},[100]])assert.throws(()=>withLimits(file,'SELECT 1;',bad),/sqlite limit|unknown sqlite limit|must be an object/,JSON.stringify(bad));
}
// 4. A database file that is deleted or replaced is a new database for the next call, not the old one kept open.
{
 const file=db('replaced');
 session(file,'CREATE TABLE t(a);INSERT INTO t VALUES (1);');assert.equal(session(file,'SELECT count(*) AS n FROM t;',true).stdout.trim(),'[{"n":1}]');
 fs.rmSync(file);
 const fresh=session(file,'SELECT count(*) AS n FROM sqlite_master;',true);assert.equal(fresh.status,0);assert.equal(fresh.stdout.trim(),'[{"n":0}]','the deleted database is gone, an empty one is made');
 session(file,'CREATE TABLE u(b);');fs.renameSync(file,file+'.old');
 const replacement=db('replacement');session(replacement,'CREATE TABLE only_here(x);');fs.renameSync(replacement,file);
 assert.equal(session(file,'SELECT name FROM sqlite_master;',true).stdout.trim(),'[{"name":"only_here"}]','a replaced file is read as the new file');
}

// 5. A change made by another process between two calls is seen by the second call, and the other process is not locked out.
{
 const file=db('shared');
 session(file,'CREATE TABLE t(a);INSERT INTO t VALUES (1);');
 assert.equal(session(file,'SELECT count(*) AS n FROM t;',true).stdout.trim(),'[{"n":1}]');
 assert.equal(once(file,'INSERT INTO t VALUES (2);').status,0,'a process of its own can write while the session is open');
 assert.equal(session(file,'SELECT count(*) AS n FROM t;',true).stdout.trim(),'[{"n":2}]','and the session sees it');
}

// 6. Large answers and scripts pass whole, and many databases at once do not exhaust the processes.
{
 const file=db('large');
 session(file,'CREATE TABLE t(a INTEGER, b TEXT);');
 const rows=Array.from({length:20000},(_,index)=>`(${index},'${'x'.repeat(100)}')`);
 assert.equal(session(file,'INSERT INTO t VALUES '+rows.join(',')+';').status,0,'a script of about 2 MB');
 const answer=session(file,'SELECT a,b FROM t ORDER BY a;',true);assert.equal(answer.status,0);
 const parsed=JSON.parse(answer.stdout);assert.equal(parsed.length,20000);assert.equal(parsed[19999].a,19999,'an answer of about 2.5 MB arrives whole');
 for(let index=0;index<30;index++){const file2=db('many-'+index);session(file2,'CREATE TABLE t(a);INSERT INTO t VALUES ('+index+');');}
 for(let index=0;index<30;index++)assert.equal(session(db('many-'+index),'SELECT a FROM t;',true).stdout.trim(),'[{"a":'+index+'}]','database '+index);
}

// AIR-418: a `-json` call may be answered in quote mode and converted (the CLI's JSON writer is slow on large values). The conversion must be the JSON text the
// CLI prints: same names (a duplicate name included), NULL, the empty string, numbers digit for digit (large integers, reals, the infinities), text with quotes,
// backslashes, commas, line breaks, tabs and non-ASCII, text that looks like a number or like NULL, and nothing at all for no row.
{
 const TYPED="SELECT 1 AS i, -2.5 AS r, 1e300 AS big, 0.1+0.2 AS f, 9007199254740993 AS huge, NULL AS n, '' AS e, 'it''s \"q\" \\ back, with a comma' AS t, 'line1'||char(10)||'line2'||char(13)||char(9)||'x' AS nl, '12' AS numtext, 1.0 AS one, 'ünï☃' AS u, 'NULL' AS nulltext, 'X''00''' AS blobtext, 1e999 AS inf, -1e999 AS ninf, 'a' AS \"we,ird'col\", 2 AS i UNION ALL SELECT 2,3.25,-1e-300,0.5,-9007199254740993,'n','e','''','','0',2.0,'','null','',0,0,'',3;";
 const viaQuote=spawnSync('sqlite3',['-quote','-header','-bail',':memory:'],{input:TYPED,encoding:'utf8'}),viaJson=spawnSync('sqlite3',['-json','-bail',':memory:'],{input:TYPED,encoding:'utf8'});
 assert.equal(viaQuote.status,0,viaQuote.stderr);assert.equal(viaJson.status,0,viaJson.stderr);
 // The conversion keeps every real exactly (17 significant digits, as quote mode prints it). sqlite3 3.54 prints a real with 15 in JSON mode (0.1+0.2 is `0.3`, 1.0 is `1`)
 // and with 17 in quote mode; older shells print 17 in both. Where the shell's two writers agree the texts are equal byte for byte; where they differ, every real of the
 // conversion must round to what the JSON writer printed and all else stays byte for byte, so the conversion is never less exact than the CLI.
 const converted=quoteToJson(viaQuote.stdout);
 // Exactness is asserted on the value, not on one spelling: Ubuntu's shell prints 0.300000000000000044, sqlite3 3.54's quote mode 0.30000000000000004 (the same binary64).
 assert.equal(JSON.parse(converted)[0].f,0.1+0.2,'the real is kept exactly: '+converted.slice(0,80));
 assert.equal(JSON.parse(converted)[0].huge,9007199254740993,'an integer token is copied, not rounded');
 const jsonRounds=JSON.parse(spawnSync('sqlite3',['-json',':memory:'],{input:'SELECT 0.1+0.2 AS f;',encoding:'utf8'}).stdout)[0].f!==0.1+0.2;
 assert.equal(at15(converted,jsonRounds),at15(viaJson.stdout,jsonRounds),'the converted quote output is the JSON text of the CLI, byte for byte'+(jsonRounds?' (REAL tokens at the 15 digits this JSON writer prints)':''));
 // The normalisation touches REAL tokens outside strings only: integers (unsafe ones too) and string contents stay byte for byte, and an equal real in another spelling still compares equal.
 const sample='[{"i":9007199254740993,"n":-12,"s":"\\"f\\":0.30000000000000004, 1.0e+300","r":0.300000000000000044,"big":1.0e+300,"one":1}]';
 assert.equal(at15(sample,true),'[{"i":9007199254740993,"n":-12,"s":"\\"f\\":0.30000000000000004, 1.0e+300","r":0.300000000000000,"big":1.00000000000000e+300,"one":1.00000000000000}]');
 assert.equal(at15('[{"r":0.30000000000000004}]',true),at15('[{"r":0.300000000000000044}]',true));
 assert.equal(at15(sample,false),sample,'no normalisation where the writers agree');
 assert.equal(quoteToJson(spawnSync('sqlite3',['-quote','-header',':memory:'],{input:'SELECT 1 AS a WHERE 0;',encoding:'utf8'}).stdout),'','no row is no output, as in JSON mode');
 assert.equal(quoteToJson(''),'');
 assert.throws(()=>quoteToJson("'a'\n'unterminated"),/unterminated/);
 // The adaptive path end to end: a statement shape that returns large values is answered in quote mode from its second call on, with the same parsed rows; a
 // shape with many small rows stays in JSON mode; both agree with a process per call at every call.
 const file=db('large-values');
 const chunk=index=>JSON.stringify({index,text:('it\'s "chunk" '+index+' \\ line\n').repeat(4000)});
 assert.equal(session(file,'CREATE TABLE doc (seq INTEGER PRIMARY KEY, chunk_text TEXT, n INTEGER);'+[0,1,2].map(index=>"INSERT INTO doc VALUES ("+index+",'"+chunk(index).replaceAll("'","''")+"',"+index+");").join('')).status,0);
 const expected=JSON.parse(once(file,'SELECT chunk_text AS chunk, n FROM doc ORDER BY seq;',true).stdout);
 assert.ok(expected[0].chunk.length>90000);
 for(let call=0;call<4;call++){
  const rows=JSON.parse(session(file,'SELECT chunk_text AS chunk, n FROM doc ORDER BY seq;',true).stdout);
  assert.deepEqual(rows,expected,'call '+call+' of a large-value shape');
  // a small answer in between, on the same connection, is unaffected by the mode the large one used
  assert.equal(session(file,'SELECT n FROM doc WHERE seq=1;',true).stdout.trim(),'[{"n":1}]');
  assert.equal(session(file,'SELECT n FROM doc WHERE seq=2;').stdout.trim(),'2','a text-mode call on the same file keeps its own connection and format');
 }
 // the same shape answering small values again (the rows were replaced) is still right, whatever mode it runs in
 assert.equal(session(file,"UPDATE doc SET chunk_text='s'||seq;").status,0);
 for(let call=0;call<3;call++)same(file,'SELECT chunk_text AS chunk, n FROM doc ORDER BY seq;',true);
 // one-shot scripts (here: a PRAGMA) take the same conversion
 const shot=()=>JSON.parse(session(file,"PRAGMA cache_size=100; SELECT printf('%.*c',120000,'z') AS chunk;",true).stdout);
 assert.equal(shot()[0].chunk.length,120000);assert.equal(shot()[0].chunk.length,120000);
}

// AIR-374: the schema copy is for the repository's own migration files only. A script with the same prefix and more than 2000 characters that seeds data, or reads random(), CURRENT_TIMESTAMP or strftime('now'),
// is executed on every new database; the approved chain is still recognised (and copied).
{
 const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
 const chain='PRAGMA foreign_keys=ON;\n'+names.map(name=>fs.readFileSync(path.join('migrations',name),'utf8')).join('\n');
 assert.equal(approvedMigrationChain(chain),true,'the whole migration chain is approved');
 assert.equal(approvedMigrationChain('PRAGMA foreign_keys=ON;\n'+fs.readFileSync(path.join('migrations',names[0]),'utf8')),true,'a single migration is approved');
 assert.equal(approvedMigrationChain(chain+'\nINSERT INTO schema_contract VALUES (999);'),false,'a chain with an extra statement is not approved');
 assert.equal(approvedMigrationChain(chain.replace('PRAGMA foreign_keys=ON;','PRAGMA foreign_keys=OFF;')),false);
 const first=db('chain-a'),second=db('chain-b');
 assert.equal(session(first,chain).status,0);assert.equal(session(second,chain).status,0);
 for(const file of [first,second])assert.equal(session(file,'SELECT version FROM schema_contract WHERE id=1;',true).stdout.trim(),session(first,'SELECT version FROM schema_contract WHERE id=1;',true).stdout.trim());
 assert.equal(session(second,'SELECT count(*) AS n FROM sqlite_master;',true).stdout,session(first,'SELECT count(*) AS n FROM sqlite_master;',true).stdout,'the copy has the same schema');
 const pad='-- '+'x'.repeat(2100)+'\n';
 for(const [label,body] of [['random','INSERT INTO t VALUES (random(), randomblob(8));'],['timestamp',"INSERT INTO t VALUES (strftime('%f','now'), hex(randomblob(8)) || CURRENT_TIMESTAMP);"],['seed','INSERT INTO t VALUES (1, hex(randomblob(8)));']]){
  const script='PRAGMA foreign_keys=ON;\n'+pad+'CREATE TABLE t(a,b);\n'+body+'\n';
  assert.ok(script.length>2000);assert.equal(approvedMigrationChain(script),false,label);
  const a=db('long-'+label+'-a'),b=db('long-'+label+'-b');
  assert.equal(session(a,script).status,0);assert.equal(session(b,script).status,0);
  // the rows hold values that differ per execution: a copied database would hold the first run's rows
  const rowsA=session(a,'SELECT a,b FROM t;',true).stdout,rowsB=session(b,'SELECT a,b FROM t;',true).stdout;
  assert.ok(rowsA&&rowsB&&rowsA!==rowsB,label+': a new database runs the script itself');
 }
}

// AIR-374: `changes()` is classified from code only: comments, string literals and quoted identifiers hold no write. Each script runs after a call that changed two rows and must answer what a fresh process answers.
{
 const file=db('changes-classify'),fresh=db('changes-fresh');
 assert.equal(session(file,'CREATE TABLE parent(id INTEGER PRIMARY KEY);INSERT INTO parent VALUES (1);INSERT INTO parent VALUES (2);').status,0);
 assert.equal(session(fresh,'CREATE TABLE parent(id INTEGER PRIMARY KEY);INSERT INTO parent VALUES (1);INSERT INTO parent VALUES (2);').status,0);
 const cases=[
  '-- UPDATE parent SET id=id;\nSELECT changes() AS n;',
  '/* UPDATE parent SET id=id; */ SELECT changes() AS n;',
  '/* UPDATE parent SET id=id;\n*/\nSELECT changes() AS n;',
  "SELECT 'x; UPDATE parent SET id=id;' AS t, changes() AS n;",
  "SELECT 'it''s; UPDATE parent SET id=id;' AS t, changes() AS n;",
  'SELECT "UPDATE parent SET id=id;" AS t, changes() AS n;',
  'SELECT 1 AS "a;UPDATE parent SET id=id;", changes() AS n;',
  "SELECT replace('a','a','b') AS r, changes() AS n;",
  '-- note\nUPDATE parent SET id=id WHERE id=-1; -- done\nSELECT changes() AS n;',
  '/* a */ UPDATE parent SET id=id WHERE id IN (1,2); /* b */ SELECT changes() AS n;',
  "UPDATE parent SET id=id WHERE id=-1; SELECT ';' AS s, changes() AS n;",
  '/* unterminated UPDATE parent SET id=id; SELECT changes() AS n;',
 ];
 for(const script of cases){
  const shared=session(file,script,true),alone=spawnSync('sqlite3',['-json','-bail',fresh],{input:script,encoding:'utf8'});
  assert.equal(shared.status,alone.status,'status: '+script);
  assert.equal(shared.stdout.replace(/"t":"[^"]*",?/,'').replace(/"a;UPDATE[^"]*"/,'').replace(/"r":"b",?/,'').replace(/"s":";",?/,'').replace(/\{,/,'{'),alone.stdout.replace(/"t":"[^"]*",?/,'').replace(/"a;UPDATE[^"]*"/,'').replace(/"r":"b",?/,'').replace(/"s":";",?/,'').replace(/\{,/,'{'),'answer: '+script);
 }
 assert.equal(session(file,'-- UPDATE ignored;\nSELECT changes() AS n;',true).stdout.trim(),'[{"n":0}]');
 assert.equal(needsOneShot(['-bail',file],'-- UPDATE ignored;\nSELECT changes() AS n;'),true);
 assert.equal(needsOneShot(['-bail',file],'/* UPDATE parent SET id=id; */ SELECT changes();'),true);
 assert.equal(needsOneShot(['-bail',file],"SELECT 'UPDATE parent SET id=id;', changes();"),true);
 assert.equal(needsOneShot(['-bail',file],"SELECT replace('a','a','b'), changes();"),true);
 assert.equal(needsOneShot(['-bail',file],'/* open UPDATE parent SET id=id; SELECT changes();'),true);
 assert.equal(needsOneShot(['-bail',file],'CREATE TRIGGER g AFTER INSERT ON parent BEGIN UPDATE parent SET id=id; END; SELECT changes();'),true);
 assert.equal(needsOneShot(['-bail',file],'-- c\nUPDATE parent SET id=id WHERE id=-1; /* c */ SELECT changes();'),false,'a real write before the read, comments around it, is shared');
}

// A sqlite3 that runs nothing can never pass a test (24 Nov 2026: sqlite3 3.54 with `-cmd` and `-bail` read no input and exited 0, so every call answered status 0
// with no output). Each shim below stands first in PATH of a process of its own that makes one session call and one one-shot call; the shell check of the first
// call (scripts/sqlite-cli.mjs) refuses a shell that runs nothing or keeps going after a failed statement, and the markers of every call refuse a shell that passed
// the check but then ran nothing, or stopped with status 0 before the end of a script. The shim that only forwards to the real shell answers as before.
{
 const real=process.env.IPTV_SQLITE3_VERIFIED||onPath('sqlite3');
 assert.ok(real,'a sqlite3 on PATH');
 const shims=path.join(root,'shims'),probe=path.join(root,'probe.mjs');
 const forward=`n=$#; i=0; while [ $i -lt $n ]; do a=$1; shift; i=$((i+1)); [ "$a" = "-bail" ] || set -- "$@" "$a"; done; exec '${real}' "$@"\n`;
 // Forwards the shell check to the real shell (its first line names it) and answers every other script, a session's open standard input included, with `body` at once.
 const afterProbe=body=>`IFS= read -r first\ncase "$first" in *__SQLITE_CLI_PROBE_START__*) { printf '%s\\n' "$first"; cat; } | '${real}' "$@"; exit $?;; esac\n${body}\n`;
 const cases={
  silent:{script:'exit 0\n',expect:/did not run its standard input/},
  leaky:{script:forward,expect:/kept running statements after one failed under -bail/},
  'probe-only':{script:afterProbe('exit 0'),expect:/did not run the script \(its start marker did not come back\)/},
  'cut-short':{script:afterProbe("printf '__SQLITE_SESSION_START__\\n'; exit 0"),expect:/before the end of the script \(its end marker did not come back\)/},
  real:{script:`exec '${real}' "$@"\n`,expect:null}
 };
 fs.writeFileSync(probe,`import {sqliteSync} from ${JSON.stringify(path.resolve('tests/sqlite-session.mjs'))};
const file=process.argv[2],report=(label,run)=>{try{const r=run();console.log(label+' ANSWER '+JSON.stringify({status:r.status,stdout:r.stdout}));}catch(error){console.log(label+' THROWN '+error.message);}};
report('session',()=>sqliteSync(['-json','-bail',file],{input:'SELECT 1 AS n;',timeoutMs:20000}));
report('oneshot',()=>sqliteSync(['-json','-bail',file],{input:'PRAGMA user_version=1;SELECT 2 AS n;',timeoutMs:20000}));
`);
 for(const [name,{script,expect}] of Object.entries(cases)){
  const directory=path.join(shims,name);fs.mkdirSync(directory,{recursive:true});
  fs.writeFileSync(path.join(directory,'sqlite3'),'#!/bin/sh\n'+script,{mode:0o755});
  const env={...process.env,PATH:directory+path.delimiter+(process.env.PATH||'')};delete env.IPTV_SQLITE3_VERIFIED;
  const result=spawnSync(process.execPath,[probe,db('guard-'+name)],{encoding:'utf8',env,timeout:60000});
  assert.equal(result.status,0,name+': '+result.stderr);
  const lines=result.stdout.trim().split('\n');
  assert.equal(lines.length,2,name+': two calls: '+result.stdout);
  for(const line of lines){
   if(expect)assert.match(line,expect,name+': '+line);
   else assert.match(line,/^(session|oneshot) ANSWER \{"status":0,"stdout":"\[\{\\"n\\":[12]\}\]\\n"\}$/,name+': '+line);
  }
 }
}

console.log('sqlite session: same results and failures as a process per call, no state between calls, replaced files, shared files, large answers, many databases, the quote-mode answer of large values and the refusal of a shell that runs nothing passed');
