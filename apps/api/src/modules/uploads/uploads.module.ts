// MultiWA Gateway - Uploads Module (Config-driven Storage)
// apps/api/src/modules/uploads/uploads.module.ts

import { Module } from '@nestjs/common';
import { UploadsController } from './uploads.controller';
import { MediaFileController } from './media-file.controller';
import { UploadsService } from './uploads.service';
import { STORAGE_ADAPTER } from './storage.interface';
import { LocalStorageAdapter } from './local-storage.adapter';
import { S3StorageAdapter } from './s3-storage.adapter';
import { apiBaseUrl, storageEnv } from '@multiwa/engine-runtime';

/**
 * Factory provider for storage adapter.
 * Reads the storage in effect (storageEnv: Settings → Storage when it is saved there and can be used, else
 * STORAGE_TYPE and S3_*), as main.ts loaded it at start, and creates the appropriate adapter.
 * - 'local' → LocalStorageAdapter (saves to STORAGE_PATH directory)
 * - 's3'    → S3StorageAdapter (an S3-compatible store of the operator's own)
 */
const StorageAdapterProvider = {
  provide: STORAGE_ADAPTER,
  useFactory: () => {
    const env = storageEnv();
    // `|| default`, not `?? default`: STORAGE_TYPE= or STORAGE_PATH= (empty — a compose `${VAR}` that expands to
    // nothing) gets the default too. An empty storage path is the dangerous one: LocalStorageAdapter does
    // resolve(storagePath), and resolve('') is the process CWD, so uploads would be written into, and served out of,
    // the application directory.
    const storageType = env.STORAGE_TYPE || 'local';

    if (storageType === 's3') {
      // The store is the operator's own (MultiWA bundles none), so there is no default address or key to fall back
      // on: a missing one stops the start, naming it.
      const required = (key: string): string => {
        const value = env[key];
        if (!value) throw new Error(`STORAGE_TYPE=s3 needs ${key}`);
        return value;
      };
      return new S3StorageAdapter({
        endpoint: required('S3_ENDPOINT'),
        region: env.S3_REGION || 'us-east-1',
        accessKeyId: required('S3_ACCESS_KEY'),
        secretAccessKey: required('S3_SECRET_KEY'),
        bucket: env.S3_BUCKET || 'multiwa-media',
        publicUrl: env.S3_PUBLIC_URL,
      });
    }

    // Default: local filesystem storage. Its links sit under this API's own base URL, /api/v1 included, where
    // MediaFileController serves them, and where a send of one fetches it (outbound-media.ts reads the same base).
    const storagePath = env.STORAGE_PATH || './media';
    return new LocalStorageAdapter(storagePath, apiBaseUrl());
  },
};

@Module({
  // MediaFileController is separate because it must NOT carry UploadsController's
  // class-level auth guard: whatsapp-web.js fetches the media URL with no
  // credentials. See the comment at the top of that file.
  controllers: [UploadsController, MediaFileController],
  providers: [StorageAdapterProvider, UploadsService],
  exports: [UploadsService, STORAGE_ADAPTER],
})
export class UploadsModule {}
