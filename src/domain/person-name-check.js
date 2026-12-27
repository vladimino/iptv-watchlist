// AIR-1117 / AIR-1114, ADR 0296 decision 2: the PURE rule of the Russian Person name check. No I/O, no clock, no storage, no imports.

export const NAME_CHECK_VERSION='pn-check-1';
export const FIRST_VOICE='@cf/deepseek-ai/deepseek-v4.1-flash-1214';
export const SECOND_VOICE='@cf/google/gemma-4-26b-a4b-it';
// takes the place of the second voice for a name that voice wrote itself
export const THIRD_VOICE='@cf/qwen/qwen3.8-27b';
export const OMITTED_CAP=5;
export const BROKEN_CAP=20;

// Equality of two Russian names: letter case, `ё`/`е`, hyphens and spaces, periods, commas and apostrophes are ignored; «младший» reads as «мл.», «старший» as «ст.». Spelling variants of a transliteration stay different.
export function nameCheckKey(value){
 return String(value??'').normalize('NFC').toLocaleLowerCase('ru').replace(/ё/g,'е')
  .split(/[\s\u00A0.,'’‘ʼ`\-‐‑‒–—]+/u).filter(Boolean)
  .map(word=>word==='младший'?'мл':word==='старший'?'ст':word).join('');
}
export const sameName=(a,b)=>{const key=nameCheckKey(a);return key!==''&&key===nameCheckKey(b);};

const CYRILLIC=/\p{Script=Cyrillic}/u;
const LATIN_ONLY=/^(?=.*\p{Script=Latin})(?:\p{Script=Latin}|[^\p{L}])+$/u;
const TYPE_ORDER=Object.freeze(['original','credit','legacy']);
const rankOfType=type=>{const index=TYPE_ORDER.indexOf(type);return index===-1?TYPE_ORDER.length:index;};
const byText=(a,b)=>a<b?-1:a>b?1:0;
// The blind model's input: a `name` alias of a member record that is not Cyrillic. An `aka` alias is used only when it is Latin and no other type gives an input.
// aliases: [{value,type,recordId}] -> the value, or null when the Person has no usable input.
export function inputName(aliases){
 const usable=(Array.isArray(aliases)?aliases:[]).filter(item=>item&&typeof item.value==='string'&&item.value.trim()&&!CYRILLIC.test(item.value));
 const order=(a,b)=>rankOfType(a.type)-rankOfType(b.type)||byText(a.recordId||'',b.recordId||'')||byText(a.value,b.value);
 const named=usable.filter(item=>item.type!=='aka').sort(order)[0];
 if(named)return named.value;
 return usable.filter(item=>item.type==='aka'&&LATIN_ONLY.test(item.value)).sort(order)[0]?.value??null;
}

// The two voices for a current name, in the order they are asked. A name written by the first voice starts with the second one and the third takes the second place (ADR 0296 amendment 3).
export const voicesOf=writer=>writer===FIRST_VOICE?[SECOND_VOICE,THIRD_VOICE]:[FIRST_VOICE,writer===SECOND_VOICE?THIRD_VOICE:SECOND_VOICE];
// Which model is asked next. `first`: null while the first voice has not answered, else {proposal} (null = no usable answer). `writer`: the model that wrote the current name, or null.
// -> the model, or null when the verdict is already decided.
export function nextVoice({current,writer=null,first=null}){
 const [opening,following]=voicesOf(writer);
 if(!first)return opening;
 if(confirms(current,writer,opening,first.proposal))return null;
 // for a name gemma wrote, the third voice takes its place only when the first gave no usable answer
 if(writer===SECOND_VOICE&&first.proposal!==null)return null;
 return following;
}
// A model never confirms a current name that it wrote itself.
export const confirms=(current,writer,model,answer)=>model!==writer&&answer!==null&&sameName(answer,current);
// The verdict of the voices asked so far, or null while another voice is to be asked. `answers`: [{model,answer}] in the order asked (answer null = no usable answer).
export function decideVerdict({current,writer=null,answers}){
 for(const {model,answer} of answers)if(confirms(current,writer,model,answer))return {verdict:'confirmed',proposal:null,model};
 const first=answers[0];
 if(answers.length<2&&nextVoice({current,writer,first:first?{proposal:first.answer}:null})!==null)return null;
 const offered=answers.find(item=>item.answer!==null&&!sameName(item.answer,current));
 return {verdict:'doubt',proposal:offered?.answer??null,model:offered?.model??answers[answers.length-1]?.model??null};
}
