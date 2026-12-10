# MultiWA docs site

The Docusaurus site published at <https://ribato22.github.io/MultiWA/docs/>.

`docs/` is the source of every page that has one: `node scripts/sync-docsite.mjs` (from the repository root) writes
them into `docs-site/docs/`, and CI fails when the copies drift. Edit `docs/`, not the copies.

```bash
npm ci
npm start                 # live preview at http://localhost:3000/MultiWA/docs/
npm run build && npm run serve
```

The landing page at `/MultiWA/` is `landing/`; `.github/workflows/docs-deploy.yml` publishes both.
