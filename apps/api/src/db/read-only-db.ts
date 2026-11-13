import { Kysely, sql } from 'kysely';
import type { Database } from './kysely.ts';
import { getDb, executeRawSql } from './kysely.ts';

const FORBIDDEN_WRITE_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'CREATE',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'REPLACE',
  'UPSERT'
];

export class ReadOnlyDatabaseViolationError extends Error {
  public readonly code = 'PERMISSION_DENIED_READ_ONLY_ROLE';
  constructor(message: string) {
    super(`PERMISSION_DENIED_READ_ONLY_ROLE: ${message}`);
    this.name = 'ReadOnlyDatabaseViolationError';
  }
}

/**
 * Validates that an SQL query string contains NO mutating or DDL statements.
 */
export function assertReadOnlySql(sqlText: string): void {
  // Strip comments (line -- and block /* */) and string literals
  const stripped = sqlText
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--.*$/gm, ' ')
    .replace(/'(?:''|[^'])*'/g, "''");

  const tokens = stripped
    .toUpperCase()
    .split(/[^A-Z_]+/)
    .filter(Boolean);

  for (const keyword of FORBIDDEN_WRITE_KEYWORDS) {
    if (tokens.includes(keyword)) {
      throw new ReadOnlyDatabaseViolationError(
        `Execution of mutation statement '${keyword}' is strictly forbidden on read-only agent connection`
      );
    }
  }
}

/**
 * Executes a raw read-only SQL query on the active database connection.
 * Guaranteed to block any INSERT, UPDATE, DELETE, or DDL statements.
 */
export async function executeReadOnlySql(
  sqlText: string,
  params: unknown[] = []
): Promise<{ rows: any[] }> {
  assertReadOnlySql(sqlText);
  return executeRawSql(sqlText, params);
}

/**
 * Returns a proxied Kysely Database handle that intercepts mutation methods
 * (insertInto, updateTable, deleteFrom) and throws PERMISSION_DENIED_READ_ONLY_ROLE.
 */
export async function getReadOnlyDb(): Promise<Kysely<Database>> {
  const realDb = await getDb();

  return new Proxy(realDb, {
    get(target: any, prop: string | symbol) {
      if (prop === 'insertInto' || prop === 'updateTable' || prop === 'deleteFrom') {
        return () => {
          throw new ReadOnlyDatabaseViolationError(
            `Kysely method '${String(prop)}' is forbidden on read-only agent DB connection`
          );
        };
      }
      const orig = target[prop];
      if (typeof orig === 'function') {
        return orig.bind(target);
      }
      return orig;
    }
  });
}
