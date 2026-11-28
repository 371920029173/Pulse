/*
 * 判据：无人值守的语义（2026-11-28）。
 *
 * 用户口径：「无人值守，就不确认了，不问直接做，这不算安全漏洞」。
 *
 * 分层要说清（第一次写这组判据时踩到的）：**"问人"在 tools.ts 的 boundaryDecision 那层**，
 * SandboxShell 这层只负责"破坏性命令默认拒"。所以这里用**破坏性命令**当探针：
 * 它是本层唯一会"因为没人批准而拒"的东西，正好用来验证 unattended 把"拒"变成了"执行"。
 *
 * 两条必须同时成立，缺一条就把它做成了"一律放行"：
 *   ① SHE_UNATTENDED=1 → 破坏性命令直接执行
 *   ② 没这个变量 → 仍然拒（fail-closed 不能被这条改动反过来）
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SandboxShell } from '../shell.js';

const dir = mkdtempSync(join(tmpdir(), 'she-unattended-'));
const KEYS = ['SHE_UNATTENDED', 'SHE_ALLOW_ALL_COMMANDS', 'SHE_SANDBOX'];
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const k of KEYS) { saved.set(k, process.env[k]); delete process.env[k]; }
});
afterEach(() => {
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  saved.clear();
});

const make = () =>
  new SandboxShell(dir, {
    allowAllCommands: false,
    denyDestructiveByDefault: true,
    outsideWorkspace: { policy: 'ask' },
  } as never);

/* 探针：本层会因为"没人批准"而拒的那类命令 */
const DESTRUCTIVE = () => 'rm -rf ' + join(dir, 'victim');

test('没有 SHE_UNATTENDED：破坏性命令仍然被拒（fail-closed 不能被这条改动反过来）', async () => {
  writeFileSync(join(dir, 'victim'), 'x');
  const r = await make().exec(DESTRUCTIVE());
  assert.equal(r.denied, true, '没有无人值守标记时应当拒绝');
});

test('SHE_UNATTENDED=1：同一条命令直接执行', async () => {
  writeFileSync(join(dir, 'victim'), 'x');
  process.env.SHE_UNATTENDED = '1';
  const r = await make().exec(DESTRUCTIVE());
  assert.notEqual(r.denied, true, `无人值守时不该被拦：${r.stderr ?? ''}`);
});

test('认得出 1/true/yes/on；认不出的一律当关', async () => {
  const cases: Array<[string, boolean]> = [['1', true], ['TRUE', true], ['yes', true], ['on', true], ['0', false], ['maybe', false]];
  for (const [v, want] of cases) {
    writeFileSync(join(dir, 'victim'), 'x');
    process.env.SHE_UNATTENDED = v;
    const r = await make().exec(DESTRUCTIVE());
    assert.equal(r.denied !== true, want, `SHE_UNATTENDED=${v} 期望${want ? '放行' : '拦下'}`);
  }
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
