// MultiWA Gateway API - the one file of a multipart upload
// apps/api/src/common/multipart.ts
//
// For every route that takes a file: the media upload (POST /uploads/media) and a profile's call announcement.

import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

type MultipartLimits = { fileSize: number; files: number; fieldSize: number };
type MultipartPart = { mimetype: string; filename: string; toBuffer(): Promise<Buffer> };
type MultipartRequest = { file(options: { limits: MultipartLimits }): Promise<MultipartPart | undefined> };
const codeOf = (e: unknown) => (e as { code?: unknown } | null)?.code;
// The parser's own errors (no boundary, a malformed part, a body cut short) carry no status, and Nest would answer them
// with a 500; the plugin's errors carry theirs, which Nest answers with. On the parser's own, the plugin stopped reading
// the request (unpiped, paused): the rest of a body larger than what the sockets hold would stay on the wire, and the
// next request on the same kept-alive connection would never be answered. So it is read off and dropped.
function malformedUnlessStatus(request: FastifyRequest, e: unknown) {
  if ((e as { statusCode?: unknown } | null)?.statusCode !== undefined) return e;
  request.raw.resume();
  return new BadRequestException('The multipart/form-data body is malformed');
}

/** A file as it was uploaded: its bytes, the type and the name its sender gave. */
export interface UploadedFile {
  buffer: Buffer;
  mimetype: string;
  filename: string;
}

/**
 * The one file of a multipart request, at most `maxBytes`: past it 413, the rest of the file read off the wire and
 * dropped, never kept. The rest of the request is read too: a second file is skipped (left unread, it would stall the
 * next request on the same kept-alive connection, an unrelated one behind nginx), and a field is cut at 1 KB (the
 * fields are held in memory, up to the plugin's 1000 parts).
 */
export async function readUpload(request: FastifyRequest, maxBytes: number): Promise<UploadedFile> {
  let part: MultipartPart | undefined;
  try {
    part = await (request as unknown as MultipartRequest).file({ limits: { fileSize: maxBytes, files: 1, fieldSize: 1024 } });
  } catch (e) {
    if (codeOf(e) === 'FST_INVALID_MULTIPART_CONTENT_TYPE') throw new BadRequestException('Send the file as multipart/form-data');
    throw malformedUnlessStatus(request, e);
  }
  if (!part) throw new BadRequestException('No file uploaded');
  try {
    return { buffer: await part.toBuffer(), mimetype: part.mimetype, filename: part.filename };
  } catch (e) {
    if (codeOf(e) === 'FST_REQ_FILE_TOO_LARGE') throw new PayloadTooLargeException(`The file must be at most ${maxBytes / (1024 * 1024)} MB`);
    throw malformedUnlessStatus(request, e);
  }
}
