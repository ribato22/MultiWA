// MetricsService tests — verifies the /metrics payload is valid Prometheus text
// with default runtime metrics on an isolated registry.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, rm, statfs, writeFile } from 'fs/promises';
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

  describe('the newest backup', () => {
    afterEach(() => vi.unstubAllEnvs());
    const valueOf = (out: string) => {
      const m = out.match(/^multiwa_backup_last_success_timestamp_seconds(?:\{[^}]*\})? (\S+)$/m);
      return m ? Number(m[1]) : undefined;
    };

    it('is the time scripts/backup.sh wrote to the sessions directory, read at each scrape; 0 before the first', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'multiwa-backup-'));
      vi.stubEnv('SESSIONS_DIR', dir);
      try {
        const svc = new MetricsService();
        expect(valueOf(await svc.metrics())).toBe(0);
        await writeFile(join(dir, '.last-backup'), '1765340000\n');
        expect(valueOf(await svc.metrics())).toBe(1765340000);
        await writeFile(join(dir, '.last-backup'), '');
        expect(valueOf(await svc.metrics())).toBe(0); // cut short: no time rather than a wrong one
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it('advertises the Prometheus text content type', () => {
    const svc = new MetricsService();
    expect(svc.registry.contentType).toContain('text/plain');
    expect(svc.registry.contentType).toContain('version=0.0.4');
  });
});
