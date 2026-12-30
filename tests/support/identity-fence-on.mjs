// The production state of the identity evidence writers (ADR 0227): `discovery_decision` and `discovery_owner` are `on`, so the commit-time fence triggers judge every
// decision history insert. A test of an owner write that leaves them `off` cannot see a write the fence refuses. Activation goes through the real `changeWriter` and its gate.
import assert from 'node:assert/strict';
import {changeWriter,readWriter} from '../../src/identity-evidence-writer.js';

export const FENCED_DISCOVERY_WRITERS=Object.freeze(['discovery_decision','discovery_owner']);
export async function identityFenceOn(env,writers=FENCED_DISCOVERY_WRITERS){
 for(const writer of writers){
  let {state,generation}=await readWriter(env,writer);
  for(const kind of state==='on'?[]:['activate','drain_complete']){
   await changeWriter(env,{writer,kind,expectedGeneration:generation,reason:'test activation',deployedVersion:'7d8d4b3',evidenceLink:'https://example.test/activation',
    drainEvidence:kind==='drain_complete'?'one deployment at 100%':undefined,now:new Date(Date.now()-10000+generation).toISOString()});
   generation++;
  }
  assert.equal((await readWriter(env,writer)).state,'on',writer);
 }
}
