// AIR-449/AIR-451: the installed Predictions batch v2 Scheduled Task snapshot, its unchanged frozen dry-run prompt and the A/B contract. This offline test does not invoke the live registry or a model.
// the stated lengths and SHA-256, the tool names the texts mention, the generation steps shared byte for byte by both prompts, the exact MCP calls (through the real MCP tool handler, offline),
// the sample/result schema, the dry-run write freeze over group sizes 1 to 10, and the real partial-stop semantics of the bounded run. No model, network, production or Scheduled Task operation is involved.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {check} from './json-schema-lite.mjs';
import * as PredictionD1 from '../src/prediction-d1.js';
import {buildReport} from '../scripts/prediction-ab-report.mjs';
import {withTaskId,labelledApi} from './prediction-task-id-lib.mjs';

const file='docs/reference/scheduled-task-prompts/hourly-predictions-batch-v2.md';
const doc=fs.readFileSync(file,'utf8');
const block=(name)=>{const m=doc.match(new RegExp('---BEGIN '+name+'---\\n([\\s\\S]*?)\\n---END '+name+'---'));assert.ok(m,name+' markers present');return m[1];};
const prompt=block('PROMPT'),dry=block('DRY RUN PROMPT');
const sha=text=>createHash('sha256').update(text).digest('hex');

// 1. Headers state the real length and SHA-256 of both texts.
const stated=doc.match(/\*\*Text below:\*\* (\d+) characters, SHA-256 `([0-9a-f]{64})`/),statedDry=doc.match(/\*\*Dry run text\*\*[^\n]*?: (\d+) characters, SHA-256 `([0-9a-f]{64})`/);
assert.ok(stated&&statedDry,'headers state length and hash');
assert.equal(prompt.length,Number(stated[1]));assert.equal(sha(prompt),stated[2]);
// AIR-451: uniform installed Saved Task reports and human-readable minute-based registry titles.
assert.equal(Buffer.byteLength(prompt,'utf8'),69358,'AIR-544 installed prompt UTF-8 byte count after the TTL-wording cleanup');
assert.equal(sha(prompt),'54e0e7eeb6bb628ca00a6b6a195eaf984a9483443446cf5f206f0e91b30be860','installed AIR-544 prompt hash after the TTL-wording cleanup');
const previousHeartbeat='не реже, чем раз в 10 минут (TTL 15 минут)',step1Heartbeat='не реже, чем раз в 5 минут (TTL 12 минут)',currentHeartbeat='не реже, чем раз в 5 минут';
assert.equal(prompt.split(currentHeartbeat).length-1,1,'the installed heartbeat phrase occurs once');
assert.ok(!prompt.includes('TTL 12')&&!prompt.includes('TTL 15'),'the installed prompt names no lease TTL');
assert.equal(prompt.split(previousHeartbeat).length-1,0,'the old heartbeat phrase is no longer installed');
assert.equal(sha(prompt.replace(currentHeartbeat,step1Heartbeat)),'59208a479175bcb829ca979f69c3f7370e9abc3b545978f899efbb128e17b4e7','reversing the TTL-wording cleanup reproduces the step-1 installed text');
assert.equal(sha(prompt.replace(currentHeartbeat,previousHeartbeat)),'ccfd5c1cbeb43cfe5b6fba0b173f880d31237eeb04e9dde6d2552e1f000da520','the ONLY installed change since AIR-476 is the heartbeat phrase');
assert.ok(prompt.includes('6а. EVIDENCE-AWARE SCORING')&&prompt.includes('matchSignals — ТОЛЬКО обоснованные положительные попадания'),'approved positive-only matchSignals scoring policy must be installed');
assert.ok(prompt.includes('unknown НИКОГДА не превращай в минус')&&prompt.includes('Не повышай оценку автоматически'),'unknown and no-optimism guard retained');
assert.ok(prompt.includes('**Основания оценки:**'),'human-readable evidence justification added to Saved Task report');
assert.ok(!/RESEARCH AUDIT ДЛЯ PRODUCTION TASK A|для Production Task A/.test(prompt),'shared production research instructions must not depend on canary name');
assert.ok(prompt.includes('3в. RESEARCH AUDIT ДЛЯ ВСЕХ BATCH V2 TASKS.')&&prompt.includes('3г. SOURCE SELECTION GATE / FULL-TEXT FALLBACK (для каждой batch v2 Task'),'all slots use identical research rules');
const reportHeadings=['## Итог','## Прогнозы','## Ошибки','## Очередь','## Исследование'];
const step11=prompt.slice(prompt.indexOf('11. После prediction_complete'));
assert.ok(step11.includes('Строго соблюдай разделы и их порядок:'),'readable report section order must be constrained');
for(let i=0;i<reportHeadings.length;i++)assert.ok(step11.indexOf(reportHeadings[i])>=0&&(i===0||step11.indexOf(reportHeadings[i])>step11.indexOf(reportHeadings[i-1])),'ordered report heading: '+reportHeadings[i]);
for(const field of ['**Статус:**','**Выбрано/обработано:**','**Создано:**','**Пересчитано:**','**Ошибок:**','**Hot:**','**Cold:**','**Ожидают retry:**','**Исчерпали попытки:**','**Вывод:**','**Источники:**','**Поиск:**','**Причина gate:**','**Full-text fallback:**','**F/P/S:**'])assert.ok(step11.includes(field),'human-readable report field: '+field);
assert.ok(!step11.includes('### Research audit')&&!step11.includes('readOriginalSources: <URL')&&step11.includes('Не используй таблицы, длинные audit-строки'),'no pipe-separated audit rows in rendered report');
assert.ok(step11.includes('### Название (год)')&&step11.includes('[короткое имя](точный URL)'),'short source links in distinct film blocks');
assert.ok(prompt.includes('отдельный визуальный audit-блок'),'audit keeps per-film provenance without single-line log output');
assert.ok(step11.includes('ТОЛЬКО «## Итог»'),'noop report is compact');
const operationalRef=fs.readFileSync('docs/reference/scheduled-tasks.md','utf8');
assert.ok(operationalRef.includes('IPTV Predictions v2 00')&&operationalRef.includes('6af7a2d8369081918b79bb2892bac0fe'),'exact live registry title/id for minute 00');
assert.ok(operationalRef.includes('IPTV Predictions v2 15')&&operationalRef.includes('6afaf2b2aed8819198eaff652f1fcb55'),'exact live registry title/id for minute 15');
assert.ok(operationalRef.includes('IPTV Predictions v2 30')&&operationalRef.includes('Automation_c8e5b4cc89d08191b47e979b726a60a3'),'exact live registry title/id for minute 30');
assert.ok(operationalRef.includes('IPTV Predictions v2 45')&&operationalRef.includes('Automation_d9436aec7d108191a3822a244e382592'),'exact live registry title/id for minute 45');

assert.equal(dry.length,Number(statedDry[1]));assert.equal(sha(dry),statedDry[2]);

// 2. The generation steps 4, 5 and 6 are byte-identical in both prompts: an A/B changes grouping only.
const steps=text=>text.split('\n').filter(l=>/^[456]\. /.test(l));
assert.equal(steps(prompt).length,3);assert.deepEqual(steps(dry),steps(prompt),'identical generation instructions');
// Research quality: the reusable assessment schema instructions remain identical, while the production-only research gate is not silently added to the historical A/B template.
const step3a=text=>text.split('\n').filter(l=>l.startsWith('3а. '));
assert.equal(step3a(prompt).length,1);assert.deepEqual(step3a(dry),step3a(prompt),'identical research and assessment instructions');
const step3b=text=>text.split('\n').filter(l=>l.startsWith('3б. '));
assert.equal(step3b(prompt).length,1);assert.equal(step3b(dry).length,0,'the frozen A/B procedure does not inherit a new production-only research gate');
for(const needle of ['ОБЯЗАТЕЛЬНО сделай ВТОРОЙ','OPEN — НЕ READ','concreteExecutionFinding','gateStatus=limited','gateStatus=blocked','временного аудита','НЕ поля fingerprint','search_snippet'])assert.ok(step3b(prompt)[0].includes(needle),'S5-C quality gate: '+needle);
for(const needle of ['РУЧНУЮ проверку','rules.execution.fields','opposition_competence','НЕ strong','research.attempts','МАССИВ','sources[].usedFor','1–120 Unicode','prediction_batch_validate','Buffer, TextEncoder','НЕ заменяет','не прекращай весь run'])assert.ok(prompt.includes(needle),'production manual closed-schema guard: '+needle);
const promptWithoutApprovedDecisionRef=prompt.replace('7а. DURABLE HOLD (ADR 0157, AIR-510).','7а. DURABLE HOLD.');
for(const [name,value] of [['production',promptWithoutApprovedDecisionRef],['A/B dry-run',dry]])assert.ok(!/\b(?:AIR-\d+|ADR[ -]?\d+|S5-C)\b/.test(value),name+' executable prompt must not inherit unrelated historical ticket/decision IDs');
assert.ok(/Для операций с IPTV используй ТОЛЬКО/.test(prompt)&&/для исследования фильмов используй доступные web search/i.test(prompt),'IPTV MCP boundary must allow independent film research');
assert.ok(/не второй поисковый проход/i.test(prompt),'research gate must not duplicate the search budget');
assert.ok(/search_snippet допустим БЕЗ прочтения страницы/.test(prompt)&&/source с access=search_snippet, даже если сама статья не открыта/.test(prompt),'a search snippet is a valid used source without a readable article, but does not count as read content');
assert.ok(/gateStatus=blocked \(при этом assessment\.research\.status=not_attempted\)/.test(prompt),'unavailable search audit is distinct from assessment research status');
for(const val of [prompt,dry])assert.ok(/attempted_found, но snippets сами по себе НЕ дают substantive quality gate/.test(val)&&/web_research в sources ЗАПРЕЩЁН/.test(val),'web_research snippets imply attempted_found, not substantive research and not blocked');
assert.ok(!/другой v2 Task или ещё не выключенный legacy/.test(prompt),'scheduled prompt cannot assume historic enabled state');
assert.ok(!/FROZEN_MANIFEST|tmdb_800815|5bd010a00102b73a9c8bd24ef67cb56ca17f86918aca7d4715de20752e5dca7e/.test(prompt),'production uses only the live batch manifest, never frozen S5-C test inputs');
assert.ok(/prediction_batch_start\(\{trigger:'scheduled', manifestSize\}\)/.test(prompt),'production starts its own scheduled batch manifest');
assert.ok(prompt.includes("prediction_batch_manifest({runId,part:'envelope'})")&&prompt.includes("prediction_batch_manifest({runId,part:'profile'})")&&prompt.includes("prediction_batch_manifest({runId,part:'contract'})")&&prompt.includes("prediction_batch_manifest({runId,part:'film',filmId})"),'owned-run fallback fetches individual manifest parts, not a second start');
assert.ok(prompt.includes("неизвестен runId")||prompt.includes("отсутствии достоверного runId"),'fallback fails closed if run identity is lost');
assert.ok(!/runId:['"]dry-run['"]|dryRun:true|\{\{FROZEN_MANIFEST\}\}/.test(prompt),'production never invokes dry-run transport or synthetic S5-C runId');
assert.ok(/prediction_batch_submit\(\{runId,epoch,items\}\)/.test(prompt),'production submit uses the owned live runId and epoch');
// AIR-510: observed external-termination only. A recovered manifest must proceed; an unrecoverable manifest read error is api_error.
const reconstructionInstruction=prompt.split('\n').find(line=>line.startsWith('2а. Восстановление'));
const stopInstruction=prompt.split('\n').find(line=>line.startsWith('10. Остановки'));
assert.ok(reconstructionInstruction?.includes('После полного успешного восстановления ОБЯЗАТЕЛЬНО продолжай с шага 3'),'valid reconstruction cannot voluntarily stop');
assert.ok(reconstructionInstruction?.includes("reason:'api_error'"),'owned failed readback reports an observed API failure');
assert.ok(!reconstructionInstruction.includes("reason:'external_termination'"),'failed readback is not classified as external termination');
assert.ok(stopInstruction?.includes('external_termination разрешён ТОЛЬКО при явном'),'external termination requires observed signal');
assert.ok(stopInstruction?.includes('НЕЛЬЗЯ выбирать external_termination'),'voluntary early exit is forbidden');
assert.ok(stopInstruction?.includes('ОБЯЗАТЕЛЬНО продолжай research→generation→preflight→hold→submit'),'research must continue with live owned manifest');
assert.ok(stopInstruction?.includes('обычное истечение lease обеспечит recovery'),'true platform hard kill relies on lease expiry');
assert.ok(prompt.includes('manifestSize=5')&&prompt.includes('generationSize=1')&&prompt.includes('submitBatchSize=5'),'batch params remain unchanged');
// AIR-510 / ADR 0157: stage is durable and transferable, but hold is not itself commit.
const holdInstruction=prompt.split('\n').find(line=>line.includes('7а. DURABLE HOLD (ADR 0157, AIR-510).'));
assert.ok(holdInstruction,'the installed durable hold section is kept byte for byte');
for(const needle of ['prediction_batch_hold({runId,epoch,items})',"status:'held'",'prediction_batch_submit({runId,epoch,useHeld:true})','failure-items никогда не передавай в hold','новый штатный prediction_batch_start автоматически сохранит','ДО успешного hold'])assert.ok(holdInstruction.includes(needle),'durable hold contract: '+needle);
assert.ok(prompt.indexOf('prediction_batch_validate({items})')<prompt.indexOf('prediction_batch_hold({runId,epoch,items})')&&prompt.indexOf('prediction_batch_hold({runId,epoch,items})')<prompt.indexOf('ПОТОМ prediction_batch_submit({runId,epoch,items})'),'validate -> hold -> submit ordering');
assert.ok(!dry.includes('prediction_batch_hold'),'frozen dry-run remains unchanged');
assert.ok(/prediction_batch_submit\(\{runId:'dry-run',epoch:1,dryRun:true/.test(dry),'separate A/B template retains frozen dry-run submit');
for(const needle of ['НЕ БОЛЕЕ 2 web search запросов','НЕ БОЛЕЕ 3 независимо написанных источников','Guardian, Letterboxd, Slant','3000 байт','research.status=not_attempted','search_snippet','attempted_found','НЕ внутри него'])assert.ok(step3a(prompt)[0].includes(needle),needle);
for(const key of ['assessmentVersion','ratingBasis','probability4PlusBasis','tasteSignals','risks','uncertainties','research','sources','conflicts','model','usedFor','access','handling','stance','anchor','severity'])assert.ok(step3a(prompt)[0].includes(key),'step 3а names '+key);
// AIR-481 / ADR 0143: same-URL authors are retained in the assessment without duplicating sources.
for(const text of [prompt,dry]){const research=step3a(text)[0];
 assert.ok(research.includes('positions 2–3 {source: индекс в sources, author? 1–80, stance 1–160}')&&research.includes('ОДИН URL')&&research.includes('настоящих разных author'),'same-page independently authored disagreements survive as two attributed positions');
 assert.ok(research.includes('sources(kind,ref) всегда уникальны'),'the source URL is stored once');
 assert.ok(!research.includes('baseline без интернета')&&research.includes('без отдельного metadata-only baseline'),'production prediction rationale is the assessment, not a second baseline score');
 assert.ok(research.includes('по языку, стране и эпохе фильма'),'source choice adapts to language and era');
}
assert.ok(step3b(prompt)[0].includes('concreteExecutionFinding')&&!step3b(prompt)[0].includes('изменение от baseline'),'the production gate preserves per-film finding but not a mandatory baseline delta');
assert.ok(prompt.includes('валидные индексы positions (повтор source только с настоящими разными author, по 1–80 символов)'),'manual preflight permits the accepted ADR 0143 repeated source index with genuine distinct authors');
assert.ok(prompt.includes('{filmId,fingerprint,prediction,assessment,metadata}')&&dry.includes('{filmId,fingerprint,prediction,assessment,metadata}'),'preflight items carry the assessment');
for(const t of [prompt,dry])assert.ok(t.includes('assessment.sources ссылается на metadata:*')&&t.includes('prediction_only'),'a prediction_only preflight carries metadata when the assessment cites metadata tokens');
assert.ok(/5\+5/.test(prompt)&&/5\+5/.test(dry),'both prompts split a group over 56 KiB in advance, generationSize independent of the call size');
// The installed Task A uses the source-selection variant and preserves validated items across budget deferral.
for(const needle of ['3г. SOURCE SELECTION GATE / FULL-TEXT FALLBACK','candidateOriginalUrls','attemptedOriginalUrls','untriedCandidates','source_duplicate','fullTextFallback=NOT_NEEDED'])assert.ok(prompt.includes(needle),'Task A research variant D: '+needle);
for(const needle of ['После valid:true сохраняй точный submit-ready item','ИСХОДНЫЙ submit-ready item','не пересобирай заново fingerprint, prediction, assessment','Если исходный item потерян, изменён','СНАЧАЛА вызови prediction_batch_validate','Это не новый локальный валидатор'])assert.ok(prompt.includes(needle),'deferred_budget immutable item: '+needle);
assert.ok(!prompt.includes('- deferred_budget: фильм не обработан из-за бюджета вызова; отправь его заново в следующей группе.'),'old ambiguous deferred_budget instruction removed');
assert.ok(!/web search[^.]*доступен и подтверждён/i.test(prompt),'no confirmed Web Search availability claim');
// Runtime batching: generationSize=1 accumulates to submitBatchSize=5; several independent v2 Tasks share the lease.
assert.ok(/generationSize=1/.test(prompt)&&/submitBatchSize=5/.test(prompt)&&/накапливай до submitBatchSize/.test(prompt),'template accumulates generationSize=1 films to submitBatchSize');
assert.ok(/буфер достигнет submitBatchSize/.test(prompt)&&/накопленного буфера/.test(prompt),'scheduled loop names the submit buffer');
assert.ok(/несколько независимых почасовых v2 Tasks/.test(prompt)&&/already_running от другой Task/.test(prompt),'multi-Task lease sharing is explicit');
assert.ok(!/только активн\w* Predictions Task/i.test(prompt)&&!/only active Predictions Task/i.test(prompt),'no singleton active-Task claim');


// 3. Tool names: every call the texts write exists and stays inside its vocabulary; the forbidden lists stay forbidden.
const mcp=fs.readFileSync('src/mcp.js','utf8');
const tools=new Set([...mcp.matchAll(/\{name:'([a-z_]+)',title:/g)].map(x=>x[1]));
const calls=text=>new Set([...text.matchAll(/\b((?:prediction|enrichment|epg|ratings)_[a-z_]+)\(/g)].map(x=>x[1]));
// AIR-452 (ADR 0167): the v5 tools are retired and no longer registered; the prompts keep forbidding them by name, and they must stay unregistered.
// AIR-580: the legacy ratings writer tools are retired the same way.
const RETIRED=new Set(['prediction_start','prediction_next','prediction_submit','prediction_validate','ratings_sync_start','ratings_sync_step','epg_sync_start','epg_sync_step']);
for(const t of RETIRED)assert.ok(!tools.has(t),t+' is retired and not registered');
const forbiddenOf=text=>text.split('\n').find(l=>l.startsWith('ЗАПРЕЩЕНО:'));
const SCHEDULED_ALLOWED=new Set(['prediction_batch_start','prediction_batch_manifest','prediction_batch_validate','prediction_batch_hold','prediction_batch_submit','prediction_heartbeat','prediction_complete']),DRY_ALLOWED=new Set(['prediction_batch_validate','prediction_batch_submit']);
for(const [text,allowed,forbidden] of [[prompt,SCHEDULED_ALLOWED,['prediction_start','prediction_next','prediction_submit','prediction_validate','epg_sync_start','epg_sync_step','ratings_sync_start','ratings_sync_step']],[dry,DRY_ALLOWED,['prediction_batch_start','prediction_start','prediction_next','prediction_submit','prediction_validate','prediction_heartbeat','prediction_complete','epg_sync_start','epg_sync_step','ratings_sync_start','ratings_sync_step']]]){
 const line=forbiddenOf(text);assert.ok(line,'forbidden list present');
 for(const t of forbidden){assert.ok(tools.has(t)||RETIRED.has(t),t+' is a real or a retired tool');assert.ok(line.includes(t),t+' is forbidden');}
 for(const t of calls(text)){if(forbidden.includes(t)&&line.includes(t)&&!text.replace(line,'').includes(t+'('))continue;assert.ok(tools.has(t),t+' is a real MCP tool');assert.ok(allowed.has(t),t+' is outside the vocabulary');}
 for(const t of allowed)assert.ok(tools.has(t));
}
assert.ok(!/dryRun\s*:\s*true/.test(prompt.replace(forbiddenOf(prompt),'')),'the scheduled prompt never dry-runs');
assert.ok(dry.includes("prediction_batch_submit({runId:'dry-run',epoch:1,dryRun:true,manifestHash,items})"),'the dry-run call is the exact tested one');
assert.ok(!/prediction_batch_start\(/.test(dry),'a pass never calls start: the manifest is frozen once (ADR 0122 decision 10)');
assert.ok(/prediction_batch_start В ЛЮБОМ виде/.test(forbiddenOf(dry)));
assert.ok(/\{\{SAMPLE_ID\}\}/.test(dry)&&/\{\{GROUP_SIZE\}\}/.test(dry)&&/FROZEN_MANIFEST=\{\{FROZEN_MANIFEST\}\}/.test(dry)&&!/\{\{FILM_IDS\}\}/.test(dry),'the pass takes the frozen manifest, not film ids to start from');
assert.ok(/manifest_invalid/.test(dry)&&/НЕ вызывай ни разу/.test(dry));
const at=(text,needle)=>text.indexOf(needle);
for(const [label,text] of [['scheduled',prompt],['dry run',dry]]){
 assert.ok(at(text,'prediction_batch_validate({items})')>=0&&at(text,'prediction_batch_validate({items})')<at(text,'prediction_batch_submit({runId'),label+': the preflight comes before the submit');
 assert.ok(/ОДНОЙ повторной предпроверки/.test(text)&&/НИКОГДА не выдумывай refs/.test(text)&&/в том числе stakes/.test(text),label+': bounded retry, no invented refs, no metadata-only execution quality');
 assert.ok(/failure:\{kind:'parse_error'/.test(text),label+': an unrepairable film is reported as a failure item');
}
// AIR-469: a failed preflight on fingerprint.evidence triggers a bounded evidence recovery before any failure item. A static text check; it does not prove model behaviour (AIR-451 needs an authorized natural-run observation).
{const step7=prompt.split('\n').find(l=>l.startsWith('7. '));assert.ok(step7);
 const trigger=step7.indexOf('`fingerprint.evidence: too_few`'),recovery=step7.indexOf('ОБЯЗАТЕЛЬНО сделай один ограниченный evidence-recovery проход'),last=step7.indexOf('только тогда отправь {filmId,failure:{kind:\'parse_error\',reason,preflight}}');
 assert.ok(trigger>=0&&trigger<recovery&&recovery<last&&last>0,'too_few trigger, then recovery, then the last-resort failure');
 assert.ok(/`required` или `invalid_ref`/.test(step7)&&/НЕ являются разрешением немедленно отправить/.test(step7));
 assert.equal((step7.match(/НЕ БОЛЕЕ ОДНОЙ повторной `prediction_batch_validate`/g)||[]).length,1,'a single re-preflight');
 assert.ok(/лимит 2 web search запросов и 3 независимых использованных источников/.test(step7),'hard search and source limits');
 assert.ok(/Не добавляй фиктивные mechanics, `model_knowledge`, URL или evidence ради прохождения preflight/.test(step7)&&/Ни synopsis, ни `search_snippet`/.test(step7),'no fabricated evidence');
 assert.ok(/failure:\{kind:'parse_error',reason,preflight\}/.test(step7)&&/preflight_validation_failed/.test(step7)&&/insufficient_evidence/.test(step7)&&/json_unparseable/.test(step7)&&/request_too_large/.test(step7)&&/максимум из 20 issues/.test(step7)&&/это твоё заявление, а не серверная телеметрия/i.test(step7),'the failure item carries the closed reason and the copied preflight issues, as a claim');
 assert.ok(!/повтори один раз как \{filmId,failure:\{kind:'parse_error'\}\}/.test(step7),'no kind-only fallback');
 assert.ok(/Не отправляй \{filmId,failure:\{kind:'parse_error'\}\} без reason/.test(step7)&&/Worker ответит 400/.test(step7),'a missing reason is a 400, not a retry as kind-only');
 assert.ok(/request_too_large \(фильм не помещается в запрос один\)/.test(step7),'an oversized single film is reported with request_too_large');
 assert.ok(!/остаются issues, отправь как/.test(prompt),'no unconditional legacy instruction remains');assert.ok(!/отправь существующий failure/.test(prompt),'3б no longer sends a legacy failure');
 assert.ok(/ОБЯЗАТЕЛЕН, даже когда первый дал казавшуюся содержательной статью/.test(step3b(prompt)[0])&&/третий поиск не разрешён/.test(step3b(prompt)[0]),'3б: second search mandatory within the two-search budget');
 assert.ok(/reason:'preflight_validation_failed'/.test(dry)&&/reason:'insufficient_evidence'/.test(dry),'the dry-run failure item carries a closed reason');
 {const s3b=step3b(prompt)[0],s7=prompt.split('\n').find(l=>l.startsWith('7. '));
  assert.ok(/EVIDENCE-RECOVERY ПЕРЕД ШАГОМ 5/.test(s3b)&&/ноль честных evidence claims ДО preflight/.test(s3b)&&/вопреки фразе шага 5/.test(s3b),'3б overrides the step-5 early-out before it');
  assert.ok(s3b.indexOf('EVIDENCE-RECOVERY ПЕРЕД ШАГОМ 5')>=0&&/не более ОДНОГО такого прохода на фильм \(до и после preflight вместе\)/.test(s3b),'one pass in total');
  assert.ok(/НЕ создавай фиктивный кандидат ради вызова preflight/.test(s3b)&&/по одному из двух путей/.test(s7)&&/уже выполнен на пути \(а\)/.test(s7),'no dummy candidate; two unambiguous paths in step 7');
  assert.ok(/а web search доступен и ещё есть бюджет/.test(s3b)&&/gateStatus=blocked/.test(s3b)&&/недоступность поиска не разрешает немедленный failure/.test(s3b),'3б: search availability is respected');
  assert.ok(prompt.indexOf(s3b)<prompt.indexOf('\n5. ОБЯЗАТЕЛЬНАЯ КАРТА'),'the override comes before step 5');}
}
assert.ok(/ОДНОЙ сквозной последовательности 0, 1, 2/.test(dry)&&/предпроверка 0, submit 1, следующая предпроверка 2, следующий submit 3/.test(dry)&&/ИМЕННО вызова prediction_batch_submit/.test(dry)&&/никогда вызова предпроверки/.test(dry),'one global callId sequence for every MCP call; a film names its submit call only');
assert.ok(!/присвой callId \(0, 1, 2… в порядке вызовов/.test(doc),'the old per-submit numbering is gone');
assert.ok(/preflight \{valid,attempts/.test(dry)&&/kind 'preflight'/.test(dry),'the dry-run prompt records the preflight per film and per call');
assert.ok(/failureReason/.test(dry)&&/insufficient_metadata/.test(dry)&&/insufficient_knowledge/.test(dry)&&/json_unparseable/.test(dry),'the dry-run prompt asks for an honest failureReason');
assert.ok(steps(prompt).join('\n').includes('НЕ добавляй и НЕ вычисляй fingerprint.sourceBasis')&&!/Вычисляй fingerprint\.sourceBasis/.test(doc),'ADR 0129: the model no longer computes the aggregate, in both prompts');
assert.ok(/observedProfileHash/.test(dry)&&/profile_moved/.test(dry)&&/not_submitted/.test(dry)&&/liveInput не same/.test(dry),'the dry-run prompt makes the per-submit profile check and the liveInput rule explicit');
assert.ok(!/trello\.com\/c\/XDyt4qIH\)\s*'s scope/.test(fs.readFileSync('docs/runbooks/prediction-batch-v2-dry-run-ab.md','utf8')),'AIR-450 is not linked to the AIR-449 card');
assert.ok(fs.readFileSync('docs/runbooks/prediction-batch-v2-dry-run-ab.md','utf8').includes('[AIR-450](https://trello.com/c/VPd21Y9d)'));
const enrich=fs.readFileSync('src/enrichment.js','utf8');
for(const reason of ['profile_changed','runner_aborted','quota','model_unavailable','model_error','api_error','storage_error','external_termination','time_budget','client_state_lost','manifest_unusable'])assert.ok(enrich.includes("'"+reason+"'"),reason+' is a Worker stop reason');
const live=fs.readFileSync('docs/reference/scheduled-task-prompts/hourly-predictions-only.md','utf8').match(/---BEGIN PROMPT---\n([\s\S]*)\n---END PROMPT---/)[1];
assert.equal(sha(live),'fc0b4c1772f33398b4cb4e2eafda6e71b89c260befbee363e299acae4a388d44','the live hourly prompt text is unchanged');
assert.ok(!/trello\.com\/c\/[\s;)]/.test(doc),'no empty Trello link');
const header=doc.match(/\*\*Dry run text\*\*[^\n]*/)[0];
assert.ok(header.includes('{{FROZEN_MANIFEST}}')&&!header.includes('FILM_IDS'),'the header names the real placeholders');
const runbook=fs.readFileSync('docs/runbooks/prediction-batch-v2-dry-run-ab.md','utf8');
assert.ok(!/100 films fits one start/.test(runbook)&&/manifest_too_large/.test(runbook)&&/largestFilmBytes/.test(runbook),'the freeze step handles a size refusal');
assert.ok(/Report boundary/.test(runbook)&&/never to the repository/.test(runbook)&&!/may contain only[^.]*per-pass result records/.test(runbook),'raw per-pass outputs are private');

// 4. A small JSON Schema checker (the subset the contract uses) validates the sample and result records.
const schema=JSON.parse(fs.readFileSync('docs/reference/scheduled-task-prompts/batch-v2-ab.schema.json','utf8'));
const validSample=x=>check(schema.$defs.sample,x),validResult=x=>check(schema.$defs.result,x);

console.log('scheduled-task-prompt-v2 ok');

// AIR-560: the S10 trial candidate is the canonical S5 prompt with only manifestSize=5 -> 10 (all occurrences); nothing is installed.
{
 const s10doc=fs.readFileSync('docs/reference/scheduled-task-prompts/hourly-predictions-batch-v2-s10-candidate.md','utf8');
 const m=s10doc.match(/---BEGIN PROMPT S10---\n([\s\S]*?)\n---END PROMPT S10---/);assert.ok(m,'S10 candidate block present');
 const s10=m[1],hdr=s10doc.match(/\*\*Text below:\*\* (\d+) characters, (\d+) UTF-8 bytes, SHA-256 `([0-9a-f]{64})`/);
 assert.ok(hdr&&s10.length===Number(hdr[1])&&Buffer.byteLength(s10,'utf8')===Number(hdr[2])&&sha(s10)===hdr[3],'S10 header matches text');
 assert.equal(prompt.split('manifestSize=5').length-1,3,'S5 has three manifestSize=5 occurrences');
 assert.equal(s10,prompt.split('manifestSize=5').join('manifestSize=10'),'S10 differs from S5 only by manifestSize');
 assert.ok(s10.includes('generationSize=1')&&s10.includes('submitBatchSize=5')&&!s10.includes('manifestSize=5'),'other batch params unchanged');
 assert.ok(s10doc.includes(sha(prompt)),'S5 rollback hash recorded');
}


// AIR-560 iteration 2: S7 is a one-variable manifest-size candidate, not a live Task change.
{
 const docS7=fs.readFileSync('docs/reference/scheduled-task-prompts/hourly-predictions-batch-v2-s7-candidate.md','utf8');
 const match=docS7.match(/---BEGIN PROMPT S7---\n([\s\S]*?)\n---END PROMPT S7---/);
 assert.ok(match,'S7 executable candidate block exists');
 const s7=match[1],hdr=docS7.match(/\*\*Text below:\*\* (\d+) characters, (\d+) UTF-8 bytes, SHA-256 `([0-9a-f]{64})`/);
 assert.ok(hdr,'S7 candidate includes recorded integrity metadata');
 assert.equal(prompt.split('manifestSize=5').length-1,3,'S5 has three manifest references');
 assert.equal(s7,prompt.replaceAll('manifestSize=5','manifestSize=7'),'only the three manifest-size references differ');
 assert.equal(s7.split('manifestSize=7').length-1,3,'S7 candidate updates all three occurrences');
 assert.ok(!s7.includes('manifestSize=5'),'S7 contains no stale S5 manifest value');
 assert.equal(s7.length,Number(hdr[1]),'S7 character length');
 assert.equal(Buffer.byteLength(s7,'utf8'),Number(hdr[2]),'S7 UTF-8 byte length');
 assert.equal(sha(s7),hdr[3],'S7 candidate SHA-256');
 assert.equal(sha(s7),'e91956a14b23a0fff1eec404b11e6f5f1fbcc3bf897f81c3f5293d381def6bcd','reviewed AIR-560 S7 candidate hash');
 for(const unchanged of ['generationSize=1','submitBatchSize=5','3б. RESEARCH QUALITY GATE','3в. RESEARCH AUDIT','3г. SOURCE SELECTION GATE','6а. EVIDENCE-AWARE SCORING','prediction_batch_hold({runId,epoch,items})'])assert.ok(s7.includes(unchanged),'S7 retains contract: '+unchanged);
 assert.ok(docS7.includes(sha(prompt)),'original S5 SHA-256 recorded for rollback');
}
