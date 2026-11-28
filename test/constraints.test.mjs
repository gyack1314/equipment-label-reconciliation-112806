import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { parseRules } from '../src/dsl/parser.mjs';
import { verify, buildChecklist, evalCondition } from '../src/solver/constraints.mjs';

const rulesText = await readFile(new URL('../inputs/site.rules', import.meta.url), 'utf8');
const program = parseRules(rulesText);

const facts = (overrides = {}) => [
  { id: 'A', field: 'cabinetA', value: overrides.cabinetA ?? 'R1', owner: 'install' },
  { id: 'B', field: 'cabinetB', value: overrides.cabinetB ?? 'R1', owner: 'vendor' },
  { id: 'C', field: 'feedA', value: overrides.feedA ?? 'high', owner: 'inspection' },
  { id: 'S1', field: 'a.serial', value: 's7' },
  { id: 'S2', field: 'b.serial', value: 's7' },
];

test('同序列号进同一柜构成必然矛盾，并给出最小事实核', () => {
  const result = verify(program, facts());
  assert.equal(result.status, 'contradiction');
  // 互斥的两个柜位事实 + 让互斥条件成立的两个序列号事实。
  assert.deepEqual(result.contradiction.factIds.sort(), ['A', 'B', 'S1', 'S2']);
  assert.deepEqual(result.contradiction.immutables.sort(), ['S1', 'S2']);
  const checklist = buildChecklist(program, facts(), result.contradiction);
  assert.equal(checklist.length, 4);
  assert.ok(checklist.every(item => ['id', 'field', 'value', 'owner', 'immutable'].every(k => k in item)));
});

test('移走事实核中的任一事实后矛盾消失，证明事实核是最小的', () => {
  for (const id of ['A', 'B', 'S1', 'S2']) {
    const reduced = facts().filter(f => f.id !== id);
    assert.notEqual(
      verify(program, reduced).status,
      'contradiction',
      `移除 ${id} 后矛盾应当解除`
    );
  }
  // 不属于该规则的条件事实 C 不在核内，移走它不影响 distinct 矛盾。
  assert.equal(verify(program, facts().filter(f => f.id !== 'C')).status, 'contradiction');
});

test('序列号不同则互斥规则休眠，记录足以验收', () => {
  const ok = facts();
  ok.find(f => f.id === 'S2').value = 's9';
  const result = verify(program, ok);
  assert.equal(result.status, 'verified');
  assert.equal(result.contradiction, null);
});

test('资料缺失且仍有多组可能时判 underdetermined', () => {
  // 只知道一个柜位，另一柜位与条件事实均缺资料，仍存在多组可行补全。
  const partial = [{ id: 'A', field: 'cabinetA', value: 'R1' }];
  const result = verify(program, partial);
  assert.equal(result.status, 'underdetermined');
  assert.ok(result.missingFields.includes('feedA'));
  assert.ok(result.models.length > 1);
});

test('同字段两份冲突事实直接构成矛盾', () => {
  const conflicted = [
    ...facts(),
    { id: 'X', field: 'feedA', value: 'low' },
  ];
  const result = verify(program, conflicted);
  assert.equal(result.status, 'contradiction');
  assert.deepEqual(result.directConflicts[0].field, 'feedA');
});

test('条件事实缺失时 when 求值为未知（null），规则休眠不冤枉', () => {
  const when = program.rules[1].when;
  assert.equal(evalCondition(when, { cabinetA: 'R1' }), null);
  assert.equal(evalCondition(when, { feedA: 'low' }), false);
  assert.equal(evalCondition(when, { feedA: 'high' }), true);
});

test('atmost 数量约束：同值占用超限即违规', () => {
  const p = parseRules(`
    variable x in {a,b}
    variable y in {a,b}
    atmost 1 of x,y
  `);
  assert.equal(verify(p, [
    { id: '1', field: 'x', value: 'a' },
    { id: '2', field: 'y', value: 'a' },
  ]).status, 'contradiction');
  assert.equal(verify(p, [
    { id: '1', field: 'x', value: 'a' },
    { id: '2', field: 'y', value: 'b' },
  ]).status, 'verified');
});
