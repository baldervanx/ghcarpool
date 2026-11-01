import { randomUUID } from 'node:crypto';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { JWTVerifyGetKey } from 'jose';
import { MCP_SCOPES, readMcpConfig, type McpConfig } from '../lib/mcp-config';
import { createTokenAuthenticator, McpAuthError, resolveExistingMcpIdentity, type IdentityResolver } from './auth';
import { createToolServer } from './tools';
import type { ActorContext } from '../domain/contracts';
import type { Diagnostics, ExecuteApplicationTool } from './contracts';

export { readMcpConfig } from '../lib/mcp-config';
export type { ActorContext, DomainResult, ExecuteApplicationTool, ApplicationToolName } from './contracts';

export interface McpDependencies {
  config?: McpConfig;
  executeApplicationTool: ExecuteApplicationTool;
  resolveIdentity?: IdentityResolver;
  keySet?: JWTVerifyGetKey;
  diagnostics?: Diagnostics;
}

export function createMcpRouter(dependencies: McpDependencies): express.Router {
  const router = express.Router();
  const config = dependencies.config ?? readMcpConfig();
  if (!config.enabled) return router;
  const diagnostics: Diagnostics = dependencies.diagnostics ?? (event => console.error(JSON.stringify(event)));
  const authenticate = createTokenAuthenticator(config, dependencies.resolveIdentity ?? resolveExistingMcpIdentity, dependencies.keySet);
  const metadataPath = '/.well-known/oauth-protected-resource/mcp';
  const metadataUrl = `${new URL(config.resource).origin}${metadataPath}`;
  const guard: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const origin = req.get('origin');
    if (!config.allowedHosts.includes(req.get('host') ?? '') ||
        (origin !== undefined && !config.allowedOrigins.includes(origin))) {
      res.status(403).json({ error: 'untrusted_request_origin' });
      return;
    }
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.vary('Origin');
      res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, MCP-Protocol-Version, X-Request-Id');
    }
    next();
  };
  router.use(['/mcp', metadataPath], guard);
  router.get(metadataPath, (_req, res) => {
    res.json({
      resource: config.resource, authorization_servers: [config.issuer],
      bearer_methods_supported: ['header'], scopes_supported: MCP_SCOPES,
      resource_name: 'ghcarpool MCP',
    });
  });
  router.options('/mcp', (_req, res) => {
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, MCP-Protocol-Version');
    res.status(204).end();
  });
  let inFlight = 0;
  let activeExecutions = 0;
  router.use('/mcp', (req, res, next) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    if (inFlight >= config.maxConcurrentRequests) {
      res.setHeader('Retry-After', '1');
      res.status(429).json({ error: 'request_limit', requestId });
      return;
    }
    inFlight++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inFlight--;
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      diagnostics({ code: 'request_timeout', requestId });
      if (!res.headersSent) res.status(504).json({ error: 'request_timeout', requestId,
        message: 'A write may still complete. Retrieve the operation result before retrying.' });
      else res.destroy();
    }, config.requestTimeoutMs);
    timer.unref();
    res.once('close', release);
    res.once('finish', release);
    req.setTimeout(config.requestTimeoutMs);
    void authenticate(req.get('authorization')).then(actor => {
      if (res.writableEnded || res.destroyed) return;
      res.locals.actor = actor;
      next();
    }).catch(error => {
      if (res.writableEnded || res.destroyed) return;
      if (error instanceof McpAuthError) {
        const status = error.kind === 'insufficient_scope' ? 403 : 401;
        res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${metadataUrl}", error="${error.kind}", scope="carpool:read"`);
        res.status(status).json({ error: error.kind, requestId });
      } else {
        diagnostics({ code: 'authentication_unavailable', requestId });
        res.status(503).json({ error: 'authentication_unavailable', requestId });
      }
    });
  });
  router.post('/mcp', express.json({ limit: config.maxBodyBytes, strict: true, inflate: false }), (req, res) => {
    if (res.writableEnded || res.destroyed) return;
    if (req.get('mcp-session-id')) {
      res.status(400).json({ error: 'protocol_sessions_not_supported', requestId: res.locals.requestId });
      return;
    }
    const actor: ActorContext = res.locals.actor;
    const requestId: string = res.locals.requestId;
    if (activeExecutions >= config.maxConcurrentRequests) {
      res.setHeader('Retry-After', '1');
      res.status(429).json({ error: 'execution_limit', requestId });
      return;
    }
    const server = createToolServer({ actor, writesEnabled: config.writesEnabled,
      executeApplicationTool: async (currentActor, name, args) => {
        activeExecutions++;
        try {
          return await dependencies.executeApplicationTool(currentActor, name, args);
        } finally {
          activeExecutions--;
        }
      }, requestId, diagnostics });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: config.maxBodyBytes,
    });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      void server.close().catch(() => diagnostics({ code: 'transport_failed', requestId }));
    };
    res.once('close', close);
    void server.connect(transport).then(() => transport.handleRequest(req, res, req.body)).catch(() => {
      diagnostics({ code: 'transport_failed', requestId });
      if (!res.headersSent) res.status(500).json({ error: 'transport_failed', requestId });
      else if (!res.writableEnded) res.destroy();
      close();
    });
  });
  router.all('/mcp', (_req, res) => {
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(405).json({ error: 'method_not_allowed' });
  });
  const bodyError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (res.writableEnded || res.destroyed) return;
    const type = typeof error === 'object' && error !== null && 'type' in error ? error.type : undefined;
    if (type === 'entity.too.large') res.status(413).json({ error: 'request_too_large', requestId: res.locals.requestId });
    else if (type === 'entity.parse.failed') res.status(400).json({ error: 'invalid_json', requestId: res.locals.requestId });
    else if (type === 'encoding.unsupported' || type === 'charset.unsupported') res.status(415).json({ error: 'unsupported_encoding', requestId: res.locals.requestId });
    else {
      diagnostics({ code: 'transport_failed', requestId: res.locals.requestId });
      res.status(500).json({ error: 'transport_failed', requestId: res.locals.requestId });
    }
  };
  router.use(bodyError);
  return router;
}
