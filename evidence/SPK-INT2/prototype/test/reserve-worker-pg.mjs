// SPK-INT2 helper (Postgres): one OS process = one agent trying to reserve at the same moment as the others.
// Usage: node reserve-worker-pg.mjs <schema> <execution_id> <reservation_id> <est_output_tokens> <start_at_ms>   (connection: CF_PG_* env)
import { PgLedger } from '../src/ledger-pg.mjs';
import { conn } from './pg-conn.mjs';
const [schema, exec, rid, out, startAt] = process.argv.slice(2);
const ledger = new PgLedger(conn(), { schema, max: 1 });
await ledger.state(exec);                                   // open the connection before the common start time
while (Date.now() < Number(startAt)) { /* spin until the common start time to maximise contention */ }
const r = await ledger.reserve({ reservation_id: rid, execution_id: exec, agent_id: `agent-${process.pid}`, provider_id: 'anthropic',
  model_id: 'model-x', est_input: 0, est_output: Number(out) });
process.stdout.write(JSON.stringify({ rid, ok: r.ok, code: r.error?.code ?? null }));
await ledger.close();
