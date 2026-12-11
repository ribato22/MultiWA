import type { IDataObject, IExecuteFunctions, IHookFunctions } from 'n8n-workflow';

/** Every event MultiWA sends to a webhook: the names in packages/core's AppEvents. */
export const MULTIWA_EVENTS = [
  'message.received',
  'message.sent',
  'message.delivered',
  'message.read',
  'message.failed',
  'connection.qr',
  'connection.ready',
  'connection.disconnected',
  'call.received',
  'call.answered',
  'call.rejected',
  'call.ended',
  'call.updated',
  'call.recording.ready',
  'call.recording.deleted',
] as const;

/**
 * The API's base URL, which ends with /api/v1. A trailing slash goes, and a URL that ends at /api, as the credential's
 * placeholder once said, gets the /v1 that every route sits under.
 */
export function apiBaseUrl(apiUrl: string): string {
  const base = apiUrl.trim().replace(/\/+$/, '');
  return base.endsWith('/api') ? `${base}/v1` : base;
}

/** A request to MultiWA's API, with the credential's API key. */
export async function multiwaApiRequest(
  this: IExecuteFunctions | IHookFunctions,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: IDataObject,
): Promise<any> {
  const credentials = await this.getCredentials('multiWAApi');
  return this.helpers.request({
    method,
    uri: `${apiBaseUrl(credentials.apiUrl as string)}${path}`,
    headers: { 'X-API-Key': credentials.apiKey as string },
    ...(body ? { body } : {}),
    json: true,
  });
}
