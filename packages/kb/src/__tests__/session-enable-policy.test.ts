/*
 * 判据（2026-12-10，n8）：会话库只对"启用之后新建的会话"生效。
 *
 * 这条规则存在的唯一理由：**不让现有会话失忆**。
 * 所以判据的重点不是"新会话能用"，而是三种边界下**都退回全局库**：
 *   ① 没有启用时间戳 → 全局（宁可维持现状）
 *   ② 会话创建时间早于启用时间 → 全局（老会话的记忆在全局库里）
 *   ③ 会话创建时间缺失 → 全局（无法判断新旧，当老的）
 *   ④ 新会话（晚于启用时间）→ 会话库
 *   ⑤ force → 会话库（测试与手动迁移）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldUseSessionKb } from '../index.js';

const ENABLED = 1_700_000_000_000; /* 固定的"启用时刻"，不依赖当前时间 */

test('① 没有启用时间戳 → 不用会话库', () => {
  assert.equal(shouldUseSessionKb(ENABLED + 1000, undefined), false);
  assert.equal(shouldUseSessionKb(ENABLED + 1000, 0), false);
});

test('② 老会话（创建早于启用）→ 不用会话库（记忆在全局库里，不能搬走）', () => {
  assert.equal(shouldUseSessionKb(ENABLED - 1, ENABLED), false);
  assert.equal(shouldUseSessionKb(ENABLED - 86_400_000, ENABLED), false);
});

test('③ 会话创建时间缺失 → 不用会话库', () => {
  assert.equal(shouldUseSessionKb(undefined, ENABLED), false);
  assert.equal(shouldUseSessionKb(0, ENABLED), false);
});

test('④ 启用之后新建的会话 → 用会话库', () => {
  assert.equal(shouldUseSessionKb(ENABLED + 1, ENABLED), true);
});

test('⑤ force 显式打开 → 用会话库（测试与迁移用）', () => {
  assert.equal(shouldUseSessionKb(ENABLED - 1, ENABLED, true), true);
  assert.equal(shouldUseSessionKb(undefined, undefined, true), true);
});
