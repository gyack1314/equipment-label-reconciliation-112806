// 设备一致性声明语言（.rules）解析器
//
// 支持的声明：
//   variable F in {v1,v2,...}                 变量及其有限取值域
//   distinct x,y [when COND]                  互斥：条件成立时取值不得相同
//   atmost K of x,y [when COND]               数量：每个取值至多被 K 个变量占用
//   require x=v [and y=w ...] [when COND]     条件对应
//   owner F ROLE edit|verify (d,l,v)          来源可改字段与三维成本
//   immutable F                               不可变事实字段
//
// 条件 COND 支持 and / or / 括号、= 与 !=，字段允许点号（如 a.serial）。

const ACTIONS = new Set(['edit', 'verify']);

function tokenize(line) {
  const tokens = [];
  const re = /[A-Za-z_]\w*(?:\.\w+)*|\d+|!=|[{}(),=]/g;
  let match;
  while ((match = re.exec(line)) !== null) {
    tokens.push(match[0]);
  }
  return tokens;
}

class TokenReader {
  constructor(tokens, lineNo) {
    this.tokens = tokens;
    this.lineNo = lineNo;
    this.pos = 0;
  }

  get done() {
    return this.pos >= this.tokens.length;
  }

  peek() {
    return this.tokens[this.pos];
  }

  next() {
    if (this.done) throw this.error('声明不完整');
    return this.tokens[this.pos++];
  }

  expect(value) {
    const got = this.next();
    if (got !== value) throw this.error(`应为 "${value}"，实际为 "${got}"`);
  }

  accept(value) {
    if (this.peek() === value) {
      this.pos++;
      return true;
    }
    return false;
  }

  isIdent(token = this.peek()) {
    return token !== undefined && /^[A-Za-z_]\w*(?:\.\w+)*$/.test(token);
  }

  ident() {
    const token = this.next();
    if (!this.isIdent(token)) throw this.error(`应为字段或取值标识，实际为 "${token}"`);
    return token;
  }

  error(message) {
    return new Error(`第 ${this.lineNo} 行：${message}`);
  }
}

// 条件表达式：orExpr = andExpr ('or' andExpr)*，andExpr = atom ('and' atom)*
function parseCondition(reader, stopWords = ['when'], knownFields = null) {
  function parseOr() {
    const nodes = [parseAnd()];
    while (reader.peek() === 'or') {
      reader.next();
      nodes.push(parseAnd());
    }
    return nodes.length === 1 ? nodes[0] : { kind: 'or', children: nodes };
  }

  function parseAnd() {
    const nodes = [parseAtom()];
    while (reader.peek() === 'and') {
      reader.next();
      nodes.push(parseAtom());
    }
    return nodes.length === 1 ? nodes[0] : { kind: 'and', children: nodes };
  }

  function parseAtom() {
    if (reader.accept('(')) {
      const node = parseOr();
      reader.expect(')');
      return node;
    }
    const field = reader.ident();
    const op = reader.next();
    if (op !== '=' && op !== '!=') {
      throw reader.error(`条件中应为 "=" 或 "!="，实际为 "${op}"`);
    }
    const value = reader.ident();
    const rightIsField = knownFields ? knownFields.has(value) : false;
    return { kind: 'compare', field, op, value, rightIsField };
  }

  const node = parseOr();
  if (!reader.done && !stopWords.includes(reader.peek())) {
    throw reader.error(`条件后存在无法识别的记号 "${reader.peek()}"`);
  }
  return node;
}

function parseAssignment(reader) {
  const field = reader.ident();
  reader.expect('=');
  const value = reader.ident();
  return { field, value };
}

function parseWhen(reader, knownFields) {
  if (!reader.accept('when')) return null;
  return parseCondition(reader, [], knownFields);
}

function parseVariable(reader) {
  const name = reader.ident();
  if (reader.next() !== 'in') throw reader.error('variable 声明需要 "in"');
  reader.expect('{');
  const domain = [];
  do {
    const value = reader.ident();
    if (domain.includes(value)) throw reader.error(`取值域中 "${value}" 重复`);
    domain.push(value);
    if (reader.accept('}')) break;
    reader.expect(',');
  } while (!reader.done);
  if (!domain.length) throw reader.error('变量取值域不能为空');
  return { kind: 'variable', name, domain };
}

function parseDistinct(reader, knownFields) {
  const fields = [reader.ident()];
  reader.expect(',');
  do {
    fields.push(reader.ident());
  } while (reader.accept(','));
  if (new Set(fields).size !== fields.length) throw reader.error('distinct 字段不得重复');
  const when = parseWhen(reader, knownFields);
  return { kind: 'distinct', fields, when };
}

function parseAtMost(reader, knownFields) {
  const limitToken = reader.next();
  if (!/^\d+$/.test(limitToken)) throw reader.error('atmost 后应为非负整数');
  const limit = Number(limitToken);
  if (reader.next() !== 'of') throw reader.error('数量声明需要 "of"');
  const fields = [reader.ident()];
  reader.expect(',');
  do {
    fields.push(reader.ident());
  } while (reader.accept(','));
  if (new Set(fields).size !== fields.length) throw reader.error('atmost 字段不得重复');
  const when = parseWhen(reader, knownFields);
  return { kind: 'atmost', limit, fields, when };
}

function parseRequire(reader, knownFields) {
  const assignments = [parseAssignment(reader)];
  while (reader.accept('and')) {
    if (reader.peek() === 'when') break;
    assignments.push(parseAssignment(reader));
  }
  const when = parseWhen(reader, knownFields);
  return { kind: 'require', assignments, when };
}

function parseOwner(reader) {
  const field = reader.ident();
  const owner = reader.ident();
  const action = reader.next();
  if (!ACTIONS.has(action)) throw reader.error(`动作应为 edit 或 verify，实际为 "${action}"`);
  reader.expect('(');
  const costs = [];
  for (let i = 0; i < 3; i++) {
    const token = reader.next();
    if (!/^\d+$/.test(token)) throw reader.error('成本必须是三个非负整数');
    costs.push(Number(token));
    if (i < 2) {
      if (reader.next() !== ',') throw reader.error('成本必须是三个非负整数，用逗号分隔');
    }
  }
  reader.expect(')');
  return {
    kind: 'owner',
    field,
    owner,
    action,
    cost: { downtime: costs[0], relabel: costs[1], recheck: costs[2] },
  };
}

function parseImmutable(reader) {
  return { kind: 'immutable', field: reader.ident() };
}

export function parseRules(text) {
  const variables = new Map();
  const owners = new Map();
  const immutables = new Set();
  const rules = [];
  const lines = String(text).split(/\r?\n/);

  // 第一遍：收集变量、owner、不可变字段，确定条件中可作为字段引用的名字集合。
  const pending = [];
  lines.forEach((rawLine, index) => {
    const lineNo = index + 1;
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) return;
    const reader = new TokenReader(tokenize(line), lineNo);
    const head = reader.next();
    if (head === 'variable') {
      const declaration = parseVariable(reader);
      if (variables.has(declaration.name)) {
        throw reader.error(`变量 "${declaration.name}" 重复声明`);
      }
      variables.set(declaration.name, { name: declaration.name, domain: declaration.domain });
      if (!reader.done) throw reader.error(`行尾存在多余记号 "${reader.peek()}"`);
      return;
    }
    if (head === 'owner') {
      const declaration = parseOwner(reader);
      if (owners.has(declaration.field)) throw reader.error(`字段 "${declaration.field}" 的 owner 重复声明`);
      owners.set(declaration.field, {
        field: declaration.field,
        owner: declaration.owner,
        action: declaration.action,
        cost: declaration.cost,
      });
      if (!reader.done) throw reader.error(`行尾存在多余记号 "${reader.peek()}"`);
      return;
    }
    if (head === 'immutable') {
      const declaration = parseImmutable(reader);
      immutables.add(declaration.field);
      if (!reader.done) throw reader.error(`行尾存在多余记号 "${reader.peek()}"`);
      return;
    }
    pending.push({ head, reader, lineNo });
  });

  // 第二遍：字段全集已知，再解析互斥、数量与条件对应规则。
  const knownFields = new Set([...variables.keys(), ...immutables, ...owners.keys()]);
  for (const { head, reader, lineNo } of pending) {
    let declaration;
    switch (head) {
      case 'distinct':
        declaration = parseDistinct(reader, knownFields);
        break;
      case 'atmost':
        declaration = parseAtMost(reader, knownFields);
        break;
      case 'require':
        declaration = parseRequire(reader, knownFields);
        break;
      default:
        throw reader.error(`无法识别的声明开头 "${head}"`);
    }
    if (!reader.done) throw reader.error(`行尾存在多余记号 "${reader.peek()}"`);
    declaration.id = `R${rules.length + 1}`;
    rules.push(declaration);
    void lineNo;
  }

  // 语义校验：互斥、数量、条件对应只能约束已声明变量
  for (const rule of rules) {
    const fields = rule.kind === 'require' ? rule.assignments.map(a => a.field) : rule.fields;
    for (const field of fields) {
      if (!variables.has(field)) {
        throw new Error(`规则 ${rule.id} 约束的字段 "${field}" 尚未用 variable 声明`);
      }
    }
    for (const assignment of rule.kind === 'require' ? rule.assignments : []) {
      const domain = variables.get(assignment.field).domain;
      if (!domain.includes(assignment.value)) {
        throw new Error(`规则 ${rule.id} 的取值 "${assignment.value}" 不在 "${assignment.field}" 的取值域内`);
      }
    }
  }

  return { variables, owners, immutables, rules };
}
