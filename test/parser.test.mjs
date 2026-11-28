import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { parseRules } from '../src/dsl/parser.mjs';

const rulesText = await readFile(new URL('../inputs/site.rules', import.meta.url), 'utf8');

test('解析器识别全部五类声明', () => {
  const program = parseRules(rulesText);
  assert.deepEqual([...program.variables.keys()], ['cabinetA', 'cabinetB']);
  assert.deepEqual([...program.immutables], ['a.serial', 'b.serial']);
  assert.equal(program.rules[0].kind, 'distinct');
  assert.equal(program.rules[1].kind, 'require');
  assert.deepEqual(program.owners.get('cabinetA').cost, {
    downtime: 1,
    relabel: 0,
    recheck: 0,
  });
});

test('条件右侧的点号字段识别为字段引用，而不是字面量', () => {
  const program = parseRules(rulesText);
  const when = program.rules[0].when;
  assert.equal(when.kind, 'compare');
  assert.equal(when.field, 'a.serial');
  assert.equal(when.value, 'b.serial');
  assert.equal(when.rightIsField, true);
});

test('解析错误带行号，未声明变量的规则被拒绝', () => {
  assert.throws(() => parseRules('distinct x,y when z=1\n'), /第 1 行/);
  assert.throws(
    () => parseRules('variable x in {a,b}\nrequire y=a\n'),
    /字段 "y" 尚未用 variable 声明/
  );
  assert.throws(
    () => parseRules('variable x in {a,b}\nrequire x=c\n'),
    /不在 "x" 的取值域内/
  );
});

test('atmost 数量声明与 require 多赋值均可解析', () => {
  const program = parseRules(`
    variable x in {a,b}
    variable y in {a,b}
    atmost 1 of x,y
    require x=a and y=b when z!=q
  `);
  assert.equal(program.rules[0].kind, 'atmost');
  assert.equal(program.rules[0].limit, 1);
  assert.deepEqual(program.rules[1].assignments, [
    { field: 'x', value: 'a' },
    { field: 'y', value: 'b' },
  ]);
});

test('重复声明与畸形成本被拒绝', () => {
  assert.throws(
    () => parseRules('variable x in {a,b}\nvariable x in {a,b}\n'),
    /变量 "x" 重复声明/
  );
  assert.throws(
    () => parseRules('variable x in {a,b}\nowner x team edit (1,2)\n'),
    /三个非负整数/
  );
});
