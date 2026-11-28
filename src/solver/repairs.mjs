// 改正选项生成：
// 1. 只允许 owner 声明过的来源修改自己负责的字段；
// 2. immutable 字段与被标记 immutable 的照片事实禁止任何修改；
// 3. 每个选项是一组必须一起处理的事实变更，按合同三维成本（停机/重贴标签/重新核实）计量；
// 4. 保留完整 Pareto 前沿：总项数相同但各维度互有优劣的选项都要呈现给验收人员。

import { verify } from './constraints.mjs';

const ZERO = { downtime: 0, relabel: 0, recheck: 0 };

function addCost(acc, cost) {
  acc.downtime += cost.downtime;
  acc.relabel += cost.relabel;
  acc.recheck += cost.recheck;
}

function dominates(a, b) {
  const noWorse =
    a.cost.downtime <= b.cost.downtime &&
    a.cost.relabel <= b.cost.relabel &&
    a.cost.recheck <= b.cost.recheck;
  const strictlyBetter =
    a.cost.downtime < b.cost.downtime ||
    a.cost.relabel < b.cost.relabel ||
    a.cost.recheck < b.cost.recheck;
  return noWorse && strictlyBetter;
}

function isLocked(field, activeFacts, program) {
  if (program.immutables.has(field)) return true;
  return activeFacts.some(fact => fact.field === field && fact.immutable);
}

// 汇总某字段在全部证据（含尚未生效的新照片）中出现过的取值，
// 作为非变量 owner 字段的可选改正目标。
function poolFor(field, program, allEvidence) {
  if (program.variables.has(field)) {
    return program.variables.get(field).domain;
  }
  const values = [];
  for (const fact of allEvidence) {
    if (fact.field === field && !values.includes(fact.value)) values.push(fact.value);
  }
  return values;
}

function applyChanges(activeFacts, changes) {
  const next = activeFacts.map(fact => {
    const change = changes.find(item => item.field === fact.field);
    return change ? { ...fact, value: change.to } : fact;
  });
  const presentFields = new Set(next.map(fact => fact.field));
  for (const change of changes) {
    if (!presentFields.has(change.field)) {
      next.push({
        id: `proposed:${change.field}`,
        field: change.field,
        value: change.to,
        owner: change.owner,
      });
    }
  }
  return next;
}

// program: parseRules 结果；activeFacts: 当前生效事实；allEvidence: 含待生效照片的全量证据
export function planRepairs(program, activeFacts, allEvidence = activeFacts) {
  const baseline = verify(program, activeFacts);
  const currentByField = new Map();
  for (const fact of activeFacts) currentByField.set(fact.field, fact);

  // 每个可改字段的候选变更（每字段至多选择一个目标值）。
  const fieldChoices = [];
  for (const [field, grant] of program.owners) {
    if (isLocked(field, activeFacts, program)) continue;
    const current = currentByField.get(field) ?? null;
    const candidates = [];
    for (const value of poolFor(field, program, allEvidence)) {
      if (current && current.value === value) continue;
      candidates.push({
        field,
        from: current ? current.value : null,
        to: value,
        owner: grant.owner,
        action: grant.action,
        cost: grant.cost,
      });
    }
    fieldChoices.push(candidates);
  }

  const feasible = [];

  // 已经足以验收时，零改动本身就是一个选项。
  if (baseline.status === 'verified') {
    feasible.push({
      changes: [],
      cost: { ...ZERO },
      requiredApprovals: [],
      result: { status: 'verified', facts: activeFacts },
    });
  }

  const picks = new Array(fieldChoices.length).fill(-1);
  function walk(index) {
    if (index === fieldChoices.length) {
      const changes = [];
      for (let i = 0; i < picks.length; i++) {
        if (picks[i] >= 0) changes.push(fieldChoices[i][picks[i]]);
      }
      if (!changes.length) return;
      const candidateFacts = applyChanges(activeFacts, changes);
      const result = verify(program, candidateFacts);
      if (result.status !== 'verified') return;
      const cost = { ...ZERO };
      for (const change of changes) addCost(cost, change.cost);
      feasible.push({
        changes,
        cost,
        requiredApprovals: changes.map(change => ({
          owner: change.owner,
          field: change.field,
          value: change.to,
        })),
        result: { status: 'verified', facts: candidateFacts },
      });
      return;
    }
    for (let choice = -1; choice < fieldChoices[index].length; choice++) {
      picks[index] = choice;
      walk(index + 1);
    }
  }
  walk(0);

  // 按变更集合去重（同一字段目标值组合只保留一条）。
  const seen = new Set();
  const unique = feasible.filter(option => {
    const key = option.changes.map(c => `${c.field}=${c.to}`).sort().join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Pareto 前沿：任何被另一选项三维全面占优的选项都剔除；
  // 互不占优（含总项数相同但侧重不同）的选项全部保留。
  const frontier = unique.filter(
    option => !unique.some(other => other !== option && dominates(other, option))
  );

  frontier.sort((a, b) => {
    const ca = a.cost;
    const cb = b.cost;
    return (
      ca.downtime - cb.downtime ||
      ca.relabel - cb.relabel ||
      ca.recheck - cb.recheck ||
      a.changes.length - b.changes.length ||
      a.changes.map(c => c.field).join(',').localeCompare(b.changes.map(c => c.field).join(','))
    );
  });

  frontier.forEach((option, index) => {
    option.id = `O${index + 1}`;
  });

  return {
    baselineStatus: baseline.status,
    baseline,
    options: frontier,
    considered: unique.length,
  };
}
