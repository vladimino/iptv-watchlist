// AIR-678 / ADR 0217 delivery step 8: sanitized excerpts of REAL public Letterboxd film pages captured on 27 Nov 2026 (see docs/evidence/letterboxd/air-678-h1-real-markup-2026-11-27.md), parsed by the REAL page parser.
// They are TMDB-bearing CONTROLS. No real no-TMDB page was found, so this test pins what the parser and the dormant H1 proof do with real markup (the actual refusals) and proves no control is ever `tmdb_none`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {scoped, scopedReplacing} from '../scripts/bundle-scope.mjs';
import {H1_RULES, lidOnlyPageProof} from '../src/domain/letterboxd-lid-only-proof.js';

const ctx = vm.createContext({Response, Headers, URL, Date, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, crypto: webcrypto, console});
const run = file => vm.runInContext(fs.readFileSync(file, 'utf8').replace(/^export default/m, 'globalThis.x='), ctx);
run('src/domain/tmdb-tv-identity.js'); run('src/sources.js');
vm.runInContext(scoped('src/letterboxd-match.js', 'LetterboxdMatch') + '\n' + scopedReplacing('src/letterboxd-identity.js', 'LetterboxdIdentity', 'const normTitle=LetterboxdMatch.normTitle;\n'), ctx);
const LI = vm.runInContext('LetterboxdIdentity', ctx), tools = vm.runInContext('letterboxdPageTools()', ctx);

const dir = 'tests/fixtures/air-678-letterboxd-real-markup/';
const cases = [
  // name, slug, lid, tmdb ids and types the parser reads, body tmdb id attribute, TMDB footer link
  ['movie-with-tmdb-id', 'toy-soldiers', '1Vuo', ['10750'], ['movie'], '10750', '/movie/10750/'],
  ['tv-zero-empty-body-id', 'twin-peaks-the-return', 'hN9O', [], ['movie'], '', '/tv/0/'],
  ['tv-empty-body-id', 'the-beatles-get-back', 'xo7A', [], ['movie'], '', '/tv/128876/']
];
// provisional rules a reviewer might propose from the og:type marker; even these must not admit a real TMDB-bearing page
const RULES = {eligibleTypes: ['video.movie'], idBlockMarker: '<p class="text-link text-footer">'};
for (const [name, slug, lid, ids, types, bodyId, link] of cases) {
  const html = fs.readFileSync(dir + name + '.html', 'utf8'), landing = new URL('https://letterboxd.com/film/' + slug + '/');
  // the real markup facts the ADR asked for
  assert.match(html, /<meta property="og:type" content="video\.movie">/, name + ': og:type is video.movie on every real capture');
  assert.ok(html.includes('<body class="film" data-type="film" data-tmdb-type="movie" data-tmdb-id="' + bodyId + '">'), name + ': body carries data-type="film"');
  assert.ok(html.includes('data-track-action="TMDB"') && html.includes('themoviedb.org' + link), name + ': the TMDB footer button holds ' + link);
  assert.ok(html.includes('<input id="url-field-film-0" type="text" value="https://boxd.it/' + lid + '"'), name + ': the shortlink lives in the url-field input');
  assert.ok(!/<link rel="(?:canonical|shortlink)"/.test(html), name + ': no link rel canonical/shortlink tag on a real page');
  // what the existing page parser reads from it today
  const evidence = LI.pageEvidence(html, landing, tools);
  assert.equal(JSON.stringify([evidence.tmdbIds, evidence.tmdbTypes]), JSON.stringify([ids, types]), name + ': ids and types');
  // legacy fields keep their meaning (link rel tags only), so no existing consumer verdict changes ...
  assert.deepEqual([evidence.shortCode, evidence.shortlinkPresent, evidence.canonicalPath], [null, false, null], name + ': legacy shortlink/canonical fields stay link-rel only');
  // ... and AIR-806 reads the real markup into additive fields: the url-field code and the og:url path of the REAL page
  assert.deepEqual([evidence.boxdCode, evidence.boxdCodeState, evidence.ogPath, evidence.ogPathState], [lid, 'ok', '/film/' + slug + '/', 'ok'], name + ': real parser reads the url-field code and the og:url path');
  // The dormant proof on the REAL parser output, with the shipped rules and with the provisional ones. The movie control is refused by the TMDB observation; the TV controls fail EARLIER, at check 4, because the
  // parser sees no shortlink on a real page. Neither outcome is a `tmdb_none`.
  const expected = name === 'movie-with-tmdb-id' ? ['page_movie', null] : ['page_refused', 'shortlink_missing'];
  const verdict = async (ev, rules) => lidOnlyPageProof({lid, redirect: {status: 302}, fetched: {html, landing}, evidence: ev, rules, checkedAt: '2026-11-27T10:00:00.000Z'});
  for (const rules of [H1_RULES, RULES]) {
    const out = await verdict(evidence, rules);
    assert.deepEqual([out.state, out.outcome ?? null, out.admits, out.proof], [...expected, false, undefined], name + ': real parser output');
  }
  // ADAPTER over the same, unmodified real HTML: it maps the parser's own AIR-806 fields onto what the dormant proof's check 4 reads (S4 will do that mapping for real; the proof is NOT changed here and stays dormant) so that
  // the proof reaches the TMDB relation guard. Both TV controls must still be refused there (`tmdb_unreadable`); the movie control is still `page_movie`.
  const fromUrlField = new RegExp('id="url-field-film-\\d+"[^>]*value="https://boxd\\.it/' + lid + '"').test(html), fromOgUrl = html.includes('property="og:url" content="https://letterboxd.com/film/' + slug + '/"');
  assert.ok(fromUrlField && fromOgUrl, name + ': the adapter inputs are present in the real HTML');
  const adapted = {...evidence, shortCode: evidence.boxdCode, shortlinkPresent: true, canonicalPath: evidence.ogPath};
  for (const rules of [H1_RULES, RULES]) {
    const out = await verdict(adapted, rules);
    assert.deepEqual([out.state, out.admits, out.proof], [name === 'movie-with-tmdb-id' ? 'page_movie' : 'tmdb_unreadable', false, undefined], name + ': synthetic adapter, TMDB relation guard');
  }
}
// Not eligibility evidence: `data-type="film"` and `og:type=video.movie` are carried by BOTH TV controls, so neither marker separates a feature film from a TV entity. The raw relation guard of the proof also rejects any
// `data-tmdb-type` attribute, which every real page carries. None of this says what a no-TMDB page looks like; that representation is NOT inferred from these controls.
for (const name of ['tv-zero-empty-body-id', 'tv-empty-body-id']) { const html = fs.readFileSync(dir + name + '.html', 'utf8'); assert.ok(html.includes('data-type="film"') && html.includes('content="video.movie"') && html.includes('data-tmdb-type="movie"'), name); }
// an EMPTY body data-tmdb-id is NOT an absence marker: both empty-id controls name a TMDB TV entity in the footer
for (const name of ['tv-zero-empty-body-id', 'tv-empty-body-id']) assert.match(fs.readFileSync(dir + name + '.html', 'utf8'), /data-tmdb-id=""[\s\S]*themoviedb\.org\/tv\/\d+\//);

// AIR-806 negative regressions on the REAL fixtures: every mutation must yield a non-ok state with NO value, never a verified code or path.
{
  const html = fs.readFileSync(dir + 'movie-with-tmdb-id.html', 'utf8'), landing = new URL('https://letterboxd.com/film/toy-soldiers/');
  const ev = h => LI.pageEvidence(h, landing, tools), pick = e => [e.boxdCode, e.boxdCodeState, e.ogPath, e.ogPathState];
  const input = '<input id="url-field-film-0" type="text" value="https://boxd.it/1Vuo" readonly spellcheck="false">', og = '<meta property="og:url" content="https://letterboxd.com/film/toy-soldiers/">';
  assert.ok(html.includes(input) && html.includes(og));
  const code = (h, v) => h.replace(input, v), ogOf = (h, v) => h.replace(og, v);
  // absent
  assert.deepEqual(pick(ev(code(html, ''))), [null, 'absent', '/film/toy-soldiers/', 'ok'], 'no url-field input');
  assert.deepEqual(pick(ev(ogOf(html, ''))), ['1Vuo', 'ok', null, 'absent'], 'no og:url');
  // invalid code / host / scheme / userinfo / port / extra path / empty
  for (const v of ['https://boxd.it/', 'https://boxd.it/a/b', 'https://boxd.it/bad_code', 'http://boxd.it/1Vuo', 'https://evil.example/1Vuo', 'https://boxd.it.evil.example/1Vuo', 'https://u@boxd.it/1Vuo', 'https://boxd.it:8443/1Vuo', 'https://letterboxd.com/film/toy-soldiers/', ''])
    assert.deepEqual(pick(ev(code(html, input.replace('https://boxd.it/1Vuo', v)))).slice(0, 2), [null, 'invalid'], 'invalid code: ' + v);
  // contradicting inputs; two equal inputs are one code
  assert.deepEqual(pick(ev(code(html, input + input.replace('film-0', 'film-1').replace('1Vuo', 'Other')))).slice(0, 2), [null, 'conflict'], 'two different codes');
  assert.deepEqual(pick(ev(code(html, input + input.replace('film-0', 'film-1')))).slice(0, 2), ['1Vuo', 'ok'], 'same code twice');
  assert.deepEqual(pick(ev(code(html, input.replace('id="url-field-film-0"', 'id="other-field"')))).slice(0, 2), [null, 'absent'], 'only url-field-film-N inputs count');
  // foreign / invalid / contradicting og:url
  for (const [v, st] of [['https://example.com/film/toy-soldiers/', 'foreign'], ['https://letterboxd.com.evil.example/film/toy-soldiers/', 'foreign'], ['http://letterboxd.com/film/toy-soldiers/', 'foreign'], ['https://u@letterboxd.com/film/toy-soldiers/', 'foreign'], ['https://letterboxd.com/tv/toy-soldiers/', 'invalid'], ['https://letterboxd.com/film/toy-soldiers/?x=1', 'invalid'], ['https://letterboxd.com/film/toy-soldiers', 'invalid'], ['https://letterboxd.com/film/Toy_Soldiers/', 'invalid'], ['', 'invalid']])
    assert.deepEqual(pick(ev(ogOf(html, og.replace('https://letterboxd.com/film/toy-soldiers/', v)))).slice(2), [null, st], 'og:url ' + v);
  assert.deepEqual(pick(ev(ogOf(html, og + og.replace('toy-soldiers', 'other')))).slice(2), [null, 'conflict'], 'two different og:url');
  // the og:url path is reported even when it is not the landing path: the consumer compares it with the landing path, the parser never promotes it
  assert.deepEqual(pick(ev(ogOf(html, og.replace('toy-soldiers', 'other')))).slice(2), ['/film/other/', 'ok'], 'foreign slug is a value for the consumer to refuse');
  // legacy rel tags: agreeing is fine, contradicting is a conflict, and the legacy fields keep their meaning
  const rel = '<link rel="shortlink" href="https://boxd.it/1Vuo"><link rel="canonical" href="https://letterboxd.com/film/toy-soldiers/">';
  const withRel = ev(html.replace('</head>', rel + '</head>'));
  assert.deepEqual([...pick(withRel), withRel.shortCode, withRel.shortlinkPresent, withRel.canonicalPath], ['1Vuo', 'ok', '/film/toy-soldiers/', 'ok', '1Vuo', true, '/film/toy-soldiers/'], 'agreeing rel tags');
  const badRel = ev(html.replace('</head>', '<link rel="alternate shortlink" href="https://boxd.it/Zzzz"><link rel="canonical" href="https://letterboxd.com/film/other/"></head>'));
  assert.deepEqual(pick(badRel), [null, 'conflict', null, 'conflict'], 'rel tags contradicting the real markup');
  assert.deepEqual([badRel.shortCode, badRel.shortlinkPresent, badRel.canonicalPath], ['Zzzz', true, '/film/other/'], 'legacy extra-rel-token handling is unchanged');
  // no TV/movie reinterpretation: the type observation is untouched by the new fields
  for (const n of ['tv-zero-empty-body-id', 'tv-empty-body-id']) { const e = LI.pageEvidence(fs.readFileSync(dir + n + '.html', 'utf8'), new URL('https://letterboxd.com/film/x/'), tools); assert.equal(e.boxdCodeState, 'ok'); assert.equal(JSON.stringify(e.tmdbIds), '[]'); }
}
console.log('letterboxd real markup H1 controls: ok');
