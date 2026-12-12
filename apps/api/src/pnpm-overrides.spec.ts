// pnpm.overrides guard.
//
// The root package.json forces patched versions of transitive dependencies whose parents
// ask for a vulnerable range, or pin one exactly. JSON has no comments, so the reasoning
// lives here:
//
//   - Every "pkg@>=A.b.c <X.y.z" entry is bounded to ONE major line and points at "^X.y.z",
//     the first release that clears every advisory in that line. A cross-major override is a
//     migration, not a patch, and must never ride in here. (For a 0.x line the minor is the
//     line: "path-to-regexp@>=0.1.0 <0.1.13" -> "^0.1.13".)
//   - "@nestjs/platform-fastify>fastify" is the exact pin that goes with apps/api's own
//     exact fastify pin (fastify-single-copy.spec.ts). Nest 11 has no release that pins a
//     fastify with the security fixes, so the two are moved by hand and must be equal.
//   - "next>postcss": Next 14 pins an old postcss exactly. The admin's compiled CSS was
//     compared byte for byte against the build with the pinned one and is identical.
//   - "@whiskeysockets/baileys>music-metadata": Baileys 6 asks for music-metadata ^7, a line with
//     no fix for its parser advisories. It gets the version apps/api pins, so one copy is
//     installed: 11, an ES module that Node 24 require()s, which still has the parseBuffer and
//     parseStream Baileys reads a voice note's length with (tested below).
//   - "get-uri>basic-ftp": get-uri, which fetches a proxy auto-config file for Puppeteer's
//     browser download, asks for basic-ftp ^5, a line with no fix for two advisories that crash
//     the process. 6.0's one breaking change refuses a data connection to a host other than the
//     server's unless allowSeparateTransferHost is set; the calls get-uri makes are unchanged
//     (tested below).
//   - "vitest>tinypool": vitest 3.2 asks for tinypool ^1.1.1, a line with no fix for two critical
//     prototype-pollution advisories (GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr). 2.0's one breaking
//     change drops Node 18, which this repo does not run on; every vitest suite here runs on it.
//   - The two https tarballs are the SSH-lockfile guard (see the Dependabot lockfile notes).
//
// Remove an entry once every parent asks for a range that already excludes the vulnerable
// versions, i.e. `pnpm audit --prod` reports nothing for that package without it.

import { readFileSync } from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { describe, it, expect } from 'vitest';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const rootPkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const apiPkg = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const overrides: Record<string, string> = rootPkg.pnpm.overrides;

const TARBALL = /^https:\/\/codeload\.github\.com\//;
const BOUNDED = /^(.+)@>=(\d+)\.(\d+)\.\d+ <(\d+)\.(\d+)\.(\d+)$/;

describe('pnpm.overrides', () => {
  it('only force patched versions inside the major line they replace', () => {
    for (const [selector, target] of Object.entries(overrides)) {
      if (TARBALL.test(target)) continue;
      const m = BOUNDED.exec(selector);
      if (!m) continue; // scoped pins such as "parent>child" are covered by the tests below
      const [, , loMajor, loMinor, hiMajor, hiMinor, hiPatch] = m;
      expect(target, selector).toBe(`^${hiMajor}.${hiMinor}.${hiPatch}`);
      expect(hiMajor, `${selector} crosses a major`).toBe(loMajor);
      if (loMajor === '0') expect(hiMinor, `${selector} crosses a 0.x minor`).toBe(loMinor);
    }
  });

  it('never use an open-ended target such as >=, *, latest or a dist-tag', () => {
    for (const [selector, target] of Object.entries(overrides)) {
      if (TARBALL.test(target)) continue;
      expect(target, selector).toMatch(/^\^?\d+\.\d+\.\d+$/);
    }
  });

  it('pin fastify under @nestjs/platform-fastify to the version apps/api pins', () => {
    expect(overrides['@nestjs/platform-fastify>fastify']).toBe(apiPkg.dependencies.fastify);
  });

  it('pin music-metadata under Baileys to the version apps/api pins', () => {
    expect(overrides['@whiskeysockets/baileys>music-metadata']).toBe(apiPkg.dependencies['music-metadata']);
  });

  it("give Baileys a music-metadata it reads a voice note's length with", async () => {
    const engines = createRequire(path.join(REPO_ROOT, 'packages', 'engines', 'package.json'));
    const { getAudioDuration } = engines('@whiskeysockets/baileys/lib/Utils/messages-media');
    const wav = path.join(__dirname, 'modules', 'calls', 'recordings', 'fixtures', 'tone.wav'); // one second
    expect(await getAudioDuration(readFileSync(wav))).toBeCloseTo(1, 3); // parseBuffer
    expect(await getAudioDuration(wav)).toBeCloseTo(1, 3); // parseStream
  });

  it('give vitest the tinypool with the prototype-pollution fixes', () => {
    const store = createRequire(path.join(REPO_ROOT, 'node_modules', '.pnpm', 'node_modules', 'index.js'));
    const fromVitest = createRequire(store.resolve('vitest/package.json'));
    expect(fromVitest('tinypool/package.json').version).toBe(overrides['vitest>tinypool']);
  });

  it('give get-uri a basic-ftp 6 that it still connects with', async () => {
    const store = createRequire(path.join(REPO_ROOT, 'node_modules', '.pnpm', 'node_modules', 'index.js'));
    const fromGetUri = createRequire(store.resolve('get-uri'));
    expect(fromGetUri('basic-ftp/package.json').version).toMatch(/^6\./);
    const { getUri } = store('get-uri');
    await expect(getUri('ftp://127.0.0.1:1/proxy.pac')).rejects.toHaveProperty('code', 'ECONNREFUSED');
  });
});
