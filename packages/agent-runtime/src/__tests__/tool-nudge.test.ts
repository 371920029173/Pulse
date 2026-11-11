import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nudgeLine, nudgeTool, nudgeMissingTool } from '../tool-nudge.js';

const ALL = ['propose_change', 'fs_write', 'plan_create', 'plan_add_steps', 'kb_query', 'kb_get', 'shell', 'grep', 'report_write', 'ask_user'];

test('说了"建议把 X 改成 Y"却没落成提案 → 点名 propose_change', () => {
  const line = nudgeLine({ text: '建议把这段逻辑抽成一个函数。', usedTools: [], available: ALL });
  assert.match(line, /propose_change|fs_write/);
});

test('同样的建议，这一轮已经提过提案 → 不再提示', () => {
  assert.equal(nudgeLine({ text: '建议把这段逻辑抽成一个函数。', usedTools: ['propose_change'], available: ALL }), '');
});

test('点名的工具必须真的注册了：没提案工具时退到 fs_write，都没有就不提示', () => {
  assert.match(nudgeLine({ text: '应该加一个超时。', usedTools: [], available: ['fs_write'] }), /直接改/);
  assert.equal(nudgeLine({ text: '应该加一个超时。', usedTools: [], available: ['grep'] }), '');
});

test('"就这么定了"却没建计划 → 点名 plan_create', () => {
  assert.match(nudgeLine({ text: '就这么定了，按这个来。', usedTools: [], available: ALL }), /plan_create/);
});

test('凭"我记得"下结论 → 让去查库', () => {
  assert.match(nudgeLine({ text: '我记得上次是这么处理的。', usedTools: [], available: ALL }), /kb_query/);
});

test('闲聊轮不打扰：认不出来就不给', () => {
  assert.equal(nudgeLine({ text: '好的，明白了。', usedTools: [], available: ALL }), '');
});

test('一次最多一条：同时命中多个规则时只给第一条', () => {
  const line = nudgeLine({ text: '我记得这应该改一下，就这么定了。', usedTools: [], available: ALL });
  assert.equal(line.split('\n').length, 1);
});

test('群里要的是工具名，不是一句话', () => {
  assert.deepEqual(nudgeTool({ text: '建议加个校验。', usedTools: [], available: ALL })?.tool, 'propose_change');
  assert.equal(nudgeTool({ text: '好的。', usedTools: [], available: ALL }), null);
});

const MORE = [...ALL, 'map_contracts', 'tree_create', 'errorbook_lookup', 'schedule_create'];

test('接口对不上 → map_contracts（没有就退到 grep）', () => {
  assert.match(nudgeLine({ text: '前端调的这个端点跟后端接口对不上。', usedTools: [], available: MORE }), /map_contracts/);
  assert.match(nudgeLine({ text: '接口对不上。', usedTools: [], available: ['grep', 'fs_read'] }), /命令输出|grep|跑一遍/);
});

test('多步的活 → 先立结构（tree_create 或 plan_create）', () => {
  const line = nudgeLine({ text: '这事分几步做，先做哪一块？', usedTools: [], available: MORE });
  assert.match(line, /tree_create|plan_create/);
});

test('同一个错又犯了 → 去查错题本', () => {
  assert.match(nudgeLine({ text: '又踩了同一个错。', usedTools: [], available: MORE }), /errorbook_lookup/);
});

test('说了"每天"却没建定时任务 → 点名 schedule_create', () => {
  assert.match(nudgeLine({ text: '每天早上检查一下构建。', usedTools: [], available: MORE }), /schedule_create/);
});

test('规则命中但工具没注册：默认不打扰，verbose 时说明缺什么', () => {
  const input = { text: '每天早上检查一下构建。', usedTools: [], available: ['fs_read', 'grep'] };
  assert.equal(nudgeMissingTool(input), '');
  assert.match(nudgeMissingTool(input, { verbose: true }), /schedule_create/);
});

test('工具在的时候不报缺', () => {
  assert.equal(nudgeMissingTool({ text: '每天早上检查一下构建。', usedTools: [], available: MORE }, { verbose: true }), '');
});
