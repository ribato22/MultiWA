// MultiWA Gateway - AI Knowledge Base Service
// apps/api/src/modules/ai/knowledge-base.service.ts

import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { prisma } from '@multiwa/database';
import { searchKnowledge, type KnowledgeHit } from '@multiwa/engine-runtime';

const CHUNK_SIZE = 500; // characters per chunk
const CHUNK_OVERLAP = 50; // overlap between chunks

@Injectable()
export class KnowledgeBaseService {
  private readonly logger = new Logger(KnowledgeBaseService.name);

  /**
   * Upload and index a new document.
   */
  async uploadDocument(
    profileId: string,
    name: string,
    content: string,
    type: string,
  ): Promise<{ id: string; name: string; chunkCount: number }> {
    // Chunk the content
    const chunks = this.chunkText(content);

    // Create document and chunks in a transaction
    const doc = await prisma.knowledgeDocument.create({
      data: {
        profileId,
        name,
        type,
        size: Buffer.byteLength(content, 'utf-8'),
        chunkCount: chunks.length,
        chunks: {
          create: chunks.map((text, i) => ({
            content: text,
            position: i,
          })),
        },
      },
    });

    this.logger.log(`Indexed document "${name}" → ${chunks.length} chunks for profile ${profileId}`);
    return { id: doc.id, name: doc.name, chunkCount: chunks.length };
  }

  /**
   * List all documents for a profile.
   */
  async listDocuments(profileId: string) {
    return prisma.knowledgeDocument.findMany({
      where: { profileId },
      select: {
        id: true,
        name: true,
        type: true,
        size: true,
        chunkCount: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Delete a document and its chunks.
   */
  async deleteDocument(id: string): Promise<void> {
    const doc = await prisma.knowledgeDocument.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('Document not found');

    await prisma.knowledgeDocument.delete({ where: { id } });
    this.logger.log(`Deleted document: ${doc.name}`);
  }

  /** The chunks of the profile's knowledge base that best match the query, best first (engine-runtime knowledge-search.ts). */
  search(profileId: string, query: string, maxResults: number = 5): Promise<KnowledgeHit[]> {
    return searchKnowledge(profileId, query, maxResults);
  }

  /**
   * Split text into overlapping chunks.
   */
  private chunkText(text: string): string[] {
    const chunks: string[] = [];
    const cleanText = text.replace(/\r\n/g, '\n').trim();

    if (cleanText.length <= CHUNK_SIZE) {
      return [cleanText];
    }

    let start = 0;
    while (start < cleanText.length) {
      let end = start + CHUNK_SIZE;

      // Try to break at a sentence boundary
      if (end < cleanText.length) {
        const lastPeriod = cleanText.lastIndexOf('.', end);
        const lastNewline = cleanText.lastIndexOf('\n', end);
        const breakPoint = Math.max(lastPeriod, lastNewline);
        if (breakPoint > start + CHUNK_SIZE * 0.5) {
          end = breakPoint + 1;
        }
      }

      chunks.push(cleanText.slice(start, end).trim());
      start = end - CHUNK_OVERLAP;
    }

    return chunks.filter((c) => c.length > 0);
  }
}
