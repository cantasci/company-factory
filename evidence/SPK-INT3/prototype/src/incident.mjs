// SPK-INT3 — security incident response (V2.1 §33.7): stop tools, hold the execution, keep evidence,
// and never resume without a human security clearance. Also the telemetry/meter fail-safe pause (§32.5, §32.6).
export class Execution {
  constructor(id) { this.id = id; this.state = 'RUNNING'; this.toolsEnabled = true; this.audit = []; this.revoked = []; }
  #log(type, detail) { this.audit.push(Object.freeze({ at: new Date().toISOString(), type, detail })); }
  raiseIncident(kind, detail, { credentials = [] } = {}) {
    this.toolsEnabled = false;                 // 1. stop new tool calls (checked by the runner before every call)
    this.state = 'SECURITY_HOLD';              // 3. execution held (stronger than PAUSED)
    this.revoked.push(...credentials);         // 4. credentials revoked (the broker invalidates them)
    this.#log('SECURITY_INCIDENT', { kind, detail, revoked: credentials.length }); // 5. audit kept
    return this.state;
  }
  meterFailure(reason) {
    if (this.state === 'RUNNING') { this.state = 'PAUSED'; this.toolsEnabled = false; }
    this.#log('METER_FAILURE', { reason });
    return this.state;
  }
  resume({ clearance } = {}) {
    if (this.state === 'SECURITY_HOLD') {
      if (!clearance?.verified || clearance.scope !== 'security.clearance') {
        this.#log('RESUME_REFUSED', { reason: 'security clearance required' });
        throw new Error('SECURITY_HOLD: resume requires a verified human security clearance');
      }
      this.#log('SECURITY_CLEARANCE', { by: clearance.approver });
    }
    if (this.state === 'PAUSED' && !clearance?.meterHealthy) throw new Error('PAUSED: meter must be healthy before resume');
    this.state = 'RUNNING'; this.toolsEnabled = true;
    this.#log('RESUMED', {});
    return this.state;
  }
  autoResume() { if (this.state !== 'RUNNING') throw new Error(`auto-resume refused in ${this.state}`); }
}
