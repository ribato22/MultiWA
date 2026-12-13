// AIService Unit Tests
// The OpenAI-compatible client in @multiwa/engine-runtime that the API (the /ai endpoints, the rules) and the worker
// (the rules) share. fetch answers from the test.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';
import { AIService } from '@multiwa/engine-runtime';

const fetchMock = vi.fn();

function reply(content: string) {
  const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };
  return new Response(JSON.stringify({ choices: [{ message: { content } }], usage }), { status: 200 });
}

/** The last request the client sent. */
function sent() {
  const [url, init] = fetchMock.mock.lastCall as [string, RequestInit];
  return { url, headers: init.headers, body: JSON.parse(String(init.body)) };
}

/** A client made with these variables, as Nest makes it at boot. */
function client(env: Record<string, string> = { OPENAI_API_KEY: 'sk-test' }) {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return new AIService();
}

describe('AIService', () => {
  beforeEach(() => {
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('OPENAI_BASE_URL', '');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => reply('Hello!'));
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('is off without OPENAI_API_KEY, and then sends nothing', async () => {
    const ai = client({});
    const off = { success: false, error: 'OpenAI API key not configured' };

    expect(ai.isConfigured()).toBe(false);
    await expect(ai.complete('hi')).resolves.toEqual(off);
    await expect(ai.chat([{ role: 'user', content: 'hi' }])).resolves.toEqual(off);
    await expect(ai.generateAutoReply('hi')).resolves.toEqual(off);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('completes a prompt at OpenAI, under the WhatsApp assistant prompt, when OPENAI_BASE_URL is empty', async () => {
    const ai = client();

    expect(ai.isConfigured()).toBe(true);
    await expect(ai.complete('hi')).resolves.toEqual({
      success: true,
      content: 'Hello!',
      usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 },
    });
    expect(sent()).toEqual({
      url: 'https://api.openai.com/v1/chat/completions',
      headers: { Authorization: 'Bearer sk-test', 'Content-Type': 'application/json' },
      body: {
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: 'You are a helpful WhatsApp assistant.' },
          { role: 'user', content: 'hi' },
        ],
        max_tokens: 500,
        temperature: 0.7,
      },
    });
  });

  it('sends to OPENAI_BASE_URL, with the model, limits and system prompt asked for', async () => {
    const ai = client({ OPENAI_API_KEY: 'sk-test', OPENAI_BASE_URL: 'https://llm.example.com/v1' });

    await ai.complete('hi', { model: 'gpt-4o', maxTokens: 50, temperature: 0, systemPrompt: 'Be brief.' });

    expect(sent().url).toBe('https://llm.example.com/v1/chat/completions');
    expect(sent().body).toEqual({
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'hi' },
      ],
      max_tokens: 50,
      temperature: 0,
    });
  });

  it('chats with the history as given, and puts a system prompt first only when there is one', async () => {
    const ai = client();
    const history = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello!' },
      { role: 'user', content: 'How much is it?' },
    ] as const;

    await ai.chat([...history]);
    expect(sent().body.messages).toEqual(history);

    await ai.chat([...history], { systemPrompt: 'You sell shoes.' });
    expect(sent().body.messages).toEqual([{ role: 'system', content: 'You sell shoes.' }, ...history]);
  });

  it('reports the status a provider refused with, the error a request failed with, and a reply without choices', async () => {
    const ai = client();

    fetchMock.mockResolvedValueOnce(new Response('{"error":"quota"}', { status: 429 }));
    await expect(ai.complete('hi')).resolves.toEqual({ success: false, error: 'API error: 429' });

    fetchMock.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND llm.example.com'));
    await expect(ai.complete('hi')).resolves.toEqual({ success: false, error: 'getaddrinfo ENOTFOUND llm.example.com' });

    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await expect(ai.complete('hi')).resolves.toMatchObject({ success: false });

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'Hi' } }] }), { status: 200 }));
    await expect(ai.complete('hi')).resolves.toEqual({
      success: true,
      content: 'Hi',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    });
  });

  it('answers a customer with the business, their name, the knowledge and the last five messages', async () => {
    const ai = client();

    await ai.generateAutoReply('When do you open?', {
      businessName: 'Example Store',
      customerName: 'Ana',
      knowledgeContext: 'Open 08:00-17:00.',
      previousMessages: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
      model: 'gpt-4o',
    });

    const { body } = sent();
    expect(body).toMatchObject({ model: 'gpt-4o', max_tokens: 300, temperature: 0.7 });
    expect(body.messages[1]).toEqual({ role: 'user', content: 'When do you open?' });
    const system: string = body.messages[0].content;
    expect(system).toMatch(/^You are a helpful customer service assistant for Example Store\./);
    expect(system).toContain("The customer's name is Ana.");
    expect(system).toContain('Relevant knowledge base information:\nOpen 08:00-17:00.');
    expect(system).toContain('Previous conversation context:\nm2\nm3\nm4\nm5\nm6');
    expect(system).not.toContain('m1');
  });

  it("puts a custom prompt in the default instructions' place, on the server's default model", async () => {
    const ai = client();

    await ai.generateAutoReply('hi', { customPrompt: 'You are the front desk of Example Clinic.' });

    const { body } = sent();
    expect(body.model).toBe('gpt-4o-mini');
    const system: string = body.messages[0].content;
    expect(system).toMatch(/^You are the front desk of Example Clinic\./);
    expect(system).not.toContain('customer service assistant');
    expect(system).not.toContain('knowledge base');
    expect(system).toContain('Previous conversation context:\nNo previous messages');
  });

  it('reads the sentiment from a one-word answer, and refuses any other answer', async () => {
    const ai = client();

    fetchMock.mockImplementationOnce(async () => reply(' Positive\n'));
    await expect(ai.analyzeSentiment('Great service!')).resolves.toEqual({ success: true, sentiment: 'positive', confidence: 0.85 });
    expect(sent().body).toMatchObject({ max_tokens: 10, temperature: 0 });
    expect(sent().body.messages[1].content).toContain('Message: "Great service!"');

    fetchMock.mockImplementationOnce(async () => reply('It sounds positive.'));
    await expect(ai.analyzeSentiment('ok')).resolves.toEqual({ success: false, error: 'Invalid sentiment response' });

    fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }));
    await expect(ai.analyzeSentiment('ok')).resolves.toEqual({ success: false, error: 'API error: 500' });
  });

  it('translates into the language asked for, English by default', async () => {
    const ai = client();
    fetchMock.mockImplementation(async () => reply('Selamat pagi'));

    await expect(ai.translate('Good morning', 'Indonesian')).resolves.toMatchObject({ success: true, content: 'Selamat pagi' });
    expect(sent().body).toMatchObject({ max_tokens: 500, temperature: 0.3 });
    expect(sent().body.messages[1].content).toMatch(/^Translate the following message to Indonesian\./);

    await ai.translate('Selamat pagi');
    expect(sent().body.messages[1].content).toMatch(/^Translate the following message to English\./);
  });
});
