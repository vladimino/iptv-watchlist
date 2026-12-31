// The owner's Access credential for tests of the owner routes that run the built bundle in a vm: a signing key, the certs answer the Worker fetches, the env variables and the header.
import {webcrypto} from 'node:crypto';

export const OWNER_TEAM = 'https://airing-team.cloudflareaccess.com', OWNER_AUD = 'd4'.repeat(32), OWNER_EMAIL = 'owner@example.test';
const RSA = {name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'};
const signing = await webcrypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
const key = {...await webcrypto.subtle.exportKey('jwk', signing.publicKey), kid: 'kid-1', alg: 'RS256', use: 'sig'};
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export async function ownerToken(claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const input = encode({alg: 'RS256', kid: 'kid-1', typ: 'JWT'}) + '.' + encode({aud: [OWNER_AUD], email: OWNER_EMAIL, exp: now + 36000, iat: now, nbf: now, iss: OWNER_TEAM, sub: 'owner-identity', type: 'app', ...claims});
  return input + '.' + Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', signing.privateKey, new TextEncoder().encode(input))).toString('base64url');
}
export const ownerEnv = {MCP_ACCESS_TEAM_DOMAIN: OWNER_TEAM, ADMIN_ACCESS_AUD: OWNER_AUD, ADMIN_OWNER_EMAIL: OWNER_EMAIL};
export const ownerHeaders = {'Cf-Access-Jwt-Assertion': await ownerToken()};
// -> the certs answer, or null for any other URL.
export const ownerCerts = input => String(input?.url ?? input) === OWNER_TEAM + '/cdn-cgi/access/certs' ? Response.json({keys: [key]}) : null;
