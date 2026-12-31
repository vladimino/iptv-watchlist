// ADR 0271 decision 4: the one Person portrait and card renderer, shared by /people, /person/<id> and the Film page People block.
// Pure HTML strings; no request. The portrait is a fixed 2:3 box that always holds «Нет фото»; the image is laid over it, so a
// missing, loading, broken or unusable portrait keeps the same geometry. Shapes: docs/reference/api/catalog.md, «Person catalog reads».
const PersonCard=(()=>{
 const HOSTS=['image.tmdb.org','upload.wikimedia.org'];
 const ROLE_TEXT={actor:'Актёр',director:'Режиссёр'};
 // The one wording of a single Person's role. `gender` is served only when a source says female; unknown keeps the default.
 const roleText=(role,gender)=>role==='actor'&&gender==='female'?'Актриса':ROLE_TEXT[role];
 const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
 const text=value=>typeof value==='string'&&value.trim()?value.trim():'';
 function portraitUrl(portrait){
  if(portrait?.status!=='present'||typeof portrait.reference!=='string'||/[\s"'<>\\]/.test(portrait.reference))return null;
  let url;try{url=new URL(portrait.reference);}catch{return null;}
  return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&url.pathname!=='/'&&HOSTS.includes(url.hostname)?portrait.reference:null;
 }
 function portrait(value){
  const url=portraitUrl(value);
  return `<span class="person-portrait" data-person-portrait="${url?'present':'none'}"><span class="person-portrait-empty">Нет фото</span>${url?`<img src="${escape(url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`:''}</span>`;
 }
 // A summary carries the name as text; a Film credit carries it as {value}.
 function name(person){return text(person?.name?.value??person?.name)||text(person?.originalName)||'Имя неизвестно';}
 // Null for an id that has no address: a lone surrogate cannot be percent-encoded.
 function href(personId,path){try{return ReturnHome.personPath(personId,path);}catch{return null;}}
 // License attribution under a portrait that needs it; empty otherwise. Not placed inside a card link.
 function attribution(value){
  const url=portraitUrl(value);
  // TMDB portraits carry no line under them (owner, 23 Dec 2026); other sources keep their licence line.
  if(!url||new URL(url).hostname==='image.tmdb.org')return '';
  const parts=[text(value.attribution),text(value.license)].filter(Boolean).join(' · ');
  if(!parts)return '';
  const link=/^https:\/\//.test(value.licenseUrl||'')?` <a href="${escape(value.licenseUrl)}" target="_blank" rel="noopener noreferrer">лицензия</a>`:'';
  return `<p class="person-attribution">${escape(parts)}${link}</p>`;
 }
 const count=value=>Number.isInteger(value)&&value>=0?String(value):'нет данных';
// The line of one actor in one Film (Film page tile and filmography row): the characters as stored, «· голос» for a voiced one, «голос» alone when TMDB names none.
function characterLine(person){
 const list=Array.isArray(person?.characters)?person.characters:[],named=list.filter(item=>item?.name);
 if(!named.length)return list.some(item=>item?.voice)?'голос':'';
 if(named.every(item=>item.voice))return `${named.map(item=>item.name).join(' / ')} · голос`;
 return [...named.map(item=>item.voice?`${item.name} · голос`:item.name),...(list.some(item=>!item.name&&item.voice)?['голос']:[])].join(' / ');
}
 // The second line is an original name in another script. A Cyrillic value there is another transcription and is not shown (owner, 25 Dec 2026).
function originalLine(person,original=person?.originalName){const value=text(original);return value&&!/\p{Script=Cyrillic}/u.test(value)&&value!==name(person)?value:'';}
 // A whole card is one link. Without a canonical personId it is not a link (a name is never used to guess an identity).
 // With a `control` (HTML of a button, which a link may not contain) the portrait and the name are linked separately and the
 // control is their sibling, last in order and placed over a portrait corner by CSS; the portrait link stays out of the tab order.
 function card(person,control=''){
  const title=name(person),original=originalLine(person),roles=(person?.roles||[]).map(role=>roleText(role,person.gender)).filter(Boolean).join(', ');
  const counters=person?.counters?`<span class="person-card-counts"><span>Фильмов: ${count(person.counters.films)}</span><span>Видел: ${count(person.counters.watched)}</span></span>`:'';
  const note=text(person?.note)?`<span class="person-card-note">${escape(person.note)}</span>`:'';
  const body=`${portrait(person?.portrait)}<span class="person-card-body"><span class="person-card-name">${escape(title)}</span>${original?`<span class="person-card-original">${escape(original)}</span>`:''}${note}${roles?`<span class="person-card-roles">${escape(roles)}</span>`:''}${counters}</span>`;
  const link=text(person?.personId)?href(person.personId,person.path):null;
  if(control){
   const anchor=(content,attributes='')=>link?`<a data-person-link href="${escape(link)}"${attributes}>${content}</a>`:`<span>${content}</span>`;
   return `<span class="person-card has-control">${anchor(portrait(person?.portrait),' tabindex="-1" aria-hidden="true"')}<span class="person-card-body"><span class="person-card-name">${anchor(escape(title))}</span>${original?`<span class="person-card-original">${escape(original)}</span>`:''}${note}</span>${control}</span>`;
  }
  return link?`<a class="person-card" data-person-link href="${escape(link)}">${body}</a>`:`<span class="person-card">${body}</span>`;
 }
 // A broken image is removed, which leaves the placeholder of the same box. `error` does not bubble, so it is captured.
 function onImageError(event){
  const image=event?.target,box=image?.parentElement;
  if(!box?.classList?.contains('person-portrait'))return;
  image.remove();box.setAttribute('data-person-portrait','broken');
 }
 if(typeof document!=='undefined'&&typeof document.addEventListener==='function')document.addEventListener('error',onImageError,true);
 return {escape,portraitUrl,portrait,name,originalLine,characterLine,roleText,href,attribution,card,onImageError};
})();
