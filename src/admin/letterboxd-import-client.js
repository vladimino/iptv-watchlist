// The two requests of /admin/letterboxd: one read of the import job and one upload of the archive. The Worker decides
// everything; an Access token is never handled here.
const IMPORT_URL = '/api/admin/letterboxd-archive/import';
const IMPORT_HEADERS = {'X-IPTV-Admin-Action': 'letterboxd_archive_apply'};

async function importSend(init) {
  let response;
  try {response = await fetch(IMPORT_URL, {credentials: 'same-origin', cache: 'no-store', ...init});}
  catch {return {ok: false, error: 'network'};}
  let body = null;
  try {body = await response.json();} catch {}
  if (response.ok && body && typeof body === 'object') return {ok: true, body};
  if (body && typeof body.error === 'string') return {ok: false, error: body.error};
  return {ok: false, error: response.status === 401 || response.status === 403 || response.ok ? 'access_denied' : 'unexpected_answer'};
}

function readImport() {return importSend({method: 'GET', headers: {...IMPORT_HEADERS}});}

function sendImport(file) {
  const form = new FormData();
  form.append('archive', file, file.name);
  return importSend({method: 'POST', headers: {...IMPORT_HEADERS}, body: form});
}
