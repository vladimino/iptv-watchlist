// AIR-810 (P0 of ADR 0245): deterministic building blocks of the offline Predictions fixtures.
// No clock, no network, no Math.random. Every fixture is a pure function of its arguments and a seed, so two runs produce byte-identical data.
import {createHash} from 'node:crypto';

// The fixed "now" of every fixture: 5 December 2026, 12:00 UTC.
export const T0=Date.UTC(2026,11,5,12,0,0);
export const MIN=60000,HOUR=3600000,DAY=86400000;

export const sha256=text=>createHash('sha256').update(text).digest('hex');

// Key-sorted JSON: the same value always gives the same text (the contract of a canonical content hash).
export function canonical(value){
 if(value===null||typeof value!=='object')return JSON.stringify(value===undefined?null:value);
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 return '{'+Object.keys(value).sort().filter(key=>value[key]!==undefined).map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
}
export const contentHash=value=>sha256(canonical(value));
export const byteLength=value=>Buffer.byteLength(typeof value==='string'?value:canonical(value),'utf8');

// mulberry32: a 32-bit generator. The seed is the only input.
export function rng(seed){
 let state=(seed>>>0)||1;
 const next=()=>{state=(state+0x6D2B79F5)>>>0;let t=state;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return((t^(t>>>14))>>>0)/4294967296;};
 return {
  next,
  int:limit=>Math.floor(next()*limit),
  chance:p=>next()<p,
  pick:list=>list[Math.floor(next()*list.length)],
  // Fisher-Yates on a copy; the input is never changed.
  shuffle:list=>{const out=[...list];for(let i=out.length-1;i>0;i--){const j=Math.floor(next()*(i+1));[out[i],out[j]]=[out[j],out[i]];}return out;},
 };
}

// Every permutation of a short list, in a fixed order (used for order-invariance proofs, N <= 6).
export function permutations(list){
 if(list.length<=1)return [list.slice()];
 const out=[];
 list.forEach((item,at)=>{for(const rest of permutations([...list.slice(0,at),...list.slice(at+1)]))out.push([item,...rest]);});
 return out;
}

// Deep freeze, so a fixture shared between tests cannot be changed by one of them.
export function freeze(value){
 if(value&&typeof value==='object'&&!Object.isFrozen(value)){Object.freeze(value);for(const key of Object.keys(value))freeze(value[key]);}
 return value;
}

// 64 lowercase hex characters, derived from a label: a stand-in for a content hash that is stable and readable in a failure message.
export const hashOf=label=>sha256('p0:'+label);
