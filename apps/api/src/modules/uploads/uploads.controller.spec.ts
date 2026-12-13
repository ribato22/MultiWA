// POST /uploads/media: which files it takes, where it stores them, and the answer when it will not. request.file() is
// stubbed; common/multipart.upload.spec.ts reads real multipart bodies.
import { describe, it, expect, vi } from 'vitest';
import type { HttpException } from '@nestjs/common';
import { UploadsController } from './uploads.controller';
import { UploadsService } from './uploads.service';

const MB = 1024 * 1024;

function setup(mimetype: string, buffer = Buffer.from('bytes'), filename = 'file') {
  const storage = {
    upload: vi.fn(async (body: Buffer, key: string) => ({ url: `https://cdn.example.com/${key}`, key, size: body.length })),
    getUrl: vi.fn(),
  };
  const request = { file: vi.fn(async () => ({ mimetype, filename, toBuffer: async () => buffer })), raw: { resume: vi.fn() } };
  const upload = () => new UploadsController(new UploadsService(storage)).uploadMedia(request as never);
  return { storage, request, upload };
}

const failure = (call: Promise<unknown>) => call.then(() => 'no failure', (e: HttpException) => [e.getStatus(), e.message]);

describe('POST /uploads/media', () => {
  it('stores an image in its folder, under its type, and answers what it stored', async () => {
    const { storage, request, upload } = setup('image/png', Buffer.from('PNG'), 'cat.png');
    const { data } = await upload();
    expect(storage.upload).toHaveBeenCalledWith(Buffer.from('PNG'), data.key, 'image/png');
    expect(data).toEqual({ url: `https://cdn.example.com/${data.key}`, key: expect.stringMatching(/^image\/[0-9a-f-]{36}\.png$/), size: 3, filename: 'cat.png', mimeType: 'image/png', type: 'IMAGE' });
    // The reader stops at the largest limit, a document's.
    expect(request.file).toHaveBeenCalledWith({ limits: expect.objectContaining({ fileSize: 20 * MB, files: 1 }) });
  });

  it('takes a type its prefix names: a phone photo is an image', async () => {
    const { data } = await setup('image/heic').upload();
    expect([data.key.split('/')[0], data.type]).toEqual(['image', 'IMAGE']);
    expect((await setup('audio/aac').upload()).data.type).toBe('AUDIO');
  });

  it('answers 400 for a type outside images, video, audio and documents, and stores nothing', async () => {
    const { storage, upload } = setup('application/x-msdownload');
    expect(await failure(upload())).toEqual([400, 'Unsupported file type: application/x-msdownload. Allowed: images, videos, audio, documents']);
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it('answers 413 for an image over 16 MB, and stores nothing', async () => {
    const { storage, upload } = setup('image/png', Buffer.alloc(16 * MB + 1));
    expect(await failure(upload())).toEqual([413, 'File too large: image files must be at most 16 MB']);
    expect(storage.upload).not.toHaveBeenCalled();
    expect(await failure(setup('video/mp4', Buffer.alloc(16 * MB + 1)).upload())).toEqual([413, 'File too large: video files must be at most 16 MB']);
  });

  it('takes a document up to 20 MB', async () => {
    const { data } = await setup('application/pdf', Buffer.alloc(16 * MB + 1)).upload();
    expect([data.key.split('/')[0], data.type, data.size]).toEqual(['document', 'DOCUMENT', 16 * MB + 1]);
  });

  it('answers 400 for a malformed body, and reads the rest of it off the connection', async () => {
    const { request, upload } = setup('image/png');
    request.file.mockRejectedValue(new Error('Unexpected end of form'));
    expect(await failure(upload())).toEqual([400, 'The multipart/form-data body is malformed']);
    expect(request.raw.resume).toHaveBeenCalledTimes(1);
  });
});
