// AIR-1309. Changed files -> affected tests, each with a reason. .github/workflows/affected-tests.yml runs the affected non-functional tests of a pull request;
// for the core suite the same selection is only written down (shadow): core always runs in full.
//   node scripts/test-impact.mjs --share mutation --out DIR    the files of one job (SHARES), in DIR/files.txt; without --share, all of them. HEAD^1..HEAD (on a pull request HEAD is the merge commit and its first parent is main)
//   node scripts/test-impact.mjs --shadow core --out DIR       what the selection would skip in the core suite; decides nothing
//   [--base REV] [--head REV]                                  another pair of commits
// It extends scripts/test-classification.mjs: that registry says which files are tests, of which suite and kind. Edges are derived from the source:
//   import  static import, re-export or literal import()
//   path    a string that names a repository file (source text read, spawned script, fixture, migration, data), also after an unknown directory (root+'/src/x.js'),
//           in pieces (path.join(root,'src','x.js')) or inside a longer text ('node scripts/x.mjs')
//   dir     a directory that is listed, or a computed path whose names cannot be read from the module
//   bundle  any mention of dist/ or build.mjs: build.mjs and everything it names
// It over-approximates: a literal that names a repository file counts even when it is only a message, and a loaded module counts whole.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parse} from 'acorn';

const posix=path.posix;
const REGISTRY='scripts/test-classification.mjs';
const FILE_NAME=/^[\w.-]+\.(mjs|js|cjs|sql|json|html|css|txt|toml|jsonc|sh|csv|xml|gz)$/;
const LISTS=/^(readdir|readdirSync|opendir|opendirSync|cp|cpSync|glob|globSync|watch)$/;
const TAKES_PATH=/^(join|resolve|URL|readFileSync|readFile|existsSync|statSync|lstatSync|copyFileSync|createReadStream|symlinkSync)$/;
// A directory handed to a function we do not know (walk('src')) counts as listed, because helpers wrap readdir. These calls do not read a directory.
const NOT_A_READER=/^(includes|startsWith|endsWith|indexOf|lastIndexOf|split|replace|replaceAll|match|test|push|unshift|has|get|set|add|delete|equal|deepEqual|ok|String|log|error|concat|localeCompare|dirname|basename|mkdirSync|rmSync)$/;
// Registries that name every test or module as data: following their literals would connect everything with everything.
const OPAQUE=new Set([REGISTRY,'scripts/test-impact.mjs','scripts/check-mutation-targets.mjs']);
// Files of public/ are served or read as text by a test process, never executed as its modules.
const followed=file=>/\.(mjs|js|cjs)$/.test(file)&&!file.startsWith('public/')&&!OPAQUE.has(file);
const TREES=/^(src|scripts|tests|migrations|data|fixtures|public)\//;
// Paths no test reads unless an edge says so. A changed file outside TREES and INERT is an unknown path: fallback.
const INERT=/^(docs\/|\.claude\/|\.cursor\/|\.githooks\/|\.github\/(?!workflows\/)|[^/]+\.md$|\.gitignore$)/;
// A change here can alter how, or whether, every test runs, so the graph proves nothing.
// Two related files are read exactly instead: build.mjs is an ordinary edge of every bundle test, and tests/support/core-weights.json only orders files.
const BROAD=[
 [/^migrations\/.*\.sql$/,'migration'],
 [/^(package(-lock)?\.json|wrangler\.jsonc|\.nvmrc|\.npmrc)$/,'package or Wrangler configuration'],
 [/^\.github\/workflows\//,'workflow'],
 [/^scripts\/(run-tests|sqlite-cli|test-pass-record|test-impact)\.mjs$/,'test runner or selector'],
 [/^tests\/(suite-gate|tmp-scope)\.mjs$/,'suite gate'],
];

// ---- trees: {files: Map path -> content id, read(path), load(paths)} ----
export function gitTree(root,commit){
 const git=(args,options={})=>execFileSync('git',['-C',root,...args],{maxBuffer:1<<30,stdio:['pipe','pipe','pipe'],...options});
 const files=new Map(),texts=new Map();
 for(const line of git(['ls-tree','-r','-z',commit]).toString().split('\0')){const match=/^\d+ blob (\w+)\t(.*)$/s.exec(line);if(match)files.set(match[2],match[1]);}
 const load=paths=>{ // one cat-file --batch, not one process per file
  const need=[...new Set(paths.map(file=>files.get(file)))].filter(id=>!texts.has(id));if(!need.length)return;
  const out=git(['cat-file','--batch'],{input:need.join('\n')+'\n'});
  let at=0;for(const id of need){const end=out.indexOf(10,at),size=Number(out.subarray(at,end).toString().split(' ')[2]);texts.set(id,out.subarray(end+1,end+1+size).toString());at=end+size+2;}
 };
 return {files,load,read(file){load([file]);return texts.get(files.get(file));}};
}
export function textTree(texts){
 return {files:new Map(Object.keys(texts).map(file=>[file,file+'\0'+texts[file]])),load(){},read:file=>texts[file]};
}
export function changesBetween(root,from,to){
 // --no-renames: a rename is a deletion (looked up in the old tree) and an addition.
 const out=execFileSync('git',['-C',root,'diff','--name-status','--no-renames','-z',from,to],{maxBuffer:1<<28,stdio:['ignore','pipe','pipe']}).toString().split('\0').filter(Boolean),changes=[];
 for(let index=0;index<out.length;index+=2)changes.push({status:out[index],file:out[index+1]});
 return changes;
}

// ---- one module: raw facts of its text, independent of the tree, so they are cached by content id ----
const constant=node=>node?.type==='Literal'&&typeof node.value==='string'?node.value:node?.type==='TemplateLiteral'&&!node.expressions.length?node.quasis[0].value.cooked:null;
const calleeName=node=>node.type==='Identifier'?node.name:node.type==='MemberExpression'&&!node.computed?node.property.name:'';
function children(node,visit){
 for(const key in node){const child=node[key];if(Array.isArray(child)){for(const item of child)if(typeof item?.type==='string')visit(item);}else if(typeof child?.type==='string')visit(child);}
}
// Every literal and identifier under a node.
function strings(node,found={out:[],names:[]}){
 const value=constant(node);
 if(value!==null)found.out.push(value);
 else{if(node.type==='Identifier')found.names.push(node.name);children(node,child=>strings(child,found));}
 return found;
}
// 'src/'+name+'.js' and `src/${name}.js` -> ['src/',null,'.js'].
function parts(node){
 if(!node)return [null]; // a hole in an array
 if(node.type==='BinaryExpression'&&node.operator==='+')return [...parts(node.left),...parts(node.right)];
 if(node.type==='TemplateLiteral')return node.quasis.flatMap((quasi,index)=>[quasi.value.cooked,...(index<node.expressions.length?[null]:[])]).filter(part=>part!=='');
 return [constant(node)];
}
// path.join(root,'src',name) and ['src','x.js'].join('/') are the pieces of one path, as root+'/src/'+name is.
const joined=nodes=>nodes.flatMap((node,index)=>[...(index?['/']:[]),...parts(node)]);
// The paths inside a longer text: a shell command, the code given to node -e, a message.
const PATH_IN_TEXT=/[\w.\/-]+/g;
// The end of a text made of these characters. Read backwards: /[...]*$/ takes quadratic time on a long text.
const ending=(text,characters)=>{let at=text.length;while(at&&characters.test(text[at-1]))at--;return text.slice(at);};
export function scan(text){
 let tree;
 const options={ecmaVersion:'latest',allowHashBang:true,allowReturnOutsideFunction:true,allowAwaitOutsideFunction:true};
 try{tree=parse(text,{...options,sourceType:'module'});}
 catch{try{tree=parse(text,{...options,sourceType:'script'});}catch(error){return {parseError:error.message};}}
 const facts={imports:[],literals:new Set(),words:new Set(),pathWords:new Set(),computed:[],listed:[],consts:new Map(),unknownImports:0};
 const note=value=>{if(value.length<300&&!/\s/.test(value))facts.literals.add(value);for(const word of value.match(PATH_IN_TEXT)??[])if(word!==value)facts.words.add(word.slice(0,word.length-ending(word,/\./).length));};
 // The pieces of one string: neighbours are put together, and what stands before an unknown piece ends in the start of a path: root+'/src/'+name, `node scripts/${name}.mjs`.
 const compute=(pieces,call)=>{
  const list=[];for(const piece of pieces)if(piece!==null&&typeof list.at(-1)==='string')list[list.length-1]+=piece;else list.push(piece);
  list.forEach((head,index)=>{
   if(head===null)return;
   note(head);if(index===list.length-1)return;
   const rest=[];for(const piece of list.slice(index+1)){rest.push(piece);if(/[^\w.\/-]/.test(piece??''))break;}
   const start=ending(head,/[\w.\/-]/);facts.computed.push([start,/^[\w.\/-]*/.exec(rest.at(-1)??'')[0],call,start===head]);
  });
 };
 const inner=new Set(),visit=node=>{
  const type=node.type,value=constant(node);
  if(value!==null)note(value);
  if(/^(Import|ExportNamed|ExportAll)Declaration$/.test(type)&&node.source)facts.imports.push(node.source.value);
  else if(type==='ImportExpression'){const source=constant(node.source);if(source!==null)facts.imports.push(source);else facts.unknownImports++;}
  else if(type==='VariableDeclarator'&&node.id.type==='Identifier'&&node.init&&!/Function/.test(node.init.type))facts.consts.set(node.id.name,strings(node.init));
  else if(type==='CallExpression'||type==='NewExpression'){
   const name=calleeName(node.callee),array=node.callee.object?.type==='ArrayExpression';
   if(/^(join|resolve)$/.test(name))compute(joined(array?node.callee.object.elements:node.arguments),true);
   if(LISTS.test(name)){if(node.arguments[0])facts.listed.push(strings(node.arguments[0]));}
   else for(const argument of node.arguments){
    const word=constant(argument);if(word===null)continue;
    if(TAKES_PATH.test(name))facts.pathWords.add(word);else if(!NOT_A_READER.test(name))facts.listed.push({out:[word],names:[]});
   }
  }
  // for(const dir of ['src','scripts']) and ['src','public'].flatMap(...)
  const walked=type==='ForOfStatement'?node.right:type==='CallExpression'&&node.callee.type==='MemberExpression'&&/^(map|flatMap|forEach)$/.test(calleeName(node.callee))?node.callee.object:null;
  if(walked?.type==='ArrayExpression')for(const item of walked.elements){const word=constant(item);if(word!==null)facts.listed.push({out:[word],names:[]});}
  if(((type==='BinaryExpression'&&node.operator==='+')||(type==='TemplateLiteral'&&node.expressions.length))&&!inner.has(node)){
   for(let left=node.left;left;left=left.left)inner.add(left); // a+b+c is one string, not also a+b
   compute(parts(node));
  }
  children(node,visit);
 };
 visit(tree);
 return facts;
}

// ---- the graph ----
const scans=new Map();
export function buildGraph(tree){
 const directories=new Set();
 for(const file of tree.files.keys())for(let dir=posix.dirname(file);dir!=='.';dir=posix.dirname(dir))directories.add(dir);
 tree.load([...tree.files.keys()].filter(file=>followed(file)&&/^((src|scripts|tests)\/|build\.mjs$)/.test(file)));
 const byName=new Map(),nodes=new Map();
 for(const file of tree.files.keys()){const name=posix.basename(file);if(!byName.has(name))byName.set(name,[]);byName.get(name).push(file);}
 const node=file=>{
  if(nodes.has(file))return nodes.get(file);
  const result={edges:new Map(),dirs:new Map(),unresolved:[]};nodes.set(file,result);
  if(!followed(file))return result;
  const id=tree.files.get(file);if(!scans.has(id))scans.set(id,scan(tree.read(file)));
  const facts=scans.get(id);
  if(facts.parseError){result.unresolved.push('does not parse: '+facts.parseError);return result;}
  const here=posix.dirname(file);
  const edge=(target,kind)=>{if(target!==file&&!result.edges.has(target))result.edges.set(target,target==='build.mjs'?'bundle':kind);};
  // A path is relative to the module or to the repository root, where every test runs; so is what follows an unknown directory (root+'/src/x.js').
  // In a module of src/ that imports neither fs nor child_process, what starts with a slash is a route.
  const product=file.startsWith('src/')&&!facts.imports.some(source=>/^(node:)?(fs(\/promises)?|child_process)$/.test(source));
  const spots=value=>{
   const clean=value.replace(/[?#].*$/,'').replace(/^\/+/,''),relative=product?/^\.\.?\//.test(clean):value.includes('/');
   return clean===''||(product&&value.startsWith('/'))?[]:(relative?[posix.join(here,clean),posix.normalize(clean)]:[clean]).map(spot=>spot.replace(/\/$/,''));
  };
  for(const source of facts.imports){
   if(!/^[./]/.test(source))continue;
   const target=posix.join(here,source);
   if(tree.files.has(target))edge(target,'import');else if(/^dist\//.test(target))edge('build.mjs','bundle');else result.unresolved.push('import '+source);
  }
  const listed=new Set(),mentioned=new Set();
  for(const start of facts.listed){
   const seen=new Set(),walk=({out,names})=>{
    for(const value of out)for(const spot of spots(value))if(directories.has(spot))listed.add(spot);
    for(const name of names)if(!seen.has(name)&&facts.consts.has(name)){seen.add(name);walk(facts.consts.get(name));}
   };
   walk(start);
  }
  // Of a longer text ('node scripts/x.mjs') only the words that have a slash or name a file count.
  const follow=(value,literal)=>{
   const slash=value.includes('/'),places=spots(value),files=places.filter(spot=>tree.files.has(spot));
   if(/^\/*(\.\.?\/)*dist(\/|$)/.test(value)){if(slash||literal)edge('build.mjs','bundle');return;}
   if(slash||FILE_NAME.test(value))for(const spot of files)edge(spot,'path');
   if(slash||(literal&&facts.pathWords.has(value)))for(const spot of places)if(directories.has(spot))mentioned.add(spot);
   // The directory is not known here (SRC+'/domain/x.js', SRC imported): every file with this end.
   if(slash&&!files.length&&!product){const end='/'+value.replace(/^(\.{0,2}\/)+/,'');for(const spot of byName.get(posix.basename(value))??[])if(spot.endsWith(end))edge(spot,'path');}
  };
  for(const value of facts.literals)follow(value,true);
  let source=result.edges.size+mentioned.size+listed.size; // a file that only a message names is not the source of an import(variable)
  for(const value of facts.words)follow(value,false);
  // A computed name is looked up among the module's own literals. When none fits, the whole directory is an edge.
  const named=(dir,stem,tail,fits)=>{let found=false;for(const value of facts.literals){const target=dir+'/'+stem+value+tail;if(value&&fits(value)&&tree.files.has(target)){edge(target,'path');found=true;}}return found;};
  const computed=new Set(); // these replace the edge to a directory above them; the pieces of a path.join do not, 'src' may be joined with something else as well
  for(const [head,tail,call,whole] of facts.computed){
   const slash=head.lastIndexOf('/');if(slash<1)continue;
   for(const dir of spots(head.slice(0,slash+1)))if(directories.has(dir)){if(!call)computed.add(dir);if(whole)source++;if(!named(dir,head.slice(slash+1),tail,()=>true))result.dirs.set(dir+'/'+head.slice(slash+1),'computed path');}
  }
  for(const dir of mentioned)if(!listed.has(dir)&&!named(dir,'','',value=>FILE_NAME.test(value))&&![...computed].some(item=>item===dir||item.startsWith(dir+'/')))result.dirs.set(dir+'/','directory');
  for(const dir of listed){result.dirs.set(dir+'/','directory');named(dir,'','',value=>FILE_NAME.test(value));}
  // import(variable) loads a built copy, a mutant or an argument. A module that names no source beside it cannot be followed.
  if(facts.unknownImports&&!source)result.unresolved.push('import() of a computed path');
  return result;
 };
 const reach=test=>{
  const seen=new Map([[test,null]]),dirs=new Map(),unresolved=[];
  for(const file of seen.keys()){ // a Map is iterated with the entries added on the way
   const item=node(file);
   for(const text of item.unresolved)unresolved.push(file+': '+text);
   for(const [target,kind] of item.edges)if(!seen.has(target))seen.set(target,{from:file,kind});
   for(const [prefix,kind] of item.dirs)if(!dirs.has(prefix))dirs.set(prefix,{from:file,kind});
  }
  return {seen,dirs,unresolved};
 };
 // The product files a mutation harness itself names: the edges of the harness and of the harness libraries it imports.
 const mutated=test=>{
  const found=new Set(),open=new Set([test]);
  for(const file of open){
   const {edges,dirs}=node(file);
   for(const [target,kind] of edges)if(kind==='import'&&/^tests\/.*mutation.*\.mjs$/.test(target))open.add(target);else if(kind!=='bundle')found.add(target);
   for(const prefix of dirs.keys())if(![...found].some(target=>target.startsWith(prefix)))found.add(prefix);
  }
  return found;
 };
 return {tree,reach,mutated};
}
async function registryOf(tree){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-impact-'));
 try{const file=path.join(dir,'classification.mjs');fs.writeFileSync(file,tree.read(REGISTRY));return (await import(pathToFileURL(file))).FILES;}
 finally{fs.rmSync(dir,{recursive:true,force:true});}
}
// An empty list would give green jobs that run nothing: a registry without a test of the suite is an error.
function testsOf(registry,suite,exists=()=>true){
 const tests=Object.keys(registry).filter(name=>!registry[name].parked&&(registry[name].suite===suite||registry[name].suite==='split')&&exists(name)).sort();
 if(!tests.length)throw new Error(REGISTRY+' names no '+suite+' test');
 return tests;
}
// The registry without its entries; null when the text no longer has the shape this reads.
function registryCode(text){
 const at=text.indexOf('export const FILES={'),end=text.indexOf('\n};',at);
 return at<0||end<0?null:text.slice(0,at)+text.slice(end);
}

// ---- selection ----
// head and base are graphs, changes is [{file,status}] with status D for a deletion. Returns selected: Map test -> reason, and the causes of a fallback.
export async function select({head,base,changes,suite='non-functional'}){
 const registry=await registryOf(head.tree),tests=testsOf(registry,suite,name=>head.tree.files.has('tests/'+name));
 const selected=new Map(),fallback=[],pick=(name,reason)=>{if(!selected.has(name))selected.set(name,reason);};
 for(const {file} of changes){
  const broad=BROAD.find(([pattern])=>pattern.test(file));
  if(broad)fallback.push(broad[1]+': '+file);
  else if(file===REGISTRY){
   const code=[base,head].map(graph=>graph.tree.files.has(REGISTRY)?registryCode(graph.tree.read(REGISTRY)):null);
   if(code[0]===null||code[0]!==code[1]){fallback.push('test classification code: '+file);continue;}
   const before=await registryOf(base.tree),rule=entry=>JSON.stringify({...entry,note:undefined,timeoutNote:undefined});
   for(const name of tests)if(rule(before[name])!==rule(registry[name]))pick(name,'its registry entry changed');
  }else if(file!=='build.mjs'&&!TREES.test(file)&&!INERT.test(file))fallback.push('unknown path: '+file);
 }
 const productOnly=new Set();
 for(const name of tests){
  const test='tests/'+name,mutation=suite!=='core'&&registry[name].kind==='mutation';
  for(const graph of [head,base]){
   const relevant=graph===head?changes:changes.filter(change=>change.status==='D');
   if(!relevant.length||!graph.tree.files.has(test))continue;
   const {seen,dirs,unresolved}=graph.reach(test),targets=mutation?graph.mutated(test):null;
   const steps=file=>{const list=[];for(let at=file;seen.get(at);at=seen.get(at).from)list.unshift(seen.get(at).kind+' '+at);return list.join(' -> ');};
   for(const {file} of relevant){
    if(file===test){pick(name,'the test itself changed');break;}
    const prefix=[...dirs.keys()].find(item=>file.startsWith(item));
    if(!seen.has(file)&&!prefix)continue;
    // Mutation kind. The test that must kill the mutants runs in core, so core reports a broken baseline. What only the nightly can report is a mutant that stops
    // being killed. The harness, the killing test, its helpers and the mutated files count; another product file is counted here and left to the nightly.
    if(mutation&&!file.startsWith('tests/')){
     if([...targets].some(target=>target===file||(dirs.has(target)&&file.startsWith(target)))){pick(name,file+': mutated file');break;}
     productOnly.add(name);continue;
    }
    pick(name,file+': '+(seen.has(file)?steps(file):dirs.get(prefix).kind+' '+prefix+' in '+dirs.get(prefix).from));break;
   }
   if(unresolved.length&&relevant.some(({file})=>TREES.test(file)||file==='build.mjs'))pick(name,'unresolvable: '+unresolved[0]);
  }
 }
 return {suite,tests,registry,selected,fallback,mutationNotSelected:[...productOnly].filter(name=>!selected.has(name))};
}
// The files the pull request job runs. On a fallback: every performance and rehearsal file, and the mutation files the change reaches directly.
export function affectedPlan({tests,registry,selected,fallback}){
 const run=tests.filter(name=>selected.has(name)||(fallback.length&&registry[name].kind!=='mutation'));
 return {measurements:run.filter(name=>registry[name].kind!=='mutation'),mutation:run.filter(name=>registry[name].kind==='mutation'),
  deferred:fallback.length?tests.filter(name=>registry[name].kind==='mutation'&&!selected.has(name)):[]};
}
// One job each. Performance and rehearsal files run one at a time, so two jobs share them by measured seconds; mutation files run three at a time in the third.
export const SHARES=['performance-1','performance-2','mutation'];
// Mean seconds of five green scheduled runs; they only balance the two jobs. An unlisted file counts as a middling one.
const NIGHTLY_SECONDS=new URL('../tests/support/nightly-seconds.json',import.meta.url),UNKNOWN_SECONDS=30;
export function dealShares({measurements,mutation},seconds=JSON.parse(fs.readFileSync(NIGHTLY_SECONDS,'utf8'))){
 const cost=name=>seconds[name]??UNKNOWN_SECONDS,load=[0,0],first=[[],[]];
 for(const name of [...measurements].sort((a,b)=>cost(b)-cost(a)||(a<b?-1:1))){const to=load[1]<load[0]?1:0;first[to].push(name);load[to]+=cost(name);}
 return {'performance-1':first[0].sort(),'performance-2':first[1].sort(),mutation:[...mutation]};
}
export function coreShadow({tests,selected,fallback},weightOf){
 const skip=fallback.length?[]:tests.filter(name=>!selected.has(name)),weight=list=>list.reduce((sum,name)=>sum+weightOf(name),0);
 return {tests:tests.length,wouldSkip:skip,weightShare:tests.length?weight(skip)/weight(tests):0};
}
export async function selectBetween(root,from,to,suite){
 const [base,head]=[from,to].map(revision=>buildGraph(gitTree(root,revision)));
 return select({head,base,changes:changesBetween(root,from,to),suite});
}

// ---- command line ----
const code=text=>'`'+String(text).replace(/[`\r\n|]/g,' ')+'`';
async function main(args){
 const option=(name,fallback)=>{const at=args.indexOf('--'+name);return at>=0?args[at+1]:fallback;};
 const root=process.cwd(),to=option('head','HEAD'),from=option('base',to+'^1'),out=option('out'),shadow=option('shadow'),share=option('share');
 if(shadow!==undefined&&shadow!=='core')throw new Error('--shadow knows only core');
 if(share!==undefined&&!SHARES.includes(share))throw new Error('--share must be '+SHARES.join(', '));
 if(out)fs.mkdirSync(out,{recursive:true});
 const write=(name,text)=>{if(out)fs.writeFileSync(path.join(out,name),text);};
 const lines=[];
 if(shadow){
  // A failure ends this command with an error; the workflow step tolerates it, and no other step reads its output.
  const result=await selectBetween(root,from,to,'core');
  const {CORE_WEIGHTS,DEFAULT_WEIGHT}=await import('./run-tests.mjs');
  const report=coreShadow(result,name=>CORE_WEIGHTS[name]??DEFAULT_WEIGHT);
  write('core-shadow.json',JSON.stringify({...report,fallback:result.fallback,selected:Object.fromEntries(result.selected)},null,1));
  lines.push('### Core selection (shadow)','',`Nothing was skipped: every core test runs in the required shards. The selection would have skipped ${report.wouldSkip.length} of ${report.tests} files, ${(100*report.weightShare).toFixed(0)}% of the core weight.`);
  if(result.fallback.length)lines.push('','Full run needed: '+result.fallback.map(code).join(', '));
 }else{
  let result;
  try{result=await selectBetween(root,from,to,'non-functional');}
  catch(error){
   // Never "nothing selected": without a selection every performance and rehearsal file runs. A registry that cannot be loaded, or names no test, ends the job red.
   const {FILES}=await import(pathToFileURL(path.join(root,REGISTRY)));
   result={tests:testsOf(FILES,'non-functional'),registry:FILES,selected:new Map(),fallback:['selector error: '+String(error.message).trim().split('\n')[0]],mutationNotSelected:[]};
  }
  const plan=affectedPlan(result);
  const affected=[...plan.measurements,...plan.mutation],own=share?dealShares(plan)[share]:affected;
  write('files.txt',own.map(name=>name+'\n').join(''));
  write('selection.json',JSON.stringify({share,files:own,...plan,fallback:result.fallback,mutationNotSelected:result.mutationNotSelected,reasons:Object.fromEntries(result.selected)},null,1));
  lines.push('### Affected nightly tests'+(share?': '+share:''),'',`${affected.length} of ${result.tests.length} non-functional files are affected: ${plan.measurements.length} performance and rehearsal, ${plan.mutation.length} mutation.`);
  if(share)lines.push('',own.length?`This job runs ${own.length} of them.`:'**This job has nothing to run and passes.**');
  if(result.fallback.length)lines.push('',`**Fallback:** ${result.fallback.map(code).join(', ')}. Every performance and rehearsal file runs. ${plan.deferred.length} mutation files are left to the scheduled run on main.`);
  if(result.mutationNotSelected.length)lines.push('',`${result.mutationNotSelected.length} mutation files only load a changed product file; the scheduled run on main covers them.`);
  if(own.length)lines.push('','| File | Why |','| --- | --- |',...own.map(name=>`| ${code(name)} | ${code(result.selected.get(name)??'fallback')} |`));
 }
 console.log(lines.join('\n'));
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,lines.join('\n')+'\n\n');
}
if(process.argv[1]&&path.resolve(process.argv[1])===path.resolve(new URL(import.meta.url).pathname))await main(process.argv.slice(2));
