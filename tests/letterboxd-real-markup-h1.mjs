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
  // The dormant proof on the REAL parser output, with the shipped rules and with the provisional ones. The movie control is refused by the TMDB observation; a TV control whose unique visible link is a numeric `tv/<id>`
  // is `page_tv` (ADR 0262 observation, still not lid-only); `tv/0` is not a TMDB id, so that control still fails at check 4 because the parser sees no shortlink. No outcome is a `tmdb_none`.
  const expected = name === 'movie-with-tmdb-id' ? ['page_movie', null] : name === 'tv-empty-body-id' ? ['page_tv', null] : ['page_refused', 'shortlink_missing'];
  const verdict = async (ev, rules) => lidOnlyPageProof({lid, redirect: {status: 302}, fetched: {html, landing}, evidence: ev, rules, checkedAt: '2026-11-27T10:00:00.000Z'});
  for (const rules of [H1_RULES, RULES]) {
    const out = await verdict(evidence, rules);
    assert.deepEqual([out.state, out.outcome ?? null, out.admits, out.proof], [...expected, false, undefined], name + ': real parser output');
  }
  // ADAPTER over the same, unmodified real HTML: it maps the parser's own AIR-806 fields onto what the dormant proof's check 4 reads (S4 will do that mapping for real; the proof is NOT changed here and stays dormant) so that
  // the proof reaches the TMDB relation guard. A numeric TV link is `page_tv`; `tv/0` stays `tmdb_unreadable`; the movie control is still `page_movie`.
  const fromUrlField = new RegExp('id="url-field-film-\\d+"[^>]*value="https://boxd\\.it/' + lid + '"').test(html), fromOgUrl = html.includes('property="og:url" content="https://letterboxd.com/film/' + slug + '/"');
  assert.ok(fromUrlField && fromOgUrl, name + ': the adapter inputs are present in the real HTML');
  const adapted = {...evidence, shortCode: evidence.boxdCode, shortlinkPresent: true, canonicalPath: evidence.ogPath};
  for (const rules of [H1_RULES, RULES]) {
    const out = await verdict(adapted, rules);
    assert.deepEqual([out.state, out.admits, out.proof], [name === 'movie-with-tmdb-id' ? 'page_movie' : name === 'tv-empty-body-id' ? 'page_tv' : 'tmdb_unreadable', false, undefined], name + ': synthetic adapter, TMDB relation guard');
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
  // AIR-806 review P1-1: the new fields name only real elements and attributes. Each lookalike either replaces the real element (-> absent / no value) or sits beside it (-> the real value, untouched).
  const lookalikes = {
    'data-* attributes': ['<input data-id="url-field-film-0" data-value="https://boxd.it/Wrong">', '<meta data-property="og:url" data-content="https://letterboxd.com/film/other/">'],
    'word-boundary attribute names': ['<input x-id="url-field-film-0" x-value="https://boxd.it/Wrong">', '<meta x-property="og:url" x-content="https://letterboxd.com/film/other/">'],
    'html comments': ['<!-- <input id="url-field-film-0" value="https://boxd.it/Wrong"> -->', '<!-- <meta property="og:url" content="https://letterboxd.com/film/other/"> -->'],
    'script text': ['<script>var a=\'<input id="url-field-film-0" value="https://boxd.it/Wrong">\';</script>', '<script type="text/template"><meta property="og:url" content="https://letterboxd.com/film/other/"></script>'],
    'textarea and title text': ['<textarea><input id="url-field-film-0" value="https://boxd.it/Wrong"></textarea>', '<title><meta property="og:url" content="https://letterboxd.com/film/other/"></title>'],
    'quoted tag-like attribute values': ['<div title="<input id=url-field-film-0 value=https://boxd.it/Wrong>"></div>', '<div title=\'<meta property="og:url" content="https://letterboxd.com/film/other/">\'></div>'],
    'a comment closed late': ['<!-- x --><!-- <input id="url-field-film-0" value="https://boxd.it/Wrong"> -->', '<!-- <meta property="og:url" content="https://letterboxd.com/film/other/"> --><!-- y -->']
  };
  for (const [what, [fakeInput, fakeMeta]] of Object.entries(lookalikes)) {
    assert.deepEqual(pick(ev(code(ogOf(html, fakeMeta), fakeInput))), [null, 'absent', null, 'absent'], what + ': replacing the real elements leaves nothing');
    assert.deepEqual(pick(ev(html.replace('</head>', fakeInput + fakeMeta + '</head>'))), ['1Vuo', 'ok', '/film/toy-soldiers/', 'ok'], what + ': beside the real elements changes nothing');
  }
  // an unterminated comment or script swallows the rest of the page: the real elements after it are not read
  assert.deepEqual(pick(ev(html.replace('</head>', '<!-- never closed</head>'))).slice(0, 2), [null, 'absent'], 'unterminated comment');
  // a repeated relevant attribute is unreadable, not the first of them; so is a relevant element the scan cannot read as a tag
  assert.deepEqual(pick(ev(code(html, input.replace('value="https://boxd.it/1Vuo"', 'value="https://boxd.it/1Vuo" value="https://boxd.it/Other"')))).slice(0, 2), [null, 'invalid'], 'duplicate value attribute, even with the same first code');
  assert.deepEqual(pick(ev(code(html, input.replace('type="text"', 'id="url-field-film-9"')))).slice(0, 2), [null, 'invalid'], 'duplicate id attribute');
  assert.deepEqual(pick(ev(ogOf(html, og.replace('content=', 'content="https://letterboxd.com/film/other/" content=')))).slice(2), [null, 'invalid'], 'duplicate content attribute');
  assert.deepEqual(pick(ev(ogOf(html, og.replace('property="og:url"', 'property="og:url" property="og:title"')))).slice(2), [null, 'invalid'], 'duplicate property attribute');
  assert.deepEqual(pick(ev(code(html, input.replace('type="text" value', 'type="text"value')))).slice(0, 2), [null, 'invalid'], 'attributes with no separating space are unreadable, not absent');
  assert.deepEqual(pick(ev(code(html, '<input id="url-field-film-0" value>'))).slice(0, 2), [null, 'invalid'], 'value attribute without a value');
  assert.deepEqual(pick(ev(code(html, '<INPUT ID="url-field-film-0" VALUE="https://boxd.it/1Vuo">'))).slice(0, 2), ['1Vuo', 'ok'], 'element and attribute names are case-insensitive, as in HTML');
  assert.deepEqual(pick(ev(code(html, input.replace('value="https://boxd.it/1Vuo"', "value='https://boxd.it/1Vuo/'")))).slice(0, 2), ['1Vuo', 'ok'], 'single quotes and a trailing slash are the same code');
  // review P1-2: every link rel tag is an observation, not only the first; a present unreadable one is never absence
  const rels = tags => ev(html.replace('</head>', tags + '</head>')), shortlink = h => '<link rel="shortlink" href="' + h + '">', canonical = h => '<link rel="canonical" href="' + h + '">';
  assert.deepEqual(pick(rels(shortlink('https://boxd.it/1Vuo') + shortlink('https://boxd.it/Zzzz'))).slice(0, 2), [null, 'conflict'], 'matching first shortlink, contradicting second');
  assert.deepEqual(pick(rels(shortlink('https://boxd.it/Zzzz') + shortlink('https://boxd.it/1Vuo'))).slice(0, 2), [null, 'conflict'], 'contradicting first shortlink, matching second');
  assert.deepEqual(pick(rels(shortlink('https://boxd.it/1Vuo') + shortlink('https://evil.example/1Vuo'))).slice(0, 2), [null, 'invalid'], 'matching shortlink then a foreign one');
  assert.deepEqual(pick(rels(shortlink('https://evil.example/1Vuo') + shortlink('https://boxd.it/1Vuo'))).slice(0, 2), [null, 'invalid'], 'a foreign first shortlink is present, not absent, although the legacy projection ignores it');
  assert.deepEqual(pick(rels(shortlink('')) ).slice(0, 2), [null, 'invalid'], 'empty shortlink href');
  assert.deepEqual(pick(rels('<link rel="shortlink">')).slice(0, 2), [null, 'invalid'], 'shortlink without href');
  assert.deepEqual(pick(rels(shortlink('https://boxd.it/1Vuo') + shortlink('//boxd.it/1Vuo/'))).slice(0, 2), ['1Vuo', 'ok'], 'equivalent shortlinks agree');
  assert.deepEqual(pick(rels(canonical('https://letterboxd.com/film/toy-soldiers/') + canonical('/film/toy-soldiers/'))).slice(2), ['/film/toy-soldiers/', 'ok'], 'equivalent canonical tags (absolute and relative) agree');
  assert.deepEqual(pick(rels(canonical('https://letterboxd.com/film/toy-soldiers/') + canonical('https://letterboxd.com/film/other/'))).slice(2), [null, 'conflict'], 'duplicate contradicting canonical');
  assert.deepEqual(pick(rels(canonical('https://letterboxd.com/film/toy-soldiers/') + canonical('https://example.com/film/toy-soldiers/'))).slice(2), [null, 'foreign'], 'matching canonical then an off-site one');
  assert.deepEqual(pick(rels(canonical('http://[bad'))).slice(2), [null, 'invalid'], 'malformed canonical URL');
  assert.deepEqual(pick(rels(canonical(''))).slice(2), [null, 'invalid'], 'an empty canonical must not resolve to the landing URL and agree');
  assert.deepEqual(pick(rels('<link rel="canonical alternate" href="https://letterboxd.com/film/toy-soldiers/"><link rel="alternate" href="https://example.com/x">')).slice(2), ['/film/toy-soldiers/', 'ok'], 'extra rel tokens agree; unrelated links are ignored');
  assert.deepEqual(pick(rels('<link rel="canonical" rel="alternate" href="https://letterboxd.com/film/toy-soldiers/">')).slice(2), [null, 'invalid'], 'duplicate rel attribute');
  // review re-review P1: a relevant link the strict scan cannot read as a tag is a present, unreadable observation, never absence
  assert.deepEqual(pick(rels('<link rel="shortlink"href="https://boxd.it/Wrong">')).slice(0, 2), [null, 'invalid'], 'shortlink with no space before href, beside the valid markup');
  assert.deepEqual(pick(rels('<link rel="canonical"href="https://letterboxd.com/film/wrong/">')).slice(2), [null, 'invalid'], 'canonical with no space before href');
  assert.deepEqual(pick(rels('<link href="https://boxd.it/1Vuo" rel="shortlink"')).slice(0, 2), [null, 'invalid'], 'unterminated shortlink tag');
  assert.deepEqual(pick(rels('<link rel="icon"href="/favicon.ico">')), ['1Vuo', 'ok', '/film/toy-soldiers/', 'ok'], 'an unreadable link that names neither kind and holds no reference is not relevant');
  // character references in the relevant attributes are decoded; an undecodable one is ambiguity, which fails closed
  assert.deepEqual(pick(rels('<link rel="short&#108;ink" href="https://boxd.it/Wrong">')).slice(0, 2), [null, 'conflict'], 'numeric reference in rel names a shortlink');
  assert.deepEqual(pick(rels('<link rel="short&#x6C;ink" href="https://boxd.it/1Vuo">')).slice(0, 2), ['1Vuo', 'ok'], 'hex reference, same code');
  assert.deepEqual(pick(rels('<link rel="canon&#105;cal" href="https://letterboxd.com/film/other/">')).slice(2), [null, 'conflict'], 'numeric reference in a canonical rel');
  assert.deepEqual(pick(rels('<link rel="short&bogus;link" href="https://boxd.it/1Vuo">')), [null, 'invalid', null, 'invalid'], 'an unknown reference in rel could be either kind: both unreadable');
  assert.deepEqual(pick(rels('<link rel="shortlink&amp" href="https://boxd.it/1Vuo">')), [null, 'invalid', null, 'invalid'], 'a reference without its semicolon is ambiguous');
  assert.deepEqual(pick(rels('<link rel="short&#0;link" href="https://boxd.it/1Vuo">')), [null, 'invalid', null, 'invalid'], 'an invalid code point is ambiguous');
  assert.deepEqual(pick(rels('<link rel="icon" href="/a?x=1&amp;y=2">')), ['1Vuo', 'ok', '/film/toy-soldiers/', 'ok'], 'a well-formed unrelated link with a reference in its href is not relevant');
  assert.deepEqual(pick(rels('<input id="url-field&#45;film-1" value="https://boxd.it/Wrong">')).slice(0, 2), [null, 'conflict'], 'numeric reference in the input id');
  assert.deepEqual(pick(rels('<meta property="og&#58;url" content="https://letterboxd.com/film/other/">')).slice(2), [null, 'conflict'], 'numeric reference in the og:url property');
  assert.deepEqual(pick(rels('<input id="url-field-film-1" value="https&#58;//boxd.it/1Vuo">')).slice(0, 2), ['1Vuo', 'ok'], 'a reference inside a value decodes to the same code');
  assert.deepEqual(pick(rels('<input id="url-field-film-1" value="https://boxd.it/1Vuo&nbsp;">')).slice(0, 2), [null, 'invalid'], 'an unknown reference in a value is unreadable');
  assert.deepEqual(pick(rels('<meta property="og:url" content="https://letterboxd.com/film/toy-soldiers/&amp;x=1">')).slice(2), [null, 'invalid'], 'a decoded query makes the path invalid');
  assert.deepEqual(pick(rels('<input id="a&weird;b" value="x">')).slice(0, 2), [null, 'invalid'], 'an ambiguous input id could be the identity element');
  // <template> content is inert: not page evidence, nesting counted, an unclosed template swallows the rest as HTML does
  const tplIn = '<template>' + input.replace('1Vuo', 'Wrong') + og.replace('toy-soldiers', 'wrong') + shortlink('https://boxd.it/Wrong') + '</template>';
  assert.deepEqual(pick(rels(tplIn)), ['1Vuo', 'ok', '/film/toy-soldiers/', 'ok'], 'template content beside the real elements changes nothing');
  assert.deepEqual(pick(ev(code(ogOf(html, tplIn.replace(/<\/?template>/g, '').includes('Wrong') ? '<template>' + og + '</template>' : ''), '<template>' + input + '</template>'))), [null, 'absent', null, 'absent'], 'real-looking elements only inside a template are not page elements');
  assert.deepEqual(pick(rels('<template><template></template>' + input.replace('1Vuo', 'Wrong') + '</template>')).slice(0, 2), ['1Vuo', 'ok'], 'nested template: the inner close does not end the outer one');
  assert.deepEqual(pick(rels('</template></template>' + input.replace('1Vuo', 'Wrong'))).slice(0, 2), [null, 'conflict'], 'stray template closers do not underflow: a later element is a page element again');
  assert.deepEqual(pick(rels('<template>' + input.replace('1Vuo', 'Wrong'))).slice(0, 2), [null, 'absent'], 'an unclosed template swallows the rest of the page, the real elements included, as HTML does');
  assert.deepEqual(pick(ev(html.replace('<body', '<template><body').replace('</body>', ''))).slice(0, 2), [null, 'absent'], 'an unclosed template before the real elements: nothing is established');
  // legacy outputs stay exactly the first-tag projection while the new states look at all of them
  const dup = rels(shortlink('https://boxd.it/1Vuo') + shortlink('https://boxd.it/Zzzz') + canonical('https://letterboxd.com/film/toy-soldiers/') + canonical('https://letterboxd.com/film/other/'));
  assert.deepEqual([dup.shortCode, dup.shortlinkPresent, dup.canonicalPath], ['1Vuo', true, '/film/toy-soldiers/'], 'legacy fields: first tag only, unchanged');
  // rel tags alone are a cross-check, not real markup: no real element -> absent, with the legacy fields as before
  const relOnly = ev(code(ogOf(html, ''), '').replace('</head>', shortlink('https://boxd.it/1Vuo') + canonical('https://letterboxd.com/film/toy-soldiers/') + '</head>'));
  assert.deepEqual([...pick(relOnly), relOnly.shortCode, relOnly.canonicalPath], [null, 'absent', null, 'absent', '1Vuo', '/film/toy-soldiers/'], 'rel tags alone never become a real-markup value');
  // a page of real size with many tags, quoted '>' and a long comment still reads correctly (no wall-clock assertion: the core suite forbids them)
  const big = html.replace('</body>', ('<p class="x" data-a="<b>" ' + 'data-k="v" '.repeat(5) + '>text &amp; more</p>\n').repeat(4000) + '<!-- ' + 'x'.repeat(100000) + ' --></body>');
  assert.deepEqual(pick(ev(big)), ['1Vuo', 'ok', '/film/toy-soldiers/', 'ok'], 'large page');
  // no TV/movie reinterpretation: the type observation is untouched by the new fields
  for (const n of ['tv-zero-empty-body-id', 'tv-empty-body-id']) { const e = LI.pageEvidence(fs.readFileSync(dir + n + '.html', 'utf8'), new URL('https://letterboxd.com/film/x/'), tools); assert.equal(e.boxdCodeState, 'ok'); assert.equal(JSON.stringify(e.tmdbIds), '[]'); }
}
console.log('letterboxd real markup H1 controls: ok');
