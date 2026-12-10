// Host shim for the MCP tool gate: turns a host's pre-tool hook payload into a gate decision and answers in the way every
// supported host understands — exit code 2 with the reason on stderr blocks the call (Claude Code, Codex and Grok Build all
// treat exit 2 from a PreToolUse hook as "block"); exit 0 lets the host's own permission flow continue. Anything the shim
// cannot understand, and any error, blocks (fail closed). The factory execution comes from the environment the host passes
// to its hooks (CF_EXECUTION_ID), set when the factory starts the session; it is never taken from the tool call itself.
import { parseToolName, type GateInput, type Host, type McpGate } from './gate.ts';

export const HOSTS: readonly Host[] = ['claude', 'codex', 'grok'];
export interface HookAnswer { exitCode: 0 | 2; stderr: string }

export function toGateInput(host: Host, stdin: string, executionId: string | undefined): GateInput | { error: string } {
  let p: { tool_name?: unknown; tool_input?: unknown; tool_use_id?: unknown };
  try { p = JSON.parse(stdin); } catch { return { error: 'hook payload is not JSON' }; }
  if (!p || typeof p !== 'object' || typeof p.tool_name !== 'string') return { error: 'hook payload has no tool_name' };
  const exec = executionId && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(executionId) ? executionId : null;
  if (executionId && !exec) return { error: 'CF_EXECUTION_ID is malformed' };
  return {
    host, rawName: p.tool_name, tool: parseToolName(host, p.tool_name), args: p.tool_input ?? {},
    toolUseId: typeof p.tool_use_id === 'string' && p.tool_use_id.length <= 200 ? p.tool_use_id : null, executionId: exec,
  };
}

export async function runGateHook(host: string, stdin: string, executionId: string | undefined, gate: McpGate): Promise<HookAnswer> {
  if (!(HOSTS as readonly string[]).includes(host)) return { exitCode: 2, stderr: `company-factory MCP gate: host ${host} is not supported yet` };
  const input = toGateInput(host as Host, stdin, executionId);
  if ('error' in input) return { exitCode: 2, stderr: `company-factory MCP gate: ${input.error}` };
  const d = await gate.decide(input);
  return d.decision === 'deny' ? { exitCode: 2, stderr: `company-factory MCP gate: ${d.code}: ${d.reason}` } : { exitCode: 0, stderr: '' };
}
