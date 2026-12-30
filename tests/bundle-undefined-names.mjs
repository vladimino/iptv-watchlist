// AIR-892: the Worker bundle is a concatenation, so a name whose declaration was deleted is not a build error: it is a ReferenceError on the first request that
// reaches it. Scope analysis of the built bundle finds every name that no declaration resolves; only the runtime's own globals may stay unresolved.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as acorn from 'acorn';
import * as eslintScope from 'eslint-scope';
import {workerBundle} from './worker-bundle.mjs';

// Globals of the Workers runtime without nodejs_compat (so no `Buffer`, `process` or `require`), and the ECMAScript built-ins.
const RUNTIME=new Set(('AbortController AbortSignal Array ArrayBuffer Atomics BigInt BigInt64Array BigUint64Array Blob Boolean CompressionStream DataView Date DecompressionStream '+
 'Error EvalError Event EventTarget FinalizationRegistry FixedLengthStream Float32Array Float64Array FormData Function Headers Infinity Int16Array Int32Array Int8Array Intl JSON Map Math NaN Number Object '+
 'Promise Proxy RangeError ReadableStream ReferenceError Reflect RegExp Request Response Set String Symbol SyntaxError TextDecoder TextDecoderStream TextEncoder TextEncoderStream TransformStream '+
 'TypeError URIError URL URLSearchParams Uint16Array Uint32Array Uint8Array Uint8ClampedArray WeakMap WeakRef WeakSet WebSocketPair WritableStream atob btoa caches clearInterval clearTimeout console '+
 'crypto decodeURI decodeURIComponent encodeURI encodeURIComponent escape fetch globalThis isFinite isNaN parseFloat parseInt performance queueMicrotask scheduler self setInterval setTimeout '+
 'structuredClone undefined unescape arguments').split(' '));

// Unresolved names that are read, with `typeof name` allowed: that is the deliberate probe of an optional binding.
export function undefinedNames(code){
 const ast=acorn.parse(code,{ecmaVersion:'latest',sourceType:'module',ranges:true});
 const probed=new Set(),probes=new Set();
 (function walk(node){
  if(!node||typeof node.type!=='string')return;
  if(node.type==='UnaryExpression'&&node.operator==='typeof'&&node.argument.type==='Identifier'){probes.add(node.argument);probed.add(node.argument.name);}
  for(const value of Object.values(node)){if(Array.isArray(value))value.forEach(walk);else if(value&&typeof value==='object')walk(value);}
 })(ast);
 const {globalScope}=eslintScope.analyze(ast,{ecmaVersion:2024,sourceType:'module'});
 return [...new Set(globalScope.through.map(reference=>reference.identifier).filter(id=>!probes.has(id)&&!probed.has(id.name)&&!RUNTIME.has(id.name)).map(id=>id.name))].sort();
}

assert.deepEqual(undefinedNames('function f(){return gone({...(settled?{}:{a:1})});}'),['gone','settled'],'a deleted declaration is found');
assert.deepEqual(undefinedNames('const x=typeof later==="function"?later:null;'),[],'a typeof probe of an optional binding is not a finding');
const built=workerBundle();
for(const file of [built.index,built.workflow])assert.deepEqual(undefinedNames(fs.readFileSync(file,'utf8')),[],file);
console.log('bundle-undefined-names: every name of the built Worker bundle resolves');
