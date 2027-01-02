'use strict';
// AIR-1262: «Добавить фильмы», the modal picker of the collection page. The search, its pages and the title states are the catalog's own
// (catalog-search.js lookup); the standing of each found Film is one set read (GET /api/collections/standing). Marking a Film writes nothing: «Добавить (N)»
// sends one POST /api/collections `batch` `add`, and a restore of an exclusion is its own command. Nothing is said as done before the server answers it.
const CollectionPicker=(()=>{
 const API='/api/collections',STANDING_MAX=50,BATCH_MAX=1000,DEBOUNCE_MS=300;
 const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const films=n=>n%10===1&&n%100!==11?'фильм':n%10>=2&&n%10<=4&&(n%100<12||n%100>14)?'фильма':'фильмов';

 // What the stored facts of one Film mean for adding it. `null` standing is "not read": it is never offered as "can be added".
 function standingView(standing){
  if(!standing)return {kind:'unread',text:standing===null?'Статус в списке не прочитан':'Проверяем статус…',selectable:false};
  if(standing.removed)return {kind:'removed',text:'Фильм убран из каталога и в списке не виден',selectable:false};
  if(standing.global)return {kind:'global',text:'Исключён из всех списков',selectable:false,restore:['restore_global','Восстановить']};
  if(standing.local)return {kind:'local',text:'Исключён из этого списка',selectable:false,restore:['restore','Вернуть']};
  if(standing.manual)return {kind:'manual',text:'Уже в списке · добавлен мной',selectable:false};
  if(standing.recommended)return {kind:'source',text:'Уже в списке по внешней рекомендации',selectable:true,label:'Добавить личную рекомендацию'};
  return {kind:'free',text:'Нет в списке',selectable:true};
 }
 // The owner's own watched mark and rating, in the wording of the Person page; a forecast is never read here.
 function personalHTML(personal){
  if(!personal)return {mark:'',badge:''};
  const {rating,watched}=personal,view=PersonPage.ratingView(rating,watched),note=PersonPage.noteText(watched,rating);
  const seen=watched?.mark==='watched'?`<span class="picker-seen">✓ Просмотрен${view.kind==='none'?' · без оценки':''}</span>`:'';
  return {mark:seen+(note?`<small class="picker-unread">${esc(note)}</small>`:''),badge:view.kind==='rated'?`<span class="picker-mine">${PersonPage.badgeHTML(rating,watched)}</span>`:''};
 }
 // A Film I have already added has no checkbox at all: a tick stands in its place.
 function rowHTML(film,standing,checked,busy){
  const view=standingView(standing),own=personalHTML(standing?.personal),names=[film.original&&film.original!==film.title?film.original:'',film.year].filter(Boolean).join(' · ');
  const poster=film.poster?`<img class="poster" src="${esc(film.poster)}" alt="" width="40" height="60" loading="lazy" referrerpolicy="no-referrer">`:'<span class="poster no-poster" role="img" aria-label="Постер недоступен">Кино</span>';
  const control=view.kind==='manual'?'<span class="picker-added" aria-hidden="true">✓</span>':`<input type="checkbox" data-pick="${esc(film.id)}"${checked?' checked':''}${view.selectable&&!busy?'':' disabled'}>`;
  return `<li class="picker-row is-${view.kind}${checked?' is-selected':''}"><label>${control}${poster}<span class="picker-text"><strong>${esc(film.title)}</strong>${film.note?`<span class="title-note">${esc(film.note)}</span>`:''}${names?`<small>${esc(names)}</small>`:''}<span class="picker-state">${esc(view.text)}</span>${view.label?`<span class="picker-own">${esc(view.label)}</span>`:''}${own.mark}</span>${own.badge}</label>${view.restore?`<button type="button" class="catalog-button" data-pick-restore="${view.restore[0]}" data-film="${esc(film.id)}"${busy?' disabled':''}>${view.restore[1]}</button>`:''}</li>`;
 }
 const SHELL=name=>`<div class="picker-box" data-pick-box>
<div class="picker-head"><div><h2 id="collection-picker-title">Добавить фильмы</h2><p>В список «${esc(name)}»</p></div><button type="button" class="picker-x" data-pick-close aria-label="Закрыть">×</button></div>
<div class="picker-search"><input type="search" data-pick-search placeholder="Название фильма или id" aria-label="Найти фильм для списка" autocomplete="off" autofocus><button type="button" class="picker-x" data-pick-clear aria-label="Очистить поиск" hidden>×</button></div>
<div class="picker-bar"><span data-pick-count></span><button type="button" class="picker-link" data-pick-view hidden></button></div>
<p class="picker-status" role="status" data-pick-status></p>
<div class="picker-scroll" data-pick-scroll><ul data-pick-list></ul><div class="catalog-actions"><button type="button" class="catalog-button" data-pick-more hidden>Показать ещё</button><button type="button" class="catalog-button" data-pick-retry hidden>Повторить</button></div></div>
<p class="picker-outcome" role="status" data-pick-outcome></p>
<div class="picker-foot"><button type="button" class="catalog-button" data-pick-close>Отмена</button><button type="button" class="catalog-button picker-add" data-pick-add disabled>Добавить</button></div>
</div>
<div class="picker-ask" role="alertdialog" aria-modal="true" aria-labelledby="picker-ask-title" aria-describedby="picker-ask-text" data-pick-ask hidden><h3 id="picker-ask-title"></h3><p id="picker-ask-text"></p><div class="catalog-actions"><button type="button" class="catalog-button" data-pick-no></button><button type="button" class="catalog-button collection-danger" data-pick-yes></button></div></div>`;

 // `command` posts one command of /api/collections and answers {status,body}; `onChanged(added)` asks the page to read its list again; `onDone(receipt)`
 // says the result of an add on the page, after the dialog has closed.
 function open({dialog,collectionId,name,command,onChanged,onDone,onClose}){
  const state={query:'',results:[],next:null,verdicts:[],searching:false,error:'',standing:new Map(),selected:new Map(),view:'results',sending:false,restoring:false,ask:null,run:0,timer:null,closed:false};
  dialog.innerHTML=SHELL(name);
  const node=key=>dialog.querySelector(`[data-pick-${key}]`);
  const listed=()=>state.view==='selected'?[...state.selected.values()]:state.results;

  function paint(){
   if(state.closed)return;
   const count=state.selected.size,list=listed(),busy=state.sending||state.restoring;
   node('count').textContent=`Выбрано: ${count}`+(count>BATCH_MAX?` — за один раз можно не больше ${BATCH_MAX}`:'');
   node('view').hidden=!count&&state.view==='results';
   node('view').textContent=state.view==='selected'?'Вернуться к поиску':'Показать выбранные';
   const unread=state.view==='results'&&list.some(film=>state.standing.get(film.id)===null);
   node('status').textContent=state.view==='selected'?(count?'Выбранные фильмы':'Ничего не выбрано.')
    :state.searching&&!list.length?'Ищем…':state.error?state.error
    :!state.query?'Начни набирать название: выбранное сохраняется между запросами.'
    :[list.length?`Показано: ${list.length} ${films(list.length)}.${state.next?' Есть ещё.':''}`:state.next?'Поиск не закончен.':state.verdicts.length?'':'Ничего не найдено.',...state.verdicts,unread?'Статусы прочитаны не все.':''].filter(Boolean).join(' ');
   const active=document.activeElement,key=active?.dataset?.pick??null,restoring=active?.dataset?.film??null;
   node('list').innerHTML=list.map(film=>rowHTML(film,state.standing.get(film.id),state.selected.has(film.id),busy)).join('');
   if(key!==null)[...dialog.querySelectorAll('[data-pick]')].find(input=>input.dataset.pick===key)?.focus({preventScroll:true});
   else if(restoring!==null)[...dialog.querySelectorAll('[data-pick],[data-pick-restore]')].find(control=>(control.dataset.film??control.dataset.pick)===restoring&&!control.disabled)?.focus({preventScroll:true});
   node('more').hidden=state.view!=='results'||!state.next||state.searching;
   node('retry').hidden=state.view!=='results'||state.searching||!state.error&&!unread;
   node('clear').hidden=!node('search').value;
   node('add').disabled=!count||busy||count>BATCH_MAX;
   node('add').textContent=state.sending?'Добавляем…':count?`Добавить (${count})`:'Добавить';
   node('box').inert=!!state.ask;
   node('ask').hidden=!state.ask;
  }
  const outcome=text=>{node('outcome').textContent=text;};

  async function readStanding(ids){
   for(let at=0;at<ids.length;at+=STANDING_MAX){
    const part=ids.slice(at,at+STANDING_MAX);
    let body=null;
    try{const response=await fetch(API+'/standing?collectionId='+encodeURIComponent(collectionId)+part.map(id=>'&film='+encodeURIComponent(id)).join(''));if(response.status===200)body=await response.json();}catch{}
    if(state.closed)return;
    const found=new Map((body?.films||[]).map(film=>[film.filmId,film]));
    for(const id of part){
     const standing=found.get(id)??null;
     state.standing.set(id,standing);
     // A chosen Film that turns out not to be addable leaves the choice; an unread standing keeps it.
     if(standing&&!standingView(standing).selectable)state.selected.delete(id);
    }
   }
  }
  async function search({more=false}={}){
   const run=++state.run,query=state.query;
   if(!more)Object.assign(state,{results:[],next:null,verdicts:[],error:''});
   if(!query){state.searching=false;paint();return;}
   state.searching=true;state.error='';paint();
   const answer=await CatalogSearch.lookup(query,{fetch,cursor:more?state.next:null});
   if(state.closed||run!==state.run)return;
   if(answer.failure){state.searching=false;state.error=answer.failure+' Это не значит, что фильма нет.';paint();return;}
   const seen=new Set(state.results.map(film=>film.id)),added=answer.films.filter(film=>!seen.has(film.id));
   state.results.push(...added);state.next=answer.next;state.verdicts=[...new Set([...state.verdicts,...answer.verdicts])];
   state.searching=false;
   for(const film of added)state.standing.delete(film.id);
   paint();
   await readStanding(added.map(film=>film.id));
   if(!state.closed&&run===state.run)paint();
  }
  async function retry(){
   if(state.error){search({more:!!state.results.length});return;}
   const ids=state.results.map(film=>film.id).filter(id=>state.standing.get(id)===null);
   for(const id of ids)state.standing.delete(id);
   paint();await readStanding(ids);paint();
  }

  async function add(){
   const ids=[...state.selected.keys()];
   if(!ids.length||state.sending||state.restoring||ids.length>BATCH_MAX)return;
   state.sending=true;outcome('');paint();
   const answer=await command({action:'batch',change:'add',collectionId,filmIds:ids});
   const changed=answer.status===200?answer.body?.changedFilmIds:null;
   if(!Array.isArray(changed)){
    state.sending=false;
    outcome(answer.body?.error==='collection_film_unknown'?'Часть выбранных фильмов больше не в каталоге. Сними их и повтори: ничего не добавлено.':answer.status===403?'Изменять списки может только владелец.':'Не удалось добавить. Выбор сохранён — повтори.');
    paint();return;
   }
   onChanged(changed.length);
   await readStanding(ids);
   if(state.closed)return;
   const hidden=ids.filter(id=>{const standing=state.standing.get(id);return standing&&(standing.removed||standing.global||standing.local);}).length;
   const unread=ids.filter(id=>!state.standing.get(id)).length,held=ids.length-changed.length;
   const receipt=[`Добавлено: ${changed.length}.`,held?`Уже были добавлены мной: ${held}.`:'',hidden?`Не видны в списке из-за исключения: ${hidden}.`:'',unread?'Проверить состав после добавления не удалось.':''].filter(Boolean).join(' ');
   destroy();onDone(receipt);
  }
  async function restore(action,filmId){
   if(state.sending||state.restoring)return;
   state.restoring=true;outcome('');paint();
   const answer=await command(action==='restore_global'?{action,filmId}:{action,collectionId,filmId});
   if(state.closed)return;
   if(answer.status!==200){state.restoring=false;outcome('Не удалось восстановить. Повтори.');paint();return;}
   await readStanding([filmId]);
   if(state.closed)return;
   state.restoring=false;
   const standing=state.standing.get(filmId),view=standingView(standing);
   outcome(!standing?'Исключение снято, но проверить состав не удалось.'
    :view.kind==='free'?'Исключение снято. Фильма в списке нет — отметь его, чтобы добавить.'
    :view.kind==='manual'||view.kind==='source'?'Фильм снова в списке.'
    :view.kind==='local'?'Общее исключение снято. Из этого списка фильм исключён отдельно.':view.text+'.');
   onChanged(standing&&(view.kind==='manual'||view.kind==='source')?1:0);
   paint();
  }

  // The one question over the picker: discard the choice, or lift an exclusion everywhere.
  function ask(question){
   const back=document.activeElement;
   state.ask={...question,back};
   dialog.querySelector('#picker-ask-title').textContent=question.title;
   dialog.querySelector('#picker-ask-text').textContent=question.text;
   node('no').textContent=question.no;node('yes').textContent=question.yes;
   paint();node('no').focus();
  }
  function answerAsk(yes){
   const question=state.ask;
   if(!question)return;
   state.ask=null;paint();
   if(yes)question.run();else if(question.back?.isConnected)question.back.focus();else node('search').focus();
  }
  function requestClose(){
   if(state.sending||state.restoring)return;
   const count=state.selected.size;
   if(!count){destroy();return;}
   ask({title:'Отменить выбор?',text:`Выбрано: ${count} ${films(count)}. Они не будут добавлены.`,no:'Продолжить выбор',yes:'Не добавлять',run:destroy});
  }

  function onClick(event){
   const target=event.target;
   // A press on the backdrop reaches the dialog itself.
   if(target===dialog){if(!state.ask)requestClose();return;}
   if(target.closest('[data-pick-close]'))requestClose();
   else if(target.closest('[data-pick-no]'))answerAsk(false);
   else if(target.closest('[data-pick-yes]'))answerAsk(true);
   else if(target.closest('[data-pick-clear]')){node('search').value='';clearTimeout(state.timer);outcome('');state.query='';state.view='results';search();node('search').focus();}
   else if(target.closest('[data-pick-view]')){state.view=state.view==='selected'?'results':'selected';paint();node('scroll').scrollTop=0;}
   else if(target.closest('[data-pick-more]'))search({more:true});
   else if(target.closest('[data-pick-retry]'))retry();
   else if(target.closest('[data-pick-add]'))add();
   else{
    const button=target.closest('[data-pick-restore]');
    if(!button)return;
    const {pickRestore:action,film}=button.dataset;
    if(action!=='restore_global'){restore(action,film);return;}
    const title=listed().find(item=>item.id===film)?.title||'фильм';
    ask({title:'Восстановить во всех списках?',text:`«${title}» снова появится во всех текущих и будущих списках, где для него есть основание. Исключения отдельных списков останутся.`,no:'Отмена',yes:'Восстановить',run:()=>restore(action,film)});
   }
  }
  function onChange(event){
   const id=event.target.dataset?.pick;
   if(id===undefined)return;
   const film=listed().find(item=>item.id===id);
   if(event.target.checked&&film&&standingView(state.standing.get(id)).selectable)state.selected.set(id,film);else state.selected.delete(id);
   outcome('');paint();
  }
  function onInput(event){
   if(!event.target.matches('[data-pick-search]'))return;
   const query=event.target.value.trim();
   state.view='results';clearTimeout(state.timer);
   // The former query stops being painted at once.
   // The receipt of the last add belongs to the former query.
   if(query!==state.query){outcome('');state.run++;Object.assign(state,{query,results:[],next:null,verdicts:[],error:'',searching:!!query});}
   paint();
   if(query)state.timer=setTimeout(()=>search(),DEBOUNCE_MS);
  }
  function onKeydown(event){
   if(event.key==='Escape'){event.preventDefault();if(state.ask)answerAsk(false);else requestClose();return;}
   if(event.key!=='Tab')return;
   const controls=[...(state.ask?node('ask'):dialog).querySelectorAll('input,button')].filter(control=>!control.disabled&&control.offsetParent!==null);
   const first=controls[0],last=controls.at(-1),inside=controls.includes(document.activeElement);
   if(event.shiftKey&&(!inside||document.activeElement===first)){event.preventDefault();last?.focus();}
   else if(!event.shiftKey&&(!inside||document.activeElement===last)){event.preventDefault();first?.focus();}
  }
  const onCancel=event=>{event.preventDefault();requestClose();};
  const handlers={click:onClick,change:onChange,input:onInput,keydown:onKeydown,cancel:onCancel};
  function destroy(){
   if(state.closed)return;
   state.closed=true;clearTimeout(state.timer);
   for(const [type,handler] of Object.entries(handlers))dialog.removeEventListener(type,handler);
   if(dialog.open)dialog.close();
   dialog.innerHTML='';
   onClose();
  }
  for(const [type,handler] of Object.entries(handlers))dialog.addEventListener(type,handler);
  dialog.showModal();
  paint();node('search').focus();
  return {destroy};
 }
 return {open,standingView,rowHTML};
})();
