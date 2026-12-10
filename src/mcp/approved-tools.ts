// Tool rules the owner has approved for the production tool policy. The policy starts empty (D-040); a tool is added only
// with the owner's approval and the test that proves its behaviour. `npx company-factory allow <tool>` writes one of these
// rules into the policy as a new, audited version (who, why, previous value); nothing outside this list can be allowed
// through the installer, and `revoke` takes a tool out again the same way.
import type { ToolRule } from '../policy/store.ts';

export interface ApprovedTool { rule: ToolRule; approval: string }

export const APPROVED_TOOLS: Readonly<Record<string, ApprovedTool>> = Object.freeze({
  // Ruflo's advice for a request: read-only for the repository; Ruflo writes into its own workspace (GAP-069), which is
  // why it runs with its own HOME and workspace. One call per planning execution, not retried.
  'ruflo/guidance_recommend': {
    approval: 'D-046: approved by the owner on 2026-12-10',
    rule: {
      capability: 'repository_read', side_effects: 'workspace', retry_safe: false,
      evidence: 'tests/adapters/ruflo/client.test.ts; tests/factory/flow.test.ts; tests/npx/install.test.ts',
      args: { type: 'object', additionalProperties: false, required: ['task'], properties: { task: { type: 'string', maxLength: 4000 } } },
    },
  },
});

/** The policy key for a tool name as the person types it (`guidance_recommend` or `ruflo/guidance_recommend`). */
export function approvedToolKey(name: string): string | null {
  const key = name.includes('/') ? name : `ruflo/${name}`;
  return Object.hasOwn(APPROVED_TOOLS, key) ? key : null;
}
