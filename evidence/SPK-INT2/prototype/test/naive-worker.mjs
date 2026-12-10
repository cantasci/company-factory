// SPK-INT2 negative control (not part of npm test): check-then-write OUTSIDE one transaction, as an
// application-level counter would do. Expected to oversubscribe under contention.
// Usage: node naive-worker.mjs <db> <reservation_id> <cost_micro> <start_at_ms>
import { DatabaseSync } from 'node:sqlite';
const [db, rid, cost, startAt] = process.argv.slice(2);
const d = new DatabaseSync(db); d.exec('PRAGMA busy_timeout=10000');
while (Date.now() < Number(startAt)) {}
const b = d.prepare("SELECT max_cost_micro, reserved_cost_micro FROM budgets WHERE execution_id='exec-1'").get();
const ok = b.reserved_cost_micro + Number(cost) <= b.max_cost_micro;
const t = Date.now() + 50; while (Date.now() < t) {}            // the gap between check and write
if (ok) d.prepare("UPDATE budgets SET reserved_cost_micro = reserved_cost_micro + ? WHERE execution_id='exec-1'").run(Number(cost));
process.stdout.write(JSON.stringify({ rid, ok }));
