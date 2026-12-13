// MultiWA Gateway - Automation Service
// apps/api/src/modules/automation/automation.service.ts

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { matchedKeyword, matchTenantRegex, TENANT_REGEX_TIMEOUT_MS, unsafePatternReason } from '@multiwa/engine-runtime';
import { CreateAutomationDto, UpdateAutomationDto } from './dto';

/**
 * Refuses, before it is saved, a pattern that could backtrack for very long on some message (ReDoS). The patterns run
 * on every inbound message, in the process that hosts every WhatsApp session.
 */
function assertSafePatterns(triggerType: string | undefined, triggerConfig: any, conditions: any): void {
  const problems: string[] = [];
  if (triggerType === 'regex') {
    const reason = unsafePatternReason(triggerConfig?.pattern, triggerConfig?.flags || undefined);
    if (reason) problems.push(`triggerConfig.pattern: ${reason}`);
  }
  for (const [i, condition] of (Array.isArray(conditions) ? conditions : []).entries()) {
    if (condition?.type !== 'message_matches') continue;
    const reason = unsafePatternReason(condition.value, 'i');
    if (reason) problems.push(`conditions[${i}].value: ${reason}`);
  }
  if (problems.length) throw new BadRequestException(problems);
}

@Injectable()
export class AutomationService {
  // Create automation
  async create(dto: CreateAutomationDto) {
    assertSafePatterns(dto.triggerType, dto.triggerConfig, dto.conditions);
    // Get max priority
    const maxPriority = await prisma.automation.aggregate({
      where: { profileId: dto.profileId },
      _max: { priority: true },
    });

    return prisma.automation.create({
      data: {
        profileId: dto.profileId,
        name: dto.name,
        isActive: dto.isActive ?? true,
        priority: (maxPriority._max.priority || 0) + 1,
        triggerType: dto.triggerType,
        triggerConfig: dto.triggerConfig,
        conditions: (dto.conditions || []) as any,
        actions: dto.actions as any,
        cooldownSecs: dto.cooldownSecs || 0,
        maxTriggersPerDay: dto.maxTriggersPerDay,
        stats: {
          triggerCount: 0,
          lastTriggered: null,
          todayCount: 0,
        },
      },
    });
  }

  // List automations
  async findAll(profileId: string, options: { triggerType?: string; isActive?: boolean }) {
    const where: any = { profileId };
    if (options.triggerType) where.triggerType = options.triggerType;
    if (options.isActive !== undefined) where.isActive = options.isActive;

    return prisma.automation.findMany({
      where,
      orderBy: { priority: 'asc' },
    });
  }

  // Get automation by ID
  async findOne(id: string) {
    const automation = await prisma.automation.findUnique({ where: { id } });
    if (!automation) throw new NotFoundException('Automation not found');
    return automation;
  }

  // Update automation
  async update(id: string, dto: UpdateAutomationDto) {
    const current = await this.findOne(id);
    if (dto.triggerType !== undefined || dto.triggerConfig !== undefined || dto.conditions !== undefined) {
      assertSafePatterns(dto.triggerType ?? current.triggerType, dto.triggerConfig ?? current.triggerConfig, dto.conditions ?? current.conditions);
    }
    return prisma.automation.update({
      where: { id },
      data: dto as any,
    });
  }

  // Delete automation
  async delete(id: string) {
    await this.findOne(id);
    await prisma.automation.delete({ where: { id } });
    return { success: true };
  }

  // Toggle active state
  async toggle(id: string) {
    const automation = await this.findOne(id);
    return prisma.automation.update({
      where: { id },
      data: { isActive: !automation.isActive },
    });
  }

  // Test rule with sample message
  async testRule(id: string, message: string) {
    const automation = await this.findOne(id);
    const config = automation.triggerConfig as any;
    
    let matches = false;
    const matchDetails: any = {};

    switch (automation.triggerType) {
      case 'keyword': {
        // The rule engine's own matching (rule-engine.ts), every match mode.
        const keyword = matchedKeyword(message, config);
        if (keyword !== undefined) {
          matches = true;
          matchDetails.matchedKeyword = keyword;
        }
        break;
      }

      case 'regex': {
        // The rule engine's own test: a pattern that is not safe to run matches nothing there, so it is not run here.
        const reason = unsafePatternReason(config.pattern, config.flags || 'i');
        if (reason) return { error: reason };
        const regexMatch = matchTenantRegex(config.pattern, config.flags || 'i', message);
        if (regexMatch === 'timeout') {
          return { error: `The pattern ran longer than ${TENANT_REGEX_TIMEOUT_MS} ms on this text and was stopped: it can stall the server` };
        }
        if (regexMatch) {
          matches = true;
          matchDetails.match = regexMatch[0];
          matchDetails.groups = regexMatch.groups || {};
        }
        break;
      }

      case 'all':
      case 'all_messages':
      case 'message.received':
        matches = true;
        matchDetails.note = 'This trigger fires on every incoming message';
        break;

      case 'new_contact':
        matches = true;
        matchDetails.note = 'This trigger fires for new contacts only';
        break;

      case 'message_type':
        matchDetails.note = 'This trigger fires on the type of a message, not on its text';
        break;

      default:
        matchDetails.note = 'Nothing runs this trigger type';
        break;
    }

    return {
      automation: {
        id: automation.id,
        name: automation.name,
        triggerType: automation.triggerType,
      },
      testMessage: message,
      matches,
      matchDetails,
      actions: matches ? automation.actions : null,
    };
  }

  // Get automation stats
  async getStats(id: string) {
    const automation = await this.findOne(id);
    const stats = automation.stats as any;

    return {
      id: automation.id,
      name: automation.name,
      isActive: automation.isActive,
      triggerCount: stats.triggerCount || 0,
      lastTriggered: stats.lastTriggered,
      todayCount: stats.todayCount || 0,
      maxTriggersPerDay: automation.maxTriggersPerDay,
      cooldownSecs: automation.cooldownSecs,
    };
  }

  // Reorder priorities
  async reorder(profileId: string, order: string[]) {
    // The tenant guard checked the profile, so each rule named must be that profile's.
    const owned = await prisma.automation.count({ where: { profileId, id: { in: order } } });
    if (owned !== new Set(order).size) throw new NotFoundException('Automation not found');
    const updates = order.map((id, index) =>
      prisma.automation.updateMany({
        where: { id, profileId },
        data: { priority: index + 1 },
      })
    );

    await prisma.$transaction(updates);
    return { success: true };
  }
}
