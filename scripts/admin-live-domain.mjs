// AIR-1023: the Worker-scope names src/admin-live-reader.js takes from plain scripts (no exports), for a caller outside the bundle. Evaluates the production sources themselves into this realm, so there is no second
// copy of any rule. Import it before the reader is CALLED.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';

const root=path.join(path.dirname(fileURLToPath(import.meta.url)),'..');
for(const file of ['src/domain/film-person.js','src/domain/person-name-review.js','src/admin/read.js'])vm.runInThisContext(fs.readFileSync(path.join(root,file),'utf8'),{filename:file});
