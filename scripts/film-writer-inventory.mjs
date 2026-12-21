// AIR-723 (ADR 0244 node D0): the reproducible, offline inventory of the Film metadata writers and of the receipt boundary they use.
//
// It reads source text ONLY: `git show <sha>:<path>` for every `src/**/*.js` file of one pinned commit (or the working tree with `--worktree`). It calls no
// Worker, D1, R2, Cloudflare or network API and writes nothing except its own stdout. The facts it extracts are the ones the D0 evidence table cites with path:line:
//
//   writeFilmFacts       every call site of the single Film facts writer (and whether the call passes a `receiptMark`)
//   filmMetadataSql      every SQL string that writes film_metadata, film_metadata_field, film_metadata_history or film_metadata_owner_command
//   bumpSites            every use of the revision BUMP (`fenced.BUMP`, `BUMP`, a raw canonical_revision INSERT), with the enclosing top-level function
//   receiptTailSites     every function that appends the receipt's applied tail
//   evidenceProducers    every place that builds readback `evidence` (the only input of `mark_applied`); an empty list means the exact-proof settle is unreachable
//   importers            which src module imports which
//   bundled              which src modules build.mjs puts into the Worker script (a module that is not named there cannot run in production)
//
// The enclosing function is a documented HEURISTIC: the nearest preceding column-0 `function` / `const x=...=>` declaration. It is good enough for this repository's style and
// is checked by tests/film-enrichment-d0-boundary.mjs against hand-verified expectations; it is not a parser.
//
// Usage:  node scripts/film-writer-inventory.mjs [--sha <commit>|--worktree] [--json|--markdown]
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// A column-0 declaration: `function f`, or `const NAME =` (an arrow function or a module constant such as an SQL string). A range ends before the next declaration.
const FUNCTION_START=/^(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z0-9_$]+)|^(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=/;
const COMMENT_ONLY=/^\s*\/\//;
const SQL_WRITE=/(INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+(film_metadata(?:_field|_history|_owner_command)?)\b/;
const BUMP_USE=/(?:fenced\.)?\bBUMP\b|INSERT\s+INTO\s+canonical_revision/;
const BUMP_DEFINITION=/^\s*(?:export\s+)?const\s+BUMP\s*=|fenced\s*=\s*\{[^}]*\bBUMP\b/;

export function listSourceFiles({sha,root=process.cwd()}={}){
 if(sha){
  const out=execFileSync('git',['ls-tree','-r','--name-only',sha,'src'],{cwd:root,encoding:'utf8',maxBuffer:1<<26});
  return out.split('\n').filter(name=>name.endsWith('.js')).sort();
 }
 const found=[];
 const walk=dir=>{for(const entry of fs.readdirSync(path.join(root,dir),{withFileTypes:true})){const rel=dir+'/'+entry.name;if(entry.isDirectory())walk(rel);else if(entry.name.endsWith('.js'))found.push(rel);}};
 walk('src');
 return found.sort();
}
export function readSource(name,{sha,root=process.cwd()}={}){
 if(sha)return execFileSync('git',['show',sha+':'+name],{cwd:root,encoding:'utf8',maxBuffer:1<<26});
 return fs.readFileSync(path.join(root,name),'utf8');
}

// Top-level function ranges of one file: [{name,start,end}] with 1-based inclusive lines. A range ends before the next top-level declaration.
export function functionRanges(lines){
 const starts=[];
 lines.forEach((line,index)=>{const m=FUNCTION_START.exec(line);if(m)starts.push({name:m[1]||m[2],start:index+1});});
 return starts.map((entry,i)=>({...entry,end:i+1<starts.length?starts[i+1].start-1:lines.length}));
}
const enclosing=(ranges,line)=>{let found=null;for(const range of ranges)if(range.start<=line&&line<=range.end)found=range;return found;};

export function scanSource(name,text){
 const lines=text.split('\n');
 const ranges=functionRanges(lines);
 const facts={writeFilmFacts:[],writeFilmFactsReferences:[],filmMetadataSql:[],bumpSites:[],receiptTailSites:[],evidenceProducers:[],imports:[]};
 const bodyOf=range=>range?lines.slice(range.start-1,range.end).join('\n'):'';
 lines.forEach((line,index)=>{
  const n=index+1;
  const imp=/^\s*import\s[^;]*from\s+'(\.[^']+)'/.exec(line);
  if(imp)facts.imports.push({line:n,from:imp[1]});
  if(COMMENT_ONLY.test(line))return;
  const range=enclosing(ranges,n);
  const fn=range?range.name:null;
  if(/\bwriteFilmFacts\s*\(/.test(line)&&!/\bfunction\s+writeFilmFacts\b/.test(line)){
   facts.writeFilmFacts.push({file:name,line:n,function:fn,receiptMark:/receiptMark/.test(line)});
  }
  // A reference that is not a call or an import (the producer chain keeps the writer in a dispatch table).
  if(/\bwriteFilmFacts\b(?!\s*\()/.test(line)&&!/^\s*import\b/.test(line)&&!/\bfunction\s+writeFilmFacts\b/.test(line)&&!/\bexport\b/.test(line)){
   facts.writeFilmFactsReferences.push({file:name,line:n,function:fn});
  }
  const sql=SQL_WRITE.exec(line);
  if(sql)facts.filmMetadataSql.push({file:name,line:n,function:fn,verb:sql[1].replace(/\s+/g,' ').toUpperCase(),table:sql[2]});
  if(BUMP_USE.test(line)&&!BUMP_DEFINITION.test(line)&&!/^\s*export\s+const\s+fenced\b/.test(line)){
   facts.bumpSites.push({file:name,line:n,function:fn,receiptScoped:/(?:receiptTail|appliedTail)\(/.test(bodyOf(range))});
  }
  if(/\breceiptTail\(/.test(line)&&!/^\s*function\s+receiptTail\b/.test(line)&&!/export const fenced\b/.test(line)){
   facts.receiptTailSites.push({file:name,line:n,function:fn});
  }
  if(/\bevidence\s*:/.test(line)&&/appliedRevision/.test(bodyOf(range))&&name!=='src/canonical-receipts.js'){
   facts.evidenceProducers.push({file:name,line:n,function:fn});
  }
 });
 return facts;
}

// The Worker script is a CONCATENATION made by build.mjs (not an ES import graph): a module is in it exactly when its path appears as a string literal in build.mjs
// (`scoped('src/x.js',...)`, `scopedImports(...)`, `fs.readFileSync('src/x.js')`). A module that is not named there cannot run in production whatever imports it.
export function bundledModules({sha,root=process.cwd()}={}){
 // build.mjs also calls helpers of scripts/bundle-scope.mjs (scopedIdentityEvidence, scopedFilmAggregate, ...) that name further modules, so both files are read.
 const text=readSource('build.mjs',{sha,root})+'\n'+readSource('scripts/bundle-scope.mjs',{sha,root});
 return [...new Set([...text.matchAll(/'(src\/[A-Za-z0-9_\-\/]+\.js)'/g)].map(match=>match[1]))].sort();
}

export function inventory({sha,root=process.cwd()}={}){
 const files=listSourceFiles({sha,root});
 const bundled=new Set(bundledModules({sha,root}));
 const out={source:sha?{kind:'git',sha}:{kind:'worktree'},files:files.length,writeFilmFacts:[],writeFilmFactsReferences:[],filmMetadataSql:[],bumpSites:[],receiptTailSites:[],evidenceProducers:[],importers:{}};
 for(const name of files){
  const facts=scanSource(name,readSource(name,{sha,root}));
  for(const key of ['writeFilmFacts','writeFilmFactsReferences','filmMetadataSql','bumpSites','receiptTailSites','evidenceProducers'])out[key].push(...facts[key].map(item=>({...item,bundled:bundled.has(item.file)})));
  for(const item of facts.imports){
   const target=path.posix.normalize(path.posix.join(path.posix.dirname(name),item.from));
   (out.importers[target]??=[]).push(name);
  }
 }
 for(const key of Object.keys(out.importers))out.importers[key]=[...new Set(out.importers[key])].sort();
 out.bundled=[...bundled];
 return out;
}

const render=data=>{
 const rows=(title,list,cols)=>'### '+title+' ('+list.length+')\n\n| '+cols.join(' | ')+' |\n| '+cols.map(()=>'---').join(' | ')+' |\n'+list.map(item=>'| '+cols.map(col=>col==='where'?item.file+':'+item.line:String(item[col]??'')).join(' | ')+' |').join('\n')+'\n';
 return [
  '# Film writer inventory ('+(data.source.sha||'worktree')+', '+data.files+' files)\n',
  rows('writeFilmFacts call sites',data.writeFilmFacts,['where','function','receiptMark','bundled']),
  rows('writeFilmFacts references (not calls)',data.writeFilmFactsReferences,['where','function']),
  rows('film_metadata* SQL writers',data.filmMetadataSql,['where','function','verb','table','bundled']),
  rows('BUMP sites',data.bumpSites,['where','function','receiptScoped','bundled']),
  rows('receiptTail sites',data.receiptTailSites,['where','function']),
  rows('evidence producers',data.evidenceProducers,['where','function']),
 ].join('\n');
};

if(import.meta.url===new URL('file://'+path.resolve(process.argv[1]||'')).href){
 const args=process.argv.slice(2);
 const at=args.indexOf('--sha');
 const sha=args.includes('--worktree')?undefined:at>=0?args[at+1]:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
 const data=inventory({sha});
 process.stdout.write(args.includes('--markdown')?render(data):JSON.stringify(data,null,1)+'\n');
}
