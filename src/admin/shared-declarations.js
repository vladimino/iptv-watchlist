// Build step: copies top-level declarations of a browser script, with everything they name, into another bundle. «Панель управления» takes the event verdict and the short
// event line from public/app.js this way, so «Панель управления» and «События» judge one event by one function. A declaration starts at column 0 and ends before the next
// line that starts at column 0 with a new statement or comment.
const DECLARATION=/^(?:async )?(?:function|const|let|var) ([A-Za-z_$][\w$]*)/;
// `external`: names the target script declares itself, so the source's declaration of them is not pulled in.
export function sharedDeclarations(source,names,external=[]){
 const lines=String(source).split('\n'),blocks=new Map();
 for(let i=0;i<lines.length;i++){
  const found=DECLARATION.exec(lines[i]);
  if(!found)continue;
  let end=i+1;
  while(end<lines.length&&!/^(?:[A-Za-z_$]|\/\/|\/\*)/.test(lines[end]))end++;
  blocks.set(found[1],{at:i,text:lines.slice(i,end).join('\n')});
 }
 const taken=new Set(),queue=[...names];
 while(queue.length){
  const name=queue.pop();
  if(taken.has(name)||external.includes(name))continue;
  const block=blocks.get(name);
  if(!block){if(names.includes(name))throw new Error('shared_declaration_missing: '+name);continue;}
  taken.add(name);
  // A name inside a quoted string or a comment pulls nothing in; template literals stay, their placeholders are code.
  const code=block.text.replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|\/\/.*$/gm,"''");
  // Not a property (`.name`), not an object key (`{name:` or `,name:`), not the `$` of a template placeholder.
  for(const word of code.replace(/([{,]\s*)[A-Za-z_$][\w$]*(?=\s*:)/g,'$1').replace(/\$\{/g,'{').match(/(?<![.\w$])[A-Za-z_$][\w$]*/g)||[])if(blocks.has(word))queue.push(word);
 }
 return [...taken].map(name=>blocks.get(name)).sort((a,b)=>a.at-b.at).map(block=>block.text).join('\n');
}
