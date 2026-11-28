// 核验器：在声明规则与现场事实之间求全部可行模型，
// 区分必然矛盾（contradiction）、资料缺失仍有多组可能（underdetermined）、
// 足以验收（verified），并在矛盾时给出最小矛盾事实核与逐字段核对清单。

function indexFacts(facts) {
  const byField = new Map();
  for (const fact of facts) {
    if (!byField.has(fact.field)) byField.set(fact.field, []);
    byField.get(fact.field).push(fact);
  }
  return byField;
}

export function evalCondition(node, map) {
  switch (node.kind) {
    case 'compare': {
      if (!(node.field in map)) return null; // 左侧事实缺失，无法判定
      // 右侧若与某个已知字段同名则按字段引用处理，否则按字面量处理。
      const right = node.rightIsField
        ? (node.value in map ? map[node.value] : null)
        : node.value;
      if (right === null) return null;
      return node.op === '=' ? map[node.field] === right : map[node.field] !== right;
    }
    case 'and': {
      let anyUnknown = false;
      for (const child of node.children) {
        const result = evalCondition(child, map);
        if (result === null) anyUnknown = true;
        else if (!result) return false;
      }
      return anyUnknown ? null : true;
    }
    case 'or': {
      let anyUnknown = false;
      for (const child of node.children) {
        const result = evalCondition(child, map);
        if (result === true) return true;
        if (result === null) anyUnknown = true;
      }
      return anyUnknown ? null : false;
    }
    default:
      throw new Error(`未知条件节点类型 ${node.kind}`);
  }
}

// 在给定取值映射上评估全部规则，返回被违反的规则及参与事实。
export function findViolations(rules, map, byField) {
  const violations = [];
  for (const rule of rules) {
    if (rule.when && evalCondition(rule.when, map) !== true) continue;

    if (rule.kind === 'distinct') {
      const seen = new Map();
      for (const field of rule.fields) {
        const value = map[field];
        if (value === undefined) continue;
        if (!seen.has(value)) seen.set(value, []);
        seen.get(value).push(field);
      }
      for (const [value, fields] of seen) {
        if (fields.length > 1) {
          violations.push({ rule, value, fields, facts: factsFor(byField, fields) });
        }
      }
    }

    if (rule.kind === 'atmost') {
      const seen = new Map();
      for (const field of rule.fields) {
        const value = map[field];
        if (value === undefined) continue;
        if (!seen.has(value)) seen.set(value, []);
        seen.get(value).push(field);
      }
      for (const [value, fields] of seen) {
        if (fields.length > rule.limit) {
          violations.push({ rule, value, fields, facts: factsFor(byField, fields) });
        }
      }
    }

    if (rule.kind === 'require') {
      const broken = rule.assignments.filter(a => map[a.field] !== undefined && map[a.field] !== a.value);
      if (broken.length) {
        violations.push({
          rule,
          assignments: broken,
          facts: factsFor(byField, broken.map(a => a.field)),
        });
      }
    }
  }
  return violations;
}

function factsFor(byField, fields) {
  const picked = [];
  for (const field of fields) {
    for (const fact of byField.get(field) ?? []) picked.push(fact);
  }
  return picked;
}

function enumerateModels(variables, fixed, openDomains = []) {
  const open = [
    ...[...variables.values()]
      .filter(variable => !(variable.name in fixed))
      .map(variable => ({ name: variable.name, domain: variable.domain })),
    ...openDomains,
  ];
  const models = [];
  const current = {};

  function walk(index) {
    if (index === open.length) {
      models.push({ ...current, ...fixed });
      return;
    }
    const variable = open[index];
    for (const value of variable.domain) {
      current[variable.name] = value;
      walk(index + 1);
    }
  }

  walk(0);
  return models;
}

function referencedFields(node, acc = new Set()) {
  if (node.kind === 'compare') acc.add(node.field);
  else for (const child of node.children) referencedFields(child, acc);
  return acc;
}

// 为没有声明取值域、也没有事实的字段推断可能取值：
// 汇总规则里与该字段比较过的字面量，保证缺失资料能展开成多组候选模型。
function inferDomains(program, fixed) {
  const domains = new Map();
  const consider = (field, value) => {
    if (field in fixed || program.variables.has(field)) return;
    if (!domains.has(field)) domains.set(field, []);
    const list = domains.get(field);
    if (!list.includes(value)) list.push(value);
  };
  for (const rule of program.rules) {
    if (rule.when) {
      for (const field of referencedFields(rule.when)) {
        const literals = collectLiterals(rule.when, field);
        for (const value of literals) consider(field, value);
      }
    }
    if (rule.kind === 'require') {
      for (const assignment of rule.assignments) consider(assignment.field, assignment.value);
    }
  }
  return [...domains.entries()].map(([name, domain]) => ({ name, domain }));
}

function collectLiterals(node, field, acc = []) {
  if (node.kind === 'compare') {
    if (node.field === field && !node.rightIsField && !acc.includes(node.value)) {
      acc.push(node.value);
    }
  } else {
    for (const child of node.children) collectLiterals(child, field, acc);
  }
  return acc;
}

// 主核验入口。facts 为当前生效事实（调用方负责作废照片的剔除）。
export function verify(program, facts) {
  const { variables, rules, immutables } = program;
  const byField = indexFacts(facts);

  // 同一字段出现互相冲突的两份生效事实，本身就是必然矛盾。
  const directConflicts = [];
  for (const [field, records] of byField) {
    const values = new Set(records.map(fact => fact.value));
    if (values.size > 1) directConflicts.push({ field, facts: records });
  }

  const fixed = {};
  for (const [field, records] of byField) {
    fixed[field] = records[0].value;
  }

  // 条件里引用但完全没有事实的字段：资料缺失，规则无法判定。
  const missingFields = new Set();
  for (const rule of rules) {
    if (!rule.when) continue;
    for (const field of referencedFields(rule.when)) {
      if (!(field in fixed)) missingFields.add(field);
    }
  }
  // 规则直接约束、却既无事实也无法枚举的非变量字段，同样视为缺失。
  for (const rule of rules) {
    const fields = rule.kind === 'require' ? rule.assignments.map(a => a.field) : rule.fields;
    for (const field of fields) {
      if (!variables.has(field) && !(field in fixed)) missingFields.add(field);
    }
  }

  const allModels = enumerateModels(variables, fixed, inferDomains(program, fixed));
  const viable = allModels.filter(model => findViolations(rules, model, byField).length === 0);

  // 矛盾只看已知事实之间是否互相违反：未知取值不能把确定冲突"洗掉"。
  // 直接把固定事实当作一个（可能不完整的）模型评估规则即可。
  const fixedViolations = findViolations(rules, fixed, byField);

  if (directConflicts.length || fixedViolations.length > 0) {
    const core = findMinimalCore(program, facts, directConflicts);
    return {
      status: 'contradiction',
      missingFields: [...missingFields],
      models: viable,
      contradiction: core,
      directConflicts,
    };
  }

  const unboundVariables = [...variables.values()]
    .map(v => v.name)
    .filter(name => !(name in fixed));

  // 没有确定冲突，但可行模型不唯一，或还有无事实字段待补：资料缺失、多组可能。
  const fullyDetermined =
    viable.length === 1 &&
    unboundVariables.length === 0 &&
    missingFields.size === 0;
  if (fullyDetermined) {
    return { status: 'verified', missingFields: [], models: viable, contradiction: null };
  }

  return {
    status: 'underdetermined',
    missingFields: [...missingFields],
    unboundVariables,
    models: viable,
    contradiction: null,
  };
}

// 贪心求最小矛盾事实核：逐个尝试移除事实，移除后仍矛盾则永久移除。
function findMinimalCore(program, facts, directConflicts) {
  function isContradictory(activeFacts) {
    const byField = indexFacts(activeFacts);
    for (const [, records] of byField) {
      if (new Set(records.map(f => f.value)).size > 1) return true;
    }
    const fixed = {};
    for (const [field, records] of byField) fixed[field] = records[0].value;
    // 与主核验一致：矛盾取决于已知事实之间的直接违反，而非未知字段的补全空间。
    return findViolations(program.rules, fixed, byField).length > 0;
  }

  let active = [...facts];
  for (const fact of facts) {
    const trial = active.filter(item => item.id !== fact.id);
    if (isContradictory(trial)) active = trial;
  }

  const coreByField = indexFacts(active);
  const coreMap = {};
  for (const [field, records] of coreByField) coreMap[field] = records[0].value;
  const violations = findViolations(program.rules, coreMap, coreByField).map(v => ({
    ruleId: v.rule.id,
    kind: v.rule.kind,
    value: v.value,
    fields: v.fields ?? v.assignments.map(a => a.field),
    expected: v.assignments,
    facts: v.facts.map(f => ({ id: f.id, field: f.field, value: f.value })),
    // 让规则成立（when 为真）所依赖的条件事实，同样要交现场核对。
    whenFacts: v.rule.when
      ? [...referencedFields(v.rule.when)]
          .filter(field => coreByField.has(field))
          .flatMap(field =>
            coreByField.get(field).map(f => ({ id: f.id, field: f.field, value: f.value }))
          )
      : [],
  }));

  const direct = directConflicts.map(conflict => ({
    field: conflict.field,
    facts: conflict.facts.map(f => ({ id: f.id, field: f.field, value: f.value })),
  }));

  // 最小核经贪心保证：其中任何事实被移除，矛盾都不再成立，因此全部事实必须一起处理。
  const coreIds = active.map(fact => fact.id);

  return {
    factIds: coreIds,
    violations,
    directConflicts: direct,
    immutables: active.filter(fact => fact.immutable || program.immutables.has(fact.field)).map(fact => fact.id),
  };
}

// 让现场逐项核对的事实清单（含来源、字段、取值、是否不可变）。
export function buildChecklist(program, facts, contradiction) {
  if (!contradiction) return [];
  const wanted = new Set(contradiction.factIds);
  return facts
    .filter(fact => wanted.has(fact.id))
    .map(fact => ({
      id: fact.id,
      field: fact.field,
      value: fact.value,
      owner: fact.owner ?? null,
      immutable: Boolean(fact.immutable) || program.immutables.has(fact.field),
    }));
}
