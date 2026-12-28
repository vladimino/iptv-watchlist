// AIR-982 S6a: the real Admin write route (src/admin/person-name-route.js) run in a vm as the Worker bundle runs it, over one scratch database, with the real owner command and editor modules. `fetch` has the shape of the
// browser fetch the Admin client calls, so the REAL client and view can be driven end to end without a network.
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Preview from '../../src/canonical-person-owner-preview.js';
import * as Editor from '../../src/canonical-person-owner-editor.js';
import * as PersonIdRule from '../../src/domain/person-id-rule.js';
import {d1Standin} from '../d1-standin.mjs';

export function ownerRouteHarness(file, {rowStats = null} = {}) {
  const bucket = new Proxy({}, {get() { throw new Error('object storage must not be touched'); }});
  const log = {network: 0, requests: []};
  const control = {scope: true};
  const context = vm.createContext({Response, Request, Headers, URL, URLSearchParams, Date, Intl, Map, Set, JSON, Promise, Object, Array, Number, String, Error, TextEncoder, TextDecoder, Uint8Array, crypto: webcrypto, console,
    json: (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}}),
    fetch: () => { log.network += 1; throw new Error('network must not be touched'); },
    PersonEnrichmentLane: {scopeOn: async () => control.scope},
    CanonicalPersonOwnerPreview: Preview, CanonicalPersonOwnerEditor: Editor, PersonIdRule});
  for (const f of ['src/admin/read.js', 'src/admin/owner-reviews.js', process.env.MERGE_SOURCE_ROUTE ?? 'src/admin/person-name-route.js']) vm.runInContext(fs.readFileSync(f, 'utf8'), context);
  const route = vm.runInContext('adminPersonNameRoute', context);
  const pairs = vm.runInContext('typeof adminPersonDuplicateRoute === "function" ? adminPersonDuplicateRoute : null', context); // AIR-1119
  const env = {DB: d1Standin(file, rowStats ? {rowStats} : {}), BUCKET: bucket};
  const fetch = async (path, init = {}) => {
    const url = new URL(String(path), 'https://admin.test');
    log.requests.push([init.method || 'GET', url.pathname, JSON.parse(init.body || 'null')]);
    const headers = {Origin: 'https://admin.test', ...(init.headers || {})};
    const response = await (url.pathname === '/api/admin/people/duplicates' ? pairs : route)(new Request(url, {method: init.method || 'GET', headers, ...(init.body ? {body: init.body} : {})}), env, url);
    return {ok: response.ok, status: response.status, json: () => response.json()};
  };
  return {fetch, log, control, env};
}
