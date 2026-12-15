import { describe, expect, it } from 'vitest';
import { assertOpenSourceOnly, getOpenSourceAgentStatus } from '../services/openSourceAgent';

describe('VedaFlow Admin Open-Source AI Guardrail', () => {
  it('allows open-source models and runtimes (Ollama, Cloudflare AI Qwen/Llama, Groq, HuggingFace)', () => {
    expect(() => assertOpenSourceOnly('http://localhost:11434/v1', 'qwen2.5:3b')).not.toThrow();
    expect(() => assertOpenSourceOnly('https://api.cloudflare.com', '@cf/qwen/qwen2.5-7b-instruct-fp8')).not.toThrow();
    expect(() => assertOpenSourceOnly('https://api.groq.com/openai/v1', 'llama-3.1-8b-instant')).not.toThrow();
    expect(() => assertOpenSourceOnly('https://router.huggingface.co/v1', 'Qwen/Qwen2.5-7B-Instruct')).not.toThrow();
  });

  it('strictly blocks Gemini, ChatGPT/OpenAI, and Claude proprietary endpoints or models', () => {
    expect(() => assertOpenSourceOnly('https://generativelanguage.googleapis.com', 'gemini-3.5-flash')).toThrow(/Blocked proprietary/i);
    expect(() => assertOpenSourceOnly('https://api.openai.com/v1', 'gpt-4o-mini')).toThrow(/Blocked proprietary/i);
    expect(() => assertOpenSourceOnly('https://openrouter.ai/api/v1', 'google/gemini-2.5-flash')).toThrow(/Blocked proprietary/i);
    expect(() => assertOpenSourceOnly('https://api.anthropic.com/v1', 'claude-3-5-sonnet')).toThrow(/Blocked proprietary/i);
  });

  it('exposes structured Open-Source Agent status without throwing', () => {
    const st = getOpenSourceAgentStatus();
    expect(typeof st.ready).toBe('boolean');
    expect(typeof st.provider).toBe('string');
  });
});
