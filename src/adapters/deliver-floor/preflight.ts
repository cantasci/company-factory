// Deliver Floor preflight, run before every execution step the adapter takes on a DF repository (D-022, GAP-057, GAP-058):
// guard hooks registered and unchanged, seals present and intact, settings pinned. Any violation fails closed: the execution
// is put on SECURITY_HOLD (incident.ts) and only a human security clearance resumes it — D-022 "execution refused, human
// asked", GAP-058 "drift = SECURITY_HOLD". Unreadable DF state (no active job, symlinked state, bad JSON) is a violation too.
import { factoryError, type FactoryError } from '../../contract/errors.ts';
import type { SafetyStore } from '../../security/incident.ts';
import { checkGuardHooks, settingsViolations, type DfPin } from './pins.ts';
import { readDfState, sealViolations, DfStateError, type DfState, type Violation } from './state.ts';
import { jobPinViolations, type JobPin } from './job-pin.ts';

export interface PreflightInput {
  root: string;
  claudeConfigDir: string;
  pin: DfPin;
  extraSettings?: readonly string[];
  /** The job's pin (job-pin.ts). Given: job.json must match it. Omitted: not checked (e.g. before approval). */
  jobPin?: JobPin | null;
}
export interface PreflightResult { ok: boolean; state: DfState | null; modes: string[]; violations: Violation[] }

export async function preflight(i: PreflightInput): Promise<PreflightResult> {
  let guards: ReturnType<typeof checkGuardHooks>;
  try { guards = checkGuardHooks({ claudeConfigDir: i.claudeConfigDir, repo: i.root, pin: i.pin, ...(i.extraSettings ? { extraSettings: i.extraSettings } : {}) }); } catch (e) {
    guards = { ok: false, modes: [], registrations: [], violations: [{ check: 'guard_hooks', detail: `unexpected: ${(e as Error).message}` }] };
  }
  const violations: Violation[] = [...guards.violations];
  let state: DfState | null = null;
  try {
    state = await readDfState(i.root);
    violations.push(...sealViolations(state), ...settingsViolations(state.job), ...(i.jobPin !== undefined ? jobPinViolations(state.job, i.jobPin) : []));
  } catch (e) {
    // Review S4-R10: anything unexpected while reading DF state is a violation (fail closed), not an unhandled error.
    violations.push({ check: 'df_state', detail: e instanceof DfStateError ? e.message : `unexpected: ${(e as Error).message}` });
  }
  return { ok: violations.length === 0, state, modes: guards.modes, violations };
}

/** Preflight; on any violation raise an incident (SECURITY_HOLD) and return DF_PREFLIGHT_FAILED. */
export async function enforcePreflight(i: PreflightInput, safety: SafetyStore, executionId: string): Promise<{ ok: true; state: DfState } | FactoryError> {
  const p = await preflight(i);
  if (p.ok && p.state) return { ok: true, state: p.state };
  await safety.raiseIncident(executionId, 'df_preflight', { root: i.root, job: p.state?.jobId ?? null, violations: p.violations });
  return factoryError('DF_PREFLIGHT_FAILED', 'authorization', 'Deliver Floor preflight failed; the execution is on security hold until a human clears it',
    p.violations.map((v) => ({ field: v.check, reason: v.detail })));
}
