// One OS process = one agent reserving at the same instant as the others (concurrency tests).
// Usage: node reserve-worker.ts <schema> <execution_id> <reservation_id> <est_output_tokens> <start_at_ms>   (CF_PG_* env)
import { Ledger } from '../../src/budget/ledger.ts';
import { createPool } from '../../src/store/db.ts';
import { conn } from './pg.ts';

const [schema, exec, rid, out, startAt] = process.argv.slice(2) as [string, string, string, string, string];
const pool = createPool(conn(), { schema, max: 1 });
const ledger = new Ledger(pool);
await ledger.state(exec);                                   // connect before the common start time
while (Date.now() < Number(startAt)) { /* spin to the common start time to maximise contention */ }
const r = await ledger.reserve({ reservation_id: rid, execution_id: exec, agent_id: `agent-${process.pid}`, provider_id: 'anthropic',
  model_id: 'model-x', est_input: 0, est_output: Number(out) });
process.stdout.write(JSON.stringify({ rid, ok: r.ok, code: r.ok ? null : r.error.code }));
await pool.end();
