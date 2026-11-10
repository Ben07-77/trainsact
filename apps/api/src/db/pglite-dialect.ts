import type { PGlite } from '@electric-sql/pglite';
import {
  CompiledQuery,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type DatabaseConnection,
  type DatabaseIntrospector,
  type Dialect,
  type DialectAdapter,
  type Driver,
  type Kysely,
  type QueryCompiler,
  type QueryResult,
  type TransactionSettings
} from 'kysely';

class AsyncMutex {
  private queue: Array<() => void> = [];
  private locked = false;

  async acquire(): Promise<void> {
    if (!this.locked) {
      this.locked = true;
      return;
    }
    return new Promise((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.locked = false;
    }
  }
}

class PGliteConnection implements DatabaseConnection {
  private readonly client: PGlite;

  constructor(client: PGlite) {
    this.client = client;
  }

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const sanitizedParams = compiledQuery.parameters.map((param) => {
      if (typeof param === 'bigint') return param.toString();
      if (param instanceof Date) return param.toISOString();
      return param;
    });

    const result = await this.client.query<R>(compiledQuery.sql, sanitizedParams);
    return {
      rows: (result.rows || []) as R[],
      numAffectedRows: result.affectedRows !== undefined ? BigInt(result.affectedRows) : undefined
    };
  }

  async *streamQuery<R>(
    compiledQuery: CompiledQuery,
    _chunkSize: number
  ): AsyncIterableIterator<QueryResult<R>> {
    const result = await this.executeQuery<R>(compiledQuery);
    yield result;
  }
}

class PGliteDriver implements Driver {
  private readonly client: PGlite;
  private readonly mutex = new AsyncMutex();
  private readonly connection: PGliteConnection;

  constructor(client: PGlite) {
    this.client = client;
    this.connection = new PGliteConnection(client);
  }

  async init(): Promise<void> {
    await this.client.waitReady;
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    await this.mutex.acquire();
    return this.connection;
  }

  async beginTransaction(
    connection: DatabaseConnection,
    settings: TransactionSettings
  ): Promise<void> {
    if (settings.isolationLevel) {
      await connection.executeQuery(
        CompiledQuery.raw(`BEGIN ISOLATION LEVEL ${settings.isolationLevel.toUpperCase()}`)
      );
    } else {
      await connection.executeQuery(CompiledQuery.raw('BEGIN'));
    }
  }

  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('COMMIT'));
  }

  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('ROLLBACK'));
  }

  async releaseConnection(_connection: DatabaseConnection): Promise<void> {
    this.mutex.release();
  }

  async destroy(): Promise<void> {
    await this.client.close();
  }
}

/**
 * Kysely Dialect adapter for genuine embedded PostgreSQL (@electric-sql/pglite)
 */
export class PGliteDialect implements Dialect {
  private readonly client: PGlite;

  constructor(client: PGlite) {
    this.client = client;
  }

  createAdapter(): DialectAdapter {
    return new PostgresAdapter();
  }

  createDriver(): Driver {
    return new PGliteDriver(this.client);
  }

  createIntrospector(db: Kysely<any>): DatabaseIntrospector {
    return new PostgresIntrospector(db);
  }

  createQueryCompiler(): QueryCompiler {
    return new PostgresQueryCompiler();
  }
}
