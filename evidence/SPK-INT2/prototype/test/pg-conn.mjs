// Connection settings for the Postgres run (local Docker container bound to 127.0.0.1 only). Values come from the environment.
export const conn = () => ({
  host: process.env.CF_PG_HOST ?? '127.0.0.1',
  port: Number(process.env.CF_PG_PORT ?? 55432),
  user: process.env.CF_PG_USER ?? 'postgres',
  password: process.env.CF_PG_PASSWORD,
  database: process.env.CF_PG_DB ?? 'ledger',
});
