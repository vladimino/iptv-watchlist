// A year and genre glued to an EPG title are removed for matching; titles that only contain a number or a genre word are kept.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const ctx=vm.createContext({});
vm.runInContext(fs.readFileSync('src/sources.js','utf8'),ctx);
const parts=title=>{ctx.title=title;return JSON.parse(vm.runInContext('JSON.stringify(epgTitleParts(title))',ctx));};
const is=(raw,title,year)=>{const out=parts(raw);assert.deepEqual([out.title,out.year],[title,year],raw);};

is('Горничная 2025 Триллер','Горничная',2025);
is('1966_Кавказская пленница, или Новые приключения Шурика_Комедия','Кавказская пленница, или Новые приключения Шурика',1966);
is('1979_Осенний марафон_Комедия,мелодрама','Осенний марафон',1979);
is('2013_Ку_Кин-дза-дза_М-ф,Фантастика,Комедия','Ку Кин-дза-дза',2013);
is('"А зори здесь тихие" 1972 Х/ф','А зори здесь тихие',1972);
is('Гравитация 2013(Т)','Гравитация',2013);
is('Боксер 2021 WEB-DL 1080p','Боксер',2021);
is('Два мира, одно желание 2025 Мелодрама Турция','Два мира, одно желание',2025);
is('Возвращение в Сайлент Хилл 2026 Ужасы 18+','Возвращение в Сайлент Хилл',2026);
is('9 рота 2005 Военная драма','9 рота',2005);
is('Бегущий по лезвию 2049 2017 Фантастика','Бегущий по лезвию 2049',2017);

for(const raw of ['1917','2046','1984','Бегущий по лезвию 2049','Бегущий по лезвию 2049 Фантастика','Комедия строгого режима','Мелодрама','Военный ныряльщик',
 '1612 Хроники смутного времени','1991 Счастливые дни','Секретные материалы (1998) Борьба за будущее','Лето 1993 года','2001: Космическая одиссея','Я 1975 Казахстан'])
 is(raw,raw,null);
assert.equal(parts('Горничная 2025 Триллер').normalizedTitle,'горничная');
// A stored ledger row with the glued name moves to the cleaned key, where no decision exists yet; the raw title is kept.
const [moved]=JSON.parse(vm.runInContext("JSON.stringify(mergeDiscoveryCandidates([{key:'горничная 2025 триллер|',title:'Горничная 2025 Триллер',year:null,rawTitles:['Горничная 2025 Триллер'],shows:[]}],[],{}))",ctx));
assert.deepEqual([moved.key,moved.title,moved.year,moved.rawTitles],['горничная|2025','Горничная',2025,['Горничная 2025 Триллер']]);
console.log('epg title glued tail: ok');
