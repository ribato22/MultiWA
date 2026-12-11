// MultiWA Gateway - Uploads Module (Config-driven Storage)
// apps/api/src/modules/uploads/uploads.module.ts

import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { UploadsController } from './uploads.controller';
import { MediaFileController } from './media-file.controller';
import { UploadsService } from './uploads.service';
import { STORAGE_ADAPTER } from './storage.interface';
import { LocalStorageAdapter } from './local-storage.adapter';
import { S3StorageAdapter } from './s3-storage.adapter';
import { apiBaseUrl } from '@multiwa/engine-runtime';

/**
 * Factory provider for storage adapter.
 * Reads STORAGE_TYPE from environment and creates the appropriate adapter.
 * - 'local' → LocalStorageAdapter (saves to STORAGE_PATH directory)
 * - 's3'    → S3StorageAdapter (an S3-compatible store of the operator's own)
 */
const StorageAdapterProvider = {
  provide: STORAGE_ADAPTER,
  inject: [ConfigService],
  useFactory: (config: ConfigService) => {
    // `|| default` as well as the ConfigService default: that default only applies to a
    // MISSING key, so STORAGE_TYPE= or STORAGE_PATH= (empty — a compose `${VAR}` that
    // expands to nothing) survives it. An empty storage path is the dangerous one:
    // LocalStorageAdapter does resolve(storagePath), and resolve('') is the process CWD,
    // so uploads would be written into, and served out of, the application directory.
    const storageType = config.get('STORAGE_TYPE', 'local') || 'local';

    if (storageType === 's3') {
      // The store is the operator's own (MultiWA bundles none), so there is no default address or key to fall back
      // on: a missing one stops the start, naming it.
      const required = (key: string): string => {
        const value = config.get(key);
        if (!value) throw new Error(`STORAGE_TYPE=s3 needs ${key}`);
        return value;
      };
      return new S3StorageAdapter({
        endpoint: required('S3_ENDPOINT'),
        region: config.get('S3_REGION', 'us-east-1') || 'us-east-1',
        accessKeyId: required('S3_ACCESS_KEY'),
        secretAccessKey: required('S3_SECRET_KEY'),
        bucket: config.get('S3_BUCKET', 'multiwa-media') || 'multiwa-media',
        publicUrl: config.get('S3_PUBLIC_URL'),
      });
    }

    // Default: local filesystem storage. Its links sit under this API's own base URL, /api/v1 included, where
    // MediaFileController serves them, and where a send of one fetches it (outbound-media.ts reads the same base).
    const storagePath = config.get('STORAGE_PATH', './media') || './media';
    return new LocalStorageAdapter(storagePath, apiBaseUrl());
  },
};

@Module({
  imports: [ConfigModule],
  // MediaFileController is separate because it must NOT carry UploadsController's
  // class-level auth guard: whatsapp-web.js fetches the media URL with no
  // credentials. See the comment at the top of that file.
  controllers: [UploadsController, MediaFileController],
  providers: [StorageAdapterProvider, UploadsService],
  exports: [UploadsService, STORAGE_ADAPTER],
})
export class UploadsModule {}
