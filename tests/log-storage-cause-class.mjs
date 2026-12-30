// AIR-993: a storage failure that reaches the log only as a fixed state code also names its class (fixed vocabulary of `readRefusalCauseClass`), never its text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {scoped} from '../scripts/bundle-scope.mjs';

const worker=fs.readFileSync('src/worker.js','utf8');
const classifier=worker.slice(worker.indexOf('function readRefusalCauseClass('),worker.indexOf('// AIR-649: the cause line'));
const lines=[],capture=text=>lines.push(JSON.parse(text));
const context=vm.createContext({console:{log:capture,warn:capture},Date,Math,JSON,Promise,setTimeout,Object,String,Number,Array,Set,Map,RegExp,Error});
vm.runInContext(classifier,context);
vm.runInContext(scoped('src/background-pause.js','BackgroundPause'),context);
const failing={prepare(){throw new Error('D1_ERROR: D1 DB is overloaded. secret-detail');}};
assert.equal(await vm.runInContext('BackgroundPause',context).backgroundHeld({DB:failing},'producer'),'unreadable');
assert.deepEqual(lines.at(-1),{event:'background_pause_unreadable',process:'producer',class:'d1_overloaded'});

vm.runInContext(scoped('src/domain/monitor-policy.js','MonitorPolicy'),context);
vm.runInContext(fs.readFileSync('src/monitor.js','utf8'),context);
await vm.runInContext('Monitor',context).run({DB:failing,MONITOR:'on'},{now:Date.parse('2026-12-26T16:08:00Z')});
assert.deepEqual(lines.at(-1),{event:'monitor',mode:'on',error:'monitor_state_unavailable',class:'d1_overloaded'});
assert.doesNotMatch(JSON.stringify(lines),/secret-detail/);
console.log('log-storage-cause-class: ok');
