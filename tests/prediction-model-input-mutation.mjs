// AIR-948 CI-1: three wrong model-input adapters. Each must fail a P0 case of rows 23 to 25.
// The real adapter's passing cases stay in tests/prediction-model-input.mjs.
import assert from 'node:assert/strict';
import * as M from '../src/prediction-model-input.js';
import {valueDigest} from '../src/film-metadata-provenance.js';
import * as P0 from './prediction-p0/index.mjs';

const snapshotOf=film=>{
 const f=film.fields,value=name=>f[name].value;
 const rowOf=(name)=>({valueDigest:valueDigest(value(name)),tier:f[name].tier});
 const credits=[];
 value('directors').forEach((name,i)=>credits.push({personId:'person:director/'+name,role:'director',ordinal:i,name}));
 value('actors').forEach((name,i)=>credits.push({personId:'person:actor/'+name,role:'actor',ordinal:i,name}));
 return {filmId:film.filmId,view:{originalTitle:value('originalTitle')},
  metadata:{year:value('year'),runtime:value('runtime'),synopsis:value('synopsis'),poster:value('poster'),url:'https://letterboxd.com/film/p0/',genres:value('genres'),peopleVersion:1},
  fieldRows:{year:rowOf('year'),runtime:rowOf('runtime'),synopsis:rowOf('synopsis'),genres:rowOf('genres')},credits,
  title:{value:value('localizedTitle'),state:'ok'},tmdb:{state:'present',id:'6950'},unreadable:[]};
};
const p3Adapter={
 name:'P3 canonical model-input adapter',
 evaluateEdit({before,edit}){
  const after=P0.applyEdit(before,edit),b=M.buildModelInput(snapshotOf(before)),a=M.buildModelInput(snapshotOf(after));
  const touched=Object.keys(after.fields).filter(name=>JSON.stringify(after.fields[name].value)!==JSON.stringify(before.fields[name].value));
  const basisChanged=M.compareBasis(M.persistedBasisOf(b),a).status==='changed';
  return {
   materialChange:touched.some(name=>M.classifyField(name)==='material'),
   basisChanged,
   modelInputChanged:JSON.stringify(M.materialShapeOf(a.modelMetadata))!==JSON.stringify(M.materialShapeOf(b.modelMetadata)),
   createsWork:basisChanged,invalidates:false,
   priorityChanged:JSON.stringify(after.availability)!==JSON.stringify(before.availability),
  };
 },
 materialInput(film){const r=M.buildModelInput(snapshotOf(film));return {basis:JSON.stringify(M.persistedBasisOf(r)),input:M.materialShapeOf(r.modelMetadata)};},
};
const rowCases=c=>c.id.startsWith('input:edit:')||c.id==='input:no_epg_dependency';
const mutate=(name,patch)=>({...p3Adapter,name,...patch});
const displayInBasis=mutate('display in basis',{evaluateEdit(input){const out=p3Adapter.evaluateEdit(input),touched=Object.keys(input.edit.fields||{});return {...out,basisChanged:out.basisChanged||touched.some(n=>M.classifyField(n)==='display_only'),createsWork:out.createsWork||touched.some(n=>M.classifyField(n)==='display_only')};}});
const ignoresSynopsis=mutate('ignores synopsis',{evaluateEdit(input){const out=p3Adapter.evaluateEdit(input);return (input.edit.fields||{}).synopsis?{...out,basisChanged:false,createsWork:false}:out;}});
const epgInInput=mutate('epg in input',{materialInput(film){const r=p3Adapter.materialInput(film);return {...r,basis:r.basis+JSON.stringify(film.availability)};}});
for(const mutant of [displayInBasis,ignoresSynopsis,epgInInput]){
 const result=await P0.runCases(mutant,{only:rowCases});
 assert.ok(result.results.some(r=>r.status==='fail'),mutant.name+' must fail a P0 case');
}
console.log('prediction-model-input mutants killed: 3');
