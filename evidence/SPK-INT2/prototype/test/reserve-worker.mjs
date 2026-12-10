// SPK-INT2 helper: one OS process = one agent trying to reserve at the same moment as the others.
// Usage: node reserve-worker.mjs <db> <execution_id> <reservation_id> <est_output_tokens> <start_at_ms>
import { Ledger } from '../src/ledger.mjs';
const [db, exec, rid, out, startAt] = process.argv.slice(2);
const ledger = new Ledger(db);
while (Date.now() < Number(startAt)) { /* spin until the common start time to maximise contention */ }
const r = ledger.reserve({ reservation_id: rid, execution_id: exec, agent_id: `agent-${process.pid}`, provider_id: 'anthropic',
  model_id: 'model-x', est_input: 0, est_output: Number(out) });
process.stdout.write(JSON.stringify({ rid, ok: r.ok, code: r.error?.code ?? null }));
