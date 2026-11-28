# 设备铭牌核验语言的冲突解释与协作改正

照片与表格均为合成。`immutable` 只能作为事实，`owner` 标记可批准的字段。成本向量依次为
**停机、改铭牌、补证**，三个维度分别保留、互不冲抵。照片的拍摄时间（`captured`）与
入库动作的时间（`receivedAt`）分别记录。

资料目录 `inputs/` 包含 `site.rules`、`evidence.json`。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
node reconcile.mjs          # 跑通 inputs 内置的五个合成场景
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。

## 声明语言（site.rules）

```text
variable F in {v1,v2}                 # 变量与有限取值域
distinct x,y when COND                # 互斥：COND 成立时 x、y 不得同值
atmost K of x,y when COND             # 数量：每个取值至多被 K 个字段占用
require x=v and y=w when COND         # 条件对应
owner F ROLE edit (d,l,v)             # 来源 ROLE 可改字段 F，三维成本
immutable F                           # 不可变事实，任何来源都不能改
```

条件 `COND` 支持 `and`、`or`、括号、`=`、`!=`；右侧若与已声明字段同名（如 `b.serial`）
按字段引用处理，否则按字面量处理。

## 核验三态

| 状态 | 含义 |
| --- | --- |
| `contradiction` | 已知事实之间必然矛盾。报告**最小矛盾事实核**：核中任一事实被移除矛盾即解除，因此这几项必须一起处理，并附逐项现场核对清单。 |
| `underdetermined` | 资料缺失，仍存在多组可行补全；列出缺失字段与全部可行模型，不能据此验收。 |
| `verified` | 无冲突且取值唯一，足以验收。 |

未知取值不会"洗掉"确定冲突：缺资料只可能产生 `underdetermined`，不会把已成立的
`contradiction` 降级。

## 改正选项与成本

- 只有 `owner` 声明过的来源能提出/批准自己字段的改动；`immutable` 字段及带
  `immutable: true` 的照片事实禁止出现在任何选项中。
- 每个选项是**一整组必须一起处理的变更**，成本按合同逐字段累加，保持
  `(停机, 重贴标签, 重新核实)` 三维。
- 只剔除被另一选项三维全面占优的候选；互不占优的选项（例如只停机不重贴 vs 只重贴
  不停机）即使总项数相同也全部保留，由验收人员直接比较。

## 协作与新证据纪律

事件流：`scan → propose → approve → receive → recheck → apply`。

- `approve ROLE 字段 目标值` 的同意绑定到具体字段与取值；批准可写字段名或现场事实 ID。
- `receive 照片 入库时间`：照片是证据不是来源改动，入库即按 `supersedes` 链作废旧事实、
  同步台账；拍摄与入库两个时间分别留痕，且同一照片不得重复入库。
- 新照片补齐此前缺失的事实时，依据仍然成立的同意**无需重新征集**；照片证明某个已同意的
  柜位改动前提消失（尤其不可变照片锁死字段）时，相关同意**撤回为待审**并写明原因。
- `apply` 只执行同意齐备的完整选项：缺任一成员同意则拦下（禁止执行半组），执行后状态
  不得比原先更坏（禁止留下更坏台账）；多个选项同时就绪时不替人选择，须显式指定。

## 日常载入

把新的 `*.rules` 与 `*.json`（`baseline` 事实加 `events` 事件流）放进一个独立目录：

```sh
node reconcile.mjs --load /path/to/case-dir
```

输出每个案件的当前状态、矛盾事实核与核对清单、Pareto 改正选项及各自的批准状态、
被撤回的同意，以及验收成立时的最终台账。

## 代码结构

```text
src/dsl/parser.mjs        声明语言解析（两遍解析以识别条件中的字段引用）
src/solver/constraints.mjs 模型枚举、三态核验、最小矛盾事实核与核对清单
src/solver/repairs.mjs    改正选项枚举、三维成本、Pareto 前沿
src/engine/case.mjs       事件/证据/审批引擎：同意绑定、撤回、原子应用
reconcile.mjs             CLI：内置五场景与 --load 日常入口
test/                     解析、核验、改正、引擎四组测试
```
