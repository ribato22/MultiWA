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
      placeholder: 'https://multiwa.example.com/api',
      description: 'The URL of your MultiWA API instance',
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
      description: 'Your MultiWA API key',
      required: true,
    },
    {
      displayName: 'Default Profile ID',
      name: 'defaultProfileId',
      type: 'string',
      default: '',
      description: 'Default WhatsApp profile ID to use (optional)',
    },
  ];
}
