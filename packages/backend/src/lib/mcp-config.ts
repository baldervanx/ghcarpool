export const MCP_SCOPES = ['carpool:read', 'carpool:bookings:write', 'carpool:trips:write'] as const;

export interface McpConfig {
  enabled: boolean;
  writesEnabled: boolean;
  resource: string;
  issuer: string;
  jwksUri: string;
  audience: string;
  algorithms: string[];
  accessTokenMarker: 'typ:at+jwt' | 'token_use:access';
  allowedHosts: string[];
  allowedOrigins: string[];
  maxBodyBytes: number;
  requestTimeoutMs: number;
  maxConcurrentRequests: number;
}

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name] ?? 'false';
  if (value !== 'true' && value !== 'false') throw new Error(`${name} must be true or false`);
  return value === 'true';
}

function httpsUrl(value: string | undefined, name: string, allowLocalHttp = false): string {
  if (!value || value !== value.trim()) throw new Error(`${name} is required`);
  const url = new URL(value);
  const localHttp = allowLocalHttp && url.protocol === 'http:';
  if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTPS URL without credentials, query or fragment`);
  }
  return value;
}

function list(value: string | undefined, name: string): string[] {
  const values = value?.split(',').map(item => item.trim());
  if (!values?.length || values.some(item => !item)) throw new Error(`${name} requires an explicit allowlist`);
  return [...new Set(values)];
}

function limit(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const raw = env[name] ?? String(fallback);
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > max) throw new Error(`${name} is out of range`);
  return Number(raw);
}

export function readMcpConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const enabled = flag(env, 'MCP_ENABLED');
  const writesEnabled = flag(env, 'MCP_WRITES_ENABLED');
  if (writesEnabled && !enabled) throw new Error('MCP_WRITES_ENABLED requires MCP_ENABLED');
  const limits = {
    maxBodyBytes: limit(env, 'MCP_MAX_BODY_BYTES', 32768, 1048576),
    requestTimeoutMs: limit(env, 'MCP_REQUEST_TIMEOUT_MS', 15000, 120000),
    maxConcurrentRequests: limit(env, 'MCP_MAX_CONCURRENT_REQUESTS', 32, 1024),
  };
  if (!enabled) return {
    enabled, writesEnabled, resource: '', issuer: '', jwksUri: '', audience: '',
    algorithms: [], accessTokenMarker: 'typ:at+jwt', allowedHosts: [], allowedOrigins: [], ...limits,
  };
  // Local-only escape hatch for testing with a plain-HTTP JWKS on localhost. Never enable in production.
  const allowLocalHttp = flag(env, 'MCP_ALLOW_INSECURE_LOCALHOST');
  const resource = httpsUrl(env.MCP_RESOURCE, 'MCP_RESOURCE', allowLocalHttp);
  const resourceUrl = new URL(resource);
  if (resourceUrl.pathname !== '/mcp') throw new Error('MCP_RESOURCE must have path /mcp');
  const issuer = httpsUrl(env.MCP_ISSUER, 'MCP_ISSUER', allowLocalHttp);
  const jwksUri = httpsUrl(env.MCP_JWKS_URI, 'MCP_JWKS_URI', allowLocalHttp);
  const audience = env.MCP_AUDIENCE;
  if (!audience || audience !== resource) throw new Error('MCP_AUDIENCE must equal MCP_RESOURCE');
  const algorithms = list(env.MCP_JWT_ALGORITHMS, 'MCP_JWT_ALGORITHMS');
  const supported = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'];
  if (algorithms.some(algorithm => !supported.includes(algorithm))) throw new Error('MCP_JWT_ALGORITHMS must be asymmetric signing algorithms');
  const accessTokenMarker = env.MCP_ACCESS_TOKEN_MARKER;
  if (accessTokenMarker !== 'typ:at+jwt' && accessTokenMarker !== 'token_use:access') {
    throw new Error('MCP_ACCESS_TOKEN_MARKER must explicitly select typ:at+jwt or token_use:access');
  }
  const allowedHosts = list(env.MCP_ALLOWED_HOSTS, 'MCP_ALLOWED_HOSTS');
  for (const host of allowedHosts) {
    const parsed = new URL(`https://${host}`);
    if (parsed.host !== host || parsed.pathname !== '/' || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('MCP_ALLOWED_HOSTS must contain exact lowercase host[:port] values');
    }
  }
  if (!allowedHosts.includes(resourceUrl.host)) throw new Error('MCP_ALLOWED_HOSTS must include the resource host');
  const allowedOrigins = list(env.MCP_ALLOWED_ORIGINS, 'MCP_ALLOWED_ORIGINS');
  if (allowedOrigins.some(origin => {
    const parsed = new URL(httpsUrl(origin, 'MCP_ALLOWED_ORIGINS', allowLocalHttp));
    return parsed.origin !== origin;
  })) throw new Error('MCP_ALLOWED_ORIGINS must contain exact HTTPS origins');
  return { enabled, writesEnabled, resource, issuer, jwksUri, audience, algorithms,
    accessTokenMarker, allowedHosts, allowedOrigins, ...limits };
}
