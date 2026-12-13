// MultiWA Gateway - Contacts Service (Enhanced)
// apps/api/src/modules/contacts/contacts.service.ts

import { Injectable, NotFoundException, BadRequestException, ConflictException, HttpException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { CreateContactDto, UpdateContactDto, ImportContactsDto, ImportCsvDto } from './dto';
import { EngineManagerService } from '../profiles/engine-manager.service';
import { EngineCommandsService } from '../engine-commands/engine-commands.service';
import { isWorkerEngine } from '../../common/engine-host';
import { likeLiteral } from '../../common/like-literal';
import { pageOffset, pageSize } from '../../common/page-size';
import { normalizePhone } from '../../common/phone';

/** A number as contacts store it (common/phone.ts). One with no digits at all is refused. */
function contactPhone(input: string): string {
  const phone = normalizePhone(input);
  if (!phone) throw new BadRequestException('The phone number has no digits');
  return phone;
}

@Injectable()
export class ContactsService {
  constructor(
    private readonly engineManager: EngineManagerService,
    private readonly engineCommands: EngineCommandsService,
  ) {}

  // Create contact
  async create(dto: CreateContactDto) {
    const phone = contactPhone(dto.phone);
    
    const existing = await prisma.contact.findFirst({
      where: { profileId: dto.profileId, phone },
    });
    
    if (existing) {
      return prisma.contact.update({
        where: { id: existing.id },
        data: {
          name: dto.name || existing.name,
          tags: dto.tags ? [...new Set([...existing.tags, ...dto.tags])] : existing.tags,
          metadata: dto.metadata ? { ...existing.metadata as any, ...dto.metadata } : existing.metadata,
        },
      });
    }

    return prisma.contact.create({
      data: {
        profileId: dto.profileId,
        phone,
        name: dto.name,
        tags: dto.tags || [],
        metadata: dto.metadata || {},
      },
    });
  }

  // List contacts with filtering
  async findAll(profileId: string, options: {
    search?: string;
    tags?: string[];
    limit?: number;
    offset?: number;
  }) {
    const where: any = { profileId };
    
    if (options.search) {
      const text = likeLiteral(options.search);
      where.OR = [
        { name: { contains: text, mode: 'insensitive' } },
        { phone: { contains: text } },
        { whatsappName: { contains: text, mode: 'insensitive' } },
      ];
    }
    
    if (options.tags?.length) {
      where.tags = { hasSome: options.tags };
    }

    const [contacts, total] = await Promise.all([
      prisma.contact.findMany({
        where,
        take: pageSize(options.limit),
        skip: pageOffset(options.offset),
        orderBy: { updatedAt: 'desc' },
      }),
      prisma.contact.count({ where }),
    ]);

    return { contacts, total, limit: pageSize(options.limit), offset: options.offset || 0 };
  }

  /**
   * The profile's tags, each with how many of its contacts carry it: the most used first, then by name. At most 500: a
   * picker with more is not one anybody reads.
   */
  async tagCounts(profileId: string): Promise<{ tag: string; count: number }[]> {
    const rows = await prisma.$queryRaw<{ tag: string; count: bigint }[]>`
      SELECT tag, COUNT(*) AS count FROM contacts, unnest(tags) AS tag
      WHERE "profileId" = ${profileId}
      GROUP BY tag ORDER BY count DESC, tag LIMIT 500`;
    return rows.map((row) => ({ tag: row.tag, count: Number(row.count) }));
  }

  // Get contact by ID
  async findOne(id: string) {
    const contact = await prisma.contact.findUnique({ where: { id } });
    if (!contact) throw new NotFoundException('Contact not found');
    return contact;
  }

  // Update contact. A new number is stored normalized, as create() stores it; one another contact of the profile has
  // answers 409.
  async update(id: string, dto: UpdateContactDto) {
    await this.findOne(id);
    try {
      return await prisma.contact.update({
        where: { id },
        data: { ...dto, ...(dto.phone !== undefined ? { phone: contactPhone(dto.phone) } : {}) },
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw new ConflictException('The profile already has a contact with this number');
      throw e;
    }
  }

  // Delete contact
  async delete(id: string) {
    await this.findOne(id);
    await prisma.contact.delete({ where: { id } });
    return { success: true };
  }

  /**
   * Sync contacts from WhatsApp profile
   * Fetches contacts exactly as saved in WhatsApp (with the same names)
   */
  async syncFromWhatsApp(profileId: string) {
    // In worker mode the engine lives in the worker; fetch contacts over the
    // engine-commands queue. Otherwise use the local engine.
    const engine = isWorkerEngine() ? null : this.engineManager.getEngine(profileId);
    if (!isWorkerEngine() && !engine) {
      throw new BadRequestException('Profile not connected. Please connect WhatsApp first.');
    }

    const results = { synced: 0, created: 0, updated: 0, errors: [] as string[] };

    try {
      const waContacts = isWorkerEngine()
        ? await this.engineCommands.contactsSync(profileId)
        : await engine!.getContacts();
      
      for (const contact of waContacts) {
        try {
          const phone = contact.phone;
          
          const existing = await prisma.contact.findFirst({
            where: { profileId, phone },
          });

          if (existing) {
            // Update with WhatsApp name if not already set or different
            if (!existing.whatsappName || existing.whatsappName !== contact.name) {
              await prisma.contact.update({
                where: { id: existing.id },
                data: {
                  whatsappName: contact.name,
                  name: existing.name || contact.name, // Keep local name if set, otherwise use WA name
                  metadata: {
                    ...(existing.metadata as object || {}),
                    lastSyncedAt: new Date().toISOString(),
                  },
                },
              });
              results.updated++;
            }
          } else {
            // Create new contact from WhatsApp
            await prisma.contact.create({
              data: {
                profileId,
                phone,
                name: contact.name,
                whatsappName: contact.name,
                tags: ['whatsapp-sync'],
                metadata: {
                  source: 'whatsapp-sync',
                  syncedAt: new Date().toISOString(),
                  pushName: contact.pushName,
                },
              },
            });
            results.created++;
          }
          results.synced++;
        } catch (error: any) {
          results.errors.push(`${contact.phone}: ${error.message}`);
        }
      }

      return {
        success: true,
        message: `Synced ${results.synced} contacts from WhatsApp`,
        ...results,
      };
    } catch (error: any) {
      if (error instanceof HttpException) throw error; // a worker that did not answer in time is a 504, not a 400
      throw new BadRequestException(`Failed to sync contacts: ${error.message}`);
    }
  }

  // Bulk import contacts (JSON)
  async bulkImport(dto: ImportContactsDto) {
    const results = { created: 0, updated: 0, failed: 0, errors: [] as string[] };
    
    for (const contact of dto.contacts) {
      try {
        const phone = contactPhone(contact.phone);
        
        const existing = await prisma.contact.findFirst({
          where: { profileId: dto.profileId, phone },
        });

        if (existing) {
          await prisma.contact.update({
            where: { id: existing.id },
            data: {
              name: contact.name || existing.name,
              tags: contact.tags ? [...new Set([...existing.tags, ...contact.tags])] : existing.tags,
            },
          });
          results.updated++;
        } else {
          await prisma.contact.create({
            data: {
              profileId: dto.profileId,
              phone,
              name: contact.name,
              tags: contact.tags || [],
              metadata: {},
            },
          });
          results.created++;
        }
      } catch (error: any) {
        results.failed++;
        results.errors.push(`${contact.phone}: ${error.message}`);
      }
    }

    return results;
  }

  // Import from CSV string
  async importFromCsv(dto: ImportCsvDto) {
    const results = { created: 0, updated: 0, failed: 0, errors: [] as string[] };
    // The parser loops to the text's length: an object's `length` could be any number.
    if (typeof dto.csvData !== 'string') throw new BadRequestException('csvData must be text');

    // Parse CSV
    const lines = dto.csvData.trim().split('\n');
    const header = this.parseCsvLine(lines[0]).map((h) => h.toLowerCase());
    
    // Find column indices
    const phoneIdx = header.findIndex(h => ['phone', 'nomor', 'number', 'whatsapp', 'hp'].includes(h));
    const nameIdx = header.findIndex(h => ['name', 'nama'].includes(h));
    const tagsIdx = header.findIndex(h => ['tags', 'tag', 'label'].includes(h));
    
    if (phoneIdx === -1) {
      throw new BadRequestException('The CSV needs a "phone" column (or "nomor", "number", "whatsapp", "hp")');
    }

    // Process rows
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      
      const cols = this.parseCsvLine(line);
      const phone = cols[phoneIdx];
      
      if (!phone) {
        results.failed++;
        results.errors.push(`Row ${i + 1}: Empty phone number`);
        continue;
      }

      try {
        const normalized = contactPhone(phone);
        const name = nameIdx >= 0 ? cols[nameIdx] : undefined;
        const tags = tagsIdx >= 0 && cols[tagsIdx] 
          ? cols[tagsIdx].split(';').map(t => t.trim()).filter(Boolean)
          : [];

        const existing = await prisma.contact.findFirst({
          where: { profileId: dto.profileId, phone: normalized },
        });

        if (existing) {
          await prisma.contact.update({
            where: { id: existing.id },
            data: {
              name: name || existing.name,
              tags: [...new Set([...existing.tags, ...tags])],
            },
          });
          results.updated++;
        } else {
          await prisma.contact.create({
            data: {
              profileId: dto.profileId,
              phone: normalized,
              name,
              tags,
              metadata: {},
            },
          });
          results.created++;
        }
      } catch (error: any) {
        results.failed++;
        results.errors.push(`Row ${i + 1}: ${error.message}`);
      }
    }

    return results;
  }

  // Export contacts to CSV
  async exportToCsv(profileId: string, options?: { tags?: string[] }) {
    const where: any = { profileId };
    if (options?.tags?.length) {
      where.tags = { hasSome: options.tags };
    }

    const contacts = await prisma.contact.findMany({
      where,
      orderBy: { name: 'asc' },
    });

    // Build CSV
    const header = 'phone,name,whatsapp_name,tags,created_at';
    const rows = contacts.map(c => [
      this.escapeCsv(c.phone),
      this.escapeCsv(c.name || ''),
      this.escapeCsv(c.whatsappName || ''),
      this.escapeCsv(c.tags.join(';')),
      c.createdAt.toISOString(),
    ].join(','));

    return {
      csv: [header, ...rows].join('\n'),
      count: contacts.length,
      filename: `contacts_${profileId}_${Date.now()}.csv`,
    };
  }

  // Add tags to contact
  async addTags(id: string, tags: string[]) {
    const contact = await this.findOne(id);
    // `tags` reaches here untyped (@Body('tags') skips the ValidationPipe for the
    // native Array metatype). Coerce to string[] so a non-array (e.g. { tags: 5 })
    // can't throw on spread or corrupt data on a string's substring semantics.
    const addList = (Array.isArray(tags) ? tags : []).filter((t): t is string => typeof t === 'string');
    const newTags = [...new Set([...contact.tags, ...addList])];
    
    return prisma.contact.update({
      where: { id },
      data: { tags: newTags },
    });
  }

  // Remove tags from contact
  async removeTags(id: string, tagsToRemove: string[]) {
    const contact = await this.findOne(id);
    // Coerce to string[] (see addTags): a non-array/string `tagsToRemove` would
    // otherwise throw (500) or run String.includes substring matching and delete
    // unintended tags.
    const removeList = (Array.isArray(tagsToRemove) ? tagsToRemove : []).filter((t): t is string => typeof t === 'string');
    const newTags = contact.tags.filter((t) => !removeList.includes(t));
    
    return prisma.contact.update({
      where: { id },
      data: { tags: newTags },
    });
  }

  // Check a number's format. WhatsApp is not asked: onWhatsApp is always null.
  async validatePhone(profileId: string, phone: string) {
    return checkPhone(phone, await this.profileStatus(profileId));
  }

  // Check many numbers' format, with one read of the profile.
  async validateBulk(profileId: string, phones: string[]) {
    const status = await this.profileStatus(profileId);
    const results = phones.map((phone) => checkPhone(phone, status));

    return {
      total: phones.length,
      valid: results.filter(r => r.validFormat).length,
      results,
    };
  }

  private async profileStatus(profileId: string): Promise<string> {
    const profile = await prisma.profile.findUnique({ where: { id: profileId }, select: { status: true } });
    if (!profile) throw new NotFoundException('Profile not found');
    return profile.status;
  }

  // Save a number into the WhatsApp ACCOUNT's addressbook (whatsapp-web.js only).
  // Unlike create()/import (MultiWA DB only), this writes to WhatsApp itself, so an
  // "unknown" number becomes a known contact — which WhatsApp treats more leniently.
  async saveToWhatsApp(
    profileId: string,
    phone: string,
    firstName?: string,
    lastName?: string,
    syncToPhone?: boolean,
  ) {
    const normalized = normalizePhone(phone);
    const profile = await prisma.profile.findUnique({ where: { id: profileId } });
    if (!profile) throw new NotFoundException('Profile not found');
    if (profile.status !== 'connected') {
      throw new BadRequestException('Profile must be connected to save a WhatsApp contact');
    }
    const engine = isWorkerEngine() ? null : this.engineManager.getEngine(profileId);
    if (!engine || typeof engine.saveWhatsAppContact !== 'function') {
      throw new BadRequestException(
        'This engine does not support saving WhatsApp contacts (whatsapp-web-js only)',
      );
    }
    await engine.saveWhatsAppContact(normalized, firstName || normalized, lastName || '', !!syncToPhone);
    return {
      success: true,
      phone: normalized,
      savedToWhatsAppAddressbook: true,
      syncedToPhone: !!syncToPhone,
    };
  }

  async deleteFromWhatsApp(profileId: string, phone: string) {
    const normalized = normalizePhone(phone);
    const engine = isWorkerEngine() ? null : this.engineManager.getEngine(profileId);
    if (!engine || typeof engine.deleteWhatsAppContact !== 'function') {
      throw new BadRequestException(
        'This engine does not support WhatsApp addressbook deletion (whatsapp-web-js only)',
      );
    }
    await engine.deleteWhatsAppContact(normalized);
    return { success: true, phone: normalized, deletedFromWhatsAppAddressbook: true };
  }

  // Parse CSV line (handles quoted fields)
  private parseCsvLine(line: string): string[] {
    const result: string[] = [];
    let current = '';
    let inQuotes = false;
    
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      
      if (char === '"') {
        // In a quoted cell "" is one quote, as exportToCsv writes it.
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (char === ',' && !inQuotes) {
        result.push(current.trim());
        current = '';
      } else {
        current += char;
      }
    }
    result.push(current.trim());
    
    return result;
  }

  /**
   * One CSV cell. A name comes from anyone who messages the line (their WhatsApp name), so a cell that starts like a
   * formula (= + - @, a tab or a carriage return) gets a leading ' and a spreadsheet shows it as text instead of
   * running it (OWASP, CSV injection). A cell with a comma, quote or line break is quoted.
   */
  private escapeCsv(value: string): string {
    const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }
}

/** What the number checks answer: the number normalized and whether its format can be a phone number's. */
function checkPhone(phone: string, profileStatus: string) {
  const normalized = normalizePhone(phone);
  const isIndonesian = normalized.startsWith('62');
  return {
    phone: normalized,
    originalPhone: phone,
    validFormat: /^[1-9]\d{6,14}$/.test(normalized),
    isIndonesian,
    countryCode: isIndonesian ? '62' : normalized.substring(0, normalized.length > 10 ? 2 : 1),
    onWhatsApp: null,
    profileStatus,
  };
}
