// EngineManager.getQrImage is what the QR route answers: the engine keeps WhatsApp's latest QR string and the manager
// renders it as the PNG data URL that qr:update carries, or answers null when there is nothing to scan.
import { describe, it, expect, vi } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: {} }));

import { EngineManagerService } from './engine-manager.service';

const P = 'p1';

function withEngine(status: string, qr: string | null) {
  const svc = new EngineManagerService({} as any, {} as any, { emit: vi.fn() } as any);
  const engine = { getQRCode: vi.fn().mockResolvedValue(qr) };
  (svc as any).engines = new Map([[P, { engine, profileId: P, status }]]);
  return { svc, engine };
}

describe('EngineManager.getQrImage', () => {
  it('renders the engine QR as a PNG data URL while the profile waits for a scan', async () => {
    expect(await withEngine('connecting', '2@abc,def').svc.getQrImage(P)).toMatch(/^data:image\/png;base64,/);
  });

  it('answers null when the engine has no QR, the profile is connected, or no engine runs', async () => {
    expect(await withEngine('connecting', null).svc.getQrImage(P)).toBeNull();
    const connected = withEngine('connected', '2@abc,def');
    expect(await connected.svc.getQrImage(P)).toBeNull();
    expect(connected.engine.getQRCode).not.toHaveBeenCalled();
    expect(await withEngine('connecting', '2@abc,def').svc.getQrImage('other')).toBeNull();
  });
});
