// Which profiles are connected, read from the database at each scrape. The engine writes each profile's status there
// in the process that hosts it, so the count holds with ENGINE_HOST=worker too, where no engine event reaches the API.
import { Injectable } from '@nestjs/common';
import { Gauge } from 'prom-client';
import { prisma } from '@multiwa/database';
import { MetricsService } from './metrics.service';

@Injectable()
export class ProfileMetrics {
  constructor(metrics: MetricsService) {
    // prom-client collects every metric at once: the gauges share one query per scrape.
    let inFlight: Promise<{ id: string; status: string }[] | undefined> | undefined;
    const profiles = () =>
      (inFlight ??= prisma.profile
        .findMany({ select: { id: true, status: true } })
        .catch(() => undefined) // the database is down: each gauge keeps its last value
        .finally(() => (inFlight = undefined)));
    const registers = [metrics.registry];

    new Gauge({
      name: 'multiwa_connected_profiles',
      help: 'WhatsApp profiles connected, as the database records them at the scrape.',
      registers,
      async collect() {
        const rows = await profiles();
        if (rows) this.set(rows.filter((p) => p.status === 'connected').length);
      },
    });
    new Gauge({
      name: 'multiwa_profile_connected',
      help: 'Each profile, by id: 1 while it is connected, 0 while it is not.',
      labelNames: ['profile'] as const,
      registers,
      async collect() {
        const rows = await profiles();
        if (!rows) return;
        this.reset(); // a deleted profile leaves no series
        for (const p of rows) this.set({ profile: p.id }, p.status === 'connected' ? 1 : 0);
      },
    });
  }
}
