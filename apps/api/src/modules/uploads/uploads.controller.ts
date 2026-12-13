// MultiWA Gateway - Upload Controller
// apps/api/src/modules/uploads/uploads.controller.ts

import { Controller, Post, UseGuards, Req, BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiConsumes, ApiBearerAuth, ApiSecurity, ApiBody } from '@nestjs/swagger';
import { FastifyRequest } from 'fastify';
import { UploadsService } from './uploads.service';
import { JwtOrApiKeyGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequireScope } from '../auth/decorators/require-scope.decorator';
import { AGENT_ROLES } from '../auth/roles';
import { ApiAuthErrors, ApiValidationError } from '../../common/decorators/api-responses';
import { readUpload } from '../../common/multipart';

const MB = 1024 * 1024;
const MAX_FILE_SIZES: Record<string, number> = { image: 16 * MB, video: 16 * MB, audio: 16 * MB, document: 20 * MB };
const MAX_UPLOAD_BYTES = Math.max(...Object.values(MAX_FILE_SIZES));

const ALLOWED_MIMES: Record<string, string[]> = {
  'image': ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
  'video': ['video/mp4', 'video/quicktime', 'video/webm'],
  'audio': ['audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm'],
  'document': [
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'text/plain',
    'application/zip',
  ],
};

@ApiTags('Uploads')
@Controller('uploads')
@UseGuards(JwtOrApiKeyGuard)
@ApiBearerAuth()
@ApiSecurity('api-key')
@ApiAuthErrors()
export class UploadsController {
  constructor(private readonly uploadsService: UploadsService) {}

  @Post('media')
  @Roles(...AGENT_ROLES)
  @RequireScope('messages:write') // media to send
  @ApiOperation({
    summary: 'Upload media file to S3/MinIO',
    description:
      'Accepts a single multipart/form-data file and stores it in object storage. The MIME type is validated against the allowed image, video, audio, and document types (400 otherwise), and the size against per-category limits: 16 MB for image, video and audio, 20 MB for documents (413 past it). Returns the public URL, storage key, size, and detected file type.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
      },
    },
  })
  @ApiValidationError()
  async uploadMedia(@Req() request: FastifyRequest) {
    // A malformed body is a 400 (it was a 500), and the rest of a file past the largest limit is read off the wire, so
    // the next request on the same connection is still answered.
    const { buffer, mimetype: mimeType, filename } = await readUpload(request, MAX_UPLOAD_BYTES);
    const fileType = this.getFileCategory(mimeType);
    if (!fileType) {
      throw new BadRequestException(`Unsupported file type: ${mimeType}. Allowed: images, videos, audio, documents`);
    }
    if (buffer.length > MAX_FILE_SIZES[fileType]) {
      throw new PayloadTooLargeException(`File too large: ${fileType} files must be at most ${MAX_FILE_SIZES[fileType] / MB} MB`);
    }

    const result = await this.uploadsService.uploadFile(
      buffer,
      filename,
      mimeType,
      fileType,
    );

    return {
      success: true,
      data: {
        url: result.url,
        key: result.key,
        size: result.size,
        filename,
        mimeType,
        type: this.uploadsService.getFileType(mimeType),
      },
    };
  }

  private getFileCategory(mimeType: string): string | null {
    for (const [category, mimes] of Object.entries(ALLOWED_MIMES)) {
      if (mimes.includes(mimeType)) {
        return category;
      }
    }
    // Fallback: check by prefix
    if (mimeType.startsWith('image/')) return 'image';
    if (mimeType.startsWith('video/')) return 'video';
    if (mimeType.startsWith('audio/')) return 'audio';
    return null;
  }
}
