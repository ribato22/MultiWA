// packages/engine-runtime/src/knowledge-search.ts
//
// A profile's knowledge base, searched by keyword: the dashboard's search (KnowledgeBaseService) and the context an AI
// reply is given (the rule engine's ai_reply, which the profile's AI hook runs too). Shared, so that the API and the
// worker answer from the same chunks the same way.
import { prisma } from '@multiwa/database';

/** A knowledge-base chunk that matches a query, and how well. */
export interface KnowledgeHit {
  documentName: string;
  content: string;
  score: number;
}

/** The most of the knowledge base an AI reply is given, in characters: the best three chunks fit. */
export const KNOWLEDGE_CONTEXT_MAX_CHARS = 2_000;

/** Lower-case words of three letters or more. */
const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2);

/**
 * The chunks of the profile's knowledge base that best match the query, best first, by TF-IDF: how often each query
 * word is in the chunk, weighed by how few chunks have it. The weight is smoothed, log(1 + chunks / chunks with it),
 * so that a word every chunk has still counts: a knowledge base of one chunk matches its own words.
 */
// ponytail: reads every chunk of the profile per search; a full-text index (tsvector) if knowledge bases grow large.
export async function searchKnowledge(profileId: string, query: string, maxResults = 5): Promise<KnowledgeHit[]> {
  const queryWords = wordsOf(query);
  if (!queryWords.length) return [];
  const chunks = await prisma.knowledgeChunk.findMany({
    where: { document: { profileId } },
    include: { document: { select: { name: true } } },
  });
  const chunkWords = chunks.map((chunk) => wordsOf(chunk.content));
  const weight = new Map(
    queryWords.map((word) => {
      const having = chunkWords.filter((words) => words.includes(word)).length;
      return [word, having ? Math.log(1 + chunks.length / having) : 0];
    }),
  );
  return chunks
    .map((chunk, i) => ({
      documentName: chunk.document.name,
      content: chunk.content,
      score: queryWords.reduce((sum, word) => sum + chunkWords[i].filter((w) => w === word).length * weight.get(word)!, 0),
    }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults);
}

/** What an AI reply is given from the knowledge base for a message: its best three chunks, at most KNOWLEDGE_CONTEXT_MAX_CHARS. */
export async function knowledgeContext(profileId: string, message: string): Promise<string> {
  const hits = await searchKnowledge(profileId, message, 3);
  return hits
    .map((hit) => `[From: ${hit.documentName}]\n${hit.content}`)
    .join('\n\n---\n\n')
    .slice(0, KNOWLEDGE_CONTEXT_MAX_CHARS);
}
