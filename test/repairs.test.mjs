import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { parseRules } from '../src/dsl/parser.mjs';
import { planRepairs } from '../src/solver/repairs.mjs';

const rulesText = await readFile(new URL('../inputs/site.rules', import.meta.url), 'utf8');
const program = parseRules(rulesText);

const baseline = [
  { id: 'A', field: 'cabinetA', value: 'R1', owner: 'install' },
  { id: 'B', field: 'cabinetB', value: 'R1', owner: 'vendor' },
  { id: 'C', field: 'feedA', value: 'high', owner: 'inspection' },
  { id: 'S1', field: 'a.serial', value: 's7' },
  { id: 'S2', field: 'b.serial', value: 's7' },
];
const queued = [{ id: 'N', field: 'feedA', value: 'low', supersedes: 'C', captured: 8 }];

test('同一矛盾产生两条互不占优的改正，三维成本分别保留', () => {
  const plan = planRepairs(program, baseline, [...baseline, ...queued]);
  assert.equal(plan.baselineStatus, 'contradiction');
  assert.equal(plan.options.length, 2);

  const [o1, o2] = plan.options;
  // 选项一：只重贴标签（vendor 改 cabinetB），零停机零补证。
  assert.deepEqual(o1.cost, { downtime: 0, relabel: 2, recheck: 0 });
  assert.deepEqual(o1.changes.map(c => c.field), ['cabinetB']);

  // 选项二：停机改柜 + 补证，不重贴标签；与选项一互有优劣，不能因项数不同被吞掉。
  assert.deepEqual(o2.cost, { downtime: 1, relabel: 0, recheck: 1 });
  assert.deepEqual(o2.changes.map(c => c.field).sort(), ['cabinetA', 'feedA']);
});

test('不可变字段锁死后，对应 owner 不再产生候选改动', () => {
  const locked = [
    ...baseline,
    { id: 'D', field: 'cabinetA', value: 'R1', immutable: true },
  ];
  const plan = planRepairs(program, locked, [...locked, ...queued]);
  for (const option of plan.options) {
    assert.ok(!option.changes.some(c => c.field === 'cabinetA'), '锁死字段不得出现在改正中');
  }
});

test('已验收台账只给出零成本零改动选项', () => {
  const healthy = baseline.map(f =>
    f.field === 'cabinetB' ? { ...f, value: 'R2' } : f
  );
  const plan = planRepairs(program, healthy, healthy);
  assert.equal(plan.baselineStatus, 'verified');
  assert.equal(plan.options.length, 1);
  assert.deepEqual(plan.options[0].cost, { downtime: 0, relabel: 0, recheck: 0 });
  assert.deepEqual(plan.options[0].changes, []);
});

test('每条选项都带按成员列明的批准要求', () => {
  const plan = planRepairs(program, baseline, [...baseline, ...queued]);
  const joint = plan.options.find(o => o.changes.length === 2);
  assert.deepEqual(
    joint.requiredApprovals.map(a => `${a.owner}:${a.field}=${a.value}`),
    ['install:cabinetA=R2', 'inspection:feedA=low']
  );
});

test('被另一选项三维全面占优的候选不会进入前沿', () => {
  const p = parseRules(`
    variable x in {a,b}
    owner x team edit (1,1,1)
  `);
  // 没有规则可违反：任何改动都属多余，零改动占优一切。
  const facts = [{ id: 'F', field: 'x', value: 'a' }];
  const plan = planRepairs(p, facts, facts);
  assert.equal(plan.options.length, 1);
  assert.deepEqual(plan.options[0].changes, []);
});
