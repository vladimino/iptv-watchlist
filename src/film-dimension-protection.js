// ADR 0218 protected-row predicates (AIR-661), moved here from the retired legacy canonical repository when the frozen schema-3/4 offline importer was deleted: the SQL predicate PROTECTED_ROW_SQL over film_dimension columns and its JS twin protectedReasons. The retirement writer (src/film-dimension-retirement.js) is the live consumer; the statuses below are the same lists as the parity classifier's KNOWN_STATUSES (src/domain/film-dimension-parity.js), pinned together by tests/film-dimension-retirement.mjs.
export const DIMENSION_STATUSES=Object.freeze({
 identity:Object.freeze(['unresolved','resolving','resolved','ambiguous','rejected','reviewed','found','redirected','absent','conflict','unverified','cycle']),
 metadata:Object.freeze(['missing','fetching','partial','fresh','stale','failed','reviewed']),
 localization:Object.freeze(['missing','provisional','reviewed']),
 fingerprint:Object.freeze(['missing','generating','current','stale','failed']),
 prediction:Object.freeze(['missing','generating','current','stale','failed']),
});
const sqlList=values=>values.map(value=>"'"+value.replaceAll("'","''")+"'").join(',');
// 1 when provenance_json is unreadable, not an object, or carries a titleSource; 0 otherwise. CASE keeps json_type away from invalid JSON.
const PROVENANCE_HELD="(CASE WHEN provenance_json IS NULL THEN 0 WHEN NOT json_valid(provenance_json) THEN 1 WHEN json_type(provenance_json)='null' THEN 0 WHEN json_type(provenance_json)<>'object' THEN 1 WHEN json_type(provenance_json,'$.titleSource') IS NOT NULL THEN 1 ELSE 0 END)";
const noAuthority="(authority IS NULL OR authority='')";
const LOCALIZATION_AUTHORITY=['owner','dictionary'];
const allowedAuthority=dimension=>dimension==='localization'?LOCALIZATION_AUTHORITY:dimension==='identity'||dimension==='metadata'?['owner']:[];
// SQL predicate of a row that W3 must not delete: a lock or any reviewed/owner row, a titleSource, an unknown_legacy shape (unknown status,
// unreadable provenance, an authority no writer of that dimension sets), and every localization row that carries a value or an authority. W3 cannot
// prove a localization row is a stale copy (that needs the source rows, the owner entries and the projection of the stage-1 reader), so it keeps
// every such row, the sole-record provisional title included, until a review route settles it. The JS twin is protectedReasons below.
export const PROTECTED_ROW_SQL=`(status='reviewed' OR authority='owner' OR ${PROVENANCE_HELD}=1 OR CASE dimension WHEN 'localization' THEN NOT (status='missing' AND (value IS NULL OR value='') AND ${noAuthority}) ${Object.entries(DIMENSION_STATUSES).filter(([dimension])=>dimension!=='localization').map(([dimension,statuses])=>{const allowed=allowedAuthority(dimension);return `WHEN '${dimension}' THEN (status NOT IN (${sqlList(statuses)}) OR NOT (${noAuthority}${allowed.length?` OR authority IN (${sqlList(allowed)})`:''}))`;}).join(' ')} ELSE 1 END)`;
const fenceParse=text=>{if(text==null)return {ok:true,value:null};try{return {ok:true,value:JSON.parse(text)};}catch{return {ok:false};}};
const fencePlain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const fenceFilled=value=>value!=null&&value!=='';
// The reasons a row is protected from W3, empty when it is not.
export function protectedReasons(row){
 const reasons=[];
 const provenance=fenceParse(row.provenance_json);
 if(!provenance.ok||(provenance.value!=null&&!fencePlain(provenance.value)))reasons.push('malformed_provenance');
 else if(fencePlain(provenance.value)&&provenance.value.titleSource!==undefined)reasons.push('title_source');
 if(row.status==='reviewed')reasons.push('reviewed');
 if(row.authority==='owner')reasons.push('owner_authority');
 const known=DIMENSION_STATUSES[row.dimension];
 if(!known||!known.includes(row.status))reasons.push('unknown_status');
 if(row.dimension==='localization'){
  if(fenceFilled(row.authority)&&row.status!=='reviewed')reasons.push('localization_authority_not_reviewed');
  if(!(row.status==='missing'&&!fenceFilled(row.value)&&!fenceFilled(row.authority)))reasons.push('localization_unproved');
  return [...new Set(reasons)];
 }
 const allowed=allowedAuthority(row.dimension);
 if(fenceFilled(row.authority)&&!allowed.includes(row.authority))reasons.push('unknown_authority');
 return reasons;
}
