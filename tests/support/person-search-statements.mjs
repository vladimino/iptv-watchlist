// Which statements of a writer batch belong to the derived Person search index (AIR-982 S2): the input fences and the unit replace. The project's writer statement caps do not count them.
import {planPersonSearchInputFence} from '../../src/person-search-index-writer.js';
import {fenced} from '../../src/canonical-mutations.js';

const image = {personId: 'p', members: ['r'], dimensions: [], sources: [], aliases: []};
// A test may see the statements with their parameters inlined, so each `?` of a fence matches any text.
const escape = text => text.replace(/[.*+^${}()|[\]\\]/g, '\\$&');
const FENCES = planPersonSearchInputFence(image, fenced.assertSql).map(([text]) => new RegExp('^' + text.split('?').map(escape).join('[\\s\\S]*?') + '$'));
export const isIndexStatement = text => FENCES.some(fence => fence.test(text)) || /\bperson_search_(term|sort|state)\b/.test(text) || /\bperson_display_name\b/.test(text);
