// The one rule of what reads as a Person id in a request or a typed input. A legacy record id is built from the person's name (`person:director/Joe Russo`), so after its role prefix it may hold spaces;
// any other `person:` text with a space is not an id.
const PERSON_ID_RULE=/^person:(?:[^\s\u0000-\u001f\u007f]{1,300}|(?=[^]{1,300}$)(?:actor|director|tmdb_actor|tmdb_director|role)\/[^\u0000-\u001f\u007f]+)$/u;
export const isPersonId=value=>typeof value==='string'&&PERSON_ID_RULE.test(value);
