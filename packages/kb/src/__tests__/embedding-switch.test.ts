/*
 * 判据 n5（2026-11-28）：开关语义。没有 key 的机器必须原样可用 —— 默认 off。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { embeddingConfigFromEnv } from '../index.js';

test('什么都没配 → 默认关（这是"无 key 环境也能跑"的前提）', () => {
  const cfg = embeddingConfigFromEnv({} as NodeJS.ProcessEnv);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.model, 'text-embedding-3-small');
});

test('有 key 但没写 SHE_KB_EMBEDDINGS → 仍然是关（auto 必须显式要求）', () => {
  const cfg = embeddingConfigFromEnv({ OPENAI_API_KEY: 'k' } as NodeJS.ProcessEnv);
  assert.equal(cfg.enabled, false);
});

test('auto = 有 key 才开；on = 强制开；off = 一律关', () => {
  assert.equal(embeddingConfigFromEnv({ SHE_KB_EMBEDDINGS: 'auto', OPENAI_API_KEY: 'k' } as never).enabled, true);
  assert.equal(embeddingConfigFromEnv({ SHE_KB_EMBEDDINGS: 'auto' } as never).enabled, false);
  assert.equal(embeddingConfigFromEnv({ SHE_KB_EMBEDDINGS: 'on' } as never).enabled, true);
  assert.equal(embeddingConfigFromEnv({ SHE_KB_EMBEDDINGS: 'off', OPENAI_API_KEY: 'k' } as never).enabled, false);
});

test('认不出的值 fail-closed（写错不等于打开）', () => {
  assert.equal(embeddingConfigFromEnv({ SHE_KB_EMBEDDINGS: 'yes', OPENAI_API_KEY: 'k' } as never).enabled, false);
  assert.equal(embeddingConfigFromEnv({ SHE_KB_EMBEDDINGS: 'TRUE', OPENAI_API_KEY: 'k' } as never).enabled, false);
});

test('baseUrl 末尾斜杠被剥掉（否则会拼出 //embeddings）', () => {
  const cfg = embeddingConfigFromEnv({ SHE_KB_EMBED_BASE_URL: 'https://x.test/v1///' } as never);
  assert.equal(cfg.baseUrl, 'https://x.test/v1');
});
