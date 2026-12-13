// One version for a whole release (docs/release-checklist.md): the root and every workspace package, the Python SDK's
// pyproject.toml and __version__, and the newest released section of both changelogs. The GitHub release, the images
// and the SDK tags all take it, so a file the release bump missed ships under the old version, or with no notes.
// (The PHP SDK takes its version from its git tag, unless composer.json names one, and the README badge from the latest
// GitHub release.)
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = path.join(__dirname, '..', '..', '..');
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
const first = (file: string, pattern: RegExp) => read(file).match(pattern)?.[1];

function versions(): Record<string, string | undefined> {
  const found: Record<string, string | undefined> = { 'package.json': JSON.parse(read('package.json')).version };
  for (const dir of ['apps', 'packages']) {
    for (const name of readdirSync(path.join(ROOT, dir))) {
      const file = `${dir}/${name}/package.json`;
      if (existsSync(path.join(ROOT, file))) found[file] = JSON.parse(read(file)).version;
    }
  }
  found['packages/sdk-python/pyproject.toml'] = first('packages/sdk-python/pyproject.toml', /^version = "([^"]+)"$/m);
  found['packages/sdk-python/multiwa/__init__.py'] = first('packages/sdk-python/multiwa/__init__.py', /^__version__ = "([^"]+)"$/m);
  for (const file of ['CHANGELOG.md', 'packages/sdk-python/CHANGELOG.md']) found[file] = first(file, /^## \[(\d[^\]]*)\]/m);
  const composer = JSON.parse(read('packages/sdk-php/composer.json'));
  if (composer.version !== undefined) found['packages/sdk-php/composer.json'] = composer.version; // best left out
  return found;
}

describe('the release version', () => {
  it('is the same in every package, the Python SDK and the newest section of each changelog', () => {
    const found = versions();
    const version = found['package.json'];
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Object.keys(found).length).toBeGreaterThan(12); // the workspace was found
    expect(found).toEqual(Object.fromEntries(Object.keys(found).map((file) => [file, version])));
  });
});
