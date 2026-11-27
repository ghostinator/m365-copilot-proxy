import { accountGateway, type AccountGateway } from './account-gateway.js';
import type { ApplicationKey } from './api-keys.js';
import { ChatCompletionRequest } from './schemas.js';
import { SessionPool, handleChatCompletion } from './handler.js';
import { clientProfiles } from './client-profiles.js';
import { callerIdentity, readJsonBody } from './http-policy.js';
import { type RequestTrace } from './http-activity.js';
import { parseResponsesRequest } from './responses-adapter.js';
import { parseMessagesRequest } from './messages-adapter.js';
import { ClientRequestError, clientErrorResponse } from './client-adapter-types.js';

export const COMPLETION_PATHS = ['/v1/chat/completions', '/v1/responses', '/v1/messages'];

/** Match Nitro's single trailing-slash alias before HTTP policy or adapter selection. */
export function normalizeCompletionUrl(url: URL): URL {
  const path = url.pathname;
  if (path.endsWith('/')) {
    const canonical = path.slice(0, -1);
    if (COMPLETION_PATHS.includes(canonical) || canonical === '/v1/proxy/model-check') url.pathname = canonical;
  }
  return url;
}

export async function clientErrorForRequest(request: Request, response: Response): Promise<Response> {
  if (new URL(request.url).pathname !== '/v1/messages' || response.status < 400) return response;
  const headers = new Headers(response.headers);
  headers.delete('content-length'); headers.delete('content-encoding');
  let value: unknown;
  try { value = await response.json(); } catch { value = { message: 'Request failed' }; }
  return clientErrorResponse(value, 'messages', response.status, headers);
}

/** Share profiles, request limits, admission and session identity across protocols. */
export async function handleCompletionRequest(request: Request, pool: SessionPool, activity?: RequestTrace, gateway: AccountGateway | undefined = accountGateway()): Promise<Response> {
  const path = new URL(request.url).pathname;
  let authorization: ApplicationKey | undefined;
  if (gateway) {
    const access = gateway.authorize(request.headers);
    if (access instanceof Response) return clientErrorForRequest(request, access);
    authorization = access;
  }
  let parsed;
  let modelOmitted = false;
  try {
    const raw = await readJsonBody(request.body, request.headers.get('content-length'), request.signal);
    const value = gateway ? raw : clientProfiles.apply(raw, request.headers);
    modelOmitted = !!value && typeof value === 'object' && !('model' in value);
    parsed = path === '/v1/responses' ? parseResponsesRequest(value)
      : path === '/v1/messages' ? parseMessagesRequest(value)
      : { body: ChatCompletionRequest.parse(value), adapt: async (response: Response) => response };
  } catch (error) {
    const message = error instanceof ClientRequestError ? error.message
      : error instanceof Error && /size limit|deadline|aborted/i.test(error.message) ? error.message
      : 'Malformed JSON or invalid request body';
    activity?.diagnostic('invalid_request_error', message);
    return clientErrorForRequest(request, Response.json({ error: { type: 'invalid_request_error', message } }, {
      status: /size limit/.test(message) ? 413 : 400, headers: { Connection: 'close' },
    }));
  }
  if (gateway && authorization) return gateway.complete(request, parsed, authorization, activity, modelOmitted);
  return parsed.adapt(await handleChatCompletion(parsed.body, pool, {
    activity, signal: request.signal, conversationId: request.headers.get('x-conversation-id') ?? undefined,
    callerId: callerIdentity(request.headers),
  }));
}
