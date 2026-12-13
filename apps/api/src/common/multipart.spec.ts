// readUpload with request.file() stubbed: each way an upload can fail, and the answer it gets. multipart.upload.spec.ts
// runs it on the real multipart parser.
import { describe, it, expect, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { readUpload } from './multipart';

describe('readUpload', () => {
  const request = (file: () => Promise<unknown>) => ({ file: vi.fn(file), raw: { resume: vi.fn() } }) as any;
  const failing = (code: string) => Object.assign(new Error(code), { code });

  it('400 without a file, and for a request that is not multipart', async () => {
    await expect(readUpload(request(async () => undefined), 10)).rejects.toBeInstanceOf(BadRequestException);
    await expect(readUpload(request(async () => { throw failing('FST_INVALID_MULTIPART_CONTENT_TYPE'); }), 10)).rejects.toThrow('multipart/form-data');
  });

  it('413 past the limit', async () => {
    const tooLarge = request(async () => ({ toBuffer: async () => { throw failing('FST_REQ_FILE_TOO_LARGE'); } }));
    await expect(readUpload(tooLarge, 2 * 1024 * 1024)).rejects.toMatchObject({ status: 413, message: 'The file must be at most 2 MB' });
  });

  // The parser's own errors (no boundary, a body cut short) carry no status: as they are, Nest would answer 500. The
  // plugin stopped reading the request then, so the rest of its body is read off (profile-calls.upload.spec.ts shows why).
  it('an error without a status is a malformed body (400), before the file and while it is read; the body is read off', async () => {
    const malformed = { status: 400, message: 'The multipart/form-data body is malformed' };
    const noBoundary = request(async () => { throw new Error('Multipart: Boundary not found'); });
    await expect(readUpload(noBoundary, 10)).rejects.toMatchObject(malformed);
    expect(noBoundary.raw.resume).toHaveBeenCalledTimes(1);
    const cutShort = request(async () => ({ toBuffer: async () => { throw failing('ERR_STREAM_PREMATURE_CLOSE'); } }));
    await expect(readUpload(cutShort, 10)).rejects.toMatchObject(malformed);
    expect(cutShort.raw.resume).toHaveBeenCalledTimes(1);
  });

  // The plugin still reads the rest of the request then (a limit), or there is none left (a request closed early).
  it('an error with a status as it is: Nest answers with its status', async () => {
    const limit = Object.assign(failing('FST_PARTS_LIMIT'), { statusCode: 413 });
    const before = request(async () => { throw limit; });
    await expect(readUpload(before, 10)).rejects.toBe(limit);
    const reading = request(async () => ({ toBuffer: async () => { throw limit; } }));
    await expect(readUpload(reading, 10)).rejects.toBe(limit);
    expect([before.raw.resume, reading.raw.resume].map((resume) => resume.mock.calls.length)).toEqual([0, 0]);
  });
});
