// AIR-993: an unread footer block keeps the last read numbers, in both copies of the footer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
const HOUR=3600000,now=Date.now();
for(const file of ['public/app.js','public/status-footer.js']){
 const source=fs.readFileSync(file,'utf8'),from=source.indexOf('function footerKeepKnown'),to=source.indexOf('function noteFooterKept');
 let kept=null;
 const keep=new Function('keptFooterPart','FOOTER_KEEP_MS','footerInt',source.slice(from,to)+'return footerKeepKnown;')(()=>kept,24*HOUR,value=>Number.isInteger(value)?value:null);
 const good={part:'index',collection:{state:'ok',total:5},coverage:{confirmedFilmsTotal:4,currentPredictionsTotal:3}},bad={part:'index',collection:null,coverage:{confirmedFilmsTotal:null,currentPredictionsTotal:null}};
 assert.equal(keep(bad,now),bad,file+': nothing kept');
 kept={at:now-HOUR,data:good};
 assert.equal(keep(good,now),good,file+': a read answer is not touched');
 const merged=keep(bad,now);
 assert.deepEqual([merged.collection,merged.coverage],[good.collection,good.coverage],file);
 assert.deepEqual(merged.keptAt,{collection:now-HOUR,coverage:now-HOUR},file);
 kept={at:now,data:merged};
 assert.deepEqual(keep(bad,now+HOUR).keptAt,merged.keptAt,file+': the age is that of the read, not of the last copy');
 assert.equal(keep(bad,now+24*HOUR),bad,file+': a day old number is dropped');
}
console.log('footer keep known: ok');
