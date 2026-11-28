// 事件引擎：驱动 scan/propose/approve/receive/recheck/apply 全流程。
//
// 关键纪律：
// - 审批（同意）绑定到具体字段与目标值；新照片作废旧事实后逐选项复核；
// - 原独立改正仍可行时无需重新征集同意，依据前提消失的选项必须撤回待审；
// - apply 只接受全部同意齐备的完整选项，禁止执行半组、禁止留下更坏台账；
// - 照片拍摄时间 captured 与入库时间 receivedAt 分别记录。

import { verify, buildChecklist } from '../solver/constraints.mjs';
import { planRepairs } from '../solver/repairs.mjs';

export class CaseEngine {
  // evidenceBundle：资料目录中全部带日期照片，含尚未通过 receive 入库的；
  // 它们只参与改正候选的取值池，不直接成为生效事实。
  constructor(program, initialFacts = [], { now = 0, evidenceBundle = [] } = {}) {
    this.program = program;
    this.now = now;
    this.ledger = initialFacts.map(fact => ({ ...fact }));
    this.evidence = initialFacts.map(fact => ({ ...fact, status: 'active' }));
    this.bundle = evidenceBundle.map(fact => ({ ...fact }));
    this.consents = [];
    this.log = [];
    this.proposals = [];
    this.applied = [];
    this.lastPlan = null;
    this.record('scan', {}, () => {
      this.lastPlan = planRepairs(program, this.ledger, this.planningEvidence());
    });
  }

  // 规划取值池：生效事实 + 资料目录中尚未入库、也未被作废链引用的照片。
  planningEvidence() {
    const supersededIds = new Set();
    for (const item of this.evidence) {
      if (item.supersedeChain) for (const id of item.supersedeChain) supersededIds.add(id);
    }
    const queued = this.bundle.filter(
      item => !this.evidence.some(seen => seen.id === item.id) && !supersededIds.has(item.id)
    );
    return [...this.evidence, ...queued];
  }

  allEvidence() {
    return this.evidence;
  }

  activeFacts() {
    return this.evidence.filter(item => item.status === 'active');
  }

  // 合成台账始终是生效证据的快照：照片入库/作废在这里生效，
  // owner 对自有字段的改动则在 apply 时写回生效证据。
  syncLedger() {
    this.ledger = this.activeFacts().map(fact => ({ ...fact }));
  }

  record(type, payload, fn) {
    this.now += 1;
    const entry = { seq: this.log.length + 1, at: this.now, type, ...payload };
    this.log.push(entry);
    if (fn) fn(entry);
    return entry;
  }

  handle(event) {
    const [head, ...args] = event;
    switch (head) {
      case 'scan':
        return this.record('scan', {}, () => {
          this.lastPlan = planRepairs(this.program, this.activeFacts(), this.planningEvidence());
        });
      case 'propose':
        return this.propose();
      case 'approve':
        return this.approve(args[0], args[1], args[2]);
      case 'receive':
        return this.receive(args[0], args[1]);
      case 'recheck':
        return this.recheck();
      case 'apply':
        return this.applyAll(args[0]);
      default:
        throw new Error(`未知事件 "${head}"`);
    }
  }

  run(events) {
    return events.map(event => this.handle(event));
  }

  propose() {
    return this.record('propose', {}, () => {
      // 锁定判断只看生效事实；取值池才允许参考尚未入库的照片。
      this.lastPlan = planRepairs(this.program, this.activeFacts(), this.planningEvidence());
      this.proposals.push({ at: this.now, options: this.lastPlan.options.map(o => o.id) });
    });
  }

  // approve role fieldOrFactId [value]：第二参数可写字段名或现场事实 ID。
  approve(role, fieldOrFactId, value) {
    let field = fieldOrFactId;
    const byId = this.evidence.find(item => item.id === fieldOrFactId);
    if (byId) field = byId.field;
    if (this.program.immutables.has(field)) {
      throw new Error(`字段 "${field}" 是不可变事实，禁止批准修改`);
    }
    const grant = this.program.owners.get(field);
    if (!grant) throw new Error(`字段 "${field}" 没有可修改它的 owner 声明`);
    if (grant.owner !== role) {
      throw new Error(`字段 "${field}" 由 ${grant.owner} 负责，${role} 无权批准`);
    }
    let target = value;
    if (target === undefined) {
      const values = new Set();
      for (const option of this.lastPlan?.options ?? []) {
        for (const change of option.changes) {
          if (change.field === field) values.add(change.to);
        }
      }
      if (values.size !== 1) {
        throw new Error(`字段 "${field}" 的批准目标不唯一，请在 approve 中写明目标值`);
      }
      target = [...values][0];
    }
    const consent = {
      id: `C${this.consents.length + 1}`,
      role,
      field,
      value: target,
      grantedAt: this.now + 1,
      status: 'granted',
      withdrawnReason: null,
    };
    this.consents.push(consent);
    return this.record('approve', { consent: consent.id, role, field, value: target });
  }

  // 新照片（带日期）入库：参数可为照片对象，或资料包中的照片 ID。
  // 记录拍摄与入库两个时间，并按 supersedes 链作废旧事实。
  // 照片是证据而非 owner 改动：入库即成为生效事实并同步台账，无需批准。
  receive(photoOrId, receivedAt) {
    const photo =
      typeof photoOrId === 'string'
        ? this.bundle.find(item => item.id === photoOrId)
        : photoOrId;
    if (!photo || typeof photo !== 'object') {
      throw new Error(`未在资料包中找到照片 "${photoOrId}"`);
    }
    if (this.evidence.some(item => item.id === photo.id)) {
      throw new Error(`照片 ${photo.id} 已入库，不得重复登记`);
    }
    const entry = {
      ...photo,
      status: 'active',
      receivedAt: receivedAt ?? this.now + 1,
      supersedeChain: [],
    };
    const superseded = [];
    let currentId = photo.supersedes;
    while (currentId) {
      const target = this.evidence.find(item => item.id === currentId);
      if (!target) break;
      target.status = 'superseded';
      superseded.push(target.id);
      currentId = target.supersedes;
    }
    entry.supersedeChain = superseded;
    this.evidence.push(entry);
    this.syncLedger();

    // 不可变照片一旦入库即锁死字段：任何针对该字段的既有同意立即失效。
    if (entry.immutable || this.program.immutables.has(entry.field)) {
      for (const consent of this.consents) {
        if (consent.field === entry.field && consent.status === 'granted') {
          consent.status = 'withdrawn';
          consent.withdrawnReason = `新证据 ${entry.id} 将字段 ${entry.field} 锁定为 ${entry.value}`;
        }
      }
    }
    this.record('receive', {
      evidence: entry.id,
      captured: entry.captured ?? null,
      receivedAt: entry.receivedAt,
      superseded,
    });
    return this.recheck();
  }

  // 用最新生效事实重算改正选项，并复核每条同意的前提是否仍然存在。
  recheck() {
    const plan = planRepairs(this.program, this.activeFacts(), this.planningEvidence());
    const activeFacts = this.activeFacts();
    const verification = verify(this.program, activeFacts);
    const withdrawals = [];

    for (const consent of this.consents) {
      if (consent.status !== 'granted') continue;
      const reasons = [];

      const lock = activeFacts.find(
        fact => fact.field === consent.field && (fact.immutable || this.program.immutables.has(fact.field))
      );
      if (lock) reasons.push(`字段 ${consent.field} 已被不可变证据 ${lock.id} 锁定`);

      const stillNeeded = plan.options.some(option =>
        option.requiredApprovals.some(
          approval =>
            approval.owner === consent.role &&
            approval.field === consent.field &&
            approval.value === consent.value
        )
      );
      if (!stillNeeded) reasons.push(`没有任何待选改正仍需要 ${consent.role} 把 ${consent.field} 改为 ${consent.value}`);

      if (reasons.length) {
        consent.status = 'withdrawn';
        consent.withdrawnReason = reasons.join('；');
        withdrawals.push({ consent: consent.id, reason: consent.withdrawnReason });
      }
    }

    this.lastPlan = plan;
    return this.record('recheck', {
      status: verification.status,
      withdrawals,
      optionCount: plan.options.length,
    });
  }

  optionReadiness(option) {
    const missing = [];
    const matchedConsents = [];
    for (const approval of option.requiredApprovals) {
      const consent = this.consents.find(
        item =>
          item.status === 'granted' &&
          item.role === approval.owner &&
          item.field === approval.field &&
          item.value === approval.value
      );
      if (consent) matchedConsents.push(consent.id);
      else missing.push(approval);
    }
    return { ready: missing.length === 0, missing, matchedConsents };
  }

  // apply [optionId]：执行一个完整且同意齐备的选项。
  apply(optionId) {
    const option = (this.lastPlan?.options ?? []).find(item => item.id === optionId);
    if (!option) throw new Error(`改正选项 ${optionId ?? '(空)'} 不存在或已失效`);
    const readiness = this.optionReadiness(option);
    if (!readiness.ready) {
      return this.record('apply', {
        option: option.id,
        held: true,
        reason: '同意不完整，禁止执行半组改正',
        missing: readiness.missing,
      });
    }
    const before = verify(this.program, this.ledger);
    const candidateFacts = option.result.facts;
    const after = verify(this.program, candidateFacts);
    const rank = { contradiction: 0, underdetermined: 1, verified: 2 };
    if (rank[after.status] < rank[before.status]) {
      return this.record('apply', {
        option: option.id,
        held: true,
        reason: '执行后台账比原先更坏，拒绝应用',
        before: before.status,
        after: after.status,
      });
    }

    // 把批准的改动写回生效证据，再以生效证据重建台账，保持单一事实来源。
    for (const change of option.changes) {
      const target = this.evidence.find(
        item => item.field === change.field && item.status === 'active'
      );
      if (target) target.value = change.to;
      else {
        this.evidence.push({
          id: `applied:${change.field}:${change.to}`,
          field: change.field,
          value: change.to,
          owner: change.owner,
          status: 'active',
        });
      }
    }
    this.syncLedger();
    for (const consentId of readiness.matchedConsents) {
      const consent = this.consents.find(item => item.id === consentId);
      consent.status = 'consumed';
    }
    this.applied.push({ at: this.now + 1, option: option.id, changes: option.changes });
    this.lastPlan = planRepairs(this.program, this.activeFacts(), this.planningEvidence());
    return this.record('apply', {
      option: option.id,
      held: false,
      changes: option.changes.map(change => ({
        field: change.field,
        from: change.from,
        to: change.to,
        owner: change.owner,
      })),
      cost: option.cost,
      status: after.status,
    });
  }

  // 无参 apply：自动寻找唯一一个同意齐备的可执行选项；
  // 多个就绪时不替验收人员做选择，保持待审。
  applyAll(optionId) {
    if (optionId) return this.apply(optionId);
    const options = this.lastPlan?.options ?? [];
    const ready = options.filter(option => this.optionReadiness(option).ready);
    if (ready.length === 1) return this.apply(ready[0].id);

    const partial = options.filter(
      option => this.optionReadiness(option).matchedConsents.length > 0
    );
    const hasAnyConsent =
      partial.length > 0 || this.consents.some(c => c.status === 'granted');

    return this.record('apply', {
      held: true,
      reason:
        ready.length > 1
          ? `有 ${ready.length} 个同意齐备的选项，需验收人员显式选择`
          : hasAnyConsent
            ? '同意不完整，禁止执行半组改正'
            : '没有同意齐备的完整改正，等待批准',
      readyOptions: ready.map(option => option.id),
    });
  }

  // 当前验收报告：状态、矛盾解释与逐项核对清单、选项与各自的同意状态。
  report() {
    const verification = verify(this.program, this.ledger);
    const plan = planRepairs(this.program, this.activeFacts(), this.planningEvidence());
    return {
      status: verification.status,
      contradiction: verification.contradiction
        ? {
            factIds: verification.contradiction.factIds,
            violations: verification.contradiction.violations,
            immutables: verification.contradiction.immutables,
            checklist: buildChecklist(this.program, this.ledger, verification.contradiction),
          }
        : null,
      missingFields: verification.missingFields,
      options: plan.options.map(option => ({
        ...option,
        readiness: this.optionReadiness(option),
      })),
      consents: this.consents.map(({ id, role, field, value, status, withdrawnReason, grantedAt }) => ({
        id,
        role,
        field,
        value,
        status,
        withdrawnReason,
        grantedAt,
      })),
      ledger: this.ledger.map(fact => ({ id: fact.id, field: fact.field, value: fact.value })),
      applied: this.applied,
    };
  }
}
