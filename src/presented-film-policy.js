// Node binding of `policyExcludedPresentedFilm`. The Worker concatenates src/domain/resolution-acceptance.js
// as a script, so the function is a module binding and is not on globalThis. The bundle strips this import
// and the scope preamble closes over that module binding. This file is what a Node import resolves.
import fs from 'node:fs';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';

const context=vm.createContext({});
vm.runInContext(fs.readFileSync(fileURLToPath(new URL('./domain/resolution-acceptance.js', import.meta.url)), 'utf8'), context, {filename:'resolution-acceptance.js'});
export const policyExcludedPresentedFilm=context.policyExcludedPresentedFilm;
if(typeof policyExcludedPresentedFilm!=='function')throw new Error('policyExcludedPresentedFilm is not a function');
export const ownerPolicyExcludedTmdb=context.ownerPolicyExcludedTmdb;
if(typeof ownerPolicyExcludedTmdb!=='function')throw new Error('ownerPolicyExcludedTmdb is not a function');
