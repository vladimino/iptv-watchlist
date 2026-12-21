// The shared domain rules for the offline operator scripts, evaluated in a bare context from the production sources themselves (src/domain/film-person.js, src/domain/prediction-versions.js, src/discovery.js, src/sources.js and the canonical content hash of src/enrichment.js), so no script carries a second copy of either rule. Moved here from the retired scripts/offline-import.mjs without semantic changes.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';

const root=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
// The shared rules come from the production sources themselves: canonicalFilmId from the domain model and candidateEvidence from the resolver.
// They are evaluated in a bare context with no network, storage or Worker bindings, so the importer carries no second copy of either rule.
export function loadDomainRules(){
 const domain=fs.readFileSync(path.join(root,'src/domain/film-person.js'),'utf8');
 const versions=fs.readFileSync(path.join(root,'src/domain/prediction-versions.js'),'utf8');
 const resolver=fs.readFileSync(path.join(root,'src/discovery.js'),'utf8');
 const context=vm.createContext({Date,Map,Set,JSON,Object,Number,String,Array,Math,encodeURIComponent,decodeURIComponent});
 vm.runInContext(domain+'\nglobalThis.domainApi={canonicalFilmId};',context);
 vm.runInContext(versions+'\nglobalThis.versionApi={predictionVersionLinked,parsePredictionVersionKey,predictionVersionKey,predictionVersionText,predictionVersionBody,predictionMaterializationPlan};',context);
 vm.runInContext(resolver+'\nglobalThis.resolverApi={candidateEvidence};',context);
 // The fingerprint content hash (ADR-0035): the Worker's own isObject and canonical, taken verbatim from src/enrichment.js, hashed here.
 const enrichment=fs.readFileSync(path.join(root,'src/enrichment.js'),'utf8');
 const isObjectSource=enrichment.match(/^const isObject=.*$/m)?.[0],canonicalSource=enrichment.match(/^function canonical\(value\)\{.*\}$/m)?.[0];
 if(!isObjectSource||!canonicalSource)throw new Error('The Worker canonical content rule was not found in src/enrichment.js');
 vm.runInContext(isObjectSource+'\n'+canonicalSource+'\nglobalThis.hashApi={canonical};',context);
 const canonicalText=value=>JSON.stringify(context.hashApi.canonical(JSON.parse(JSON.stringify(value))));
 const ledgerContext=vm.createContext({Date,Map,Set,JSON,Object,Number,String,Array,Math,TextEncoder,encodeURIComponent,decodeURIComponent,URL,URLSearchParams});
 vm.runInContext(fs.readFileSync(path.join(root,'src/sources.js'),'utf8')+'\nglobalThis.ledgerApi={ledgerArchiveSegment};',ledgerContext);
 const {ledgerArchiveSegment}=ledgerContext.ledgerApi;
 const {canonicalFilmId}=context.domainApi,{candidateEvidence}=context.resolverApi,versionApi=context.versionApi;
 return {canonicalFilmId:id=>canonicalFilmId(id),candidateEvidence:candidate=>candidateEvidence(candidate),predictionVersionLinked:(record,filmId)=>versionApi.predictionVersionLinked(record,filmId),parsePredictionVersionKey:key=>versionApi.parsePredictionVersionKey(key),predictionVersionKey:(filmId,sha)=>versionApi.predictionVersionKey(filmId,sha),predictionVersionText:record=>versionApi.predictionVersionText(record),predictionVersionBody:record=>versionApi.predictionVersionBody(record),predictionMaterializationPlan:(filmId,bundle)=>versionApi.predictionMaterializationPlan(filmId,bundle),ledgerArchiveSegment:(key,count)=>ledgerArchiveSegment(key,count),fingerprintContentSha256:value=>createHash('sha256').update(Buffer.from(canonicalText(value),'utf8')).digest('hex')};
}
