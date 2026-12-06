// AIR-808 S3.2b: the pure canonical JSON and SHA-256 digest, moved out of the receipt module (behaviour-neutral) so a writer-free leaf (owner evidence) can bind the same digest without importing a writer.
// The receipt module re-exports the same bindings.
export function canonicalJson(value){
 if(value===undefined)return 'null';
 if(value===null||typeof value!=='object')return JSON.stringify(value)??'null';
 if(Array.isArray(value))return '['+value.map(canonicalJson).join(',')+']';
 return '{'+Object.keys(value).filter(key=>value[key]!==undefined).sort().map(key=>JSON.stringify(key)+':'+canonicalJson(value[key])).join(',')+'}';
}
export async function digestOf(value){
 const bytes=new TextEncoder().encode(canonicalJson(value));
 return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
