import { invoke } from "@tauri-apps/api/core";
import { translateBackend } from "./i18n/backend";

export type SslMode = "disable" | "require" | "verify";

export interface SshSettings {
  enabled: boolean;
  host: string;
  port: number;
  user: string;
  keyPath: string | null;
  /** Autenticar con el agente SSH del sistema (ssh-agent de OpenSSH o Pageant): sin clave ni contraseña propias. */
  useAgent: boolean;
  /** Con agente: huella (`SHA256:…`) o comentario de la única identidad que se ofrece. Vacío = las del agente, con tope. */
  agentIdentity: string | null;
  fingerprint: string | null;
  /** Frase de la clave o contraseña SSH: solo viaja al guardar o probar; se guarda en el almacén del sistema. */
  secret: string;
  hasSecret: boolean;
  /** Pide olvidar el secreto guardado (vacío sin esto = conservar). */
  clearSecret: boolean;
  /** Servidores SSH intermedios (ProxyJump), en orden; cada uno con su propia huella y credenciales. Sin saltos propios. */
  jumps: SshSettings[];
}

/** Máximo de saltos SSH intermedios (el mismo límite que aplica el backend). */
export const MAX_SSH_JUMPS = 3;

export const noSsh = (): SshSettings => ({
  enabled: false,
  host: "",
  port: 22,
  user: "",
  keyPath: null,
  useAgent: false,
  agentIdentity: null,
  fingerprint: null,
  secret: "",
  hasSecret: false,
  clearSecret: false,
  jumps: [],
});

export type Engine = "postgres" | "mongodb" | "sqlite" | "redis";

export interface SqliteSettings {
  path: string;
}

export interface RedisSettings {
  /** TLS mutuo: certificado y clave del cliente (rutas de archivos PEM). */
  clientCertPath?: string | null;
  clientKeyPath?: string | null;
  /** Base numerada que se abre al conectar. */
  db: number;
}

export interface MongoSettings {
  /** Otros nodos del conjunto de réplicas, separados por comas. */
  extraHosts: string;
  /** Base donde se autentica el usuario (vacío = admin). */
  authSource: string | null;
  replicaSet: string | null;
  directConnection: boolean;
}

export const noMongo = (): MongoSettings => ({
  extraHosts: "",
  authSource: null,
  replicaSet: null,
  directConnection: false,
});

export interface ConnectionProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  sslMode: SslMode;
  readOnly: boolean;
  production: boolean;
  caCertPath: string | null;
  hasPassword: boolean;
  ssh: SshSettings;
  engine: Engine;
  mongo: MongoSettings;
  /** Solo SQLite: la conexión es un archivo y el resto de campos del perfil no se usan. */
  sqlite: SqliteSettings;
  /** Solo Redis: la base numerada inicial. */
  redis: RedisSettings;
}

/** Conexión leída de DBeaver o pgAdmin. Nunca trae contraseñas; el `id` lo pone quien la guarda. */
export interface ImportCandidate {
  profile: ConnectionProfile;
  group: string | null;
  /** Códigos de aviso (`no_user`, `ssl_prefer`, `ssh_agent`, `ssh_no_user`). */
  notes: string[];
  duplicate: boolean;
}

export interface ImportPreview {
  source: "dbeaver" | "pgadmin";
  candidates: ImportCandidate[];
  skipped: number;
}

export interface SessionInfo {
  version: string;
  readOnly: boolean;
}

export interface ReconnectResult {
  /** Sesiones abiertas de nuevo; la clave es la misma de antes. */
  reconnected: { key: string; info: SessionInfo }[];
  failed: { database: string; error: string }[];
}

export interface SchemaInfo {
  name: string;
  isSystem: boolean;
}

export interface SqlProblem {
  message: string;
  /** Carácter del error, contando desde 1. */
  position: number | null;
}

export interface TransactionRun {
  output: QueryOutput | null;
  error: string | null;
  /** La transacción quedó inservible: solo se puede revertir. */
  aborted: boolean;
}

export interface CompletionTable {
  schema: string;
  table: string;
  columns: string[];
}

export type RelationKind = "table" | "view" | "matview" | "foreign";

export type AiLevel = "structure" | "data";

/** Un acceso activo para IA (el id es el de la conexión guardada). */
export interface AiGrant {
  id: string;
  alias: string;
  engine: Engine;
  production: boolean;
  level: AiLevel;
  /** Los datos sensibles salen sin ocultar (nunca en producción). */
  sensitive?: boolean;
  secondsLeft: number;
  /** PostgreSQL: la base que se compartió con la IA. */
  database?: string;
}

export interface AiAuditEntry {
  tsMs: number;
  connection: string;
  tool: string;
  query: string | null;
  outcome: "ok" | "denied" | "error";
  rows: number | null;
}

export interface RelationInfo {
  name: string;
  kind: RelationKind;
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  default: string | null;
  isPrimaryKey: boolean;
}

export interface ResultSet {
  columns: string[];
  rows: (string | null)[][];
  totalRows: number;
  truncated: boolean;
  totalIsLowerBound: boolean;
  affected: number | null;
}

export type FilterOp =
  | "contains"
  | "equals"
  | "not_equals"
  | "starts_with"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "is_null"
  | "not_null";

export interface ColumnFilter {
  column: string;
  op: FilterOp;
  value: string | null;
}

export interface SortKey {
  column: string;
  descending: boolean;
}

export interface RowUpdate {
  pk: Record<string, string>;
  original: Record<string, string | null>;
  set: Record<string, string | null>;
}

export interface RowDelete {
  pk: Record<string, string>;
}

export type InsertValue = { mode: "default" } | { mode: "null" } | { mode: "value"; value: string };

export interface RowInsert {
  values: Record<string, InsertValue>;
}

export interface ChangeSet {
  updates: RowUpdate[];
  deletes: RowDelete[];
  inserts: RowInsert[];
}

export interface ApplyResult {
  updated: number;
  deleted: number;
  inserted: number;
}

export type ExportFormat = "csv" | "json" | "sql";

export interface ExportResult {
  rows: number;
}

export interface QueryOutput {
  results: ResultSet[];
  elapsedMs: number;
}

export interface TablePage {
  result: ResultSet;
  estimatedRows: number | null;
  elapsedMs: number;
}

export type ObjectKind =
  | RelationKind
  | "sequence"
  | "function"
  | "procedure"
  | "index"
  | "constraint"
  | "trigger"
  | "type"
  | "domain";

export interface ObjectRef {
  schema: string;
  name: string;
  kind: ObjectKind;
  detail: string | null;
  oid: number;
}

export interface StructColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  default: string | null;
  isPrimaryKey: boolean;
  identity: string | null;
  generated: boolean;
  collation: string | null;
  comment: string | null;
}

export interface IndexInfo {
  name: string;
  definition: string;
  unique: boolean;
  primary: boolean;
  valid: boolean;
  sizeBytes: number;
  backsConstraint: boolean;
}

export interface ConstraintInfo {
  name: string;
  kind: "primary" | "unique" | "foreign" | "check" | "exclusion";
  definition: string;
  validated: boolean;
}

export interface ForeignKey {
  name: string;
  schema: string;
  table: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
  onUpdate: string;
  onDelete: string;
}

export interface TriggerInfo {
  name: string;
  definition: string;
  enabled: boolean;
}

export interface TableStats {
  estimatedRows: number | null;
  totalBytes: number | null;
  tableBytes: number | null;
  indexBytes: number | null;
  deadTuples: number | null;
  lastVacuum: string | null;
  lastAnalyze: string | null;
  seqScans: number | null;
  idxScans: number | null;
}

export interface TableStructure {
  kind: RelationKind;
  comment: string | null;
  columns: StructColumn[];
  indexes: IndexInfo[];
  constraints: ConstraintInfo[];
  foreignKeys: ForeignKey[];
  referencedBy: ForeignKey[];
  triggers: TriggerInfo[];
  stats: TableStats;
}

export interface ImportResult {
  inserted: number;
  rolledBack: boolean;
}

export interface TableDiffRow {
  kind: "added" | "removed" | "changed";
  a: (string | null)[] | null;
  b: (string | null)[] | null;
  changed: number[];
}

export interface TableDiff {
  columns: string[];
  rows: TableDiffRow[];
  counts: { added: number; removed: number; changed: number; same: number };
  onlyInA: string[];
  onlyInB: string[];
  duplicateKeys: number;
  truncated: boolean;
  scannedA: number;
  scannedB: number;
}

export interface ScriptInfo {
  name: string;
  size: number;
  /** Milisegundos desde 1970; 0 si no se conoce. */
  modified: number;
}

export interface FileContent {
  path: string;
  name: string;
  content: string;
}

export interface MongoDatabase {
  name: string;
  sizeOnDisk: number | null;
  empty: boolean;
}

export interface MongoCollection {
  name: string;
  kind: "collection" | "view" | "timeseries";
}

export interface MongoPage {
  /** Cada documento como JSON extendido canónico. */
  documents: string[];
  truncated: boolean;
  elapsedMs: number;
}

/** Resultado de una orden del shell de MongoDB. Los valores llegan como JSON extendido canónico. */
export type MongoShellOutput =
  | { kind: "documents"; documents: string[]; hasMore: boolean; truncated: boolean; elapsedMs: number }
  | { kind: "value"; json: string; truncated: boolean; elapsedMs: number }
  | { kind: "text"; lines: string[] }
  | { kind: "use"; database: string };

export type MongoExportFormat = "json" | "ndjson" | "csv";

export interface SchemaChange {
  id: string;
  kind: string;
  action: "create" | "drop" | "alter" | "manual";
  table: string | null;
  object: string;
  detail: string | null;
  statements: string[];
  phase: number;
  order: number;
  destructive: boolean;
  warning: string | null;
}

export interface SchemaComparison {
  changes: SchemaChange[];
  sourceObjects: number;
  targetObjects: number;
  identical: number;
}

export interface ReviewFinding {
  rule: string;
  severity: "warning" | "info";
  schema: string;
  table: string;
  /** Columnas, índices u otros nombres, según la regla. */
  objects: string[];
  detail: string | null;
  /** SQL con la corrección sugerida. */
  fix: string | null;
}

export interface ErColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  primaryKey: boolean;
  foreignKey: boolean;
}

export interface ErTable {
  schema: string;
  name: string;
  estimatedRows: number | null;
  columns: ErColumn[];
}

export interface ErRelation {
  name: string;
  fromSchema: string;
  fromTable: string;
  fromColumns: string[];
  toSchema: string;
  toTable: string;
  toColumns: string[];
  onDelete: string;
  onUpdate: string;
  /** Las columnas de origen admiten NULL. */
  optional: boolean;
  oneToOne: boolean;
}

export interface ErGraph {
  tables: ErTable[];
  relations: ErRelation[];
  truncated: boolean;
}

export interface MongoIndex {
  name: string;
  keys: { field: string; direction: string }[];
  unique: boolean;
  sparse: boolean;
  ttlSeconds: number | null;
  /** Filtro parcial como JSON extendido canónico. */
  partialFilter: string | null;
  sizeBytes: number | null;
  accesses: number | null;
  since: string | null;
}

export interface MongoCollectionStats {
  documents: number | null;
  dataSize: number | null;
  avgDocumentSize: number | null;
  storageSize: number | null;
  totalIndexSize: number | null;
  indexCount: number | null;
  capped: boolean;
}

export interface MongoManyPreview {
  matching: number;
  sample: string[];
}

export interface MongoIndexSpec {
  keys: string;
  name: string | null;
  unique: boolean;
  sparse: boolean;
  ttlSeconds: number | null;
  partialFilter: string | null;
}

export type MongoImportFormat = "ndjson" | "json" | "csv";

export interface MongoImportReport {
  total: number;
  inserted: number;
  new: number;
  duplicates: number;
  errors: string[];
  sample: string[];
  dryRun: boolean;
}

export interface MongoConnectInfo {
  version: string;
  readOnly: boolean;
}

// --- Redis (familia clave-valor) ---

export interface KvConnectInfo {
  version: string;
  readOnly: boolean;
}

export interface KvDbInfo {
  index: number;
  keys: number;
}

export type KvKind = "string" | "list" | "set" | "zset" | "hash" | "stream";
export const KV_KINDS: KvKind[] = ["string", "hash", "list", "set", "zset", "stream"];

/** Una clave tal como se manda al backend: su texto, o sus bytes en hexadecimal cuando el nombre no es UTF-8. */
export type KvKey = string | { hex: string };

/** La clave de un elemento del árbol o de una pestaña: por bytes si el nombre no es texto válido. */
export const kvKeyRef = (item: { key: string; hex?: string | null }): KvKey => (item.hex ? { hex: item.hex } : item.key);

export interface KvKeyItem {
  key: string;
  /** El nombre no es UTF-8: `key` se muestra con sustituciones y `hex` trae los bytes reales. */
  lossy: boolean;
  hex: string | null;
  kind: string;
  ttlMs: number | null;
}

export interface KvScanPage {
  /** "0" cuando se terminó. Es texto porque un cursor puede pasar de 2^53. */
  cursor: string;
  keys: KvKeyItem[];
}

export interface KvKeyInfo {
  key: string;
  hex: string | null;
  kind: string;
  ttlMs: number | null;
  length: number | null;
  memory: number | null;
  encoding: string | null;
}

export interface KvPair {
  field: string;
  value: string;
}

export type KvValue =
  | { type: "string"; text: string; bytes: number; binary: boolean; truncated: boolean; hex: string | null; hyperloglog: number | null }
  | { type: "hash"; fields: KvPair[]; cursor: string; total: number }
  | { type: "list"; items: string[]; start: number; total: number }
  | { type: "set"; members: string[]; cursor: string; total: number }
  | { type: "zset"; members: { member: string; score: number }[]; start: number; total: number }
  | { type: "stream"; entries: { id: string; fields: KvPair[] }[]; total: number; nextBefore: string | null }
  | { type: "json"; text: string; bytes: number; truncated: boolean; root: string }
  | { type: "timeSeries"; info: KvPair[]; samples: { ts: number; value: number }[]; total: number }
  | { type: "probabilistic"; name: string; info: KvPair[]; top: KvPair[] }
  | { type: "other"; kind: string };

/** Cambio que se aplica a una clave; debe coincidir con `Mutation` de `src-tauri/src/kv/write.rs`. */
export type KvMutation =
  | { op: "setString"; value: string; keepTtl: boolean }
  | { op: "delete" }
  | { op: "setTtl"; seconds: number | null }
  | { op: "hashSet"; field: string; value: string }
  | { op: "hashDelete"; field: string }
  | { op: "listPush"; value: string; front: boolean }
  | { op: "listSet"; index: number; value: string }
  | { op: "listRemove"; value: string }
  | { op: "setAdd"; member: string }
  | { op: "setRemove"; member: string }
  | { op: "zsetAdd"; member: string; score: number }
  | { op: "zsetRemove"; member: string }
  | { op: "streamAdd"; fields: [string, string][] }
  | { op: "streamDelete"; id: string }
  | { op: "setBytes"; hex: string; keepTtl: boolean }
  | { op: "rename"; to: string; overwrite: boolean }
  | { op: "copy"; to: string; overwrite: boolean }
  | { op: "create"; kind: KvKind; name: string | null; value: string; seconds: number | null }
  | { op: "streamGroupCreate"; group: string; id: string }
  | { op: "streamGroupDestroy"; group: string }
  | { op: "streamGroupSetId"; group: string; id: string }
  | { op: "streamConsumerDelete"; group: string; consumer: string }
  | { op: "streamAck"; group: string; ids: string[] }
  | { op: "jsonSet"; json: string }
  | { op: "tsAdd"; timestamp: number | null; value: number };

export interface KvServerSummary {
  version: string;
  mode: string;
  os: string;
  role: string;
  uptimeSeconds: number;
  connectedClients: number;
  blockedClients: number;
  usedMemory: number;
  usedMemoryPeak: number;
  maxMemory: number;
  maxMemoryPolicy: string;
  opsPerSec: number;
  totalCommands: number;
  keyspaceHits: number;
  keyspaceMisses: number;
  hitRate: number | null;
  evictedKeys: number;
  expiredKeys: number;
  connectedReplicas: number;
  persistence: string;
  databases: [number, number][];
}

export interface KvClientInfo {
  id: number;
  addr: string;
  name: string;
  user: string;
  db: number;
  ageSeconds: number;
  idleSeconds: number;
  lastCommand: string;
  flags: string;
  isSelf: boolean;
}

export interface KvSlowEntry {
  id: number;
  at: number;
  micros: number;
  command: string;
  client: string;
}

export interface KvBigKey {
  key: string;
  hex: string | null;
  kind: string;
  bytes: number;
  ttlMs: number | null;
}

export interface KvAnalysis {
  sampled: number;
  partial: boolean;
  withoutTtl: number;
  totalBytes: number;
  byKind: { kind: string; keys: number; bytes: number }[];
  biggest: KvBigKey[];
}

export interface KvStreamGroup {
  name: string;
  consumers: number;
  pending: number;
  lastDeliveredId: string;
  entriesRead: number | null;
  lag: number | null;
}

export interface KvStreamConsumer {
  name: string;
  pending: number;
  idleMs: number;
}

export interface KvStreamPending {
  id: string;
  consumer: string;
  idleMs: number;
  deliveries: number;
}

export interface KvPubSubMessage {
  seq: number;
  atMs: number;
  channel: string;
  pattern: string | null;
  payload: string;
  bytes: number;
  truncated: boolean;
  binary: boolean;
}

export interface KvPubSubPolled {
  messages: KvPubSubMessage[];
  lastSeq: number;
  dropped: number;
  ended: string | null;
  total: number;
}

export interface KvSearchIndex {
  name: string;
  docs: number;
  on: string;
  prefixes: string[];
  attributes: string[];
}

export interface KvExported {
  json: string;
  exported: number;
  bytes: number;
  skipped: { key: string; reason: string }[];
  truncated: boolean;
}

export interface KvImportPreview {
  keys: number;
  valid: number;
  existing: number;
  by_type: [string, number][];
  invalid: { key: string; reason: string }[];
}

export interface KvBulkPreview {
  count: number;
  /** Hay más claves que `max` (o el recorrido se cortó): `count` es solo un mínimo y no se puede borrar. */
  capped: boolean;
  sample: string[];
  max: number;
}

export interface KvCommandHelp {
  name: string;
  summary: string;
  since: string | null;
  group: string | null;
  complexity: string | null;
  syntax: string;
}

export interface KvConsoleOutput {
  text: string;
  isError: boolean;
  elapsedMs: number;
}

export const api = {
  engineCatalog: () => invoke<import("./engines").EngineInfo[]>("engine_catalog"),
  kvConnect: (id: string) => invoke<KvConnectInfo>("kv_connect", { id }),
  kvDisconnect: (id: string) => invoke<void>("kv_disconnect", { id }),
  kvDatabases: (id: string) => invoke<KvDbInfo[]>("kv_databases", { id }),
  kvScan: (id: string, db: number, cursor: string, pattern: string, count: number, kind: KvKind | null) =>
    invoke<KvScanPage>("kv_scan", { id, db, cursor, pattern, count, kind }),
  kvKeyInfo: (id: string, db: number, key: KvKey) => invoke<KvKeyInfo>("kv_key_info", { id, db, key }),
  kvValue: (id: string, db: number, key: KvKey, position: string, count: number) =>
    invoke<KvValue>("kv_value", { id, db, key, position, count }),
  /** `enabled` es «solo lectura activado»; devuelve el modo que quedó. */
  kvSetReadOnly: (id: string, enabled: boolean, confirm?: string) =>
    invoke<boolean>("kv_set_read_only", { id, enabled, confirm: confirm ?? null }),
  kvReadOnly: (id: string) => invoke<boolean>("kv_read_only", { id }),
  kvApply: (id: string, db: number, key: KvKey, mutation: KvMutation) =>
    invoke<{ affected: number; id: string | null }>("kv_apply", { id, db, key, mutation }),
  kvCommand: (id: string, db: number, line: string) => invoke<KvConsoleOutput>("kv_command", { id, db, line }),
  kvSubscribe: (id: string, channels: string[], patterns: string[], seconds: number) =>
    invoke<{ id: number; seconds: number }>("kv_subscribe", { id, channels, patterns, seconds }),
  kvPubsubPoll: (id: string, subId: number, after: number) => invoke<KvPubSubPolled>("kv_pubsub_poll", { id, subId, after }),
  kvUnsubscribe: (id: string, subId: number) => invoke<void>("kv_unsubscribe", { id, subId }),
  kvPublish: (id: string, db: number, channel: string, message: string) => invoke<number>("kv_publish", { id, db, channel, message }),
  kvSearchIndexes: (id: string) => invoke<KvSearchIndex[]>("kv_search_indexes", { id }),
  kvSearch: (id: string, db: number, index: string, query: string, limit: number) =>
    invoke<string>("kv_search", { id, db, index, query, limit }),
  kvExport: (id: string, db: number, pattern: string, kind: KvKind | null) =>
    invoke<KvExported>("kv_export", { id, db, pattern, kind }),
  kvImportPreview: (id: string, db: number, json: string) => invoke<KvImportPreview>("kv_import_preview", { id, db, json }),
  kvImport: (id: string, db: number, json: string, mode: "skip" | "overwrite", confirm?: string) =>
    invoke<{ imported: number; skippedExisting: number }>("kv_import", { id, db, json, mode, confirm: confirm ?? null }),
  kvServerSummary: (id: string) => invoke<KvServerSummary>("kv_server_summary", { id }),
  kvClients: (id: string) => invoke<KvClientInfo[]>("kv_clients", { id }),
  kvKillClient: (id: string, clientId: number) => invoke<void>("kv_kill_client", { id, clientId }),
  kvSlowlog: (id: string, count: number) => invoke<KvSlowEntry[]>("kv_slowlog", { id, count }),
  kvAnalyzeKeys: (id: string, db: number, sample: number) => invoke<KvAnalysis>("kv_analyze_keys", { id, db, sample }),
  kvStreamGroups: (id: string, db: number, key: KvKey) => invoke<KvStreamGroup[]>("kv_stream_groups", { id, db, key }),
  kvStreamConsumers: (id: string, db: number, key: KvKey, group: string) =>
    invoke<KvStreamConsumer[]>("kv_stream_consumers", { id, db, key, group }),
  kvStreamPending: (id: string, db: number, key: KvKey, group: string, count: number) =>
    invoke<KvStreamPending[]>("kv_stream_pending", { id, db, key, group, count }),
  kvGeoPositions: (id: string, db: number, key: KvKey, members: string[]) =>
    invoke<({ lon: number; lat: number } | null)[]>("kv_geo_positions", { id, db, key, members }),
  kvCommandHelp: (id: string, db: number, name: string) => invoke<KvCommandHelp>("kv_command_help", { id, db, name }),
  kvBulkPreview: (id: string, db: number, pattern: string, kind: KvKind | null) =>
    invoke<KvBulkPreview>("kv_bulk_preview", { id, db, pattern, kind }),
  kvBulkDelete: (id: string, db: number, pattern: string, kind: KvKind | null, expected: number, confirm?: string) =>
    invoke<{ deleted: number }>("kv_bulk_delete", { id, db, pattern, kind, expected, confirm: confirm ?? null }),
  mongoConnect: (id: string) => invoke<MongoConnectInfo>("mongo_connect", { id }),
  mongoDisconnect: (id: string) => invoke<void>("mongo_disconnect", { id }),
  mongoListDatabases: (id: string) => invoke<MongoDatabase[]>("mongo_list_databases", { id }),
  mongoListCollections: (id: string, database: string) =>
    invoke<MongoCollection[]>("mongo_list_collections", { id, database }),
  mongoFind: (
    id: string,
    database: string,
    collection: string,
    filter: string,
    sort: string,
    projection: string,
    skip: number,
    limit: number,
    timeoutMs = 0,
  ) => invoke<MongoPage>("mongo_find", { id, database, collection, filter, sort, projection, skip, limit, timeoutMs }),
  mongoAggregate: (id: string, database: string, collection: string, pipeline: string, limit: number, timeoutMs = 0) =>
    invoke<MongoPage>("mongo_aggregate", { id, database, collection, pipeline, limit, timeoutMs }),
  mongoExplainFind: (
    id: string,
    database: string,
    collection: string,
    filter: string,
    sort: string,
    projection: string,
    verbosity: "queryPlanner" | "executionStats" | "allPlansExecution",
    timeoutMs = 0,
  ) =>
    invoke<string>("mongo_explain_find", { id, database, collection, filter, sort, projection, verbosity, timeoutMs }),
  mongoExport: (
    id: string,
    database: string,
    collection: string,
    filter: string,
    sort: string,
    projection: string,
    format: MongoExportFormat,
    path: string,
  ) =>
    invoke<{ documents: number; truncated: boolean }>("mongo_export", {
      id,
      database,
      collection,
      filter,
      sort,
      projection,
      format,
      path,
    }),
  mongoIndexes: (id: string, database: string, collection: string) =>
    invoke<MongoIndex[]>("mongo_indexes", { id, database, collection }),
  mongoCollectionStats: (id: string, database: string, collection: string) =>
    invoke<MongoCollectionStats>("mongo_collection_stats", { id, database, collection }),
  mongoShell: (id: string, database: string, input: string) =>
    invoke<MongoShellOutput>("mongo_shell", { id, database, input }),
  mongoSetReadOnly: (id: string, enabled: boolean, confirm: string | undefined, database: string) =>
    invoke<boolean>("mongo_set_read_only", { id, enabled, confirm: confirm ?? null, database }),
  mongoInsert: (id: string, database: string, collection: string, documents: string[], confirm: string) =>
    invoke<string>("mongo_insert", { id, database, collection, documents, confirm }),
  mongoReplace: (id: string, database: string, collection: string, original: string, replacement: string, confirm: string) =>
    invoke<string>("mongo_replace", { id, database, collection, original, replacement, confirm }),
  mongoDelete: (id: string, database: string, collection: string, original: string, confirm: string) =>
    invoke<string>("mongo_delete", { id, database, collection, original, confirm }),
  mongoPreviewMany: (id: string, database: string, collection: string, filter: string) =>
    invoke<MongoManyPreview>("mongo_preview_many", { id, database, collection, filter }),
  mongoDeleteMany: (id: string, database: string, collection: string, filter: string, expected: number, confirm: string, confirmAll: string) =>
    invoke<string>("mongo_delete_many", { id, database, collection, filter, expected, confirm, confirmAll }),
  mongoUpdateMany: (
    id: string,
    database: string,
    collection: string,
    filter: string,
    update: string,
    expected: number,
    confirm: string,
    confirmAll: string,
  ) => invoke<string>("mongo_update_many", { id, database, collection, filter, update, expected, confirm, confirmAll }),
  mongoDropCollection: (id: string, database: string, collection: string, confirm: string, confirmDatabase: string) =>
    invoke<string>("mongo_drop_collection", { id, database, collection, confirm, confirmDatabase }),
  mcpGrant: (
    id: string,
    level: AiLevel,
    minutes: number,
    alias: string | null,
    confirm: string | null,
    acceptWrites = false,
    showSensitive = false,
    database: string | null = null,
  ) =>
    invoke<AiGrant>("mcp_grant", {
      id,
      level,
      minutes,
      alias,
      confirm,
      ...(acceptWrites && { acceptWrites }),
      ...(showSensitive && { showSensitive }),
      ...(database && { database }),
    }),
  mcpNeedsConsent: (id: string, level: AiLevel, database: string | null = null) =>
    invoke<boolean>("mcp_needs_consent", { id, level, ...(database && { database }) }),
  mcpInfo: () => invoke<{ path: string; exists: boolean }>("mcp_info"),
  mcpRevoke: (id: string) => invoke<boolean>("mcp_revoke", { id }),
  mcpStatus: () => invoke<AiGrant[]>("mcp_status"),
  mcpWriteAccess: (id: string) => invoke<AiWriteAccess>("mcp_write_access", { id }),
  mcpAudit: (limit: number) => invoke<AiAuditEntry[]>("mcp_audit", { limit }),
  mongoDropDatabase: (id: string, database: string, confirm: string) => invoke<string>("mongo_drop_database", { id, database, confirm }),
  mongoCreateIndex: (id: string, database: string, collection: string, spec: MongoIndexSpec, confirm: string) =>
    invoke<string>("mongo_create_index", { id, database, collection, spec, confirm }),
  mongoDropIndex: (id: string, database: string, collection: string, name: string, confirm: string) =>
    invoke<string>("mongo_drop_index", { id, database, collection, name, confirm }),
  mongoImport: (
    id: string,
    database: string,
    collection: string,
    content: string,
    format: MongoImportFormat,
    detectTypes: boolean,
    dryRun: boolean,
    confirm: string,
  ) => invoke<MongoImportReport>("mongo_import", { id, database, collection, content, format, detectTypes, dryRun, confirm }),
  mongoCreateCollection: (id: string, database: string, name: string, confirm: string) =>
    invoke<string>("mongo_create_collection", { id, database, name, confirm }),
  mongoCount: (id: string, database: string, collection: string, filter: string, timeoutMs = 0) =>
    invoke<number>("mongo_count", { id, database, collection, filter, timeoutMs }),
  mongoEstimatedCount: (id: string, database: string, collection: string) =>
    invoke<number>("mongo_estimated_count", { id, database, collection }),
  dropObject: (id: string, schema: string, name: string, kind: RelationKind, cascade: boolean, confirm: string) =>
    invoke<string>("drop_object", { id, schema, name, kind, cascade, confirm }),
  dropDatabase: (id: string, database: string, force: boolean, confirm: string) =>
    invoke<string>("drop_database", { id, database, force, confirm }),
  createDatabase: (id: string, name: string) => invoke<string>("create_database", { id, name }),
  searchObjects: (id: string) => invoke<ObjectRef[]>("search_objects", { id }),
  searchDatabaseRelations: (id: string, database: string) =>
    invoke<ObjectRef[]>("search_database_relations", { id, database }),
  schemaCompare: (sourceId: string, sourceSchema: string, targetId: string, targetSchema: string) =>
    invoke<SchemaComparison>("schema_compare", { sourceId, sourceSchema, targetId, targetSchema }),
  designReview: (id: string, schema: string | null) => invoke<ReviewFinding[]>("design_review", { id, schema }),
  erGraph: (id: string, schema: string, table: string | null, depth: number) =>
    invoke<ErGraph>("er_graph", { id, schema, table, depth }),
  opsView: (id: string, view: string) => invoke<ResultSet>("ops_view", { id, view }),
  opsSignal: (id: string, pid: number, terminate: boolean, confirm: string) =>
    invoke<void>("ops_signal", { id, pid, terminate, confirm }),
  tableStructure: (id: string, schema: string, table: string) =>
    invoke<TableStructure>("table_structure", { id, schema, table }),
  objectDdl: (id: string, schema: string, name: string, kind: ObjectKind, oid: number | null) =>
    invoke<string>("object_ddl", { id, schema, name, kind, oid }),
  completionFks: (id: string) => invoke<ForeignKey[]>("completion_fks", { id }),
  importRows: (
    id: string,
    schema: string,
    table: string,
    columns: string[],
    rows: (string | null)[][],
    dryRun: boolean,
  ) => invoke<ImportResult>("import_rows", { id, schema, table, columns, rows, dryRun }),
  checkSql: (id: string, sql: string) => invoke<SqlProblem | null>("check_sql", { id, sql }),
  txBegin: (id: string) => invoke<{ tx: string; idleSeconds: number }>("tx_begin", { id }),
  txRun: (tx: string, sql: string, limit: number, timeoutMs: number) =>
    invoke<TransactionRun>("tx_run", { tx, sql, limit, timeoutMs }),
  txFinish: (tx: string, commit: boolean) => invoke<void>("tx_finish", { tx, commit }),
  txCancel: (tx: string) => invoke<void>("tx_cancel", { tx }),
  importConnectionsPreview: () => invoke<ImportPreview | null>("import_connections_preview"),
  pickSqliteFile: () => invoke<string | null>("pick_sqlite_file"),
  openTextFile: (kind: "sql" | "data") => invoke<FileContent | null>("open_text_file", { kind }),
  saveTextFile: (content: string, defaultName: string, path: string | null) =>
    invoke<FileContent | null>("save_text_file", { content, defaultName, path }),
  saveImageFile: (dataBase64: string, defaultName: string, extension: "svg" | "png") =>
    invoke<FileContent | null>("save_image_file", { dataBase64, defaultName, extension }),
  compareTables: (
    sourceId: string,
    sourceSchema: string,
    sourceTable: string,
    targetId: string,
    targetSchema: string,
    targetTable: string,
    keyColumns: string[],
    maxRows: number,
  ) =>
    invoke<TableDiff>("compare_tables", { sourceId, sourceSchema, sourceTable, targetId, targetSchema, targetTable, keyColumns, maxRows }),
  getScriptsDir: () => invoke<string | null>("get_scripts_dir"),
  chooseScriptsDir: () => invoke<string | null>("choose_scripts_dir"),
  listScripts: () => invoke<ScriptInfo[]>("list_scripts"),
  readScript: (name: string) => invoke<string>("read_script", { name }),
  writeScript: (name: string, content: string, overwrite: boolean) => invoke<string>("write_script", { name, content, overwrite }),
  deleteScript: (name: string) => invoke<void>("delete_script", { name }),
  listProfiles: () => invoke<ConnectionProfile[]>("list_profiles"),
  saveProfile: (profile: ConnectionProfile) => invoke<void>("save_profile", { profile }),
  deleteProfile: (id: string) => invoke<void>("delete_profile", { id }),
  resetAppData: (confirm: string) => invoke<number>("reset_app_data", { confirm }),
  testConnection: (profile: ConnectionProfile) => invoke<string>("test_connection", { profile }),
  connectionWriteAccess: (profile: ConnectionProfile) => invoke<AiWriteAccess>("connection_write_access", { profile }),
  connect: (id: string, database: string) =>
    invoke<SessionInfo>("connect_profile", { id, database }),
  setReadOnly: (id: string, enabled: boolean, confirm?: string) =>
    invoke<boolean>("set_read_only", { id, enabled, confirm: confirm ?? null }),
  cancelQuery: (id: string) => invoke<void>("cancel_query", { id }),
  disconnect: (id: string) => invoke<void>("disconnect", { id }),
  disconnectProfile: (id: string) => invoke<void>("disconnect_profile", { id }),
  reconnectProfile: (id: string) => invoke<ReconnectResult>("reconnect_profile", { id }),
  listDatabases: (id: string) => invoke<string[]>("list_databases", { id }),
  completionSchema: (id: string) => invoke<CompletionTable[]>("completion_schema", { id }),
  listSchemas: (id: string) => invoke<SchemaInfo[]>("list_schemas", { id }),
  listRelations: (id: string, schema: string) =>
    invoke<RelationInfo[]>("list_relations", { id, schema }),
  listColumns: (id: string, schema: string, table: string) =>
    invoke<ColumnInfo[]>("list_columns", { id, schema, table }),
  tableData: (
    id: string,
    schema: string,
    table: string,
    limit: number,
    offset: number,
    filters: ColumnFilter[],
    order: SortKey[],
  ) => invoke<TablePage>("table_data", { id, schema, table, limit, offset, filters, order }),
  countRows: (id: string, schema: string, table: string, filters: ColumnFilter[]) =>
    invoke<number>("count_rows", { id, schema, table, filters }),
  exportTable: (
    id: string,
    schema: string,
    table: string,
    filters: ColumnFilter[],
    order: SortKey[],
    format: ExportFormat,
    path: string,
  ) => invoke<ExportResult>("export_table", { id, schema, table, filters, order, format, path }),
  previewChanges: (id: string, schema: string, table: string, changes: ChangeSet) =>
    invoke<string[]>("preview_changes", { id, schema, table, changes }),
  applyChanges: (id: string, schema: string, table: string, changes: ChangeSet) =>
    invoke<ApplyResult>("apply_changes", { id, schema, table, changes }),
  runSqlDry: (id: string, sql: string, limit: number, timeoutMs: number) =>
    invoke<QueryOutput>("run_sql_dry", { id, sql, limit, timeoutMs }),
  exportSql: (id: string, sql: string, format: ExportFormat, path: string) =>
    invoke<ExportResult>("export_sql", { id, sql, format, path }),
  runSql: (id: string, sql: string, limit: number, timeoutMs: number) =>
    invoke<QueryOutput>("run_sql", { id, sql, limit, timeoutMs }),
};

export function errorText(e: unknown): string {
  const text = typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
  // Los errores del backend vienen en español: en inglés se traducen aquí.
  return translateBackend(text);
}

/** Lo que el usuario de la base podría escribir (la IA no puede: esto avisa de que la cuenta sí). */
export interface AiWriteAccess {
  superuser: boolean;
  writableTables: number;
  creatableSchemas: number;
  /** La cuenta es superusuario, pero la sesión de la IA corre con un rol de solo lectura. */
  downgraded?: boolean;
}

export const sessionKey = (profileId: string, database: string) => `${profileId}::${database}`;

export const profileOfSession = (key: string) => key.split("::")[0];

export const databaseOfSession = (key: string) => key.slice(key.indexOf("::") + 2);
