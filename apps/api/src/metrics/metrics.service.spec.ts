// MetricsService tests — verifies the /metrics payload is valid Prometheus text
// with default runtime metrics on an isolated registry.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { statfs } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { MetricsService } from './metrics.service';

describe('MetricsService', () => {
  it('renders default Node/process metrics in Prometheus exposition format', async () => {
    const svc = new MetricsService();
    const out = await svc.metrics();
    expect(out).toContain('process_cpu_user_seconds_total');
    expect(out).toContain('nodejs_heap_size_total_bytes');
    expect(out).toContain('nodejs_eventloop_lag_seconds');
    // Default label applied to every series.
    expect(out).toContain('app="multiwa-api"');
    // Exposition format has HELP/TYPE comment lines.
    expect(out).toMatch(/# TYPE process_cpu_user_seconds_total counter/);
  });

  describe('disk space', () => {
    afterEach(() => vi.unstubAllEnvs());
    /** The value of `metric` for `dir`, from the /metrics text: undefined when it has no such series. */
    const valueOf = (out: string, metric: string, dir: string) => {
      const m = out.match(new RegExp(`^${metric}\\{[^}]*dir="${dir}"[^}]*\\} (\\S+)$`, 'm'));
      return m ? Number(m[1]) : undefined;
    };

    it("reports the free space and the size of each directory's filesystem, read at the scrape", async () => {
      vi.stubEnv('SESSIONS_DIR', tmpdir());
      vi.stubEnv('CALL_RECORDINGS_TMP', tmpdir());
      const out = await new MetricsService().metrics();
      const fs = await statfs(tmpdir());
      for (const dir of ['sessions', 'call_recordings_tmp']) {
        expect(valueOf(out, 'multiwa_disk_size_bytes', dir)).toBe(fs.blocks * fs.bsize);
        const free = valueOf(out, 'multiwa_disk_available_bytes', dir)!;
        expect(free).toBeGreaterThan(0);
        expect(free).toBeLessThanOrEqual(fs.blocks * fs.bsize);
      }
    });

    it('leaves out a directory that is not set, or not there', async () => {
      vi.stubEnv('SESSIONS_DIR', join(tmpdir(), 'multiwa-no-such-dir'));
      vi.stubEnv('CALL_RECORDINGS_PATH', '');
      const out = await new MetricsService().metrics();
      expect(valueOf(out, 'multiwa_disk_available_bytes', 'sessions')).toBeUndefined();
      expect(valueOf(out, 'multiwa_disk_size_bytes', 'call_recordings')).toBeUndefined();
    });
  });

  it('advertises the Prometheus text content type', () => {
    const svc = new MetricsService();
    expect(svc.registry.contentType).toContain('text/plain');
    expect(svc.registry.contentType).toContain('version=0.0.4');
  });
});
