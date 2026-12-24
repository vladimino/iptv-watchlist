// AIR-1081 (ADR 0292 slice S5): the preview / confirm / apply / identity-step flow is gone. Its routes answer 404 to the owner's own request, its files and bundle names are absent, and the one import route stays.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {workerBundle} from './worker-bundle.mjs';

const worker=(await import(workerBundle().index)).default;
const ORIGIN='https://iptv.test';
const OWNER={Origin:ORIGIN,'Cf-Access-Jwt-Assertion':'owner','X-IPTV-Admin-Action':'letterboxd_archive_apply','Content-Type':'application/json'};
const ask=(path,method)=>worker.fetch(new Request(ORIGIN+path,{method,headers:OWNER,...(method==='POST'?{body:'{}'}:{})}),{BUCKET:{get:async()=>null,put:async()=>null,head:async()=>null,list:async()=>({objects:[]})}},{waitUntil(){}});

for(const name of ['preview','apply-confirm','apply','identity-step','identity-status','identity-retry-confirm','identity-retry']){
 for(const method of ['GET','POST'])assert.equal((await ask('/api/admin/letterboxd-archive/'+name,method)).status,404,method+' '+name);
}
assert.notEqual((await ask('/api/admin/letterboxd-archive/import','GET')).status,404,'the import route stays');

for(const file of ['src/admin/letterboxd-archive.js','src/admin/letterboxd-archive-apply.js','src/admin/letterboxd-archive-client.js','src/admin/letterboxd-archive-view.js','src/domain/letterboxd-archive-preview.js','src/domain/letterboxd-archive-apply.js'])
 assert.equal(fs.existsSync(file),false,file);
const bundle=fs.readFileSync(workerBundle().index,'utf8');
for(const name of ['LetterboxdArchivePreview','LetterboxdArchiveApply','lbaApplyRoute','identityStep','registerCandidates','retryCandidates','lbaIdentityStatus','lbaBucket','letterboxd_identity_status'])assert.equal(bundle.includes(name),false,name);
console.log('letterboxd-archive-old-flow-gone: ok');
