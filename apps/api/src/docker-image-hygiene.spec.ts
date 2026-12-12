// Docker image hygiene meta-test: no Chrome download, no .env in the build context.
//
// 1. Unused Chrome. The engine drives the system Chromium (the runners set
//    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium), but puppeteer — a dependency of
//    whatsapp-web.js — downloads its own Chrome for Testing into /root/.cache/puppeteer
//    during `pnpm install`, unless PUPPETEER_SKIP_DOWNLOAD is set. The Dockerfiles set
//    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD instead (the pre-v20 name, which puppeteer 24
//    ignores), and only AFTER the install. So the api and worker images each carried
//    ~626 MB of Chrome that nothing launched.
//
// 2. .env in the build context. `COPY . .` (and `COPY packages/database`) copy whatever the
//    build context holds, so a developer's local packages/database/.env could be baked into
//    an image built on their machine. CI is safe (.env is never committed); a local build is
//    not, unless .dockerignore keeps the file out.
//
// Rule 1 is uniform on purpose: EVERY stage that runs `pnpm install` sets the flag first,
// including docker/Dockerfile.admin, which installs no puppeteer today. That way the guard
// needs no list of which --filter pulls in which package.

import { existsSync, readFileSync, readdirSync } from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { readCompose } from './testing/compose';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const PNPM_INSTALL = /\bpnpm\s+(?:install|i)\b/;

/** Every docker/Dockerfile.*, command lines only (comments discuss the flag without running it). */
function dockerfiles(): { name: string; lines: { line: string; no: number }[] }[] {
  const names = readdirSync(path.join(REPO_ROOT, 'docker'))
    .filter((f) => f.startsWith('Dockerfile'))
    .map((f) => `docker/${f}`);
  return names.map((name) => ({
    name,
    lines: readFileSync(path.join(REPO_ROOT, name), 'utf8')
      .split('\n')
      .map((line, i) => ({ line, no: i + 1 }))
      .filter(({ line }) => !line.trimStart().startsWith('#')),
  }));
}

describe('Dockerfiles do not download a Chrome nobody launches', () => {
  it('finds pnpm installs to check (otherwise this guard is vacuous)', () => {
    const installs = dockerfiles().flatMap(({ lines }) => lines.filter(({ line }) => PNPM_INSTALL.test(line)));
    expect(installs.length).toBeGreaterThan(0);
  });

  it('sets PUPPETEER_SKIP_DOWNLOAD=true before every pnpm install, in every stage', () => {
    const offenders: string[] = [];
    for (const { name, lines } of dockerfiles()) {
      let skipSet = false;
      for (const { line, no } of lines) {
        if (/^\s*FROM\s/i.test(line)) skipSet = false; // every stage starts empty
        if (/^\s*ENV\b.*\bPUPPETEER_SKIP_DOWNLOAD[=\s]+"?true"?(\s|$)/i.test(line)) skipSet = true;
        if (PNPM_INSTALL.test(line) && !skipSet) {
          offenders.push(`${name}:${no}: pnpm install before this stage sets ENV PUPPETEER_SKIP_DOWNLOAD=true`);
        }
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('does not use the dead pre-v20 PUPPETEER_SKIP_CHROMIUM_DOWNLOAD (puppeteer 24 ignores it)', () => {
    const offenders: string[] = [];
    for (const { name, lines } of dockerfiles()) {
      for (const { line, no } of lines) {
        if (line.includes('PUPPETEER_SKIP_CHROMIUM_DOWNLOAD')) {
          offenders.push(`${name}:${no}: PUPPETEER_SKIP_CHROMIUM_DOWNLOAD does nothing — use PUPPETEER_SKIP_DOWNLOAD`);
        }
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });
});

// 3. A build step that ignores its failure (`|| true`) shipped images with a half-built package, or with a
//    fallback that copied TypeScript sources into dist. And the quick start once built from a second, root
//    Dockerfile that drifted from these; every compose file that builds builds from docker/ now. The other two run the
//    release images (compose-release-images.spec.ts).
describe('Images build from docker/ and stop at a failed step', () => {
  it('no step ignores its own failure with `|| true`', () => {
    const offenders = dockerfiles().flatMap(({ name, lines }) =>
      lines.filter(({ line }) => /\|\|\s*true\b/.test(line)).map(({ line, no }) => `${name}:${no}: ${line.trim()}`),
    );
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it.each(['docker-compose.build.yml', 'docker-compose.dev.yml'])(
    '%s builds from Dockerfiles in docker/',
    (file) => {
      const named = [...readCompose(file).matchAll(/^\s*dockerfile:\s*(\S+)/gm)].map((m) => m[1]);
      expect(named.length, `${file} builds nothing`).toBeGreaterThan(0);
      for (const f of named) {
        expect(f, file).toMatch(/^docker\/Dockerfile\.\w+$/);
        expect(existsSync(path.join(REPO_ROOT, f)), `${file}: ${f}`).toBe(true);
      }
    },
  );
});

// 4. Root. The images ran their processes as root, so a hole in the app or in Chromium was a hole as root in the
//    container, with write access to every file in it. The api and the worker start as root only to give `node` their
//    volumes (docker/drop-root.sh); the admin writes nothing outside .next/cache and runs as `node` from the start.
describe('Images run their process as the node user', () => {
  const lastStage = (name: string) => {
    const lines = dockerfiles().find((f) => f.name === name)!.lines.map(({ line }) => line);
    return lines.slice(lines.map((l) => /^\s*FROM\s/i.test(l)).lastIndexOf(true)).join('\n');
  };

  it.each(['docker/Dockerfile.api', 'docker/Dockerfile.worker'])('%s drops root in its entrypoint', (name) => {
    expect(lastStage(name)).toMatch(/^ENTRYPOINT \["\/usr\/local\/bin\/drop-root\.sh"\]$/m);
    expect(lastStage(name)).not.toMatch(/^USER /m);
  });

  it('docker/Dockerfile.admin runs as node', () => {
    expect(lastStage('docker/Dockerfile.admin')).toMatch(/^USER node$/m);
  });

  it('drop-root.sh hands node what it does not own yet, then runs the command as node', () => {
    const script = readFileSync(path.join(REPO_ROOT, 'docker/drop-root.sh'), 'utf8');
    // On every start, not only the first: an older image started after a rollback writes files as root. `-h` changes
    // a symlink itself, never what it points to. docker/drop-root.test.sh runs the script in the image.
    expect(script).toContain('find "$dir" \\( ! -user node -o ! -group node \\) -exec chown -h node:node {} +');
    expect(script).not.toMatch(/chown -R/);
    expect(script).toMatch(/exec setpriv --reuid=node --regid=node --init-groups -- "\$@"/);
  });
});

describe('.dockerignore keeps env files out of images', () => {
  // Docker: the last matching line wins, so order matters.
  const rules = readFileSync(path.join(REPO_ROOT, '.dockerignore'), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

  it('excludes .env and .env.* at every depth', () => {
    expect(rules, 'a local .env would be COPYed into the image').toContain('**/.env');
    expect(rules, 'a local .env.local / .env.production would be COPYed into the image').toContain('**/.env.*');
  });

  it('re-includes the .env.example template, after the exclusion', () => {
    expect(rules).toContain('!**/.env.example');
    expect(rules.indexOf('!**/.env.example'), 'the re-include must come after **/.env.*').toBeGreaterThan(
      rules.indexOf('**/.env.*'),
    );
  });
});

// The images run without a compose file too (docker run, another orchestrator): they set what the code reads.
describe('Images set the variables their code reads', () => {
  const env = (file: string) => readFileSync(path.join(REPO_ROOT, 'docker', file), 'utf8');

  it.each(['Dockerfile.api', 'Dockerfile.worker'])('%s keeps the sessions in /data/sessions, under the name the code reads', (file) => {
    expect(env(file)).toMatch(/^ENV SESSIONS_DIR=\/data\/sessions$/m);
    expect(env(file), 'SESSIONS_PATH is read by nothing').not.toContain('SESSIONS_PATH');
  });

  it('Dockerfile.api listens on the port it exposes', () => {
    const port = env('Dockerfile.api').match(/^EXPOSE (\d+)$/m)?.[1];
    expect(port).toBeDefined();
    expect(env('Dockerfile.api')).toMatch(new RegExp(`^ENV API_PORT=${port}$`, 'm'));
  });
});
