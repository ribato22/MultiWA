// MultiWA Gateway - Statistics Service
// apps/api/src/modules/statistics/statistics.service.ts

import { ForbiddenException, Injectable } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { DEFAULT_TIME_ZONE, startOfLocalDay } from '@multiwa/engine-runtime';

interface DateRange {
  startDate: Date;
  endDate: Date;
}

@Injectable()
export class StatisticsService {
  // ============================================
  // Dashboard Overview
  // ============================================

  async getDashboard(organizationId: string, profileId?: string) {
    // Prisma reads an undefined filter as no filter: without the organization, these would count every organization's.
    if (!organizationId) throw new ForbiddenException('Missing organization context');
    // One profile when asked for, and only one of the organization's: another's counts nothing.
    const profileWhere = { workspace: { organizationId }, ...(profileId ? { id: profileId } : {}) };

    const [profiles, organization] = await Promise.all([
      prisma.profile.findMany({ where: profileWhere, select: { id: true } }),
      // "Today" is the organization's, from its midnight.
      prisma.organization.findUnique({ where: { id: organizationId }, select: { timezone: true } }),
    ]);
    // Always the organization's profiles, even none: an empty filter (as it was for an organization without a profile)
    // counted the messages, contacts and broadcasts of every organization on the server.
    const messageWhere = { profileId: { in: profiles.map((p) => p.id) } };

    const [
      totalProfiles,
      connectedProfiles,
      totalMessages,
      totalContacts,
      totalBroadcasts,
      todayMessages,
    ] = await Promise.all([
      prisma.profile.count({ where: profileWhere }),
      prisma.profile.count({ where: { ...profileWhere, status: 'connected' } }),
      prisma.message.count({ where: messageWhere }),
      prisma.contact.count({ where: messageWhere }),
      // Broadcasts, not bulk batches: those last a day (/bulk).
      prisma.broadcast.count({ where: { ...messageWhere, bulkBatch: null } }),
      prisma.message.count({
        where: {
          ...messageWhere,
          timestamp: { gte: startOfLocalDay(new Date(), organization?.timezone ?? DEFAULT_TIME_ZONE) },
        },
      }),
    ]);

    return {
      profiles: { total: totalProfiles, connected: connectedProfiles },
      messages: { total: totalMessages, today: todayMessages },
      contacts: { total: totalContacts },
      broadcasts: { total: totalBroadcasts },
    };
  }

  // ============================================
  // Message Statistics
  // ============================================

  async getMessageStats(profileId: string, range: DateRange) {
    const where = {
      profileId,
      timestamp: { gte: range.startDate, lte: range.endDate },
    };

    const [total, byDirection, byType, byStatus, hourly] = await Promise.all([
      prisma.message.count({ where }),

      prisma.message.groupBy({
        by: ['direction'],
        where,
        _count: { direction: true },
      }),

      prisma.message.groupBy({
        by: ['type'],
        where,
        _count: { type: true },
      }),

      prisma.message.groupBy({
        by: ['status'],
        where,
        _count: { status: true },
      }),

      this.getHourlyDistribution(profileId, range),
    ]);

    return {
      total,
      byDirection: Object.fromEntries(byDirection.map(d => [d.direction, d._count.direction])),
      byType: Object.fromEntries(byType.map(t => [t.type, t._count.type])),
      byStatus: Object.fromEntries(byStatus.map(s => [s.status, s._count.status])),
      hourly,
      averagePerDay: Math.round(total / this.daysBetween(range.startDate, range.endDate)),
    };
  }

  async getMessageTrend(profileId: string, range: DateRange, granularity: 'hour' | 'day' | 'week') {
    const format = granularity === 'hour' ? 'YYYY-MM-DD HH24:00' 
                 : granularity === 'week' ? 'IYYY-"W"IW'
                 : 'YYYY-MM-DD';

    // Using raw query for time-series aggregation
    const trend = await prisma.$queryRaw<{ period: string; incoming: bigint; outgoing: bigint }[]>`
      SELECT 
        TO_CHAR(timestamp, ${format}) as period,
        COUNT(*) FILTER (WHERE direction = 'incoming') as incoming,
        COUNT(*) FILTER (WHERE direction = 'outgoing') as outgoing
      FROM "messages"
      WHERE "profileId" = ${profileId}
        AND timestamp BETWEEN ${range.startDate} AND ${range.endDate}
      GROUP BY period
      ORDER BY period ASC
    `;

    return trend.map(t => ({
      period: t.period,
      incoming: Number(t.incoming),
      outgoing: Number(t.outgoing),
    }));
  }

  // ============================================
  // Contact Statistics
  // ============================================

  async getContactStats(profileId: string) {
    const [total, withTags, recentlyActive, topTags, growth] = await Promise.all([
      prisma.contact.count({ where: { profileId } }),

      prisma.contact.count({ 
        where: { profileId, tags: { isEmpty: false } } 
      }),

      prisma.contact.count({
        where: {
          profileId,
          updatedAt: { gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
        },
      }),

      this.getTopTags(profileId),

      this.getContactGrowth(profileId, 30),
    ]);

    return {
      total,
      withTags,
      withoutTags: total - withTags,
      recentlyActive,
      topTags,
      growth,
    };
  }

  // Counted by Postgres: reading every contact's tags into the API held the event loop the WhatsApp clients share.
  private async getTopTags(profileId: string, limit: number = 10) {
    const top = await prisma.$queryRaw<{ tag: string; count: bigint }[]>`
      SELECT tag, COUNT(*) AS count
      FROM "contacts", unnest(tags) AS tag
      WHERE "profileId" = ${profileId}
      GROUP BY tag
      ORDER BY count DESC, tag ASC
      LIMIT ${limit}
    `;
    return top.map((t) => ({ tag: t.tag, count: Number(t.count) }));
  }

  private async getContactGrowth(profileId: string, days: number) {
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    const growth = await prisma.$queryRaw<{ date: string; count: bigint }[]>`
      SELECT TO_CHAR(DATE("createdAt"), 'YYYY-MM-DD') as date, COUNT(*) as count
      FROM "contacts"
      WHERE "profileId" = ${profileId}
        AND "createdAt" >= ${startDate}
      GROUP BY DATE("createdAt")
      ORDER BY date ASC
    `;

    return growth.map(g => ({ date: g.date, count: Number(g.count) }));
  }

  // ============================================
  // Broadcast Statistics
  // ============================================

  async getBroadcastStats(profileId: string) {
    // ponytail: every broadcast of the profile, so the totals are of all of them (they were of the latest 50, and `total`
    // stopped at 50). Sum the stats in SQL if a profile ever has tens of thousands.
    const broadcasts = await prisma.broadcast.findMany({
      where: { profileId, bulkBatch: null },
      select: { id: true, name: true, status: true, stats: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });

    let totalSent = 0;
    let totalDelivered = 0;
    let totalFailed = 0;

    broadcasts.forEach(b => {
      const stats = b.stats as any;
      totalSent += stats.sent || 0;
      totalDelivered += stats.delivered || 0;
      totalFailed += stats.failed || 0;
    });

    const byStatus = await prisma.broadcast.groupBy({
      by: ['status'],
      where: { profileId, bulkBatch: null },
      _count: { status: true },
    });

    return {
      total: broadcasts.length,
      byStatus: Object.fromEntries(byStatus.map(s => [s.status, s._count.status])),
      messages: { sent: totalSent, delivered: totalDelivered, failed: totalFailed },
      deliveryRate: totalSent > 0 ? Math.round((totalDelivered / totalSent) * 100) : 0,
      recentBroadcasts: broadcasts.slice(0, 5),
    };
  }

  // ============================================
  // Automation Statistics
  // ============================================

  async getAutomationStats(profileId: string) {
    const automations = await prisma.automation.findMany({
      where: { profileId },
      select: { id: true, name: true, isActive: true, triggerType: true, stats: true },
    });

    let totalTriggers = 0;
    const byType: Record<string, number> = {};

    automations.forEach(a => {
      const stats = a.stats as any;
      totalTriggers += stats.triggerCount || 0;
      byType[a.triggerType] = (byType[a.triggerType] || 0) + 1;
    });

    const active = automations.filter(a => a.isActive).length;

    return {
      total: automations.length,
      active,
      inactive: automations.length - active,
      totalTriggers,
      byType,
      topAutomations: automations
        .sort((a, b) => ((b.stats as any).triggerCount || 0) - ((a.stats as any).triggerCount || 0))
        .slice(0, 5)
        .map(a => ({
          id: a.id,
          name: a.name,
          triggerCount: (a.stats as any).triggerCount || 0,
        })),
    };
  }

  // ============================================
  // Response Time Analytics
  // ============================================

  /**
   * How long customers wait for an answer. A customer's turn starts with their message after one of ours, or with the
   * first message in the range, in a chat that is not a group. The next message the number sends answers it, whether
   * an agent, the API or an automation sent it; a send that failed does not. Seconds; hours in UTC. A turn no one has
   * answered yet is counted, not timed.
   */
  async getResponseTimeStats(profileId: string, range: DateRange) {
    const turns = await prisma.$queryRaw<{ hour: number; seconds: number | null }[]>`
      WITH ordered AS (
        SELECT m."conversationId", m.direction, m.timestamp,
               LAG(m.direction) OVER (PARTITION BY m."conversationId" ORDER BY m.timestamp) AS previous
        FROM "messages" m
        JOIN "conversations" c ON c.id = m."conversationId"
        WHERE m."profileId" = ${profileId} AND c.type = 'user'
          AND m.timestamp BETWEEN ${range.startDate} AND ${range.endDate}
      )
      SELECT EXTRACT(HOUR FROM o.timestamp)::int AS hour,
             EXTRACT(EPOCH FROM (
               SELECT MIN(r.timestamp) FROM "messages" r
               WHERE r."conversationId" = o."conversationId" AND r.direction = 'outgoing'
                 AND r.status <> 'failed' AND r.timestamp > o.timestamp
             ) - o.timestamp)::float8 AS seconds
      FROM ordered o
      WHERE o.direction = 'incoming' AND o.previous IS DISTINCT FROM 'incoming'
    `;

    const timed = turns.filter((t) => t.seconds !== null).map((t) => ({ hour: Number(t.hour), seconds: Number(t.seconds) }));
    const sorted = timed.map((t) => t.seconds).sort((a, b) => a - b);
    const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
    // The nearest rank: the smallest wait that this share of the answered turns did not exceed.
    const rank = (share: number) => (sorted.length ? Math.round(sorted[Math.ceil(share * sorted.length) - 1]) : null);
    return {
      averageResponseTime: mean(sorted),
      medianResponseTime: rank(0.5),
      percentile95: rank(0.95),
      answered: timed.length,
      unanswered: turns.length - timed.length,
      byHour: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        avgResponseTime: mean(timed.filter((t) => t.hour === hour).map((t) => t.seconds)),
      })),
    };
  }

  // ============================================
  // Helpers
  // ============================================

  private async getHourlyDistribution(profileId: string, range: DateRange) {
    const hourly = await prisma.$queryRaw<{ hour: number; count: bigint }[]>`
      SELECT EXTRACT(HOUR FROM timestamp) as hour, COUNT(*) as count
      FROM "messages"
      WHERE "profileId" = ${profileId}
        AND timestamp BETWEEN ${range.startDate} AND ${range.endDate}
      GROUP BY hour
      ORDER BY hour ASC
    `;

    // Fill in missing hours with 0
    const result = Array.from({ length: 24 }, (_, i) => ({ hour: i, count: 0 }));
    hourly.forEach(h => {
      result[Number(h.hour)].count = Number(h.count);
    });

    return result;
  }

  private daysBetween(start: Date, end: Date): number {
    return Math.max(1, Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)));
  }
}
