import type { AgentRole } from './types';

/** Who does a role, in a sentence: 「撰寫計畫」 is the role, 「計畫者」 the one who does it (docs/terms.md). [zh-TW, English] */
export const ROLE_PERSON: Record<AgentRole, [string, string]> = {
  planner: ['計畫者', 'the planner'],
  plan_reviewer: ['計畫審查者', 'the plan reviewer'],
  executor: ['實作者', 'the implementer'],
  code_reviewer: ['程式碼審查者', 'the code reviewer'],
  verifier: ['驗收者', 'the verifier'],
  adjudicator: ['裁定者', 'the adjudicator'],
  subagent: ['子 agent', 'a sub-agent'],
  advisor: ['顧問', 'the advisor'],
  compactor: ['整理者', 'the compactor'],
  test: ['連線測試', 'the test'],
};
