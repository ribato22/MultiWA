// POST /ai/complete spends the server's OpenAI key for any member or API key: the caller picks the model and the
// answer's length only within what the server allows.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { AIController, completionLimits } from './ai.controller';

const ai = { complete: vi.fn().mockResolvedValue({ success: true, content: 'hi' }) };
const controller = new AIController(ai as never);

afterEach(() => {
  vi.unstubAllEnvs();
  ai.complete.mockClear();
});

describe('POST /ai/complete', () => {
  it('takes the default model and length, and the default model by name', async () => {
    await controller.complete({ prompt: 'hello' });
    await controller.complete({ prompt: 'hello', model: 'gpt-4o-mini', maxTokens: 2000 });
    expect(ai.complete).toHaveBeenCalledTimes(2);
    expect(ai.complete).toHaveBeenLastCalledWith('hello', expect.objectContaining({ model: 'gpt-4o-mini', maxTokens: 2000 }));
  });

  it('refuses a model the server does not allow, and a longer answer than it allows, without calling the AI', async () => {
    await expect(controller.complete({ prompt: 'hello', model: 'gpt-4.5-preview' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(controller.complete({ prompt: 'hello', maxTokens: 2001 })).rejects.toThrow('maxTokens must be at most 2000');
    expect(ai.complete).not.toHaveBeenCalled();
  });

  it('takes the models and the length the server sets', async () => {
    vi.stubEnv('OPENAI_ALLOWED_MODELS', ' llama3:8b , qwen2.5 ');
    vi.stubEnv('OPENAI_MAX_TOKENS', '8000');
    expect(completionLimits()).toEqual({ models: ['llama3:8b', 'qwen2.5'], maxTokens: 8000 });
    await controller.complete({ prompt: 'hello', model: 'qwen2.5', maxTokens: 8000 });
    await expect(controller.complete({ prompt: 'hello', model: 'gpt-4o-mini' })).rejects.toThrow('llama3:8b, qwen2.5');
  });

  it('reads an empty or broken setting as the default', () => {
    expect(completionLimits({ OPENAI_ALLOWED_MODELS: ' , ', OPENAI_MAX_TOKENS: 'lots' })).toEqual({ models: ['gpt-4o-mini'], maxTokens: 2000 });
    expect(completionLimits({ OPENAI_MAX_TOKENS: '0' }).maxTokens).toBe(2000);
  });
});
