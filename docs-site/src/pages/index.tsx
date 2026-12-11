import type {ReactNode} from 'react';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import CodeBlock from '@theme/CodeBlock';

import styles from './index.module.css';

type Entry = {to: string; title: string; text: string};

const START: Entry[] = [
  {
    to: '/getting-started/requirements',
    title: 'Check the requirements',
    text: 'Docker with Compose, or Node.js 24 with PostgreSQL and Redis.',
  },
  {
    to: '/getting-started/quick-start',
    title: 'Start MultiWA',
    text: 'Clone the repository, copy .env.docker to .env, run docker compose up.',
  },
  {
    to: '/getting-started/quick-start#first-steps',
    title: 'Link a number and send a message',
    text: 'Create the owner account, scan the QR code, then call the API.',
  },
  {
    to: '/guides/examples',
    title: 'Copy a recipe',
    text: 'Webhook receivers in three languages, automation rules, scheduled broadcasts.',
  },
];

const GROUPS: {title: string; entries: Entry[]}[] = [
  {
    title: 'API',
    entries: [
      {to: '/api/api-specification', title: 'REST API', text: 'Every endpoint, sign-in with JWT or an API key, and key scopes.'},
      {to: '/api/webhook-events', title: 'Webhook events', text: 'Each event and its payload, signed with HMAC-SHA256.'},
      {to: '/api/websocket-api', title: 'Realtime events', text: 'QR codes, connection status, messages, acks and calls over Socket.IO.'},
    ],
  },
  {
    title: 'SDKs and integrations',
    entries: [
      {to: 'https://github.com/ribato22/MultiWA/tree/main/packages/sdk', title: 'TypeScript', text: 'npm install @multiwa/sdk'},
      {to: '/sdks/python-sdk', title: 'Python', text: 'pip install multiwa'},
      {to: '/sdks/php-sdk', title: 'PHP', text: 'composer require multiwa/multiwa-php'},
      {to: '/sdks/n8n-integration', title: 'n8n', text: 'The MultiWA community node for n8n workflows.'},
    ],
  },
  {
    title: 'Features',
    entries: [
      {to: '/features/messaging', title: 'Messaging', text: 'Text, media, documents, locations, polls, reactions and replies.'},
      {to: '/features/groups', title: 'Groups', text: 'Create groups and manage their members and invite links.'},
      {to: '/features/automation', title: 'Automation', text: 'Auto-replies, the visual flow builder and scheduled messages.'},
      {to: '/features/calls', title: 'Calls', text: 'Answer WhatsApp voice and video calls in the browser.'},
      {to: '/features/customers', title: 'Customers', text: 'A customer profile beside each chat, looked up from your own system.'},
    ],
  },
  {
    title: 'Operations',
    entries: [
      {to: '/operations/deployment-docker', title: 'Docker deployment', text: 'Run it in production with Docker Compose.'},
      {to: '/operations/configuration-reference', title: 'Configuration', text: 'Every environment variable.'},
      {to: '/operations/database-backup', title: 'Backup and restore', text: 'What a server keeps, and the scripts that copy it back.'},
      {to: '/operations/air-gapped-deploy', title: 'Air-gapped hosts', text: 'Install on a server with no route to a registry.'},
      {to: '/operations/demo-mode', title: 'Demo mode', text: 'A read-only showcase of the dashboard.'},
    ],
  },
  {
    title: 'Architecture',
    entries: [
      {to: '/architecture/system-architecture', title: 'System architecture', text: 'How the API, worker, dashboard and engines fit together.'},
      {to: '/architecture/database-design', title: 'Database design', text: 'The PostgreSQL schema behind Prisma.'},
      {to: '/architecture/engine-abstraction', title: 'Engine abstraction', text: 'How a WhatsApp client library plugs in.'},
    ],
  },
  {
    title: 'Project',
    entries: [
      {to: '/getting-started/project-overview', title: 'Project overview', text: 'What MultiWA is, what it is not, and how it is built.'},
      {to: '/operations/development', title: 'Development', text: 'Run MultiWA from source and send a pull request.'},
      {to: '/operations/releasing-and-distribution', title: 'Releases', text: 'How versions, images and packages are published.'},
    ],
  },
];

const FIRST_MESSAGE = `curl -X POST http://localhost:3333/api/v1/messages/text \\
  -H "x-api-key: YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "profileId": "YOUR_PROFILE_ID",
    "to": "6281234567890",
    "text": "Hello from MultiWA!"
  }'`;

const slug = (title: string) => `group-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

function EntryLink({to, title, text}: Entry) {
  return (
    <Link className={styles.entry} to={to}>
      <span className={styles.entryTitle}>
        {title}
        <svg
          className={styles.entryArrow}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true">
          <path d="M5 12h14m-7-7 7 7-7 7" />
        </svg>
      </span>
      <span className={styles.entryText}>{text}</span>
    </Link>
  );
}

export default function Home(): ReactNode {
  const searchPage = useBaseUrl('/search');
  return (
    <Layout
      title="Documentation"
      description="Run MultiWA, the self-hosted WhatsApp API gateway with a built-in team inbox, and build on its REST API, webhooks and SDKs.">
      <main className={styles.page}>
        <header className={styles.head}>
          <Heading as="h1" className={styles.title}>
            MultiWA documentation
          </Heading>
          <p className={styles.lead}>
            Run MultiWA on your own server, link your WhatsApp numbers, and build on its REST API, webhooks and SDKs.
          </p>
          <form className={styles.search} action={searchPage} role="search">
            <label htmlFor="docs-search" className={styles.visuallyHidden}>
              Search the documentation
            </label>
            <svg
              className={styles.searchIcon}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true">
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <input id="docs-search" name="q" type="search" placeholder="Search the docs" />
            <button type="submit">Search</button>
          </form>
        </header>

        <section className={styles.start} aria-labelledby="start-here">
          <div className={styles.startSteps}>
            <Heading as="h2" id="start-here" className={styles.blockTitle}>
              Start here
            </Heading>
            <ol className={styles.steps}>
              {START.map((entry) => (
                <li key={entry.to}>
                  <EntryLink {...entry} />
                </li>
              ))}
            </ol>
          </div>
          <div className={styles.sample}>
            <CodeBlock language="bash" title="Your first message">
              {FIRST_MESSAGE}
            </CodeBlock>
            <p className={styles.sampleNote}>
              <code>GET /api/v1/profiles</code> lists your numbers and their IDs.
            </p>
          </div>
        </section>

        <div className={styles.groups}>
          {GROUPS.map((group) => (
            <section key={group.title} aria-labelledby={slug(group.title)}>
              <Heading as="h2" id={slug(group.title)} className={styles.groupTitle}>
                {group.title}
              </Heading>
              <ul className={styles.list}>
                {group.entries.map((entry) => (
                  <li key={entry.to}>
                    <EntryLink {...entry} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <p className={styles.note}>
          MultiWA is not affiliated with WhatsApp or Meta. It connects through WhatsApp Web, and WhatsApp can block or log
          out numbers that break its terms. <Link to="/intro">Read the warning in full</Link>.
        </p>
      </main>
    </Layout>
  );
}
