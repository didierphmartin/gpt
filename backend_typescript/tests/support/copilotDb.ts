/**
 * The GitHub Copilot tests' database: an in-memory SQLite behind the shared Kysely instance
 * (tests/support/fakeDb), twin of the PHP tests' `sqlite::memory:` / MysqlishSqlitePdo. The few MySQL-only
 * forms the code under test sends are rewritten for SQLite (SHOW TABLES LIKE, NOW(), ON DUPLICATE KEY
 * UPDATE). No MySQL, no network.
 */
import { installFakeDb, queries } from './fakeDb';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { DatabaseSync } = require('node:sqlite');

export { queries };

export type CopilotSqlite = {
  exec(sql: string): void;
  prepare(sql: string): { all(...p: any[]): any[]; get(...p: any[]): any; run(...p: any[]): { lastInsertRowid: number | bigint; changes: number } };
};

/** MySQL text → SQLite text, for the statements the Copilot paths send. */
export function sqliteText(text: string): string {
  const show = /^\s*SHOW TABLES LIKE '([^']+)'\s*$/i.exec(text);
  if (show) return `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${show[1]}'`;
  let out = text.replace(/NOW\(\)/g, 'CURRENT_TIMESTAMP');
  out = out.replace(/ON DUPLICATE KEY UPDATE([\s\S]*)$/i, (_m, set: string) => 'ON CONFLICT DO UPDATE SET' + set.replace(/VALUES\((\w+)\)/g, 'excluded.$1'));
  return out;
}

/** A fresh in-memory database behind the shared Kysely instance; `schema` runs first. */
export function installCopilotDb(schema: string): CopilotSqlite {
  const d: CopilotSqlite = new DatabaseSync(':memory:');
  d.exec(schema);
  const bind = (ps: readonly unknown[]) => ps.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
  installFakeDb((text, params) => {
    const st = d.prepare(sqliteText(text));
    if (/^\s*(SELECT|WITH|SHOW)\b/i.test(text)) return st.all(...bind(params)).map((r: any) => ({ ...r }));
    const r = st.run(...bind(params));
    return { rows: [], insertId: Number(r.lastInsertRowid), numAffectedRows: Number(r.changes) };
  });
  return d;
}

/** user_api_keys / user_model_selections / users as the Copilot paths read them (PHP tests' DDL). */
export const COPILOT_SCHEMA = `
  CREATE TABLE user_api_keys (
    user_id INTEGER NOT NULL, provider TEXT NOT NULL, api_key TEXT NOT NULL,
    model TEXT, base_url TEXT, max_tokens INTEGER, temperature REAL,
    chat_endpoint TEXT, streaming INTEGER, supports_tools INTEGER, system_prompt TEXT,
    enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT,
    PRIMARY KEY (user_id, provider));
  CREATE TABLE user_model_selections (
    user_id INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, updated_at TEXT,
    PRIMARY KEY (user_id, provider));
  CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT);
`;
