// «Обзор», the admin home: one GET /api/admin/dashboard, rendered as actions and traffic-light tiles. Nothing is written from this page.
const OVERVIEW_WORD={g:'хорошо',y:'нужно внимание',r:'не работает',n:'нет данных'};
const overviewEscape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
function overviewDate(at,now){
 const date=new Date(at);
 if(!Number.isFinite(date.getTime()))return '—';
 const format=options=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Madrid',...options}).format(date);
 const day=value=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Madrid'}).format(value);
 return day(date)===day(new Date(now))?format({hour:'2-digit',minute:'2-digit'}):format({day:'numeric',month:'long'});
}
function overviewDays(count){
 const tens=count%100,ones=count%10;
 return count+' '+(tens>=11&&tens<=14?'дней':ones===1?'день':ones>=2&&ones<=4?'дня':'дней');
}
function overviewText(value,now){
 if(typeof value==='string')return value;
 if(!value)return '';
 if(value.days!==undefined)return value.prefix+overviewDays(value.days);
 return (value.prefix||'')+overviewDate(value.at,now);
}
function overviewTile(tile,now){
 const tag=tile.href?'a':'div';
 return `<${tag} class="ov-tile ov-${tile.state}"${tile.href?` href="${overviewEscape(tile.href)}" data-return-carry`:''}><b><span class="ov-dot" role="img" aria-label="${OVERVIEW_WORD[tile.state]}"></span>${overviewEscape(tile.name)}</b><strong>${overviewEscape(overviewText(tile.value,now))}</strong><span>${overviewEscape(overviewText(tile.sub,now))}</span></${tag}>`;
}
function overviewAction(item,index,now){
 const title=item.title.text+(item.title.since?' с '+overviewDate(item.title.since,now):'');
 const action=item.action;
 const control=action.href?`<a class="ov-button" href="${overviewEscape(action.href)}" data-return-carry>${overviewEscape(action.label)}</a>`:`<button type="button" class="ov-button" data-copy="${index}">${overviewEscape(action.label)}</button>`;
 return `<li class="ov-${item.state}"><span class="ov-dot" role="img" aria-label="${OVERVIEW_WORD[item.state]}"></span><span class="ov-text">${overviewEscape(title)}<small>${overviewEscape(item.sub)}</small></span>${control}</li>`;
}
function overviewHtml(body){
 const now=body.checkedAt,all=[...body.sections,...body.processes];
 const count=state=>all.filter(tile=>tile.state===state).length;
 const summary=[['r','не работает: '],['y','требуют внимания: '],['n','без данных: ']].filter(([state])=>count(state)).map(([state,label])=>`<span class="ov-${state}"><span class="ov-dot"></span>${label}${count(state)}</span>`).join('');
 const tiles=list=>`<div class="ov-tiles">${list.map(tile=>overviewTile(tile,now)).join('')}</div>`;
 const todo=body.actions.length?`<a href="#overview-actions">Что сделать: ${body.actions.length} ↓</a>`:'';
 return `<div class="ov-summary">${summary}${todo}</div>`+
  `<h2 id="overview-actions">Что сделать</h2>${body.actions.length?`<ul class="ov-actions">${body.actions.map((item,index)=>overviewAction(item,index,now)).join('')}</ul>`:'<p class="muted">Ничего.</p>'}`+
  `<h2>Разделы</h2>${tiles(body.sections)}<h2>Фоновые процессы</h2>${tiles(body.processes)}`+
  `<p class="muted ov-checked">Проверено в ${overviewEscape(overviewDate(now,now))} · <button type="button" id="overview-reread">проверить снова</button></p>`;
}
if(typeof document!=='undefined'){
 let actions=[];
 const root=document.querySelector('#overview'),status=document.querySelector('#overview-status');
 async function overviewLoad(){
  status.hidden=false;status.textContent='Читаем…';status.className='admin-state';
  let body=null;
  try{const response=await fetch('/api/admin/dashboard',{credentials:'same-origin',headers:{Accept:'application/json'}});if(response.ok)body=await response.json();}catch{/* shown below */}
  if(!body){status.textContent='Не прочитано.';status.className='admin-state admin-state-error';if(!root.innerHTML)root.innerHTML='<button type="button" id="overview-reread" class="ov-button">Проверить снова</button>';return;}
  status.hidden=true;actions=body.actions;root.innerHTML=overviewHtml(body);
  if(typeof ReturnHome!=='undefined')ReturnHome.init();
 }
 root.addEventListener('click',async event=>{
  if(event.target.closest('#overview-reread'))return overviewLoad();
  const button=event.target.closest('[data-copy]');
  if(!button)return;
  try{await navigator.clipboard.writeText(actions[Number(button.dataset.copy)].action.copy);button.textContent='Скопировано';}
  catch{button.textContent='Не скопировано';}
 });
 overviewLoad();
}
