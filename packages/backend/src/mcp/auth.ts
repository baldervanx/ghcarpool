import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { MCP_SCOPES, type McpConfig } from '../lib/mcp-config';
import type { ActorContext } from '../domain/contracts';

export class McpAuthError extends Error {
  constructor(public readonly kind: 'invalid_token' | 'insufficient_scope') {
    super(kind);
  }
}

export type IdentityResolver = (issuer: string, subject: string) =>
  Promise<{ id: string; isAdmin: boolean; active: boolean } | null>;

export function createTokenAuthenticator(
  config: McpConfig,
  resolveIdentity: IdentityResolver,
  keySet: JWTVerifyGetKey = createRemoteJWKSet(new URL(config.jwksUri), { timeoutDuration: 5000 }),
) {
  return async (authorization: string | undefined): Promise<ActorContext> => {
    if (!authorization || authorization.length > 16384 || !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/i.test(authorization)) {
      throw new McpAuthError('invalid_token');
    }
    let verified;
    try {
      verified = await jwtVerify(authorization.slice(7), keySet, {
        issuer: config.issuer, audience: config.audience, algorithms: config.algorithms,
        requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat'], clockTolerance: 0,
      });
    } catch (error) {
      // Validation failures are authentication failures, not provider/transport outages.
      if (error instanceof Error && (error.name.startsWith('JWT') ||
          ['JWSInvalid', 'JWSSignatureVerificationFailed', 'JOSEAlgNotAllowed', 'JWKSNoMatchingKey'].includes(error.name))) {
        throw new McpAuthError('invalid_token');
      }
      throw error;
    }
    const { payload, protectedHeader } = verified;
    const markerValid = config.accessTokenMarker === 'typ:at+jwt'
      ? protectedHeader.typ === 'at+jwt'
      : payload.token_use === 'access';
    if (!markerValid || payload.token_use === 'id' || payload.nonce !== undefined ||
        typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 512 ||
        typeof payload.client_id !== 'string' || !payload.client_id || payload.client_id.length > 256 ||
        typeof payload.iat !== 'number' || payload.iat > Date.now() / 1000 ||
        typeof payload.scope !== 'string') {
      throw new McpAuthError('invalid_token');
    }
    const grantedScopes = payload.scope.split(' ');
    const permissions = MCP_SCOPES.filter(scope => grantedScopes.includes(scope));
    if (!permissions.includes('carpool:read')) throw new McpAuthError('insufficient_scope');
    const user = await resolveIdentity(config.issuer, payload.sub);
    if (!user?.active) throw new McpAuthError('invalid_token');
    return Object.freeze({
      userId: user.id, clientId: payload.client_id, transport: 'mcp' as const,
      permissions, isAdmin: user.isAdmin,
    });
  };
}

export async function resolveExistingMcpIdentity(issuer: string, subject: string) {
  const { default: prisma } = await import('../db/prisma');
  const identity = await prisma.oidcIdentity.findUnique({
    where: { issuer_subject: { issuer, subject } },
    select: { user: { select: { id: true, isAdmin: true, active: true } } },
  });
  return identity?.user ?? null;
}
