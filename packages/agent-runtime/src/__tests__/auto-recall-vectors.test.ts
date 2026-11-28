/*
 * v1：自动召回接向量的**端到端判据**（2026-11-28）。
 *
 * 之前 948/948 只证明"没破坏既有契约"，没有一条用例证明"开关打开后召回块里真的多了向量命中"。
 * 这里用 stub 引擎（不建真库）：query() 返回结构通道的结果，fuseVectors() 把一条本来不在
 * 结构结果里的节点提上来 —— 只要它是靠向量进来的，就说明接线通了。
 *
 * 三条：
 *   ① 开关关闭（默认）→ 召回块里**没有**那条向量专属条目，且与直调 renderAutoRecall 一致
 *   ② 开关打开（SHE_KB_EMBEDDINGS=local）→ 召回块里**出现**那条条目
 *   ③ 打开但引擎没有 fuseVectors（老引擎/别的实现）→ 退回结构结果，不抛错
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { renderAutoRecall } from '../auto-recall.js';

const KEYS = ['SHE_KB_EMBEDDINGS'];
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const k of KEYS) { saved.set(k, process.env[k]); delete process.env[k]; }
});
afterEach(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  saved.clear();
});

/* 结构通道只给一条；向量通道把第二条提上来。 */
const structuralNode = { id: 'n1', title: '端口被占用', content: 'EADDRINUSE 4577', groupIds: ['g1'] };
const vectorOnlyNode = { id: 'n2', title: '构建太慢', content: 'vite 冷启动六秒', groupIds: ['g1'] };

const baseResult = {
  nodes: [structuralNode],
  traces: [
    { nodeId: 'n1', groupPath: ['g1'], pulseSeeds: [], activationLevel: 1, reason: 'seed', lexicalScore: 9, finalScore: 9, signalBoost: 1, signalNotes: [] },
  ],
  groupsVisited: ['g1'],
  totalNodesScanned: 2,
  queryTimeMs: 1,
};

function makeSource(opts?: { withFuse?: boolean }) {
  return {
    query: () => baseResult,
    ...(opts?.withFuse === false
      ? {}
      : {
          fuseVectors: (r: typeof baseResult) => ({
            ...r,
            nodes: [vectorOnlyNode, ...r.nodes],
            traces: [
              { nodeId: 'n2', groupPath: ['g1'], pulseSeeds: [], activationLevel: 0.5, reason: 'vector', lexicalScore: 0, finalScore: 0.5, signalBoost: 1, signalNotes: [], via: ['structural', 'vector'] },
              ...r.traces,
            ],
          }),
        }),
  } as never;
}

const LONG_TEXT = '为什么打包这么慢，vite 冷启动到底卡在哪一步，有没有办法让它快一点';

test('① 开关关闭：召回块里没有向量专属条目（与改之前逐字节一致）', () => {
  const block = renderAutoRecall(makeSource(), LONG_TEXT);
  assert.match(block, /【自动召回】/, '应当有召回块');
  assert.ok(!block.includes('构建太慢'), `不该出现向量专属条目：\n${block}`);
});

test('② 开关打开（local）：向量专属条目出现在召回块里', () => {
  process.env.SHE_KB_EMBEDDINGS = 'local';
  const block = renderAutoRecall(makeSource(), LONG_TEXT);
  assert.match(block, /【自动召回】/, '应当有召回块');
  assert.ok(block.includes('构建太慢'), `向量命中应当进入召回块：\n${block}`);
});

test('③ 打开但引擎没有 fuseVectors：退回结构结果，不抛错', () => {
  process.env.SHE_KB_EMBEDDINGS = 'local';
  const block = renderAutoRecall(makeSource({ withFuse: false }), LONG_TEXT);
  assert.match(block, /端口被占用/, '结构结果仍然在');
  assert.ok(!block.includes('构建太慢'), '没有 fuseVectors 时不该凭空多出条目');
});
