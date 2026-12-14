// A profile's knowledge base, searched by keyword (engine-runtime knowledge-search.ts): the dashboard's search and the
// context an AI reply is given.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@multiwa/database', () => ({ prisma: { knowledgeChunk: { findMany: vi.fn() } } }));

import { prisma } from '@multiwa/database';
import { KNOWLEDGE_CONTEXT_MAX_CHARS, knowledgeContext, searchKnowledge } from '@multiwa/engine-runtime';

const chunk = (documentName: string, content: string) => ({ content, document: { name: documentName } });
const chunks = (...rows: ReturnType<typeof chunk>[]) => vi.mocked(prisma.knowledgeChunk.findMany).mockResolvedValue(rows as any);

beforeEach(() => vi.mocked(prisma.knowledgeChunk.findMany).mockReset());

describe('searchKnowledge', () => {
  it("reads only the profile's chunks, and ranks the chunk with the rarer word first", async () => {
    chunks(
      chunk('Hours', 'The office opens at nine. The office closes at five.'),
      chunk('Billing', 'Pay your bill at the office or online.'),
      chunk('Outages', 'Report an outage by phone.'),
    );
    const hits = await searchKnowledge('p1', 'When does the office open? Can I pay online?');
    expect(prisma.knowledgeChunk.findMany).toHaveBeenCalledWith({
      where: { document: { profileId: 'p1' } },
      include: { document: { select: { name: true } } },
    });
    expect(hits.map((h) => h.documentName)).toEqual(['Billing', 'Hours']); // "online" is in one chunk only
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
  });

  it('matches a knowledge base of one chunk: a word every chunk has still counts', async () => {
    chunks(chunk('FAQ', 'Meter readings are taken monthly.'));
    expect((await searchKnowledge('p1', 'meter')).map((h) => h.documentName)).toEqual(['FAQ']);
  });

  it('gives at most maxResults, and nothing for a query without a word of three letters', async () => {
    chunks(...['a', 'b', 'c'].map((n) => chunk(n, 'meter')));
    expect(await searchKnowledge('p1', 'meter', 2)).toHaveLength(2);
    vi.mocked(prisma.knowledgeChunk.findMany).mockClear();
    expect(await searchKnowledge('p1', 'hi ?')).toEqual([]);
    expect(prisma.knowledgeChunk.findMany).not.toHaveBeenCalled();
  });
});

describe('knowledgeContext', () => {
  it('gives the best three chunks, each with its document, and nothing when none matches', async () => {
    chunks(...['One', 'Two', 'Three', 'Four'].map((n) => chunk(n, `meter ${n}`)));
    const context = await knowledgeContext('p1', 'meter');
    expect(context.split('\n\n---\n\n')).toHaveLength(3);
    expect(context).toMatch(/^\[From: \w+\]\nmeter \w+/);

    chunks(chunk('Hours', 'The office opens at nine.'));
    expect(await knowledgeContext('p1', 'outage')).toBe('');
  });

  it('is cut to KNOWLEDGE_CONTEXT_MAX_CHARS', async () => {
    chunks(...['One', 'Two', 'Three'].map((n) => chunk(n, `meter ${'x'.repeat(1_500)}`)));
    expect(await knowledgeContext('p1', 'meter')).toHaveLength(KNOWLEDGE_CONTEXT_MAX_CHARS);
  });
});
