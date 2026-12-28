// The one Russian naming of production countries (Film page and every Film card). A code the runtime cannot name stays a code.
// OVERRIDES: «США» as the owner writes it, and states that no longer exist or that the runtime names after a successor (SU as «Россия») or not at all.
const Countries=(()=>{
 const OVERRIDES={US:'США',SU:'СССР',YU:'Югославия',CS:'Сербия и Черногория',XC:'Чехословакия',DD:'ГДР',XG:'ГДР',XI:'Северная Ирландия'};
 let regionNames;
 const name=code=>{
  if(regionNames===undefined){try{regionNames=new Intl.DisplayNames(['ru'],{type:'region'});}catch{regionNames=null;}}
  try{return OVERRIDES[code]||regionNames?.of(code)||code;}catch{return code;}
 };
 const list=codes=>Array.isArray(codes)?codes:[];
 return {
  name,
  // Every country, in the stored order.
  all:codes=>list(codes).map(name).join(', '),
  // The card line: the first two, then «+N»; empty without data.
  short:codes=>{const stored=list(codes);return stored.slice(0,2).map(name).join(', ')+(stored.length>2?` +${stored.length-2}`:'');}
 };
})();
