/*
 * 判据（2026-12-10，n7）：上下文模式占比的**取值语义**。
 *
 * 这个值直接决定预算怎么切，所以坏值必须 fail-safe —— 不是"报错让用户猜"，
 * 而是钳到合法范围或回默认，并且 0 与 100 都是**合法**值（不能当成"没设置"）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../config.js';

const withEnv = (split: string | undefined) => {
  const saved = process.env.SHE_CONTEXT_SPLIT;
  if (split === undefined) delete process.env.SHE_CONTEXT_SPLIT;
  else process.env.SHE_CONTEXT_SPLIT = split;
  try {
    return loadConfig(process.cwd()).context.modeSplit;
  } finally {
    if (saved === undefined) delete process.env.SHE_CONTEXT_SPLIT;
    else process.env.SHE_CONTEXT_SPLIT = saved;
  }
};

test('① 不设时默认 50（各一半）', () => {
  assert.equal(withEnv(undefined), 50);
});

test('② 0 与 100 都是合法值，不能被当成"没设置"', () => {
  assert.equal(withEnv('0'), 0);
  assert.equal(withEnv('100'), 100);
});

test('③ 中间值原样保留', () => {
  assert.equal(withEnv('37'), 37);
});

test('④ 越界钳到 0..100', () => {
  assert.equal(withEnv('-20'), 0);
  assert.equal(withEnv('150'), 100);
});

test('⑤ 非数字回默认 50（NaN 流进预算会让两边都拿不到 token）', () => {
  assert.equal(withEnv('abc'), 50);
  assert.equal(withEnv(''), 50);
});
