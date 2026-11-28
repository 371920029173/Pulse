/**
 * 判据：向量第三通道的**纯逻辑**（2026-11-28）。
 *
 * 不打真实网络：embedding 用桩。这里钉的是"融合与相似度算得对"，以及"关掉时什么都不发生"。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cosine, decodeVector, embeddingsEnabled, encodeVector, rrfFuse, sameDimension } from '../vectors.js';

test('向量往返不丢精度（Float32 精度的边界）', () => {
  const v = [0.5, -0.25, 1e-7, 123.456];
  const back = decodeVector(encodeVector(v));
  assert.equal(back.length, v.length);
  assert.ok(Math.abs(back[0] - 0.5) < 1e-6);
  assert.ok(Math.abs(back[3] - 123.456) < 1e-2, 'Float32 存 123.456 会有截断，但必须同量级');
});

test('余弦：同向为 1、正交为 0、反向为 −1', () => {
  assert.equal(Math.round(cosine(new Float32Array([1, 0]), new Float32Array([2, 0])) * 100) / 100, 1);
  assert.equal(Math.round(cosine(new Float32Array([1, 0]), new Float32Array([0, 1]))), 0);
  assert.equal(Math.round(cosine(new Float32Array([1, 0]), new Float32Array([-1, 0]))), -1);
  assert.equal(cosine(new Float32Array([0, 0]), new Float32Array([1, 1])), 0, '零向量不该算出 NaN');
});

test('维度不同时不参与比较（换 embedding 模型后的旧向量）', () => {
  assert.equal(sameDimension(new Float32Array([1, 2]), new Float32Array([1, 2, 3])), false);
  assert.equal(sameDimension(new Float32Array([1, 2]), new Float32Array([1, 2])), true);
});

test('【关键】RRF：三通道各自的第一名合成后，被两条通道都命中的那个排最前', () => {
  const fused = rrfFuse([
    { channel: 'lexical', ids: ['a', 'b', 'c'] },
    { channel: 'structural', ids: ['b', 'a', 'd'] },
    { channel: 'vector', ids: ['e', 'a'] },
  ]);
  assert.equal(fused[0].id, 'a', `a 在三条通道里都有，必须第一：${JSON.stringify(fused)}`);
  assert.deepEqual(fused[0].via.sort(), ['lexical', 'structural', 'vector']);
  const b = fused.find((h) => h.id === 'b');
  assert.deepEqual(b?.via.sort(), ['lexical', 'structural']);
});

test('RRF：单通道的极端优势不会压过双通道命中（k=60 把名次差压平）', () => {
  const fused = rrfFuse([
    { channel: 'vector', ids: ['only-vector'] },
    { channel: 'lexical', ids: ['x', 'y', 'both'] },
    { channel: 'structural', ids: ['z', 'both'] },
  ]);
  const top = fused[0].id;
  assert.equal(top, 'both', `被两通道命中的 must 排在单通道第 1 名之前：${JSON.stringify(fused.map((f) => f.id))}`);
});

test('开关语义：off 一律不开，auto 看有没有 key，on 强制开', () => {
  assert.equal(embeddingsEnabled(undefined, true), false, '默认必须是关');
  assert.equal(embeddingsEnabled('off', true), false);
  assert.equal(embeddingsEnabled('auto', false), false);
  assert.equal(embeddingsEnabled('auto', true), true);
  assert.equal(embeddingsEnabled('on', false), true, 'on 是显式要求，即使暂时没 key');
  assert.equal(embeddingsEnabled('乱填', true), false, '认不出的值按关处理（fail-closed）');
});
