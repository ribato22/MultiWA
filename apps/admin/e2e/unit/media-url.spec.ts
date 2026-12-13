// Where the chat loads a message's media from (src/lib/media-url.ts).
import { test, expect } from '@playwright/test';
import { fixMediaUrl, storedMediaPath } from '@/lib/media-url';

const FILE = 'media/3f2504e0-4f89-41d3-9a0c-0305e82c3301.png';

test("loads a file uploaded to this server through the dashboard's own /api/v1", () => {
  for (const link of [
    `http://localhost:3333/api/v1/uploads/file/${FILE}`, // API_BASE_URL unset
    `http://api:3333/api/v1/uploads/file/${FILE}`, // the API_BASE_URL docs/18 gives for ENGINE_HOST=worker
    `https://wa.example.com/api/v1/uploads/file/${FILE}`,
    `http://0.0.0.0:3333/uploads/file/${FILE}`, // a link from before 2.2.1
    `/api/v1/uploads/file/${FILE}`,
  ]) {
    expect(fixMediaUrl(link)).toBe(`/api/v1/uploads/file/${FILE}`);
  }
});

test('leaves any other link as it is, and moves MinIO to where the browser reaches it', () => {
  for (const link of ['https://cdn.example.com/photo.png', 'https://cdn.example.com/uploads/file/media/photo.png', `https://cdn.example.com/uploads/file/${FILE}/x`]) {
    expect(fixMediaUrl(link)).toBe(link);
  }
  expect(fixMediaUrl('http://minio:9000/multiwa-media/media/x.png')).toBe('http://localhost:9000/multiwa-media/media/x.png');
});

test('opens nothing that is not http(s)', () => {
  for (const link of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'vbscript:msgbox(1)', '', undefined]) {
    expect(fixMediaUrl(link)).toBe('');
  }
});

test('a media a customer sent is no link: it loads with the login, by its API path', () => {
  const path = '/messages/media/1eb28399-5fe1-40ed-bd0a-39a4b8ad4858/0f8fad5b-d9cb-469f-a165-70867728950e.ogg';
  for (const link of [`http://api:3333/api/v1${path}`, `https://wa.example.com/api/v1${path}`, `/api/v1${path}`]) {
    expect(fixMediaUrl(link)).toBe('');
    expect(storedMediaPath(link)).toBe(path);
  }
  for (const other of [`https://cdn.example.com${path}/x`, `http://api:3333/api/v1/messages/media/p1/0f8fad5b-d9cb-469f-a165-70867728950e.ogg`, `https://cdn.example.com/photo.png`, 'http://[bad', undefined]) {
    expect(storedMediaPath(other)).toBeNull();
  }
});
