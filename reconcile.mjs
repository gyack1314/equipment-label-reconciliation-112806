// reconcile.mjs —— 日常入口：
//   node reconcile.mjs                 跑通 inputs/ 内置的全部合成场景
//   node reconcile.mjs <caseName>      只跑一个场景
//   node reconcile.mjs --load <dir>   从日常资料目录载入新声明与新证据
//
// 场景脚本全部取自 inputs/evidence.json，证据本身是合成的。

import { readdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseRules } from './src/dsl/parser.mjs';
import { CaseEngine } from './src/engine/case.mjs';
import { inspectInputs } from './inspect-inputs.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const inputsDir = join(root, 'inputs');

function summarize(engine) {
  return engine.report();
}

// 资料目录里已登记、但尚未按事件顺序入库的带日期照片，用于改正候选的取值池。
function queuedPhotos(bundle) {
  return [bundle.alternativePhoto, bundle.fixedPhoto, bundle.failedApproval.arrives];
}

// 场景一：三份来源各自成立、合在一起必然矛盾，呈现完整 Pareto 选项。
function scenarioBaseline(program, bundle) {
  const engine = new CaseEngine(program, bundle.baseline, { evidenceBundle: queuedPhotos(bundle) });
  engine.handle(['scan']);
  engine.handle(['propose']);
  return { name: 'baseline-必然矛盾与并列改正', report: summarize(engine) };
}

// 场景二：供货组已同意自己的那部分，验收员随后交来带日期的新照片。
function scenarioAlternativePhoto(program, bundle) {
  const engine = new CaseEngine(program, bundle.baseline, { evidenceBundle: queuedPhotos(bundle) });
  engine.run(bundle.events); // scan, propose, approve vendor B, receive N, recheck, apply
  return { name: 'alternativePhoto-新照片后同意继续有效', report: summarize(engine) };
}

// 场景三：已经同意的柜位修改，被后来的不可变照片否决，同意必须撤回待审。
function scenarioFailedApproval(program, bundle) {
  const engine = new CaseEngine(program, bundle.baseline, { evidenceBundle: queuedPhotos(bundle) });
  engine.handle(['scan']);
  engine.handle(bundle.failedApproval.approval); // approve vendor B R2
  engine.handle(['receive', bundle.failedApproval.arrives, 12]);
  return { name: 'failedApproval-前提消失同意撤回', report: summarize(engine) };
}

// 场景四：不可变现场照片证明柜位本身没错，改错柜位只会更坏，只能动条件事实。
function scenarioFixedPhoto(program, bundle) {
  const engine = new CaseEngine(program, bundle.baseline, { evidenceBundle: queuedPhotos(bundle) });
  engine.handle(['scan']);
  engine.handle(['receive', bundle.fixedPhoto, 10]);
  return { name: 'fixedPhoto-柜位被不可变证据锁死', report: summarize(engine) };
}

function buildJointProgram(rulesText, appendRule) {
  return parseRules(`${rulesText}\n${appendRule}\n`);
}

function scenarioNeedsJoint(program, bundle, rulesText) {
  const joint = bundle.needsJoint;
  const jointProgram = buildJointProgram(rulesText, joint.appendRule);
  const facts = Object.entries(joint.start).map(([field, value], index) => ({
    id: `J${index + 1}`,
    field,
    value,
  }));
  const engine = new CaseEngine(jointProgram, facts);
  engine.run(joint.events); // propose, approve install, apply(半组被拦), approve vendor, apply(成功)
  return { name: 'needsJoint-联合改正与半组拦截', report: summarize(engine) };
}

export async function runAllCases(directory = inputsDir) {
  const rulesText = await readFile(join(directory, 'site.rules'), 'utf8');
  const program = parseRules(rulesText);
  const bundle = await readFile(join(directory, 'evidence.json'), 'utf8').then(JSON.parse);

  return [
    scenarioBaseline(program, bundle),
    scenarioAlternativePhoto(program, bundle),
    scenarioFailedApproval(program, bundle),
    scenarioFixedPhoto(program, bundle),
    scenarioNeedsJoint(program, bundle, rulesText),
  ];
}

// --load 模式：日常资料目录放 *.rules 与 *.json（结构同 evidence 的 baseline/events）。
export async function loadDaily(directory) {
  let files;
  try {
    files = (await readdir(directory)).sort();
  } catch (error) {
    throw new Error(`无法读取资料目录 "${directory}"：${error.code ?? error.message}`);
  }
  await inspectInputs(directory);
  const ruleFile = files.find(name => name.endsWith('.rules'));
  if (!ruleFile) throw new Error(`资料目录 "${directory}" 中没有 .rules 声明文件`);
  const jsonFiles = files.filter(name => name.endsWith('.json'));
  if (!jsonFiles.length) throw new Error(`资料目录 "${directory}" 中没有 .json 证据文件`);
  const program = parseRules(await readFile(join(directory, ruleFile), 'utf8'));
  const cases = [];
  for (const file of jsonFiles) {
    const payload = JSON.parse(await readFile(join(directory, file), 'utf8'));
    const facts = payload.baseline ?? payload.facts ?? [];
    const engine = new CaseEngine(program, facts);
    if (Array.isArray(payload.events)) engine.run(payload.events);
    cases.push({ file, report: engine.report() });
  }
  return cases;
}

function printReport(caseResult) {
  const { name, report } = caseResult;
  console.log(`\n=== ${name} ===`);
  console.log(`台账状态：${report.status}`);
  if (report.contradiction) {
    console.log('矛盾事实核（须一起处理）：', report.contradiction.factIds.join(', '));
    for (const violation of report.contradiction.violations) {
      console.log(`  违反规则 ${violation.ruleId}（${violation.kind}），涉及事实：`,
        violation.facts.map(f => `${f.id}:${f.field}=${f.value}`).join('  '));
    }
    if (report.contradiction.immutables.length) {
      console.log('  其中不可改事实：', report.contradiction.immutables.join(', '));
    }
  }
  if (report.options.length) {
    console.log('可执行改正选项（Pareto 前沿，按停机/重贴/补证三维列示）：');
    for (const option of report.options) {
      const changes = option.changes
        .map(c => `${c.field}: ${c.from ?? '∅'}→${c.to}（${c.owner}/${c.action}）`)
        .join('；');
      const { cost } = option;
      const state = option.readiness.ready
        ? `同意齐备[${option.readiness.matchedConsents.join(',')}]`
        : `待审，缺 ${option.readiness.missing.map(m => `${m.owner}:${m.field}=${m.value}`).join('；')}`;
      console.log(`  ${option.id} (${cost.downtime},${cost.relabel},${cost.recheck}) ${changes} —— ${state}`);
    }
  }
  const withdrawn = report.consents.filter(c => c.status === 'withdrawn');
  for (const consent of withdrawn) {
    console.log(`撤回同意 ${consent.id}（${consent.role} 拟改 ${consent.field}=${consent.value}）：${consent.withdrawnReason}`);
  }
  if (report.status === 'verified') {
    console.log('验收成立的台账：', report.ledger.map(f => `${f.field}=${f.value}`).join('，'));
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--load') {
    if (!args[1]) throw new Error('用法：node reconcile.mjs --load <资料目录>');
    const cases = await loadDaily(resolve(args[1]));
    for (const result of cases) printReport({ name: result.file, report: result.report });
    return;
  }
  const cases = await runAllCases();
  const wanted = args[0];
  for (const result of cases) {
    if (wanted && !result.name.startsWith(wanted)) continue;
    printReport(result);
  }
  if (wanted && !cases.some(c => c.name.startsWith(wanted))) {
    throw new Error(`未找到场景 "${wanted}"，可选：${cases.map(c => c.name.split('-')[0]).join('、')}`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
