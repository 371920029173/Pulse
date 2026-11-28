/*
 * 判据 n3（2026-11-28）：写入侧的 embedding —— 成功就存向量、失败不阻塞写库且标 pending、关掉时一次网络都不发。
 * 全部用桩 fetch，**不打真实网络**。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EmbeddingWriter, KBStore, embeddingConfigFromEnv } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'she-embed-'));
const DB = join(dir, 'kb.' + 'sqlite');
const store = new KBStore(DB);
const group = store.createGroup({ name: 'embed/test' });

const mkMem = (title: string) => store.createMemory({
  groupIds: [group.id], kind: 'fact', title, content: `正文 ${title}`,
});

const cfgWith = (extra: Record<string, string>) => embeddingConfigFromEnv({
  SHE_KB_EMBEDDINGS: 'on', SHE_KB_EMBED_API_KEY: 'k', SHE_KB_EMBED_BASE_URL: 'http://stub', ...extra,
});

/** 桩 fetch：记录调用次数，按需返回成功/失败。 */
function stubFetch(mode: 'ok' | 'fail' | 'empty') {
  let calls = 0;
  const f = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls++;
    if (mode === 'fail') return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
    if (mode === 'empty') return { ok: true, status: 200, json: async () => ({ data: [] }) } as unknown as Response;
    const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: body.input.map((_, i) => ({ index: i, embedding: [0.1 * (i + 1), 0.2, 0.3] })) }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { f, calls: () => calls };
}

test('成功：写库之后向量进库，且没有 pending 标记', async () => {
  const mem = mkMem('成功那条');
  const stub = stubFetch('ok');
  const w = new EmbeddingWriter(store as never, cfgWith({}), stub.f);
  w.schedule(mem.id);
  await new Promise((r) => setTimeout(r, 20));

  const got = store.getVector(mem.id);
  assert.ok(got, '向量必须落库');
  assert.equal(got!.model, 'text-embedding-3-small');
  assert.equal(store.getMemory(mem.id)?.metadata?.embedding_pending, undefined);
  assert.equal(stub.calls(), 1);
});

test('【关键】embedding 失败不阻塞写库，只标 pending（记忆本身必须先在库里）', async () => {
  const mem = mkMem('失败那条');
  const stub = stubFetch('fail');
  const w = new EmbeddingWriter(store as never, cfgWith({}), stub.f);
  w.schedule(mem.id);
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(store.getMemory(mem.id), '写库本身必须成功');
  assert.equal(store.getVector(mem.id), null, '没算出来就不该有向量');
  assert.equal(store.getMemory(mem.id)?.metadata?.embedding_pending, true, '要留下待补算标记');
});

test('返回数量不符也算失败（不假装成功）', async () => {
  const mem = mkMem('空返回那条');
  const stub = stubFetch('empty');
  const w = new EmbeddingWriter(store as never, cfgWith({}), stub.f);
  w.schedule(mem.id);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store.getVector(mem.id), null);
  assert.equal(store.getMemory(mem.id)?.metadata?.embedding_pending, true);
});

test('后台补算：pending 的能补上，且报出 ok/failed 两个数', async () => {
  const mem = mkMem('待补算那条');
  store.updateMemory(mem.id, { metadata: { ...(store.getMemory(mem.id)?.metadata ?? {}), embedding_pending: true } });

  const stub = stubFetch('ok');
  const w = new EmbeddingWriter(store as never, cfgWith({}), stub.f);
  const r = await w.drainPending();

  assert.ok(r.ok >= 1, `至少补上 1 条：${JSON.stringify(r)}`);
  assert.equal(r.failed, 0);
  assert.ok(store.getVector(mem.id), '补算后应该有向量');
  assert.equal(store.getMemory(mem.id)?.metadata?.embedding_pending, false);
});

test('关掉时一次网络都不发（off 必须是真的 off）', async () => {
  const mem = mkMem('关掉那条');
  const stub = stubFetch('ok');
  const cfg = embeddingConfigFromEnv({ SHE_KB_EMBEDDINGS: 'off', SHE_KB_EMBED_API_KEY: 'k' });
  const w = new EmbeddingWriter(store as never, cfg, stub.f);
  w.schedule(mem.id);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(stub.calls(), 0, 'off 时不该发任何请求');
  assert.equal(store.getVector(mem.id), null);
});

test.after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
