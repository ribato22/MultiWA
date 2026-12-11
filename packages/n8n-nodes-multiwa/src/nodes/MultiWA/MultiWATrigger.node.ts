import { createHmac, timingSafeEqual } from 'crypto';
import {
  IDataObject,
  IHookFunctions,
  IWebhookFunctions,
  INodeType,
  INodeTypeDescription,
  IWebhookResponseData,
  NodeOperationError,
} from 'n8n-workflow';
import { MULTIWA_EVENTS, multiwaApiRequest } from './GenericFunctions';

/** MultiWA signs each try of a webhook with a fresh timestamp in its body: an older one is a replay. */
const MAX_SKEW_MS = 5 * 60_000;

/** The profile whose events start the workflow: the node's, else the credential's default. MultiWA's webhooks are per profile. */
async function profileIdOf(this: IHookFunctions): Promise<string> {
  const own = (this.getNodeParameter('profileId', '') as string).trim();
  const fallback = ((await this.getCredentials('multiWAApi')).defaultProfileId as string | undefined)?.trim();
  const profileId = own || fallback;
  if (!profileId) {
    throw new NodeOperationError(this.getNode(), "Set a Profile ID, on this node or as the credential's Default Profile ID: MultiWA sends webhooks per profile");
  }
  return profileId;
}

function eventsOf(this: IHookFunctions): string[] {
  const event = this.getNodeParameter('event') as string;
  return event === '*' ? [...MULTIWA_EVENTS] : [event];
}

/** X-MultiWA-Signature is `sha256=` + the hex HMAC-SHA256 of the raw body, with the webhook's secret. */
function signatureMatches(secret: string, rawBody: Buffer | undefined, header: string | undefined): boolean {
  if (!rawBody || typeof header !== 'string') return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`);
  const actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function isRecent(timestamp: unknown): boolean {
  const sent = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
  return Number.isFinite(sent) && Math.abs(Date.now() - sent) <= MAX_SKEW_MS;
}

function statusOf(error: unknown): number | undefined {
  const e = error as { statusCode?: number; httpCode?: string; response?: { status?: number } };
  return e?.statusCode ?? e?.response?.status ?? (e?.httpCode ? Number(e.httpCode) : undefined);
}

export class MultiWATrigger implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'MultiWA Trigger',
    name: 'multiWATrigger',
    icon: 'file:multiwa.svg',
    group: ['trigger'],
    version: 1,
    subtitle: '={{$parameter["event"]}}',
    description: 'Starts the workflow on a WhatsApp event of a MultiWA profile',
    defaults: {
      name: 'MultiWA Trigger',
    },
    inputs: [],
    outputs: ['main'],
    credentials: [
      {
        name: 'multiWAApi',
        required: true,
      },
    ],
    webhooks: [
      {
        name: 'default',
        httpMethod: 'POST',
        responseMode: 'onReceived',
        path: 'webhook',
      },
    ],
    properties: [
      {
        displayName: 'Event',
        name: 'event',
        type: 'options',
        options: [
          { name: 'Message Received', value: 'message.received', description: 'A message came in' },
          { name: 'Message Sent', value: 'message.sent', description: 'WhatsApp accepted a message the profile sent' },
          { name: 'Message Delivered', value: 'message.delivered', description: 'A sent message reached the phone' },
          { name: 'Message Read', value: 'message.read', description: 'A sent message was read' },
          { name: 'Message Failed', value: 'message.failed', description: 'A message could not be sent' },
          { name: 'QR Code Generated', value: 'connection.qr', description: 'The profile has a new QR code to link' },
          { name: 'Connected', value: 'connection.ready', description: 'The profile connected to WhatsApp' },
          { name: 'Disconnected', value: 'connection.disconnected', description: 'The profile lost its WhatsApp connection' },
          { name: 'Call Received', value: 'call.received', description: 'An incoming call started ringing' },
          { name: 'Call Answered', value: 'call.answered', description: 'An agent answered a call in the dashboard' },
          { name: 'Call Rejected', value: 'call.rejected', description: 'A ringing call was rejected' },
          { name: 'Call Ended', value: 'call.ended', description: 'A call stopped ringing unanswered, or a call answered in the dashboard ended' },
          { name: 'Call Updated', value: 'call.updated', description: "A call's outcome, follow-up or assignee changed" },
          { name: 'Call Recording Ready', value: 'call.recording.ready', description: "A call's recording is stored" },
          { name: 'Call Recording Deleted', value: 'call.recording.deleted', description: "A call's recording was deleted" },
          { name: 'All Events', value: '*', description: 'Every event above' },
        ],
        default: 'message.received',
        required: true,
      },
      {
        displayName: 'Profile ID',
        name: 'profileId',
        type: 'string',
        default: '',
        description: "The WhatsApp profile whose events start the workflow. Empty: the credential's Default Profile ID.",
      },
    ],
  };

  // On activation the node registers its own webhook in MultiWA (POST /webhooks), and removes it on deactivation.
  // The API key needs webhooks:read and webhooks:write, and an owner's or admin's role.
  webhookMethods = {
    default: {
      async checkExists(this: IHookFunctions): Promise<boolean> {
        const url = this.getNodeWebhookUrl('default');
        const profileId = await profileIdOf.call(this);
        const hooks = (await multiwaApiRequest.call(this, 'GET', `/webhooks?profileId=${encodeURIComponent(profileId)}`)) as IDataObject[];
        // One for this URL, made before by this node or by hand: a second would send every event twice.
        const hook = hooks.find((h) => h.url === url);
        if (!hook) return false;
        const events = eventsOf.call(this);
        const subscribed = (hook.events as string[]) ?? [];
        if (hook.enabled === false || subscribed.length !== events.length || !events.every((e) => subscribed.includes(e))) {
          await multiwaApiRequest.call(this, 'PUT', `/webhooks/${hook.id}`, { events, enabled: true });
        }
        const data = this.getWorkflowStaticData('node');
        data.webhookId = hook.id;
        data.secret = hook.secret;
        return true;
      },
      async create(this: IHookFunctions): Promise<boolean> {
        const hook = (await multiwaApiRequest.call(this, 'POST', '/webhooks', {
          profileId: await profileIdOf.call(this),
          url: this.getNodeWebhookUrl('default') as string,
          events: eventsOf.call(this),
        })) as IDataObject;
        const data = this.getWorkflowStaticData('node');
        data.webhookId = hook.id;
        data.secret = hook.secret;
        return true;
      },
      async delete(this: IHookFunctions): Promise<boolean> {
        const data = this.getWorkflowStaticData('node');
        if (data.webhookId !== undefined) {
          try {
            await multiwaApiRequest.call(this, 'DELETE', `/webhooks/${data.webhookId}`);
          } catch (error) {
            if (statusOf(error) !== 404) return false; // a webhook deleted in MultiWA already is gone
          }
          delete data.webhookId;
          delete data.secret;
        }
        return true;
      },
    },
  };

  async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
    const req = this.getRequestObject();
    const secret = this.getWorkflowStaticData('node').secret;
    // The secret comes from MultiWA when the node registers its webhook: only MultiWA can sign an event with it.
    if (typeof secret === 'string' && secret) {
      if (!req.rawBody) await req.readRawBody();
      if (!signatureMatches(secret, req.rawBody, req.header('x-multiwa-signature')) || !isRecent(req.body?.timestamp)) {
        this.getResponseObject().status(401).send('Unauthorized').end();
        return { noWebhookResponse: true };
      }
    }

    const body = req.body;
    const selectedEvent = this.getNodeParameter('event') as string;
    const profileId = this.getNodeParameter('profileId', '') as string;

    // Another event or profile: answered with a 200, so MultiWA does not retry it, and the workflow does not start.
    // (noWebhookResponse would leave the request unanswered: the node sends no answer of its own here.)
    if (selectedEvent !== '*' && body.event !== selectedEvent) return {};
    if (profileId && body.profileId !== profileId) return {};

    return {
      workflowData: [
        [
          {
            json: body,
          },
        ],
      ],
    };
  }
}
