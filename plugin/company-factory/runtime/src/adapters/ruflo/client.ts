// The adapter's own calls to Ruflo's MCP server (slice S5; D-020, D-035). Every call goes through the same MCP tool gate
// as a host's calls (gate.ts): an execution, the pinned tool policy, the plan's capabilities, the argument schema and a new
// call id. The server is the pinned Ruflo (version checked at initialize), started with the guardrail environment profile
// (ruflo.env.profile) in its own workspace and HOME — never in the Deliver Floor repository, because even advice tools write
// files there (GAP-069). Timeout and cancellation send MCP notifications/cancelled; a timed-out call is retried only when the
// tool's rule says it is safe to repeat, at most the plan's max_retries times, each retry a new gate decision (audited).
// Stated limit: the server runs on the host, not in the sandbox (like dl, GAP-068; S7).
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname } from 'node:path';
import { factoryError, type FactoryError } from '../../contract/errors.ts';
import type { McpGate } from '../../mcp/gate.ts';

export const RUFLO_ENV_PROFILE: Readonly<Record<string, string>> = Object.freeze({
  CI: '1', RUFLO_FUNNEL: '0', RUFLO_NO_AUTO_ENABLE: '1', CLAUDE_FLOW_AUTO_UPDATE: 'false', RUFLO_DAEMON_AUTOSTART: '0',
  RUFLO_MCP_SKIP_NPX: '1', RUFLO_HOOK_SKIP_NPX: '1', RUFLO_HEADLESS_PERMISSION_MODE: 'plan',
});
export const RUFLO_PINNED_VERSION = '3.84.2';

export interface RufloClientConfig { cliPath: string; workspace: string; home: string; expectVersion?: string; startTimeoutMs?: number }
export interface CallOptions { executionId: string; toolUseId: string; timeoutMs?: number; signal?: AbortSignal }
export type CallResult = { ok: true; text: string; attempts: number } | FactoryError;

export class RufloClient {
  #child: ChildProcess | null = null;
  #buf = '';
  #next = 0;
  readonly #pending = new Map<number, (m: { result?: any; error?: any }) => void>();
  readonly #cfg: RufloClientConfig;
  readonly #gate: McpGate;

  constructor(cfg: RufloClientConfig, gate: McpGate) { this.#cfg = cfg; this.#gate = gate; }

  async start(): Promise<{ ok: true; version: string } | FactoryError> {
    const env = { ...RUFLO_ENV_PROFILE, PATH: `/usr/bin:/bin:${dirname(process.execPath)}`, HOME: this.#cfg.home, LANG: 'C' };
    const child = spawn(process.execPath, [this.#cfg.cliPath, 'mcp', 'start'], { cwd: this.#cfg.workspace, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.#child = child;
    child.stdout!.on('data', (d) => this.#onData(String(d)));
    child.stderr!.on('data', () => {});
    child.on('exit', () => { for (const r of this.#pending.values()) r({ error: { message: 'ruflo server exited' } }); this.#pending.clear(); });
    const init = await this.#rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'company-factory', version: '0' } }, this.#cfg.startTimeoutMs ?? 60_000);
    if (!('result' in init) || ('error' in init && init.error)) { this.close(); return factoryError('RUFLO_START_FAILED', 'infrastructure', 'Ruflo MCP server did not initialize', [], true); }
    const version = String(init.result?.serverInfo?.version ?? '');
    if (version !== (this.#cfg.expectVersion ?? RUFLO_PINNED_VERSION)) {
      this.close();
      return factoryError('RUFLO_VERSION_MISMATCH', 'validation', `Ruflo reports ${version}, pinned ${this.#cfg.expectVersion ?? RUFLO_PINNED_VERSION}`, [{ field: 'serverInfo.version', reason: version }]);
    }
    child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return { ok: true, version };
  }

  async call(tool: string, args: Record<string, unknown>, o: CallOptions): Promise<CallResult> {
    const maxRetries = await this.#gate.maxRetries(o.executionId);
    for (let attempt = 0; ; attempt++) {
      const id = attempt === 0 ? o.toolUseId : `${o.toolUseId}#retry${attempt}`;
      const d = await this.#gate.decide({ host: 'company-factory', tool: { server: 'ruflo', tool }, rawName: `ruflo/${tool}`, args, toolUseId: id, executionId: o.executionId });
      if (d.decision !== 'allow') return factoryError('MCP_DENIED', 'authorization', `${d.code}: ${d.reason}`, [{ field: tool, reason: d.code }]);
      if (o.signal?.aborted) return factoryError('RUFLO_CANCELLED', 'conflict', 'cancelled before the call was sent');
      const r = await this.#rpc('tools/call', { name: tool, arguments: args }, o.timeoutMs ?? 30_000, o.signal);
      if ('cancelled' in r) return factoryError('RUFLO_CANCELLED', 'conflict', `${tool} was cancelled`, [{ field: tool, reason: 'notifications/cancelled sent' }]);
      if ('timeout' in r) {
        if (d.rule?.retry_safe && attempt < maxRetries) continue;
        return factoryError('RUFLO_TIMEOUT', 'infrastructure', `${tool} did not answer in time`, [{ field: tool, reason: `attempts ${attempt + 1}` }], d.rule?.retry_safe ?? false);
      }
      if (r.error) return factoryError('RUFLO_ERROR', 'provider', `${tool} failed`, [{ field: tool, reason: String(r.error.message ?? '').slice(0, 300) }]);
      const text = (r.result?.content ?? []).map((c: { text?: string }) => c.text ?? '').join('\n');
      return { ok: true, text, attempts: attempt + 1 };
    }
  }

  close(): void { try { this.#child?.kill('SIGTERM'); } catch { /* gone */ } this.#child = null; }

  #onData(chunk: string): void {
    this.#buf += chunk;
    for (let i = this.#buf.indexOf('\n'); i >= 0; i = this.#buf.indexOf('\n')) {
      const line = this.#buf.slice(0, i).trim(); this.#buf = this.#buf.slice(i + 1);
      if (!line.startsWith('{')) continue;
      try { const m = JSON.parse(line); const r = this.#pending.get(m.id); if (r) { this.#pending.delete(m.id); r(m); } } catch { /* not ours */ }
    }
  }

  #rpc(method: string, params: object, timeoutMs: number, signal?: AbortSignal): Promise<{ result?: any; error?: any; timeout?: undefined; cancelled?: undefined } | { timeout: true } | { cancelled: true }> {
    const id = ++this.#next;
    return new Promise((resolve) => {
      const cancel = (why: { timeout: true } | { cancelled: true }) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        this.#child?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'timeout' in why ? 'timeout' : 'cancelled' } }) + '\n');
        resolve(why);
      };
      const timer = setTimeout(() => cancel({ timeout: true }), timeoutMs);
      signal?.addEventListener('abort', () => cancel({ cancelled: true }), { once: true });
      this.#pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
      this.#child?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
}
