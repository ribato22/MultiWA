// MultiWA Gateway API - its version
// apps/api/src/version.ts

import { createRequire } from 'module';

/** apps/api/package.json's version, one level up from src/ and from dist/ alike: a release sets it with the root's. */
export const API_VERSION: string = (() => {
  try {
    return (createRequire(__filename)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
})();
