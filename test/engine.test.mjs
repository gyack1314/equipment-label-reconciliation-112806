import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { parseRules } from '../src/dsl/parser.mjs';
import { CaseEngine } from '../src/engine/case.mjs';

const rulesText = await readFile(new URL('../inputs/site.rules', import.meta.url), 'utf8');
const bundle = JSON.parse(await readFile(new URL('../inputs/evidence.json', import.meta.url), 'utf8'));
const program = parseRules(rulesText);

const queued = [bundle.alternativePhoto, bundle.fixedPhoto, bundle.failedApproval.arrives];

function newEngine() {
  return new CaseEngine(program, bundle.baseline, { evidenceBundle: queued });
}

test('供货组先同意，新照片补齐缺失事实后原同意继续有效并能完成验收', () => {
  const engine = newEngine();
  engine.run(bundle.events); // scan, propose, approve vendor B, receive N(12), recheck, apply
  const report = engine.report();

  assert.equal(report.status, 'verified');
  const consent = report.consents.find(c => c.role === 'vendor');
  assert.equal(consent.status, 'consumed');
  // 照片的拍摄时间与入库时间分别留痕。
  const received = engine.log.find(l => l.type === 'receive');
  assert.equal(received.receivedAt, 12);
  assert.equal(engine.evidence.find(e => e.id === 'N').captured, 8);
  // 被新照片作废的旧条件事实不再进入台账。
  assert.ok(!report.ledger.some(f => f.field === 'feedA' && f.value === 'high'));
  assert.ok(report.ledger.some(f => f.field === 'feedA' && f.value === 'low'));
});

test('同意所依赖的柜位被不可变照片否决时，同意撤回待审且不得执行', () => {
  const engine = newEngine();
  engine.handle(['scan']);
  engine.handle(bundle.failedApproval.approval); // approve vendor cabinetB R2
  engine.handle(['receive', 'M', 12]);

  const report = engine.report();
  const consent = report.consents[0];
  assert.equal(consent.status, 'withdrawn');
  assert.match(consent.withdrawnReason, /锁定/);
  // 改 cabinetB 的选项整体消失，只剩不碰锁死字段的路线。
  assert.ok(!report.options.some(o => o.changes.some(c => c.field === 'cabinetB')));
  assert.equal(report.status, 'contradiction');
});

test('不可变柜位照片入库后，改错柜位的路线被封死，只允许补证/改条件', () => {
  const engine = newEngine();
  engine.handle(['scan']);
  engine.handle(['receive', 'D', 10]);
  const report = engine.report();

  assert.ok(!report.options.some(o => o.changes.some(c => c.field === 'cabinetA')));
  assert.ok(report.contradiction.immutables.includes('D'));
  // 矛盾核必须包含让互斥条件成立的序列号事实。
  assert.deepEqual(report.contradiction.factIds.sort(), ['B', 'D', 'S1', 'S2']);
});

test('联合改正缺一方同意时禁止执行半组，补齐后原子完成', () => {
  const joint = bundle.needsJoint;
  const jointProgram = parseRules(`${rulesText}\n${joint.appendRule}\n`);
  const facts = Object.entries(joint.start).map(([field, value], i) => ({
    id: `J${i + 1}`,
    field,
    value,
  }));
  const engine = new CaseEngine(jointProgram, facts);
  engine.handle(['propose']);
  engine.handle(['approve', 'install', 'cabinetA', 'R2']);

  const blocked = engine.handle(['apply']);
  assert.equal(blocked.held, true);
  assert.match(blocked.reason, /半组/);
  // 半组被拦后台账保持原样，没有留下更坏记录。
  assert.equal(engine.ledger.find(f => f.field === 'cabinetA').value, 'R1');

  engine.handle(['approve', 'vendor', 'cabinetB', 'R1']);
  const done = engine.handle(['apply']);
  assert.equal(done.held, false);
  assert.equal(engine.report().status, 'verified');
  assert.equal(engine.ledger.find(f => f.field === 'cabinetA').value, 'R2');
  assert.equal(engine.ledger.find(f => f.field === 'cabinetB').value, 'R1');
});

test('无权来源的批准被拒绝，不可变字段禁止批准', () => {
  const engine = newEngine();
  engine.handle(['scan']);
  assert.throws(
    () => engine.handle(['approve', 'vendor', 'cabinetA', 'R2']),
    /无权批准/
  );
  assert.throws(
    () => engine.handle(['approve', 'inspection', 'a.serial', 's8']),
    /不可变事实/
  );
});

test('同一照片不得重复入库，未知照片 ID 明确报错', () => {
  const engine = newEngine();
  engine.handle(['receive', 'N', 12]);
  assert.throws(() => engine.handle(['receive', 'N', 13]), /不得重复登记/);
  assert.throws(() => engine.handle(['receive', 'NOPE', 13]), /未在资料包中找到/);
});

test('多个选项同时同意齐备时不替验收人员选择', () => {
  const engine = newEngine();
  engine.handle(['scan']);
  engine.handle(['propose']);
  // 同时批准两条互不占优路线所需的全部成员。
  engine.handle(['approve', 'vendor', 'cabinetB', 'R2']);
  engine.handle(['approve', 'install', 'cabinetA', 'R2']);
  engine.handle(['approve', 'inspection', 'feedA', 'low']);
  const held = engine.handle(['apply']);
  assert.equal(held.held, true);
  assert.match(held.reason, /显式选择/);
  // 显式指定其中一条则正常执行。
  const chosen = engine.handle(['apply', 'O1']);
  assert.equal(chosen.held, false);
  assert.equal(engine.report().status, 'verified');
});

test('撤回的同意不能再支撑执行，必须重新批准', () => {
  const engine = newEngine();
  engine.handle(['scan']);
  engine.handle(['approve', 'vendor', 'cabinetB', 'R2']);
  engine.handle(['receive', 'M', 12]); // 撤回
  const report = engine.report();
  const option = report.options[0];
  assert.equal(option.readiness.ready, false);
  assert.ok(option.readiness.missing.length > 0);
});

test('新照片只证明部分事实：仍被需要的同意保留，前提消失的同意撤回', () => {
  const engine = newEngine();
  engine.handle(['scan']);
  engine.handle(['propose']);
  // 两条 Pareto 路线涉及的三名成员都先表态。
  engine.handle(['approve', 'vendor', 'cabinetB', 'R2']);
  engine.handle(['approve', 'install', 'cabinetA', 'R2']);
  engine.handle(['approve', 'inspection', 'feedA', 'low']);

  // 新照片证明 feedA 确实应为 low：补证同意的前提消失，但柜位同意不受影响。
  engine.handle(['receive', 'N', 12]);
  const consents = Object.fromEntries(engine.report().consents.map(c => [c.field, c]));
  assert.equal(consents.cabinetB.status, 'granted');
  assert.equal(consents.cabinetA.status, 'granted');
  assert.equal(consents.feedA.status, 'withdrawn');
  assert.match(consents.feedA.withdrawnReason, /没有任何待选改正仍需要/);

  // 柜位类同意都保留：照片让 O2 不再需要补证，两条柜位路线同时就绪，
  // 由验收人员显式选择，引擎不替人拍板。
  const ready = engine.report().options.filter(o => o.readiness.ready);
  assert.deepEqual(ready.map(o => o.changes.map(c => c.field)).sort(), [
    ['cabinetA'],
    ['cabinetB'],
  ]);
  const held = engine.handle(['apply']);
  assert.equal(held.held, true);
  assert.match(held.reason, /显式选择/);
});

test('资料缺失阶段为 underdetermined，补齐证据后才允许验收', () => {
  const partial = [
    { id: 'A', field: 'cabinetA', value: 'R1' },
    { id: 'S1', field: 'a.serial', value: 's7' },
    { id: 'S2', field: 'b.serial', value: 's7' },
  ];
  const engine = new CaseEngine(program, partial);
  assert.equal(engine.report().status, 'underdetermined');
  assert.ok(engine.report().missingFields.includes('feedA'));
});

test('应用结果比原台账更坏时第二道护栏拒绝落账', () => {
  const partial = [
    { id: 'A', field: 'cabinetA', value: 'R1' },
    { id: 'S1', field: 'a.serial', value: 's7' },
    { id: 'S2', field: 'b.serial', value: 's7' },
  ];
  const engine = new CaseEngine(program, partial);
  assert.equal(engine.report().status, 'underdetermined');

  // 注入一个伪选项：声称已批准，但其落地事实互相冲突，会把台账推入 contradiction。
  const conflicting = [
    ...partial,
    { id: 'B', field: 'cabinetB', value: 'R1' },
    { id: 'C', field: 'feedA', value: 'high' },
  ];
  engine.lastPlan = {
    options: [
      {
        id: 'EVIL',
        changes: [{ field: 'cabinetB', from: null, to: 'R1', owner: 'vendor' }],
        cost: { downtime: 0, relabel: 0, recheck: 0 },
        requiredApprovals: [],
        result: { status: 'contradiction', facts: conflicting },
      },
    ],
  };
  const held = engine.handle(['apply', 'EVIL']);
  assert.equal(held.held, true);
  assert.match(held.reason, /更坏/);
  // 台账维持原状，没有留下更坏记录。
  assert.equal(engine.report().status, 'underdetermined');
});
