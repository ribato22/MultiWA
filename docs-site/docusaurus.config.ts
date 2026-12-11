import {readFileSync} from 'node:fs';
import type {PrismTheme} from 'prism-react-renderer';
import type {Config} from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';

// A dark code theme in both colour modes, matching the landing page's code panels.
// Every token colour keeps at least 4.5:1 against either background.
const codeTheme: PrismTheme = {
  plain: {color: '#e2e8f0', backgroundColor: '#0f172a'},
  styles: [
    {types: ['comment', 'prolog', 'doctype', 'cdata'], style: {color: '#94a3b8'}},
    {types: ['punctuation', 'operator'], style: {color: '#cbd5e1'}},
    {types: ['keyword', 'atrule', 'important', 'selector', 'builtin'], style: {color: '#93c5fd'}},
    {types: ['string', 'char', 'attr-value', 'regex', 'inserted', 'url'], style: {color: '#86efac'}},
    {types: ['function', 'class-name', 'tag'], style: {color: '#c4b5fd'}},
    {types: ['number', 'boolean', 'constant', 'symbol', 'variable'], style: {color: '#fcd34d'}},
    {types: ['property', 'attr-name'], style: {color: '#7dd3fc'}},
    {types: ['deleted'], style: {color: '#fca5a5'}},
  ],
};

// In dark mode the page is #0b1220, so code blocks sit one surface step above it.
const darkCodeTheme: PrismTheme = {...codeTheme, plain: {...codeTheme.plain, backgroundColor: '#162036'}};

// The website at the root of the same Pages site. Docusaurus would put its baseUrl
// (/MultiWA/docs/) in front of the path, and mark an href with an external-link icon.
const website = {to: 'pathname:///MultiWA/', label: 'Website', target: '_self', autoAddBaseUrl: false};

const config: Config = {
  title: 'MultiWA',
  tagline: 'Self-hosted WhatsApp API gateway with a built-in team inbox',
  favicon: 'img/favicon.ico',

  future: {
    v4: true,
  },

  url: 'https://ribato22.github.io',
  baseUrl: '/MultiWA/docs/',

  organizationName: 'ribato22',
  projectName: 'MultiWA',
  deploymentBranch: 'gh-pages',
  trailingSlash: false,

  // A broken link fails the build (and the deploy) instead of shipping.
  onBrokenLinks: 'throw',
  markdown: {
    // ```mermaid blocks render as diagrams here, and on GitHub from the same docs/ source.
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: 'throw',
    },
  },

  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  presets: [
    [
      'classic',
      {
        docs: {
          sidebarPath: './sidebars.ts',
          editUrl: 'https://github.com/ribato22/MultiWA/tree/main/docs-site/',
          routeBasePath: '/',
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
      } satisfies Preset.Options,
    ],
  ],

  // Pointing at a box in a diagram picks out its lines.
  clientModules: ['./src/diagrams.ts'],

  themes: [
    '@docusaurus/theme-mermaid',
    [
      '@easyops-cn/docusaurus-search-local',
      {
        // The index is built with the site: no search service, no account.
        hashed: true,
        indexBlog: false,
        docsRouteBasePath: '/',
        language: ['en'],
      },
    ],
  ],

  themeConfig: {
    // The landing's card (docs-deploy.yml copies it to the site root), so both share one image.
    image: 'https://ribato22.github.io/MultiWA/social-card.png',
    colorMode: {
      defaultMode: 'light',
      respectPrefersColorScheme: true,
    },
    navbar: {
      title: 'MultiWA',
      logo: {
        alt: 'MultiWA logo',
        src: 'img/logo-96.webp',
        width: 28,
        height: 28,
      },
      items: [
        {
          type: 'docSidebar',
          sidebarId: 'docsSidebar',
          position: 'left',
          label: 'Docs',
        },
        {
          to: '/api/api-specification',
          label: 'API',
          position: 'left',
        },
        {...website, position: 'right'},
        {
          href: 'https://github.com/ribato22/MultiWA/blob/main/CHANGELOG.md',
          label: 'Changelog',
          position: 'right',
        },
        {
          href: 'https://github.com/ribato22/MultiWA',
          label: 'GitHub',
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'light',
      links: [
        {
          title: 'Documentation',
          items: [
            {label: 'Quick start', to: '/getting-started/quick-start'},
            {label: 'API reference', to: '/api/api-specification'},
            {label: 'Docker deployment', to: '/operations/deployment-docker'},
          ],
        },
        {
          title: 'Community',
          items: [
            {label: 'GitHub Discussions', href: 'https://github.com/ribato22/MultiWA/discussions'},
            {label: 'Report a bug', href: 'https://github.com/ribato22/MultiWA/issues/new?template=bug_report.yml'},
          ],
        },
        {
          title: 'More',
          items: [
            website,
            {label: 'GitHub', href: 'https://github.com/ribato22/MultiWA'},
            {label: 'Changelog', href: 'https://github.com/ribato22/MultiWA/blob/main/CHANGELOG.md'},
            {label: 'Dev.to', href: 'https://dev.to/ribato/building-multiwa-an-open-source-self-hosted-whatsapp-api-gateway-2me1'},
          ],
        },
      ],
      copyright: `© ${new Date().getFullYear()} MultiWA contributors · MIT License · Not affiliated with WhatsApp or Meta.`,
    },
    mermaid: {
      // src/css/mermaid.css colours every diagram from the page's --mw-dg-* variables, so it follows the colour
      // mode; Mermaid's own themes only fill in what that file leaves alone.
      theme: {light: 'neutral', dark: 'dark'},
      options: {
        fontFamily: "'Inter', ui-sans-serif, system-ui, sans-serif",
        themeCSS: readFileSync(new URL('./src/css/mermaid.css', import.meta.url), 'utf8'),
        // ELK (@mermaid-js/layout-elk) routes every line in straight runs with rounded corners, where the default
        // layout draws long curves that cross. Only this site uses it: GitHub draws the same docs/ sources with its own.
        layout: 'elk',
        elk: {nodePlacementStrategy: 'NETWORK_SIMPLEX', considerModelOrder: 'NODES_AND_EDGES'},
        flowchart: {padding: 14, nodeSpacing: 36, rankSpacing: 52, curve: 'rounded'},
        // Wider entities give the lines that meet one box room to land apart.
        er: {minEntityWidth: 170},
        sequence: {mirrorActors: false, actorMargin: 48, messageMargin: 38, noteMargin: 12},
      },
    },
    prism: {
      theme: codeTheme,
      darkTheme: darkCodeTheme,
      additionalLanguages: ['bash', 'json', 'python', 'php', 'yaml', 'docker'],
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
