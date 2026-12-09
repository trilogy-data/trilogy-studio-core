import { Results, type ResultColumn, ColumnType } from '../editors/results'
import type { ChartConfig } from '../editors/results'
import { chartStatementToConfig } from '../editors/chartStatement'
import type { ChartStatementSpec } from '../editors/chartStatement'
import type { EditorType } from '../editors/editor'
import { isTrilogyType } from '../editors/fileTypes'
import type { ContentInput } from '../stores/resolver'
import type {
  Import,
  MultiQueryComponent,
  QueryResponse,
  BatchQueryResponse,
  ValidateResponse,
} from './resolver'
import useQueryHistoryService from './connectionHistoryStore'
import type { ConnectionStoreType } from './connectionStore'
import { TrilogyResolver } from '.'
import { extractEligibleCrossFilterFields } from '../dashboards/crossFilters'

export interface QueryInput {
  text: string
  editorType: EditorType
  imports: Import[]
  extraFilters?: string[]
  parameters?: Record<string, any>
  extraContent?: ContentInput[]
  currentFilename?: string
}

export interface QueryUpdate {
  message: string
  error?: boolean
  running?: boolean
  generatedSql?: string
}

export interface QueryResult {
  success: boolean
  generatedSql?: string
  results?: Results
  error?: string
  executionTime: number
  resultSize: number
  columnCount: number
  selectCount?: number
  /** Set when the query was a Trilogy `chart ...` statement: the chart the
   *  author declared, already translated into studio chart config. */
  chartConfig?: ChartConfig
  /** Parts of that chart statement the studio can't render. */
  chartWarnings?: string[]
  /**
   * One result set per chart layer, positionally aligned with
   * `chartConfig.layers`. Each layer of a chart statement is an independent
   * select over its own grain, so they can't share a result set.
   *
   * `layers[0]` is the same object as `results` -- the first layer's SQL is
   * what the resolver promotes to `generated_sql` -- so the results grid and
   * every existing consumer keep working off `results` unchanged. Absent for
   * anything that isn't a multi-layer chart.
   */
  layers?: Results[]
}

export interface BatchQueryResult {
  success: boolean
  results: QueryResult[]
  executionTime: number
}

interface QueryCancellation {
  cancel: () => void
  isActive: () => boolean
}

export interface ExecutionConnection {
  name: string
  queryType: string
  isConnected(): boolean
  executeSql(sql: string, parameters?: Record<string, any> | null): Promise<Results>
  /**
   * Run a SQL string for side effects only — no result rows. Used by the
   * SQL editor's multi-statement split: all-but-last statements run here
   * (which on the Tauri remote worker hits `execute_batch`, sidestepping
   * `prepare`'s single-statement limit) and the last runs through
   * `executeSql` to capture its result set.
   */
  runScript(sql: string): Promise<void>
  /**
   * Basenames of files registered locally on this connection (e.g.
   * duckdb-wasm CSVs/parquets). Returned as-is to the resolver so the
   * server can keep file-backed datasources alive even though the file
   * doesn't physically exist on the (often hosted) compiler.
   */
  listRegisteredFiles(): string[]
}

export interface ExecutionConnectionProvider {
  getConnection(connectionId: string): ExecutionConnection | null
  ensureConnected(connectionId: string): Promise<void>
  getConnectionSources(connectionId: string): ContentInput[]
  /**
   * Optional: an absolute path the trilogy server should treat as
   * `Environment.working_path`. Used by hosts where the user's project lives
   * on disk (Tauri / Electron) so file-backed datasource paths resolve to
   * real OS locations the local executor can open. Browser-only shells
   * return null and the server defaults to its own CWD.
   */
  getConnectionWorkingPath?(connectionId: string): string | null
  /**
   * Optional: file basenames the host wants advertised to the trilogy
   * resolver as `data_files`, so its `Path.exists` check on `file '...'`
   * datasource addresses doesn't drop datasources whose files only exist on
   * the client side.
   *
   * Note this is conceptually distinct from a connection's *engine-side*
   * file registration (e.g. duckdb-wasm's `registerFileHandle`). They only
   * coincide in the wasm path because the same set of basenames is what
   * both the engine and the resolver need to know about. For hosts where
   * the engine reads from disk directly (e.g. the explorer's Tauri Rust
   * DuckDB worker) the engine needs no registration at all, but the
   * (often remote) resolver still needs the hint — that's what this hook
   * is for.
   *
   * Return null to fall through to the connection's own
   * `listRegisteredFiles()`; return an array (possibly empty) to override.
   */
  getConnectionRegisteredFiles?(connectionId: string): string[] | null
}

class ConnectionStoreExecutionConnection implements ExecutionConnection {
  constructor(private connection: ConnectionStoreType['connections'][string]) {}

  get name(): string {
    return this.connection.name
  }

  get queryType(): string {
    return this.connection.query_type
  }

  isConnected(): boolean {
    return this.connection.connected
  }

  executeSql(sql: string, parameters?: Record<string, any> | null): Promise<Results> {
    return this.connection.query(sql, parameters ?? null)
  }

  runScript(sql: string): Promise<void> {
    return this.connection.runScript(sql)
  }

  listRegisteredFiles(): string[] {
    return this.connection.listRegisteredFiles ? this.connection.listRegisteredFiles() : []
  }
}

export class ConnectionStoreExecutionConnectionProvider implements ExecutionConnectionProvider {
  constructor(
    private connectionStore: ConnectionStoreType,
    /** Optional resolver for the trilogy server's `working_path`. Hosts pass
     *  a function that maps a connection id to the absolute project root the
     *  user's files live under. Lib default returns null — explorer wires
     *  this to projectStore (a project's `directoryPath`) at boot. */
    private workingPathResolver?: (connectionId: string) => string | null,
    /** Optional override for source bundling. Studio's flow ties sources to
     *  a connection's attached model (a curated set of editors a user picked
     *  for that connection). Explorer doesn't have that explicit binding —
     *  instead, every preql/sql/trilogy editor in the active project is
     *  importable. The host passes a function that returns the right
     *  ContentInput[] for the connection given its own context. When unset,
     *  we fall back to the connectionStore's model-driven lookup. */
    private sourcesResolver?: (connectionId: string) => ContentInput[],
    /** Optional resolver-file-hints provider. Returns basenames the host
     *  wants the trilogy resolver to treat as "known", so file-backed
     *  datasources don't get silently dropped by its `Path.exists` check.
     *  See ExecutionConnectionProvider.getConnectionRegisteredFiles for
     *  the orthogonality with connection-engine-side registration. When
     *  unset, the QES falls through to the connection's own
     *  `listRegisteredFiles()` (which is the right answer for duckdb-wasm,
     *  where engine and resolver share the same set). */
    private filesResolver?: (connectionId: string) => string[] | null,
  ) {}

  getConnection(connectionId: string): ExecutionConnection | null {
    const connection = this.connectionStore.connections[connectionId]
    return connection ? new ConnectionStoreExecutionConnection(connection) : null
  }

  async ensureConnected(connectionId: string): Promise<void> {
    const connection = this.connectionStore.connections[connectionId]
    if (!connection) {
      throw new Error(`Connection ${connectionId} not found.`)
    }

    if (!connection.connected) {
      await this.connectionStore.resetConnection(connectionId)
    }
  }

  getConnectionSources(connectionId: string): ContentInput[] {
    if (this.sourcesResolver) {
      return this.sourcesResolver(connectionId)
    }
    return this.connectionStore.getConnectionSources(connectionId)
  }

  getConnectionWorkingPath(connectionId: string): string | null {
    return this.workingPathResolver ? this.workingPathResolver(connectionId) : null
  }

  getConnectionRegisteredFiles(connectionId: string): string[] | null {
    return this.filesResolver ? this.filesResolver(connectionId) : null
  }
}

/**
 * Naive `;`-split for raw SQL editor input. Drops empty fragments so a
 * trailing `;` doesn't yield a phantom last statement. Doesn't understand
 * semicolons inside string literals or comments — that's the "hacky for
 * now" baseline; a proper splitter waits on duckdb-rs extract_statements.
 */
function naiveSplitSqlStatements(sql: string): string[] {
  return sql
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

/**
 * Heuristic: does this SQL look like a no-result / side-effecting statement?
 * Routing such statements through the rust worker's `prepare → query_arrow`
 * path is a real bug, not just a paranoia guard: `CREATE OR REPLACE TABLE
 * … AS SELECT … FROM read_csv(<file>, columns = {…})` against the real
 * MovieLens fixture (~10k rows, 2k quoted titles) hangs the executor —
 * reproduced in `cargo test --features duckdb worker_execute_movielens_*`,
 * crashes with STATUS_STACK_BUFFER_OVERRUN under parallel test load.
 * The batch path (`execute_batch`) handles them cleanly.
 *
 * Strips leading line / block comments and whitespace, then sniffs the
 * first keyword. Conservative: only includes the clearly no-result verbs;
 * leaves INSERT/UPDATE/DELETE on the result-bearing path so DuckDB's
 * `RETURNING` clause keeps working when callers need it.
 */
function looksLikeNoResultStatement(sql: string): boolean {
  let s = sql.trim()
  // Peel off any number of leading comments.
  while (s.length > 0) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n')
      s = nl === -1 ? '' : s.slice(nl + 1).trimStart()
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/')
      s = end === -1 ? '' : s.slice(end + 2).trimStart()
    } else {
      break
    }
  }
  const first = s.match(/^([A-Za-z]+)/)?.[1]?.toUpperCase()
  if (!first) return false
  return [
    'CREATE',
    'DROP',
    'ALTER',
    'TRUNCATE',
    'COPY',
    'SET',
    'ATTACH',
    'DETACH',
    'USE',
    'BEGIN',
    'COMMIT',
    'ROLLBACK',
    'VACUUM',
    'ANALYZE',
    'REINDEX',
    'CHECKPOINT',
    'PRAGMA',
  ].includes(first)
}

function isExecutionConnectionProvider(
  value: ExecutionConnectionProvider | ConnectionStoreType,
): value is ExecutionConnectionProvider {
  return (
    typeof (value as ExecutionConnectionProvider).getConnection === 'function' &&
    typeof (value as ExecutionConnectionProvider).ensureConnected === 'function'
  )
}

export interface DashboardExecutionService {
  executeQueriesBatch(
    connectionId: string,
    queries: MultiQueryComponent[],
    editorType: EditorType,
    imports?: Import[],
    extraFilters?: string[],
    parameters?: Record<string, any>,
    onStarted?: () => void,
    onProgress?: (message: QueryUpdate) => void,
    onFailure?: Record<string, (message: any) => void>,
    onSuccess?: Record<string, (message: any) => void>,
    dryRun?: boolean,
    extraContent?: ContentInput[],
  ): Promise<{
    resultPromise: Promise<BatchQueryResult>
    cancellation: QueryCancellation
  }>

  executeQuery(
    connectionId: string,
    queryInput: QueryInput,
    onStarted?: () => void,
    onProgress?: (message: QueryUpdate) => void,
    onFailure?: (message: QueryUpdate) => void,
    onSuccess?: (message: QueryResult) => void,
    dryRun?: boolean,
  ): Promise<{
    resultPromise: Promise<QueryResult>
    cancellation: QueryCancellation
  }>

  createConnectionDrilldownQuery(
    connectionId: string,
    text: string,
    editorType: EditorType,
    imports: Import[],
    drilldown_add: string[],
    drilldown_remove: string,
    drilldown_filter: string,
    extraContent?: ContentInput[],
    currentFilename?: string,
  ): Promise<string | null>
}

export interface EligibleCrossFilterFieldsOptions {
  imports?: Import[]
  extraFilters?: string[]
  extraContent?: ContentInput[]
  currentFilename?: string
}

export default class QueryExecutionService {
  public trilogyResolver: TrilogyResolver
  private connectionProvider: ExecutionConnectionProvider
  private storeHistory: boolean
  private eligibleCrossFilterFieldsCache = new Map<string, string[]>()

  constructor(
    trilogyResolver: TrilogyResolver,
    connectionProvider: ExecutionConnectionProvider | ConnectionStoreType,
    storeHistory: boolean = true,
  ) {
    this.trilogyResolver = trilogyResolver
    this.connectionProvider = isExecutionConnectionProvider(connectionProvider)
      ? connectionProvider
      : new ConnectionStoreExecutionConnectionProvider(connectionProvider)
    this.storeHistory = storeHistory
  }

  // Resolver-file-hint resolution. The provider's hint wins (workspace state,
  // e.g. explorer's project CSVs); falling back to `conn.listRegisteredFiles()`
  // preserves the studio + duckdb-wasm path where the engine and resolver
  // share the same set. Returns [] uniformly so call sites can do the
  // existing `len > 0 ? files : null` check without re-handling null.
  private resolveRegisteredFiles(connectionId: string, conn: ExecutionConnection): string[] {
    const fromProvider = this.connectionProvider.getConnectionRegisteredFiles?.(connectionId)
    if (fromProvider !== undefined && fromProvider !== null) {
      return fromProvider
    }
    return conn.listRegisteredFiles()
  }

  async executeQueriesBatch(
    connectionId: string,
    queries: MultiQueryComponent[],
    editorType: EditorType,
    imports: Import[] = [],
    extraFilters?: string[],
    parameters: Record<string, any> = {},
    onStarted?: () => void,
    onProgress?: (message: QueryUpdate) => void,
    onFailure?: Record<string, (message: any) => void>,
    onSuccess?: Record<string, (message: any) => void>,
    dryRun: boolean = false,
    extraContent?: ContentInput[],
  ): Promise<{
    resultPromise: Promise<BatchQueryResult>
    cancellation: QueryCancellation
  }> {
    if (editorType === 'python') {
      return {
        cancellation: {
          cancel: () => {},
          isActive: () => false,
        },
        resultPromise: Promise.resolve({
          success: false,
          results: [],
          executionTime: 0,
        }),
      }
    }

    const startTime = new Date().getTime()

    // Create cancellation controller
    const controller = new AbortController()
    const cancellation: QueryCancellation = {
      cancel: () => controller.abort(),
      isActive: () => !controller.signal.aborted,
    }

    // Return the cancellation controller immediately
    // along with a promise for the eventual result
    return {
      cancellation,
      resultPromise: this.executeQueriesBatchInternal(
        connectionId,
        queries,
        editorType,
        imports,
        extraFilters || [],
        parameters,
        startTime,
        controller,
        onStarted,
        onProgress,
        onFailure,
        onSuccess,
        dryRun,
        extraContent,
      ),
    }
  }

  private async executeQueriesBatchInternal(
    connectionId: string,
    queries: MultiQueryComponent[],
    editorType: EditorType,
    imports: Import[] = [],
    extraFilters: string[],
    _parameters: Record<string, any> = {},
    startTime: number,
    controller: AbortController,
    onStarted?: () => void,
    onProgress?: (message: QueryUpdate) => void,
    onFailure?: Record<string, (message: any) => void>,
    onSuccess?: Record<string, (message: any) => void>,
    dryRun: boolean = false,
    extraContent?: ContentInput[],
  ): Promise<BatchQueryResult> {
    // Notify query started if callback provided
    if (onStarted) onStarted()

    // Check connection
    const conn = this.connectionProvider.getConnection(connectionId)
    if (!conn) {
      return {
        success: false,
        executionTime: new Date().getTime() - startTime,
        results: queries.map((_) => ({
          success: false,
          generated_sql: '',
          columns: [],
          error: `Connection ${connectionId} not found.`,
          executionTime: 0,
          results: new Results(new Map(), []),
          resultSize: 0,
          columnCount: 0,
        })),
      }
    }

    if (dryRun) {
      return {
        success: true,
        results: queries.map((query) => ({
          success: true,
          generated_sql: query.query,
          columns: [],
          executionTime: new Date().getTime() - startTime,
          results: new Results(new Map(), []),
          resultSize: 0,
          columnCount: 0,
        })),
        executionTime: new Date().getTime() - startTime,
      }
    }

    if (!conn.isConnected()) {
      try {
        if (onProgress)
          onProgress({
            message: 'Connection is not active... Attempting to automatically reconnect.',
            running: true,
          })
        await this.connectionProvider.ensureConnected(connectionId)
        if (onProgress) onProgress({ message: 'Reconnect Successful', running: true })
      } catch (connectionError) {
        if (onFailure) {
          Object.values(onFailure).forEach((callback) =>
            callback({
              message: 'Connection failed to reconnect.',
              error: true,
              running: false,
            }),
          )
        }
        return {
          success: false,
          executionTime: new Date().getTime() - startTime,
          results: queries.map((_) => ({
            success: false,
            generated_sql: '',
            columns: [],
            error: `Connection ${connectionId} not active, failed to reconnect.`,
            executionTime: new Date().getTime() - startTime,
            results: new Results(new Map(), []),
            columnCount: 0,
            resultSize: 0,
          })),
        }
      }
    }

    let sources: ContentInput[] = this.connectionProvider.getConnectionSources(connectionId)
    if (extraContent) {
      sources = sources.concat(extraContent)
    }
    const files = this.resolveRegisteredFiles(connectionId, conn)
    const workingPath = this.connectionProvider.getConnectionWorkingPath?.(connectionId) ?? null
    try {
      // Resolve batch queries
      //@ts-ignore
      const batchResponse: BatchQueryResponse = await Promise.race([
        this.trilogyResolver.resolve_queries_batch(
          queries,
          conn.queryType,
          sources,
          imports,
          extraFilters,
          null,
          files.length > 0 ? files : null,
          workingPath,
        ),
        new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () =>
            reject(new Error('Query batch cancelled by user')),
          )
        }),
      ])

      // If we have SQL queries to execute, process them
      const results = []

      // Only execute if not in dry run mode
      if (batchResponse && Array.isArray(batchResponse.data.queries)) {
        for (let i = 0; i < batchResponse.data.queries.length; i++) {
          const queryResult = batchResponse.data.queries[i]
          if (queryResult.generated_sql) {
            // Execute each SQL query — merge Trilogy list-constant params with
            // per-query filter binding params from the original input.
            const batchExecParams = {
              ...(queries[i]?.parameters || {}),
              ...(queryResult.parameters || {}),
            }
            const batchExecParamsOrNull = Object.keys(batchExecParams).length
              ? batchExecParams
              : null
            try {
              //@ts-ignore
              const sqlResponse: Results = await Promise.race([
                conn.executeSql(queryResult.generated_sql, batchExecParamsOrNull),
                new Promise((_, reject) => {
                  controller.signal.addEventListener('abort', () =>
                    reject(new Error('Query execution cancelled by user')),
                  )
                }),
              ])

              // Handle Trilogy specific column enrichment
              if (isTrilogyType(editorType)) {
                this.enrichTrilogyColumns(queryResult.columns || [], sqlResponse)
              }

              // Add to results
              const chartResolution = chartStatementToConfig(queryResult.chart)
              const chartLayers = await this.executeChartLayers(
                conn,
                queryResult.chart,
                sqlResponse,
                batchExecParams,
                controller,
                editorType,
              )
              let resultObj: QueryResult = {
                success: true,
                generatedSql: queryResult.generated_sql,
                results: sqlResponse,
                resultSize: sqlResponse.data.length,
                columnCount: sqlResponse.headers.size,
                executionTime: new Date().getTime() - startTime,
                chartConfig: chartResolution?.config,
                chartWarnings: chartResolution?.warnings.length
                  ? chartResolution.warnings
                  : undefined,
                layers: chartLayers,
              }

              if (onSuccess && queryResult.label && onSuccess[queryResult.label]) {
                onSuccess[queryResult.label](resultObj)
              }
              results.push(resultObj)
              // Record query in history
              if (this.storeHistory) {
                useQueryHistoryService(connectionId).recordQuery({
                  query: queries[i].query,
                  generatedQuery: queryResult.generated_sql,
                  executionTime: new Date().getTime() - startTime,
                  status: 'success',
                  resultSize: sqlResponse.data.length,
                  resultColumns: sqlResponse.headers.size,
                  errorMessage: null,
                  extraFilters: extraFilters,
                })
              }
            } catch (error) {
              const errorMessage = controller.signal.aborted
                ? 'Query execution cancelled by user'
                : error instanceof Error
                  ? error.message
                  : 'Unknown error occurred during execution'
              let resultObj = {
                success: false,
                error: errorMessage,
                generatedSql: queryResult.generated_sql,
                results: new Results(new Map(), []),
                resultSize: 0,
                columnCount: 0,
                executionTime: new Date().getTime() - startTime,
              }
              results.push(resultObj)
              console.error('Error callback for ', queryResult.label, onFailure)
              console.error('Error details:', error)
              if (onFailure && queryResult.label && onFailure[queryResult.label]) {
                onFailure[queryResult.label](resultObj)
              }

              // Record error in history
              if (this.storeHistory) {
                useQueryHistoryService(connectionId).recordQuery({
                  query: queries[i].query,
                  generatedQuery: queryResult.generated_sql,
                  executionTime: new Date().getTime() - startTime,
                  status: 'error',
                  resultSize: 0,
                  resultColumns: 0,
                  errorMessage: errorMessage,
                  extraFilters: extraFilters,
                })
              }
            }
          } else if (queryResult.error) {
            // Query resolution error
            let resultObj = {
              success: false,
              error: queryResult.error,
              generatedSql: '',
              executionTime: new Date().getTime() - startTime,
              results: new Results(new Map(), []),
              resultSize: 0,
              columnCount: 0,
            }
            if (onFailure && queryResult.label && onFailure[queryResult.label]) {
              onFailure[queryResult.label](resultObj)
            }
            results.push(resultObj)
          } else {
            // No SQL was generated for this query
            let resultObj = {
              success: false,
              error: 'No SQL was generated for this query',
              generatedSql: '',
              executionTime: new Date().getTime() - startTime,
              results: new Results(new Map(), []),
              resultSize: 0,
              columnCount: 0,
            }
            results.push(resultObj)
            if (onFailure && queryResult.label && onFailure[queryResult.label]) {
              onFailure[queryResult.label](resultObj)
            }
          }
        }
      }

      const finalResult = {
        success: true,
        results: results,
        executionTime: new Date().getTime() - startTime,
      }

      // if (onSuccess) {
      //   onSuccess(finalResult)
      // }

      return finalResult
    } catch (error) {
      const errorMessage = controller.signal.aborted
        ? 'Query batch cancelled by user'
        : error instanceof Error
          ? error.message
          : 'Unknown error occurred'

      if (onFailure) {
        Object.values(onFailure).forEach((callback) =>
          callback({
            message: errorMessage,
            error: true,
            running: false,
          }),
        )
      }

      return {
        success: false,
        executionTime: new Date().getTime() - startTime,
        results: [],
      }
    }
  }
  async formatQuery(
    text: string,
    queryType: string,
    editorType: EditorType,
    imports: Import[] = [],
    extraContent?: ContentInput[],
    currentFilename?: string,
    files?: string[] | null,
    workingPath?: string | null,
  ): Promise<string | null> {
    if (editorType === 'python') {
      return text
    }

    try {
      const formatted = await this.trilogyResolver.format_query(
        text,
        queryType,
        editorType,
        extraContent,
        imports,
        null,
        null,
        currentFilename || null,
        files && files.length > 0 ? files : null,
        workingPath ?? null,
      )

      if (formatted.data && formatted.data.text) {
        return formatted.data.text
      }
      return null
    } catch (error) {
      console.error('Error formatting query:', error)
      throw error
    }
  }

  async createDrilldownQuery(
    text: string,
    queryType: string,
    editorType: EditorType,
    imports: Import[] = [],
    drilldown_add: string[],
    drilldown_remove: string,
    drilldown_filter: string,
    extraContent?: ContentInput[],
    currentFilename?: string,
    files?: string[] | null,
    workingPath?: string | null,
  ): Promise<string | null> {
    if (editorType === 'python') {
      return null
    }

    try {
      const formatted = await this.trilogyResolver.drilldown_query(
        text,
        queryType,
        editorType,
        drilldown_remove,
        drilldown_add,
        drilldown_filter,
        extraContent,
        imports,
        null,
        null,
        currentFilename || null,
        files && files.length > 0 ? files : null,
        workingPath ?? null,
      )

      if (formatted.data && formatted.data.text) {
        return formatted.data.text
      }
      return null
    } catch (error) {
      console.error('Error creating drilldown query:', error)
      throw error
    }
  }

  async createConnectionDrilldownQuery(
    connectionId: string,
    text: string,
    editorType: EditorType,
    imports: Import[] = [],
    drilldown_add: string[],
    drilldown_remove: string,
    drilldown_filter: string,
    extraContent?: ContentInput[],
    currentFilename?: string,
  ): Promise<string | null> {
    const conn = this.connectionProvider.getConnection(connectionId)
    if (!conn) {
      throw new Error(`Connection ${connectionId} not found.`)
    }

    return this.createDrilldownQuery(
      text,
      conn.queryType,
      editorType,
      imports,
      drilldown_add,
      drilldown_remove,
      drilldown_filter,
      extraContent,
      currentFilename,
      this.resolveRegisteredFiles(connectionId, conn),
      this.connectionProvider.getConnectionWorkingPath?.(connectionId) ?? null,
    )
  }

  async generateQuery(connectionId: string, queryInput: QueryInput): Promise<QueryResponse | null> {
    const conn = this.connectionProvider.getConnection(connectionId)
    if (!conn) {
      throw new Error(`Connection ${connectionId} not found.`)
    }

    let sources: ContentInput[] = this.connectionProvider.getConnectionSources(connectionId)

    if (queryInput.extraContent) {
      sources = sources.concat(queryInput.extraContent)
    }
    const files = this.resolveRegisteredFiles(connectionId, conn)
    const workingPath = this.connectionProvider.getConnectionWorkingPath?.(connectionId) ?? null

    return this.trilogyResolver.resolve_query(
      queryInput.text,
      conn.queryType,
      queryInput.editorType,
      sources,
      queryInput.imports,
      queryInput.extraFilters,
      queryInput.parameters,
      queryInput.currentFilename || null,
      files.length > 0 ? files : null,
      workingPath,
    )
  }

  async validateQuery(
    connectionId: string,
    queryInput: QueryInput,
    log: boolean = true,
    sources: ContentInput[] | null = null,
  ): Promise<ValidateResponse | null> {
    // Skip validation for editors that do not support Trilogy parsing
    if (queryInput.editorType === 'sql' || queryInput.editorType === 'python') {
      return null
    }

    try {
      if (log) {
        // Log validation attempt if logging is enabled
        console.log(`Validating ${queryInput.editorType} query`)
      }
    } catch (error) {
      console.log(error)
    }

    // Check connection
    const conn = this.connectionProvider.getConnection(connectionId)
    if (!conn) {
      return null
    }

    // Get sources if not provided
    if (!sources) {
      sources = this.connectionProvider.getConnectionSources(connectionId)
    }
    if (queryInput.extraContent) {
      sources = sources.concat(queryInput.extraContent)
    }
    const files = this.resolveRegisteredFiles(connectionId, conn)
    const workingPath = this.connectionProvider.getConnectionWorkingPath?.(connectionId) ?? null
    // Call the trilogyResolver to validate the query
    const validation: ValidateResponse = await this.trilogyResolver.validate_query(
      queryInput.text,
      sources,
      queryInput.imports,
      queryInput.extraFilters,
      null,
      queryInput.currentFilename || null,
      queryInput.parameters || null,
      files.length > 0 ? files : null,
      workingPath,
    )
    // Return the imports from the validation result
    return validation
  }

  async getEligibleCrossFilterFields(
    connectionId: string,
    options: EligibleCrossFilterFieldsOptions = {},
  ): Promise<string[]> {
    const conn = this.connectionProvider.getConnection(connectionId)
    if (!conn) {
      throw new Error(`Connection ${connectionId} not found.`)
    }

    const imports = options.imports ?? []
    const extraFilters = options.extraFilters ?? []
    const extraContent = options.extraContent ?? []
    const sources = this.connectionProvider.getConnectionSources(connectionId).concat(extraContent)
    const cacheKey = JSON.stringify({
      connectionId,
      queryType: conn.queryType,
      imports,
      extraFilters,
      sources,
      currentFilename: options.currentFilename ?? null,
    })

    const cached = this.eligibleCrossFilterFieldsCache.get(cacheKey)
    if (cached) {
      return [...cached]
    }

    const validation = await this.validateQuery(
      connectionId,
      {
        text: 'select 1 as cross_filter_probe;',
        editorType: 'trilogy',
        imports,
        extraFilters,
        extraContent,
        currentFilename: options.currentFilename,
      },
      false,
    )

    const fields = extractEligibleCrossFilterFields(validation?.data.completion_items ?? [])
    this.eligibleCrossFilterFieldsCache.set(cacheKey, fields)
    return [...fields]
  }

  clearEligibleCrossFilterFieldsCache(): void {
    this.eligibleCrossFilterFieldsCache.clear()
  }

  async executeQuery(
    connectionId: string,
    queryInput: QueryInput,
    onStarted?: () => void,
    onProgress?: (message: QueryUpdate) => void,
    onFailure?: (message: QueryUpdate) => void,
    onSuccess?: (message: QueryResult) => void,
    dryRun: boolean = false,
  ): Promise<{
    resultPromise: Promise<QueryResult>
    cancellation: QueryCancellation
  }> {
    const startTime = new Date().getTime()

    // Create cancellation controller
    const controller = new AbortController()
    const cancellation: QueryCancellation = {
      cancel: () => controller.abort(),
      isActive: () => !controller.signal.aborted,
    }

    // Return the cancellation controller immediately
    // along with a promise for the eventual result
    return {
      cancellation,
      resultPromise: this.executeQueryInternal(
        connectionId,
        queryInput,
        startTime,
        controller,
        onStarted,
        onProgress,
        onFailure,
        onSuccess,
        dryRun,
      ),
    }
  }

  private async executeQueryInternal(
    connectionId: string,
    queryInput: QueryInput,
    startTime: number,
    controller: AbortController,
    onStarted?: () => void,
    onProgress?: (message: QueryUpdate) => void,
    onFailure?: (message: QueryUpdate) => void,
    onSuccess?: (message: QueryResult) => void,
    dryRun: boolean = false,
  ): Promise<QueryResult> {
    let resultSize = 0
    let columnCount = 0
    let generatedSql = ''

    if (queryInput.editorType === 'python') {
      const error = 'Python files are editable but cannot be run locally.'
      if (onFailure) {
        onFailure({
          message: error,
          error: true,
          running: false,
        })
      }
      return {
        success: false,
        error,
        executionTime: 0,
        resultSize: 0,
        columnCount: 0,
      }
    }

    // Notify query started if callback provided
    if (onStarted) onStarted()

    // Check connection
    const conn = this.connectionProvider.getConnection(connectionId)
    if (!conn) {
      if (onFailure) {
        onFailure({
          message: `Connection ${connectionId} not found.`,
          error: true,
          running: false,
        })
      }
      return {
        success: false,
        error: `Connection ${connectionId} not found.`,
        executionTime: 0,
        resultSize: 0,
        columnCount: 0,
      }
    }

    if (!conn.isConnected() && !dryRun) {
      try {
        if (onProgress)
          onProgress({
            message: 'Connection is not active... Attempting to automatically reconnect.',
            running: true,
          })
        await this.connectionProvider.ensureConnected(connectionId)
        if (onProgress) onProgress({ message: 'Reconnect Successful', running: true })
        // Return special status to indicate retry needed
      } catch (connectionError) {
        if (onFailure) {
          onFailure({
            message: 'Connection failed to reconnect.',
            error: true,
            running: false,
          })
        }
        return {
          success: false,
          error: 'Connection is not active.',
          executionTime: 0,
          resultSize: 0,
          columnCount: 0,
        }
      }
    }
    // Raw SQL editors skip the Trilogy resolver entirely — the resolver is a
    // Pest grammar that doesn't accept SQL syntax (a leading "--" comment
    // immediately fails with "expected start"). Multi-statement SQL is
    // handled with a naive split on `;`: all but the last statement run
    // through the connection's batch path (which on the Tauri remote worker
    // hits `execute_batch`, sidestepping duckdb-rs's single-statement
    // `prepare`), and the last statement runs through the normal query
    // path so its result set comes back. The split doesn't understand `;`
    // inside quoted strings or comments — known hacky, fine for now until
    // duckdb-rs exposes extract_statements upstream.
    if (queryInput.editorType === 'sql') {
      try {
        const statements = naiveSplitSqlStatements(queryInput.text)
        if (statements.length === 0) {
          const rval: QueryResult = {
            success: true,
            generatedSql: queryInput.text,
            results: new Results(new Map(), []),
            executionTime: new Date().getTime() - startTime,
            resultSize: 0,
            columnCount: 0,
          }
          if (onSuccess) onSuccess(rval)
          return rval
        }
        if (statements.length > 1) {
          const setup = statements.slice(0, -1).join(';\n') + ';'
          await Promise.race([
            conn.runScript(setup),
            new Promise<void>((_, reject) => {
              controller.signal.addEventListener('abort', () =>
                reject(new Error('Query cancelled by user')),
              )
            }),
          ])
        }
        const last = statements[statements.length - 1]
        let sqlResponse: Results
        if (looksLikeNoResultStatement(last)) {
          // DDL / side-effecting — route through the batch path; see
          // looksLikeNoResultStatement for why the prepare path can hang.
          await Promise.race([
            conn.runScript(last),
            new Promise<void>((_, reject) => {
              controller.signal.addEventListener('abort', () =>
                reject(new Error('Query cancelled by user')),
              )
            }),
          ])
          sqlResponse = new Results(new Map(), [])
        } else {
          sqlResponse = await Promise.race([
            conn.executeSql(last, queryInput.parameters ?? null),
            new Promise<Results>((_, reject) => {
              controller.signal.addEventListener('abort', () =>
                reject(new Error('Query cancelled by user')),
              )
            }),
          ])
        }
        const rval: QueryResult = {
          success: true,
          generatedSql: queryInput.text,
          results: sqlResponse,
          executionTime: new Date().getTime() - startTime,
          resultSize: sqlResponse.data.length,
          columnCount: sqlResponse.headers.size,
        }
        if (this.storeHistory) {
          useQueryHistoryService(connectionId).recordQuery({
            query: queryInput.text,
            generatedQuery: queryInput.text,
            executionTime: rval.executionTime,
            status: 'success',
            resultSize: rval.resultSize,
            resultColumns: rval.columnCount,
            errorMessage: null,
            extraFilters: queryInput.extraFilters,
          })
        }
        if (onSuccess) onSuccess(rval)
        return rval
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (onFailure) {
          onFailure({ message, error: true, running: false })
        }
        return {
          success: false,
          error: message,
          executionTime: new Date().getTime() - startTime,
          resultSize: 0,
          columnCount: 0,
        }
      }
    }

    let sources: ContentInput[] = this.connectionProvider.getConnectionSources(connectionId)

    if (queryInput.extraContent) {
      sources = sources.concat(queryInput.extraContent)
    }
    const files = this.resolveRegisteredFiles(connectionId, conn)
    const workingPath = this.connectionProvider.getConnectionWorkingPath?.(connectionId) ?? null
    let resolveResponse: QueryResponse | null = null
    try {
      // First step: Resolve query

      //@ts-ignore
      resolveResponse = await Promise.race([
        this.trilogyResolver.resolve_query(
          queryInput.text,
          conn.queryType,
          queryInput.editorType,
          sources,
          queryInput.imports,
          queryInput.extraFilters,
          queryInput.parameters,
          queryInput.currentFilename || null,
          files.length > 0 ? files : null,
          workingPath,
        ),
        new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () =>
            reject(new Error('Query cancelled by user')),
          )
        }),
      ])

      // Check if SQL was generated
      if (resolveResponse && resolveResponse.data.generated_output) {
        let columns = resolveResponse.data.columns || []
        let rval = {
          success: true,
          // hardcode result types for now
          generatedSql: resolveResponse.data.generated_sql,
          results: new Results(
            new Map(
              columns.map((col) => [
                col.name,
                { name: col.name, type: ColumnType.STRING, purpose: col.purpose } as ResultColumn,
              ]),
            ),
            resolveResponse.data.generated_output,
          ),
          executionTime: new Date().getTime() - startTime,
          resultSize: resolveResponse.data.generated_output.length,
          columnCount: columns.length,
          selectCount: resolveResponse.data.select_count,
        }
        console.log(rval)
        if (onSuccess) {
          onSuccess(rval)
        }
        return rval
      } else if (!resolveResponse || !resolveResponse.data.generated_sql || dryRun) {
        let rval = {
          success: true,
          results: new Results(new Map(), []),
          executionTime: new Date().getTime() - startTime,
          resultSize: 0,
          columnCount: 0,
        }
        if (onSuccess) {
          onSuccess(rval)
        }
        return rval
      }

      generatedSql = resolveResponse.data.generated_sql

      // A `chart ...` statement carries its own rendering intent; translate it
      // once here so every caller gets the config alongside the rows.
      const chartResolution = chartStatementToConfig(resolveResponse.data.chart)

      const headers = resolveResponse.data.columns

      // Second step: Execute query — merge SQL-binding parameters from the resolver
      // response (Trilogy list constants) with the input filter binding parameters
      // (cross-filter :param placeholders that appear in the generated WHERE clause).
      const execParams = {
        ...(queryInput.parameters || {}),
        ...(resolveResponse.data.parameters || {}),
      }
      const execParamsOrNull = Object.keys(execParams).length ? execParams : null
      //@ts-ignore
      const sqlResponse: Results = await Promise.race([
        conn.executeSql(generatedSql, execParamsOrNull),
        new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () =>
            reject(new Error('Query cancelled by user')),
          )
        }),
      ])

      // Handle Trilogy specific column enrichment
      if (isTrilogyType(queryInput.editorType)) {
        this.enrichTrilogyColumns(headers, sqlResponse)
      }

      resultSize = sqlResponse.data.length
      columnCount = sqlResponse.headers.size
      if (this.storeHistory) {
        useQueryHistoryService(connectionId).recordQuery({
          query: queryInput.text,
          generatedQuery: generatedSql,
          executionTime: new Date().getTime() - startTime,
          status: 'success',
          resultSize: resultSize,
          resultColumns: columnCount,
          errorMessage: null,
          extraFilters: queryInput.extraFilters,
        })
      }
      // A multi-layer chart statement needs one result set per layer; layer 0
      // is the query we just ran.
      const chartLayers = await this.executeChartLayers(
        conn,
        resolveResponse.data.chart,
        sqlResponse,
        execParams,
        controller,
        queryInput.editorType,
      )

      const selectCount = resolveResponse?.data.select_count
      const successResult: QueryResult = {
        success: true,
        generatedSql,
        results: sqlResponse,
        executionTime: new Date().getTime() - startTime,
        resultSize,
        columnCount,
        selectCount,
        chartConfig: chartResolution?.config,
        chartWarnings: chartResolution?.warnings.length ? chartResolution.warnings : undefined,
        layers: chartLayers,
      }
      if (onSuccess) {
        onSuccess(successResult)
      }
      return successResult
    } catch (error) {
      // Diagnostic: log the raw thrown value so non-Error, non-string
      // throws don't get hidden behind 'Unknown error occurred'. Remove
      // once the explorer's remote-worker error path is settled.
      console.error(
        '[query catch] raw error:',
        error,
        'type:',
        typeof error,
        'ctor:',
        error?.constructor?.name,
      )
      const errorMessage = controller.signal.aborted
        ? 'Query cancelled by user'
        : error instanceof Error
          ? error.message
          : typeof error === 'string'
            ? error
            : (() => {
                try {
                  return `Unknown error: ${JSON.stringify(error)}`
                } catch {
                  return `Unknown error: ${String(error)}`
                }
              })()
      if (this.storeHistory) {
        useQueryHistoryService(connectionId).recordQuery({
          query: queryInput.text,
          generatedQuery: generatedSql,
          executionTime: new Date().getTime() - startTime,
          status: 'error',
          resultSize: resultSize,
          resultColumns: columnCount,
          errorMessage: errorMessage,
        })
      }
      if (onFailure) {
        onFailure({
          message: errorMessage,
          error: true,
          running: false,
          generatedSql,
        })
      }
      return {
        success: false,
        error: errorMessage,
        executionTime: new Date().getTime() - startTime,
        resultSize,
        columnCount,
      }
    }
  }

  /**
   * Run the SQL for chart layers past the first.
   *
   * Layer 0's query is what the resolver promotes to `generated_sql`, so it has
   * already been executed by the time we get here and is passed in rather than
   * re-run. The rest are independent selects over their own grains.
   *
   * Sequential on purpose: layers share one connection, and duckdb-wasm in
   * particular does not benefit from overlapping these.
   */
  private async executeChartLayers(
    conn: ExecutionConnection,
    chart: ChartStatementSpec | null | undefined,
    primary: Results,
    baseParameters: Record<string, any>,
    controller: AbortController,
    editorType: EditorType,
  ): Promise<Results[] | undefined> {
    const specLayers = chart?.layers
    if (!specLayers || specLayers.length < 2) {
      return undefined
    }

    const layers: Results[] = [primary]
    for (let i = 1; i < specLayers.length; i++) {
      const layer = specLayers[i]
      if (!layer.generated_sql) {
        // Keep the array positionally aligned with `chartConfig.layers` even
        // when a layer compiled to nothing.
        layers.push(new Results(new Map(), []))
        continue
      }
      const execParams = { ...baseParameters, ...(layer.parameters || {}) }
      //@ts-ignore
      const layerResults: Results = await Promise.race([
        conn.executeSql(layer.generated_sql, Object.keys(execParams).length ? execParams : null),
        new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () =>
            reject(new Error('Query cancelled by user')),
          )
        }),
      ])
      if (isTrilogyType(editorType)) {
        // Each layer resolves its fields against its own column map.
        this.enrichTrilogyColumns(layer.columns || [], layerResults)
      }
      layers.push(layerResults)
    }
    return layers
  }

  private enrichTrilogyColumns(headers: any[], sqlResponse: Results): void {
    for (let i = 0; i < headers.length; i++) {
      let header = headers[i]
      // sql responses should transform . into _
      let column = sqlResponse.headers.get(header.name.replace('local.', '').replaceAll('.', '_'))
      if (column) {
        column.traits = header.traits || []
        column.address = header.name
        column.purpose = header.purpose
        column.keys = header.keys || []
        sqlResponse.headers.set(column.name, column)
      }
    }
  }
}
