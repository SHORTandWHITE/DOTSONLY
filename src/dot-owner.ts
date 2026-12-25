import { digest } from './domain.ts';

export type DotOwnerEnv = {
  DOT_OWNER_ISSUER?: string;
  DOT_OWNER_AUDIENCE?: string;
  DOT_OWNER_SUBJECTS?: string;
};

const teamIssuer = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const signatureAlgorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
const keyLifetimeMs = 60_000;

function decodeObject(segment: string): Record<string, unknown> {
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(segment, 'base64url')));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid token object');
  return parsed;
}

function current(claims: Record<string, unknown>, seconds: number) {
  const { exp, nbf, iat } = claims;
  return typeof exp === 'number' && Number.isSafeInteger(exp) && seconds < exp
    && (nbf === undefined || (typeof nbf === 'number' && Number.isSafeInteger(nbf) && nbf <= seconds))
    && (iat === undefined || (typeof iat === 'number' && Number.isSafeInteger(iat) && iat <= seconds));
}

export function createDotOwnerVerifier(fetchKeys: typeof fetch, clock: () => number = Date.now) {
  // Keep only public verification keys. A new provider key becomes usable within one minute.
  let cache: { issuer: string; expires: number; keys: Map<string, CryptoKey> } | undefined;
  async function signingKeys(issuer: string) {
    if (cache?.issuer === issuer && clock() < cache.expires) return cache.keys;
    const response = await fetchKeys(issuer + '/cdn-cgi/access/certs', {
      redirect: 'manual', signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error('Owner signing keys unavailable');
    const document = await response.json() as { keys?: (JsonWebKey & { kid?: string })[] };
    if (!Array.isArray(document.keys) || document.keys.length > 32) throw new Error('Invalid signing key set');
    const keys = new Map<string, CryptoKey>();
    for (const jwk of document.keys) {
      if (jwk.kty !== 'RSA' || jwk.alg !== 'RS256' || jwk.use !== 'sig' || !jwk.kid) continue;
      if (keys.has(jwk.kid)) throw new Error('Ambiguous signing key');
      keys.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, signatureAlgorithm, false, ['verify']));
    }
    cache = { issuer, expires: clock() + keyLifetimeMs, keys };
    return keys;
  }

  return async function verifyDotOwner(req: Request, env: DotOwnerEnv): Promise<string | null> {
    const issuer = env.DOT_OWNER_ISSUER;
    const audience = env.DOT_OWNER_AUDIENCE;
    const allowedSubjects = env.DOT_OWNER_SUBJECTS;
    if (!issuer || !teamIssuer.test(issuer) || !audience || !allowedSubjects) return null;
    const token = req.headers.get('Cf-Access-Jwt-Assertion');
    if (!token || token.length > 16_384) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
    try {
      const [encodedHeader, encodedClaims, signature] = parts;
      const header = decodeObject(encodedHeader);
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.crit !== undefined) return null;
      const claims = decodeObject(encodedClaims);
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (claims.iss !== issuer || claims.type !== 'app' || !audiences.includes(audience)) return null;
      if (typeof claims.sub !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(claims.sub)
        || !allowedSubjects.split(',').some(subject => subject.trim() === claims.sub)) return null;
      if (!current(claims, Math.floor(clock() / 1000))) return null;
      const key = (await signingKeys(issuer)).get(header.kid);
      if (!key) return null;
      const signed = new TextEncoder().encode(encodedHeader + '.' + encodedClaims);
      if (!await crypto.subtle.verify(signatureAlgorithm, key, Buffer.from(signature, 'base64url'), signed)) return null;
      if (!current(claims, Math.floor(clock() / 1000))) return null;
      return 'access-' + digest(issuer + '\0' + claims.sub);
    } catch {
      return null;
    }
  };
}

export const verifyDotOwner = createDotOwnerVerifier((input, init) => fetch(input, init));
