#!/usr/bin/env node
// Static check of the source anchors declared by the mutation harnesses. It runs in required CI and in the pre-commit hook, so a source change that moves an anchor
// fails there and not in the nightly. Only the declared mutant list of a harness is evaluated (in a vm context): no mutant, no test workload and no harness body runs.
// Usage: check-mutation-targets.mjs [--root <repository tree>] | --self-test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath,pathToFileURL} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');

// The rule a harness applies to its own anchors. `own` is the text of that rule in the harness: a harness that changes its rule must change its row here too.
const RULES={
 once:{text:'exactly 1',ok:matches=>matches===1,own:/\.split\((?:from|piece)\)\.length(?:,| !==) ?2\b/},
 present:{text:'at least 1',ok:matches=>matches>=1,own:/\.includes\(from\)/},
};

// Entry shapes. Each reader maps one declared entry to {name, file, anchors} (anchors: every text the harness looks up) or {name, file, mutate} (a text to text function
// that throws when its anchor is missing). `scope` holds the constants of the harness named in `consts`; constants that only the list uses are resolved by themselves.
const SRC=([name,file,from])=>({name,file:'src/'+file,anchors:[].concat(from)});
const PATH_FIRST=([file,name,from])=>({name,file,anchors:[from]});
const FIXED=file=>([name,from])=>({name,file,anchors:[from]});
const harness=(file,read,options={})=>({path:'tests/'+file+'.mjs',read,list:'MUTANTS',consts:[],rule:'once',...options});
// A list of {source, mutants} groups; a new group is read without a change here.
const targets=file=>harness(file,([name,from],scope,group)=>({name,file:group.source,anchors:[from]}),{list:'TARGETS',groups:true});

const HARNESSES=[
 harness('admin-live-reader-mutation',FIXED('src/admin-live-reader.js')),
 harness('admin-live-all-catalogue-mutation',([name,from,,file])=>({name,file,anchors:[from]})),
 harness('admin-live-film-queues-mutation',FIXED('src/admin/read.js')),
 harness('admin-live-person-queues-mutation',([name,from,,file])=>({name,file,anchors:[from]})),
 harness('admin-live-review-mutation',FIXED('src/admin-live-reader.js')),
 harness('admin-live-health-mutation',FIXED('src/admin/health.js')),
 harness('admin-live-limbo-mutation',FIXED('src/admin/limbo.js')),
 harness('letterboxd-archive-import-mutation',FIXED('src/domain/letterboxd-archive-import.js')),
 harness('admin-person-merge-mutation',PATH_FIRST),
 harness('person-search-index-inputs-golden-mutation',PATH_FIRST),
 targets('canonical-catalog-reader-mutation'),
 targets('canonical-catalog-titles-mutation'),
 harness('canonical-dictionary-producer-mutation',SRC),
 harness('canonical-discovery-admission-producer-mutation',SRC),
 harness('canonical-epg-person-producer-mutation',SRC),
 harness('canonical-epg-producer-mutation',SRC),
 harness('canonical-film-external-ids-producer-mutation',SRC),
 harness('canonical-film-writers-mutation',FIXED('src/canonical-film-writers.js')),
 harness('canonical-person-mutation-producer-mutation',SRC),
 harness('canonical-person-owner-merge-mutation',PATH_FIRST),
 harness('canonical-person-state-mutation',FIXED('src/canonical-person-state.js')),
 harness('canonical-producer-adapters-mutation',SRC),
 harness('canonical-producer-driver-mutation-lib',SRC),
 harness('canonical-producer-run-mutation',([name,from,,file],scope)=>({name,file:'src/'+(file||scope.FILE),anchors:[from]}),{consts:['FILE']}),
 harness('canonical-producer-schema-mutation',([name,mutate],scope)=>({name,file:scope.SOURCE,mutate}),{consts:['SOURCE']}),
 harness('canonical-producer-store-mutation',SRC),
 harness('canonical-readiness-classes-mutation',([from,to])=>({name:from+' -> '+to,file:'src/canonical-readiness-classes.js',anchors:[from]}),{list:'replacements',rule:'present'}),
 harness('canonical-receipted-writers-mutation',SRC),
 harness('canonical-receipts-mutation',([name,file,from],scope)=>({name,file:{js:scope.JS,sql:scope.SQL}[file],anchors:[from]}),{consts:['JS','SQL']}),
 harness('discovery-title-source-mutation',SRC),
 harness('epg-producer-dry-run-mutation',FIXED('scripts/epg-producer-dry-run.mjs')),
 harness('epg-producer-m2b-mutation',FIXED('scripts/epg-producer-m2b.mjs')),
 harness('epg-producer-m2b-reader-mutation',FIXED('scripts/epg-producer-m2b-reader.mjs')),
 harness('film-localization-projection-mutation',([name,from,,where],scope)=>({name,file:where===scope.LEAF?scope.LEAF_SOURCE:scope.SOURCE,anchors:[from]}),{consts:['SOURCE','LEAF_SOURCE','LEAF']}),
 harness('film-person-0019-preflight-mutation',FIXED('scripts/film-person-0019-preflight.mjs')),
 harness('film-person-0020-preflight-mutation',FIXED('scripts/film-person-0020-preflight.mjs')),
 harness('film-person-e6-measure-mutation',([name,from],scope)=>({name,file:'scripts/'+scope.FILE,anchors:[from]}),{consts:['FILE']}),
 harness('letterboxd-diary-identity-mutation',FIXED('src/letterboxd-diary-identity.js'),{rule:'present'}),
 harness('person-owner-preview-mutation',([name,from,,,file],scope)=>({name,file:file||scope.FILE,anchors:[from]}),{consts:['FILE']}),
 harness('person-search-index-operator-mutation-lib',FIXED('src/person-search-index-operator.js')),
];
// Runner files that hold no mutant list of their own and import a covered harness.
const DELEGATES={
 'tests/canonical-producer-driver-mutation.mjs':'tests/canonical-producer-driver-mutation-lib.mjs',
 'tests/canonical-producer-driver-mutation-b.mjs':'tests/canonical-producer-driver-mutation-lib.mjs',
 'tests/canonical-producer-driver-mutation-c.mjs':'tests/canonical-producer-driver-mutation-lib.mjs',
 'tests/person-search-index-operator-mutation.mjs':'tests/person-search-index-operator-mutation-lib.mjs',
 'tests/person-search-index-operator-mutation-b.mjs':'tests/person-search-index-operator-mutation-lib.mjs',
 'tests/person-search-index-operator-mutation-c.mjs':'tests/person-search-index-operator-mutation-lib.mjs',
};
// Mutation files without source anchors: the concrete reason is required. A file listed here that gains an anchor rule fails the check.
const NOT_COVERED={
 'tests/canonical-person-mutation-producer.mjs':'not a mutation harness: the functional core test of the person_mutation producer; "mutation" is the domain word',
 'tests/prediction-model-input-mutation.mjs':'its mutants are adapter functions run against the P0 cases; no text of a source file is looked up, so there is no anchor to go stale',
 'tests/prediction-p0-harness-mutation.mjs':'its mutants are oracle adapter functions; no text of a source file is looked up, so there is no anchor to go stale',
};
const REGISTRY={harnesses:HARNESSES,delegates:DELEGATES,notCovered:NOT_COVERED};
const WHERE='scripts/check-mutation-targets.mjs';

// The text of the one `const` declaration of a name (alone or in a `const A=...,B=...;` line): a single line, or a block closed by a line with the same indentation.
function declaration(source,name){
 const alone=[...source.matchAll(new RegExp('^( *)const '+name+' ?=.*$','gm'))];
 const heads=alone.length?alone:[...source.matchAll(new RegExp('^()const .*, ?'+name+' ?=(?!>).*;$','gm'))];
 if(heads.length!==1)throw new Error('expected one "const '+name+'=" declaration, found '+heads.length);
 const [line,indent]=heads[0],start=heads[0].index,open=line.at(-1);
 if(line.endsWith(';'))return line;
 const close={'[':'];','{':'};'}[open];
 const end=close?source.indexOf('\n'+indent+close+'\n',start):-1;
 if(end<0)throw new Error('cannot find the end of "const '+name+'="');
 return source.slice(start,end+1+indent.length+close.length);
}
// The failure of an `assert` inside a mutator of the harness, with the match count when it compared split(from).length with 2.
const failure=(message,matches)=>Object.assign(new Error(message),{matches});
const mutatorAssert={
 ok(value,message){if(!value)throw failure(message||'an assertion of the mutator failed');},
 equal(actual,expected,message){if(actual!==expected)throw failure(message,expected===2?actual-1:undefined);},
};
function declaredMutants(source,spec,read){
 const names=[...new Set([...spec.consts,spec.list])];
 const context=Object.assign(Object.create(null),{assert:mutatorAssert,fs:{readFileSync:file=>read(file)}});
 // A constant the list refers to is pulled in, before its users, when the evaluation reports it as undefined.
 let parts=[...new Set(names.map(name=>declaration(source,name)))],scope;
 while(!scope){
  try{scope=vm.runInNewContext('(()=>{'+parts.join('\n')+'\nreturn {'+names.join(',')+'};})()',context,{timeout:1000});}
  catch(error){
   const missing=error.name==='ReferenceError'&&/^(\w+) is not defined$/.exec(error.message)?.[1];
   const text=missing&&declaration(source,missing);
   if(!text||parts.includes(text))throw error;
   parts=[text,...parts];
  }
 }
 const list=scope[spec.list];
 if(!Array.isArray(list)||!list.length)throw new Error(spec.list+' must contain entries');
 const groups=spec.groups?list:[{mutants:list}];
 return groups.flatMap(group=>{
  if(!Array.isArray(group.mutants)||!group.mutants.length)throw new Error('a group of '+spec.list+' has no mutants');
  return group.mutants.map(entry=>spec.read(entry,scope,group));
 });
}
function count(source,fragment){
 if(typeof fragment!=='string'||!fragment)throw new Error('empty mutation anchor');
 return source.split(fragment).length-1;
}
const excerpt=text=>JSON.stringify(text.length>90?text.slice(0,90)+'...':text);

// Every file that must be accounted for: named like a mutation test, or registered with kind "mutation" under any name.
async function inventory(root){
 const {FILES}=await import(pathToFileURL(path.join(root,'scripts/test-classification.mjs')).href);
 const named=fs.readdirSync(path.join(root,'tests')).filter(file=>/mutation.*\.mjs$/.test(file));
 const registered=Object.keys(FILES).filter(file=>FILES[file].kind==='mutation');
 return [...new Set([...named,...registered])].sort().map(file=>'tests/'+file);
}
async function validate(root=ROOT,registry=REGISTRY){
 const errors=[],cache=new Map();
 const read=file=>{if(!cache.has(file))cache.set(file,fs.readFileSync(path.join(root,file),'utf8'));return cache.get(file);};
 const {harnesses,delegates,notCovered}=registry;
 const covered=new Set(harnesses.map(spec=>spec.path));
 const files=await inventory(root);
 let anchors=0;
 for(const file of files){
  const places=[covered.has(file),file in delegates,file in notCovered].filter(Boolean).length;
  if(places===0)errors.push(file+': mutation file is not covered by the anchor preflight. Add it to HARNESSES in '+WHERE+', or to NOT_COVERED with a concrete reason if it looks up no source text.');
  if(places>1)errors.push(file+': listed more than once in '+WHERE+'; keep one row.');
 }
 for(const file of [...covered,...Object.keys(delegates),...Object.keys(notCovered)])
  if(!files.includes(file))errors.push(file+': listed in '+WHERE+' but it is no longer a mutation file of this tree. Remove or rename the row.');
 for(const [file,target] of Object.entries(delegates)){
  if(!files.includes(file))continue;
  if(!covered.has(target)||!read(file).includes("'./"+path.basename(target)+"'")||/\bMUTANTS\b/.test(read(file)))errors.push(file+': listed as a runner of '+target+', but it does not only import that covered harness. Give it its own row in '+WHERE+'.');
 }
 for(const [file,reason] of Object.entries(notCovered)){
  if(!files.includes(file))continue;
  if(typeof reason!=='string'||reason.trim().length<20)errors.push(file+': NOT_COVERED needs a concrete reason.');
  if(Object.values(RULES).some(rule=>rule.own.test(read(file))))errors.push(file+': listed as not covered, but it checks source anchors now. Move it to HARNESSES in '+WHERE+'.');
 }
 for(const spec of harnesses){
  if(!files.includes(spec.path))continue;
  const rule=RULES[spec.rule];
  try{
   const source=read(spec.path);
   if(!rule.own.test(source))throw new Error('its own anchor rule is no longer "'+rule.text+'"; align the rule of its row with the harness');
   for(const {name,file,anchors:texts,mutate} of declaredMutants(source,spec,read)){
    const label=spec.path+': mutant '+JSON.stringify(name)+' in '+file+': ';
    if(typeof name!=='string'||typeof file!=='string'||!/^(?:src|scripts|migrations|public)\/[\w./-]+$/.test(file)||file.includes('..')){errors.push(label+'malformed entry; its shape does not match its row in '+WHERE+'.');continue;}
    // The harness must still name the file it mutates, or this check would read another one.
    if(!source.includes(path.basename(file))){errors.push(label+'the harness no longer names this file; update its row in '+WHERE+'.');continue;}
    try{
     const text=read(file);
     if(mutate){
      anchors++;
      try{if(mutate(text)===text)errors.push(label+'the mutator changes nothing.');}
      catch(error){errors.push(label+(error.matches===undefined?'the mutator fails: ':'the anchor matches '+error.matches+' times, the harness expects exactly 1: ')+error.message);}
      continue;
     }
     for(const anchor of texts){
      anchors++;
      const matches=count(text,anchor);
      if(!rule.ok(matches))errors.push(label+'the anchor matches '+matches+' times, the harness expects '+rule.text+': '+excerpt(anchor));
     }
    }catch(error){errors.push(label+error.message);}
   }
  }catch(error){errors.push(spec.path+': cannot read the declared mutants: '+error.message+' (row in '+WHERE+')');}
 }
 return {anchors,errors,files:files.length,harnesses:harnesses.length,delegates:Object.keys(delegates).length,notCovered:Object.keys(notCovered).length};
}

async function selfTest(){
 assert.equal(count('before needle after','needle'),1);
 assert.equal(count('before after','needle'),0);
 assert.equal(count('needle + needle','needle'),2);
 assert.throws(()=>count('x',''),/empty/);
 assert.equal(declaration('const A=[\n [1],\n];\nconst B=2;\n','A'),'const A=[\n [1],\n];');
 assert.equal(declaration("const A='a',B='b';\n",'B'),"const A='a',B='b';");
 assert.throws(()=>declaration('const X=1;','A'),/expected one/);
 const helpers="const F='a.js',T='needle';\nconst row=name=>[name,F,T,''];\nconst MUTANTS=[\n row('x'),\n];\n";
 assert.deepEqual(declaredMutants(helpers,harness('x',SRC),()=>''),[{name:'x',file:'src/a.js',anchors:['needle']}],'constants and entry helpers are resolved');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mutation-preflight-'));
 try{
  let trees=0;
  // Each case is its own small repository tree. The harness bodies throw at the top level: reading the list must not run them.
  const check=async(change={},registry={})=>{
   const root=path.join(dir,'tree'+trees++);
   const files={
    'src/a.js':'one needle here\nleft and right\n',
    'migrations/m.sql':'CHECK (a)\n',
    'scripts/test-classification.mjs':"export const FILES={'a-mutation.mjs':{kind:'mutation'},'plain.mjs':{}};\n",
    'tests/a-mutation.mjs':"const MUTANTS=[\n ['first','a.js','needle',''],\n ['pair','a.js',['left','right'],['','']],\n];\nthrow new Error('the workload ran');\nassert.equal(text(file).split(from).length,2);\n",
    'tests/plain.mjs':'',
    ...change,
   };
   for(const [file,text] of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});fs.writeFileSync(path.join(root,file),text);}
   return validate(root,{harnesses:[harness('a-mutation',SRC)],delegates:{},notCovered:{},...registry});
  };
  const fails=async(pattern,change,registry)=>{const {errors}=await check(change,registry);assert.equal(errors.length,1,errors.join('\n'));assert.match(errors[0],pattern);};
  const good=await check();
  assert.deepEqual(good.errors,[]);
  assert.equal(good.anchors,3,'every text of an array anchor is counted');

  await fails(/tests\/b-mutation\.mjs: mutation file is not covered/,{'tests/b-mutation.mjs':''});
  await fails(/tests\/plain\.mjs: mutation file is not covered/,{'scripts/test-classification.mjs':"export const FILES={'plain.mjs':{kind:'mutation'}};\n"});
  await fails(/mutant "first" in src\/a\.js: the anchor matches 0 times, the harness expects exactly 1: "needle"/,{'src/a.js':'left and right\n'});
  await fails(/mutant "first" in src\/a\.js: the anchor matches 2 times/,{'src/a.js':'needle needle left right\n'});
  await fails(/mutant "pair" in src\/a\.js: the anchor matches 0 times.*"right"/,{'src/a.js':'needle left\n'});
  await fails(/own anchor rule is no longer/,{'tests/a-mutation.mjs':"const MUTANTS=[\n ['first','a.js','needle',''],\n];\nassert.ok(text.includes(from));\n"});
  await fails(/expected one "const MUTANTS="/,{'tests/a-mutation.mjs':'text.split(from).length,2'});
  await fails(/no longer a mutation file/,{},{notCovered:{'tests/gone-mutation.mjs':'a reason that is long enough'}});

  // A harness that only needs the text to be present accepts a repeated anchor and still refuses a missing one.
  const present={harnesses:[harness('a-mutation',SRC,{rule:'present'})]};
  const presentHarness={'tests/a-mutation.mjs':"const MUTANTS=[\n ['first','a.js','needle',''],\n];\nassert.ok(text.includes(from));\n"};
  assert.deepEqual((await check({...presentHarness,'src/a.js':'needle needle\n'},present)).errors,[]);
  await fails(/matches 0 times, the harness expects at least 1/,{...presentHarness,'src/a.js':'none\n'},present);

  // Mutator functions are judged by their own assertion.
  const mutators={harnesses:[harness('a-mutation',([name,mutate])=>({name,file:'migrations/m.sql',mutate}))]};
  const mutatorHarness={'tests/a-mutation.mjs':"const once=(from,to)=>text=>{assert.equal(text.split(from).length,2,'must occur once: '+from);return text.replace(from,()=>to);};\nconst MUTANTS=[\n ['drop',once('CHECK (a)','')],\n];\nread('m.sql');\n"};
  assert.deepEqual((await check(mutatorHarness,mutators)).errors,[]);
  await fails(/mutant "drop" in migrations\/m\.sql: the anchor matches 0 times/,{...mutatorHarness,'migrations/m.sql':'x\n'},mutators);

  const listed={'tests/b-mutation.mjs':''};
  await fails(/needs a concrete reason/,listed,{notCovered:{'tests/b-mutation.mjs':'later'}});
  await fails(/checks source anchors now/,{'tests/b-mutation.mjs':'text.split(from).length,2'},{notCovered:{'tests/b-mutation.mjs':'a reason that is long enough'}});
  assert.deepEqual((await check({'tests/b-mutation.mjs':"import './a-mutation.mjs';"},{delegates:{'tests/b-mutation.mjs':'tests/a-mutation.mjs'}})).errors,[]);
  await fails(/does not only import that covered harness/,listed,{delegates:{'tests/b-mutation.mjs':'tests/a-mutation.mjs'}});
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
 console.log('Mutation target preflight self-test: PASS');
}
if(process.argv.includes('--self-test'))await selfTest();
else{
 const at=process.argv.indexOf('--root');
 const result=await validate(at<0?ROOT:path.resolve(process.argv[at+1]));
 const summary=result.anchors+' anchors, '+result.files+' mutation files ('+result.harnesses+' harnesses, '+result.delegates+' runners of a covered harness, '+result.notCovered+' not covered with a reason)';
 if(result.errors.length){
  for(const message of result.errors)console.error('FAIL '+message);
  console.error('Mutation target preflight FAILED: '+result.errors.length+' problems; '+summary+'.');
  console.error('A stale anchor: open the named source file, find where the mutated rule lives now, and move the anchor AND its replacement in the harness so the mutant keeps its meaning. Do not delete the mutant or weaken the rule; then run that harness once.');
  process.exitCode=1;
 }else console.log('Mutation target preflight PASS: '+summary+'.');
}
