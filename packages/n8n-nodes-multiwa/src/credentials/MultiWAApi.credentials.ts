import {
  ICredentialType,
  INodeProperties,
} from 'n8n-workflow';

export class MultiWAApi implements ICredentialType {
  name = 'multiWAApi';
  displayName = 'MultiWA API';
  documentationUrl = 'https://ribato22.github.io/MultiWA/docs/sdks/n8n-integration';
  
  properties: INodeProperties[] = [
    {
      displayName: 'API URL',
      name: 'apiUrl',
      type: 'string',
      default: '',
      placeholder: 'https://multiwa.example.com/api/v1',
      description: "Your MultiWA API's base URL, which ends with /api/v1",
      required: true,
    },
    {
      displayName: 'API Key',
      name: 'apiKey',
      type: 'string',
      typeOptions: {
        password: true,
      },
      default: '',
      description: 'A MultiWA API key: messages:write to send, webhooks:read and webhooks:write for the trigger',
      required: true,
    },
    {
      displayName: 'Default Profile ID',
      name: 'defaultProfileId',
      type: 'string',
      default: '',
      description: "The trigger's profile when the trigger names none (optional)",
    },
  ];
}
