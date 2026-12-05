// AIR-810: measured resource counters. The harness MEASURES; it invents no ceiling. A later slice reports its own counters through the same meter and the reviewer reads the numbers.
// A counter is a plain integer (statements, rows read, document decodes, R2 reads) or a high-water mark (the largest working set seen).
export class ResourceMeter{
 #counts=new Map();
 #highs=new Map();
 count(name,n=1){this.#counts.set(name,(this.#counts.get(name)||0)+n);return this;}
 high(name,value){if(!this.#highs.has(name)||value>this.#highs.get(name))this.#highs.set(name,value);return this;}
 get(name){return this.#counts.get(name)||0;}
 peak(name){return this.#highs.get(name)||0;}
 // Counts and peaks in key order, so two runs of the same fixture print the same text.
 snapshot(){return {counts:Object.fromEntries([...this.#counts].sort(([a],[b])=>a<b?-1:1)),peaks:Object.fromEntries([...this.#highs].sort(([a],[b])=>a<b?-1:1))};}
 // The difference of two snapshots (counts only): what one phase cost.
 static delta(before,after){const out={};for(const [k,v] of Object.entries(after.counts)){const d=v-(before.counts[k]||0);if(d)out[k]=d;}return out;}
}
// Classify a SQL statement text the way the D1 repository stand-in counts it.
export function statementKind(text){
 const head=/^\s*(?:WITH\b[\s\S]*?\)\s*)?(SELECT|INSERT|UPDATE|DELETE|REPLACE|PRAGMA|CREATE|DROP)/i.exec(text);
 const word=head?head[1].toUpperCase():'OTHER';
 return word==='SELECT'||word==='PRAGMA'?'read':'write';
}
