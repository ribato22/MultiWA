// MultiWA Gateway API - secrets at rest
// apps/api/src/common/crypto/secret-box.ts
//
// The helpers live in @multiwa/engine-runtime, where the worker reads the saved storage settings with them too.
export { decrypt, encrypt, getEncryptionKey } from '@multiwa/engine-runtime';
