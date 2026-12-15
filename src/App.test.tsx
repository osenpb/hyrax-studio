// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLang, setLang } from "./i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditorView } from "@codemirror/view";

let holdRuns = false;
let productionProfile = false;
let applyError: string | null = null;
let saveResult: string | null = "C:/tmp/export.csv";
let failDatabases = false;
let readOnlyState = true;
let pendingRun: { resolve: (v: unknown) => void } | null = null;
let planJson = false;
let openedFile: { path: string; name: string; content: string } | null = null;
let importError: string | null = null;
let dropError: string | null = null;
let profilesCleared = false;
let withMongoProfile = false;
let withSqliteProfile = false;
let withRedisProfile = false;
let redisProduction = false;
let aiGrants: { id: string; alias: string; level: string; production: boolean; engine: string; secondsLeft: number }[] = [];
let productionMongo = false;
let extraTable = false;
let billingSchema = false;
let needsConsent = false;
let writableTables = 0;
let writeAccess = { superuser: false, writableTables: 0, creatableSchemas: 0 };
let writeAccessError: string | null = null;
let mongoConnectError = "";
let mongoFindError = "";
let mongoSystemDbs = false;
let boolColumn = false;
let reconnectFails = false;
let createError: string | null = null;
let testConnectionError: ((profile: Record<string, unknown>) => string | null) | null = null;
let pickedSqlite: string | null = null;
const calls: { cmd: string; args: Record<string, unknown> }[] = [];

const structureOf = (table: string) => ({
  kind: "table",
  comment: null,
  columns: [
    { name: "id", dataType: "bigint", nullable: false, default: null, isPrimaryKey: true, identity: null, generated: false, collation: null, comment: null },
    { name: "total", dataType: "integer", nullable: true, default: null, isPrimaryKey: false, identity: null, generated: false, collation: null, comment: "monto" },
    { name: "meta", dataType: "jsonb", nullable: true, default: null, isPrimaryKey: false, identity: null, generated: false, collation: null, comment: null },
    ...(boolColumn
      ? [{ name: "active", dataType: "boolean", nullable: true, default: null, isPrimaryKey: false, identity: null, generated: false, collation: null, comment: null }]
      : []),
  ],
  indexes: [
    { name: `${table}_pkey`, definition: `CREATE UNIQUE INDEX ${table}_pkey ON public.${table} USING btree (id)`, unique: true, primary: true, valid: true, sizeBytes: 8192, backsConstraint: true },
  ],
  constraints: [{ name: `${table}_pkey`, kind: "primary", definition: "PRIMARY KEY (id)", validated: true }],
  foreignKeys:
    table === "orders"
      ? [{ name: "orders_total_fk", schema: "public", table: "orders", columns: ["total"], refSchema: "public", refTable: "totals", refColumns: ["id"], onUpdate: "NO ACTION", onDelete: "CASCADE" }]
      : [],
  referencedBy:
    table === "orders"
      ? [{ name: "items_order_fk", schema: "public", table: "order_items", columns: ["order_id"], refSchema: "public", refTable: "orders", refColumns: ["id"], onUpdate: "NO ACTION", onDelete: "NO ACTION" }]
      : [],
  triggers: [],
  stats: { estimatedRows: 1, totalBytes: 16384, tableBytes: 8192, indexBytes: 8192, deadTuples: 0, lastVacuum: null, lastAnalyze: null, seqScans: 3, idxScans: 9 },
});

const planResult = {
  results: [
    {
      columns: ["QUERY PLAN"],
      rows: [
        [
          JSON.stringify([
            {
              Plan: {
                "Node Type": "Nested Loop",
                "Total Cost": 100,
                "Plan Rows": 10,
                Plans: [
                  { "Node Type": "Seq Scan", "Relation Name": "orders", "Total Cost": 90, "Plan Rows": 10 },
                  { "Node Type": "Index Scan", "Relation Name": "customers", "Index Name": "customers_pkey", "Total Cost": 5, "Plan Rows": 1 },
                ],
              },
            },
          ]),
        ],
      ],
      totalRows: 1,
      truncated: false,
      totalIsLowerBound: false,
      affected: null,
    },
  ],
  elapsedMs: 2,
};

const profile = {
  id: "p1",
  name: "dev_erp",
  host: "h",
  port: 5432,
  database: "postgres",
  user: "u",
  password: "",
  sslMode: "disable",
  readOnly: true,
  production: false,
};

/** La pantalla de inicio repite el nombre de las conexiones: estas pruebas buscan solo en la barra lateral. */
const inSidebar = () => within(document.querySelector("aside") as HTMLElement);

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn(async () => saveResult),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case "engine_catalog":
        return [
          {
            id: "postgres",
            category: "relational",
            capabilities: ["sql", "schemas", "row_editing", "schema_tools", "operations", "explain", "indexes", "import", "export", "read_only_session", "cancel", "ssh_tunnel", "database_admin", "manual_transaction", "sql_check"],
          },
          { id: "mongodb", category: "document", capabilities: ["explain", "indexes", "import", "export", "shell"] },
          {
            id: "sqlite",
            category: "relational",
            capabilities: ["sql", "row_editing", "import", "export", "read_only_session", "cancel"],
          },
          { id: "redis", category: "keyvalue", capabilities: ["shell", "ssh_tunnel"] },
        ];
      case "kv_connect":
        return { version: "Redis 7.2.4", readOnly: true };
      case "kv_databases":
        return [
          { index: 0, keys: 4 },
          { index: 1, keys: 0 },
          { index: 2, keys: 0 },
        ];
      case "kv_scan":
        return {
          cursor: "0",
          keys: [
            { key: "user:1", lossy: false, hex: null, kind: "hash", ttlMs: null },
            { key: "greeting", lossy: false, hex: null, kind: "string", ttlMs: 60000 },
            { key: "config", lossy: false, hex: null, kind: "string", ttlMs: null },
            { key: "bin\uFFFDkey", lossy: true, hex: "62696eff6b6579", kind: "string", ttlMs: null },
            { key: "jobs", lossy: false, hex: null, kind: "stream", ttlMs: null },
            { key: "visitors", lossy: false, hex: null, kind: "string", ttlMs: null },
            { key: "places", lossy: false, hex: null, kind: "zset", ttlMs: null },
            { key: "profile", lossy: false, hex: null, kind: "ReJSON-RL", ttlMs: null },
            { key: "temperature", lossy: false, hex: null, kind: "TSDB-TYPE", ttlMs: null },
            { key: "seen", lossy: false, hex: null, kind: "MBbloom--", ttlMs: null },
          ],
        };
      case "kv_key_info": {
        const key = typeof args.key === "string" ? args.key : "binario";
        return { key, hex: typeof args.key === "string" ? null : (args.key as { hex: string }).hex, kind: key === "user:1" ? "hash" : key === "jobs" ? "stream" : key === "places" ? "zset" : key === "profile" ? "ReJSON-RL" : key === "temperature" ? "TSDB-TYPE" : key === "seen" ? "MBbloom--" : "string", ttlMs: key === "greeting" ? 60000 : null, length: 4, memory: 96, encoding: "embstr" };
      }
      case "kv_value": {
        if (args.key === "user:1") return { type: "hash", fields: [{ field: "name", value: "Ana" }, { field: "visits", value: "7" }], cursor: "0", total: 2 };
        if (args.key === "profile") return { type: "json", text: '{"name":"Ana","tags":["a","b"]}', bytes: 31, truncated: false, root: "object" };
        if (args.key === "temperature") return { type: "timeSeries", info: [{ field: "totalSamples", value: "3" }, { field: "labels", value: "room=kitchen" }], samples: [{ ts: 1700000120000, value: 22.4 }, { ts: 1700000060000, value: 22 }], total: 3 };
        if (args.key === "seen") return { type: "probabilistic", name: "Bloom", info: [{ field: "Capacity", value: "1000" }, { field: "Number of items inserted", value: "1" }], top: [] };
        if (args.key === "visitors") return { type: "string", text: "", bytes: 16, binary: true, truncated: false, hex: "48 59 4C 4C 01 00 00 00 00 00 00 00 00 00 00 FF", hyperloglog: 3 };
        if (args.key === "places") return { type: "zset", members: [{ member: "madrid", score: 3471579339630479 }, { member: "nave", score: 1 }], start: 0, total: 2 };
        if (args.key === "jobs") return { type: "stream", entries: [{ id: "1-0", fields: [{ field: "n", value: "1" }] }], total: 1, nextBefore: null };
        if (args.key === "config") return { type: "string", text: '{"a":1,"b":[1,2]}', bytes: 17, binary: false, truncated: false, hex: "7B 22 61 22 3A 31 7D" };
        return { type: "string", text: "hola", bytes: 4, binary: false, truncated: false, hex: "68 6F 6C 61" };
      }
      case "kv_set_read_only":
        return args.enabled as boolean;
      case "kv_apply": {
        const mutation = args.mutation as { op: string; to?: string };
        return { affected: 1, id: mutation.op === "rename" || mutation.op === "copy" ? (mutation.to ?? null) : null };
      }
      case "kv_geo_positions":
        return [{ lon: -3.7038, lat: 40.4168 }, null];
      case "mcp_info":
        return { path: "C:\Hyrax\hyrax-mcp.exe", exists: true };
      case "mcp_status":
        return aiGrants;
      case "mcp_audit":
        return aiGrants.length
          ? [{ tsMs: 1700000000000, connection: aiGrants[0].alias, tool: "run_query", query: "SELECT 1", outcome: "ok", rows: 1 }]
          : [];
      case "mcp_needs_consent":
        return needsConsent;
      case "mcp_grant": {
        const a = args as { id: string; level: string; minutes: number; alias: string | null };
        const grant = { id: a.id, alias: a.alias ?? "dev_erp", level: a.level, production: productionProfile, engine: "postgres", secondsLeft: a.minutes * 60 };
        aiGrants = [grant];
        return grant;
      }
      case "connection_write_access":
        if (writeAccessError) throw writeAccessError;
        return writeAccess;
      case "mcp_write_access":
        return { superuser: false, writableTables: writableTables, creatableSchemas: 0 };
      case "mcp_revoke":
        aiGrants = [];
        return true;
      case "kv_search_indexes":
        return [{ name: "idx", docs: 12, on: "HASH", prefixes: ["doc:"], attributes: ["title (TEXT)", "price (NUMERIC)"] }];
      case "kv_search":
        return '1) (integer) 1\n2) "doc:1"';
      case "kv_subscribe":
        return { id: 1, seconds: 300 };
      case "kv_pubsub_poll":
        // Como el backend real: solo lo posterior a `after`.
        return {
          messages: (args.after as number) < 1 ? [{ seq: 1, atMs: 1700000000000, channel: "pedidos", pattern: null, payload: "nuevo pedido #7", bytes: 15, truncated: false, binary: false }] : [],
          lastSeq: 1, dropped: 0, ended: null, total: 1,
        };
      case "kv_unsubscribe":
        return null;
      case "kv_publish":
        return 2;
      case "kv_export":
        return { json: '{"format":"hyrax-redis-export"}', exported: 3, bytes: 2048, skipped: [{ key: "huge", reason: "tiene 200000 elementos" }], truncated: false };
      case "kv_import_preview":
        return { keys: 2, valid: 2, existing: 1, by_type: [["hash", 1], ["string", 1]], invalid: [] };
      case "kv_import":
        return { imported: 2, skippedExisting: 1 };
      case "kv_server_summary":
        return {
          version: "Redis 7.2.4", mode: "standalone", os: "Linux", role: "master", uptimeSeconds: 3700, connectedClients: 3, blockedClients: 0,
          usedMemory: 1048576, usedMemoryPeak: 2097152, maxMemory: 0, maxMemoryPolicy: "noeviction", opsPerSec: 12, totalCommands: 500,
          keyspaceHits: 90, keyspaceMisses: 10, hitRate: 90, evictedKeys: 0, expiredKeys: 4, connectedReplicas: 0, persistence: "RDB", databases: [[0, 4]],
        };
      case "kv_clients":
        return [
          { id: 3, addr: "127.0.0.1:5000", name: "", user: "default", db: 0, ageSeconds: 10, idleSeconds: 0, lastCommand: "client|list", flags: "N", isSelf: true },
          { id: 9, addr: "10.0.0.5:9000", name: "worker", user: "app", db: 2, ageSeconds: 100, idleSeconds: 50, lastCommand: "brpop", flags: "N", isSelf: false },
        ];
      case "kv_kill_client":
        return null;
      case "kv_slowlog":
        return [{ id: 1, at: 1700000000, micros: 15000, command: "SORT biglist", client: "10.0.0.5:9000" }];
      case "kv_analyze_keys":
        return {
          sampled: 4, partial: false, withoutTtl: 3, totalBytes: 10400,
          byKind: [{ kind: "hash", keys: 1, bytes: 5000 }, { kind: "string", keys: 3, bytes: 5400 }],
          biggest: [{ key: "big:key", hex: null, kind: "hash", bytes: 5000, ttlMs: null }],
        };
      case "kv_stream_groups":
        return [{ name: "g1", consumers: 1, pending: 2, lastDeliveredId: "10-1", entriesRead: 8, lag: 3 }];
      case "kv_stream_consumers":
        return [{ name: "c1", pending: 2, idleMs: 1500 }];
      case "kv_stream_pending":
        return [{ id: "5-0", consumer: "c1", idleMs: 900, deliveries: 3 }];
      case "kv_command_help":
        if (args.name === "hget") return { name: "HGET", summary: "Returns the value of a field in a hash.", since: "2.0.0", group: "hash", complexity: "O(1)", syntax: "HGET key field" };
        throw "Redis no tiene ayuda para esa orden.";
      case "kv_bulk_preview":
        return { count: 2, capped: false, sample: ["user:1", "user:2"], max: 10000 };
      case "kv_bulk_delete":
        return { deleted: args.expected as number };
      case "kv_command": {
        const line = String(args.line);
        if (/^flushall/i.test(line)) throw "FLUSHALL no se puede ejecutar desde la consola: borra todas las bases.";
        return { text: '"hola"', isError: false, elapsedMs: 2 };
      }
      case "pick_sqlite_file":
        return pickedSqlite;
      case "list_profiles": {
        if (profilesCleared) return [];
        const list: unknown[] = [{ ...profile, engine: "postgres", production: productionProfile, hasPassword: true, caCertPath: null }];
        if (withMongoProfile) {
          list.push({
            ...profile,
            id: "m1",
            name: "mongo_demo",
            host: "mongo.example.com",
            port: 27017,
            user: "ana",
            engine: "mongodb",
            production: productionMongo,
            mongo: { extraHosts: "", authSource: null, replicaSet: null, directConnection: false },
            sqlite: { path: "" },
            redis: { db: 0 },
            hasPassword: true,
            caCertPath: null,
          });
        }
        if (withRedisProfile) {
          list.push({
            ...profile,
            id: "r1",
            name: "redis_demo",
            host: "127.0.0.1",
            port: 6379,
            database: "",
            user: "",
            engine: "redis",
            production: redisProduction,
            hasPassword: false,
            caCertPath: null,
            redis: { db: 0 },
            sqlite: { path: "" },
          });
        }
        if (withSqliteProfile) {
          list.push({
            ...profile,
            id: "sq1",
            name: "ventas_lite",
            host: "",
            port: 0,
            database: "ventas.db",
            user: "",
            engine: "sqlite",
            hasPassword: false,
            caCertPath: null,
            sqlite: { path: "/datos/ventas.db" },
          });
        }
        return list;
      }
      case "mongo_connect":
        if (mongoConnectError) throw mongoConnectError;
        return { version: "MongoDB 8.0.6", readOnly: true };
      case "mongo_list_databases":
        return [
          ...(mongoSystemDbs ? [{ name: "admin", sizeOnDisk: 139264, empty: false }] : []),
          { name: "ventas", sizeOnDisk: 20480, empty: false },
          ...(mongoSystemDbs
            ? [
                { name: "config", sizeOnDisk: 106496, empty: false },
                { name: "local", sizeOnDisk: 65536, empty: false },
              ]
            : []),
        ];
      case "mongo_list_collections":
        return [
          { name: "open_orders", kind: "view" },
          { name: "orders", kind: "collection" },
        ];
      case "mongo_find":
        if (mongoFindError) throw mongoFindError;
        return {
          documents: [
            '{"_id":{"$oid":"507f1f77bcf86cd799439011"},"name":"Ana","age":{"$numberInt":"30"},"addr":{"city":"Lima"}}',
            '{"_id":{"$oid":"507f1f77bcf86cd799439012"},"name":"Beto","age":{"$numberInt":"41"}}',
            '{"_id":{"$oid":"507f1f77bcf86cd799439013"},"name":"Cora","age":{"$numberInt":"25"}}',
          ],
          truncated: false,
          elapsedMs: 3,
        };
      case "mongo_set_read_only":
        return args.enabled;
      case "mongo_create_collection":
        if (createError) throw createError;
        return `db.createCollection(${JSON.stringify(args.name)})`;
      case "mongo_estimated_count":
        return 3;
      case "mongo_count":
        return 2;
      case "connect_profile":
        return { version: args.id === "sq1" ? "SQLite 3.50.0" : "PostgreSQL 16", readOnly: readOnlyState };
      case "reconnect_profile":
        return reconnectFails
          ? { reconnected: [], failed: [{ database: "erp_db", error: "connection refused" }] }
          : { reconnected: [{ key: "p1::erp_db", info: { version: "PostgreSQL 16", readOnly: true } }], failed: [] };
      case "set_read_only":
        readOnlyState = args.enabled as boolean;
        return readOnlyState;
      case "cancel_query":
        pendingRun?.resolve({ results: [], elapsedMs: 1 });
        return;
      case "table_data":
        return {
          result: {
            columns: boolColumn ? ["id", "total", "meta", "active"] : ["id", "total", "meta"],
            rows: [boolColumn ? ["1", "10", '{"a":{"b":2}}', "t"] : ["1", "10", '{"a":{"b":2}}']],
            totalRows: 1,
            truncated: false,
            totalIsLowerBound: false,
            affected: null,
          },
          estimatedRows: 1,
          elapsedMs: 1,
        };
      case "count_rows":
        return 3;
      case "export_table":
        return { rows: 3 };
      case "export_sql":
        return { rows: 1 };
      case "save_profile":
      case "delete_profile":
        return;
      case "completion_schema":
        return [{ schema: "public", table: "orders", columns: ["id", "total"] }];
      case "run_sql": {
        if (holdRuns) {
          return new Promise((resolve) => {
            pendingRun = { resolve };
          });
        }
        const text = String(args.sql);
        if (text.startsWith("EXPLAIN") && planJson) return planResult;
        if (text.startsWith("EXPLAIN")) {
          return {
            results: [
              {
                columns: ["QUERY PLAN"],
                rows: [["Seq Scan on orders"], ["  Filter: (id = 1)"]],
                totalRows: 2,
                truncated: false,
                totalIsLowerBound: false,
                affected: null,
              },
            ],
            elapsedMs: 3,
          };
        }
        return {
          results: [
            { columns: ["a"], rows: [["1"]], totalRows: 1, truncated: false, totalIsLowerBound: false, affected: null },
          ],
          elapsedMs: 2,
        };
      }
      case "list_databases":
        if (String(args.id).startsWith("sq1")) return ["ventas.db"];
        if (failDatabases) throw "permiso denegado para pg_database";
        return ["erp_db", "postgres"];
      case "list_schemas":
        if (String(args.id).startsWith("sq1")) return [{ name: "main", isSystem: false }];
        return [
          { name: "public", isSystem: false },
          { name: "information_schema", isSystem: true },
          ...(billingSchema ? [{ name: "billing", isSystem: false }] : []),
        ];
      case "list_relations":
        if (args.schema === "billing") return [{ name: "invoice_lines", kind: "view" }];
        if (args.id === "sq1::ventas.db") return [{ name: "pedidos", kind: "table" }, { name: "pedidos_altos", kind: "view" }];
        return args.id === "p1::erp_db"
          ? [{ name: "orders", kind: "table" }, ...(extraTable ? [{ name: "customers", kind: "table" }] : [])]
          : [];
      case "list_columns":
        return [
          { name: "id", dataType: "bigint", nullable: false, default: null, isPrimaryKey: true },
          { name: "total", dataType: "integer", nullable: true, default: null, isPrimaryKey: false },
          { name: "meta", dataType: "jsonb", nullable: true, default: null, isPrimaryKey: false },
          ...(boolColumn ? [{ name: "active", dataType: "boolean", nullable: true, default: null, isPrimaryKey: false }] : []),
        ];
      case "preview_changes":
        return ['UPDATE "public"."orders" SET "total" = \'11\'::integer WHERE "id" = \'1\'::bigint;'];
      case "apply_changes":
        if (applyError) throw applyError;
        return { updated: 1, deleted: 0, inserted: 0 };
      case "check_sql":
        return String(args.sql).includes("totl")
          ? { message: "column \"totl\" does not exist", position: String(args.sql).indexOf("totl") + 1 }
          : null;
      case "tx_begin":
        return { tx: "tx1", idleSeconds: 600 };
      case "tx_run":
        return String(args.sql).includes("mala")
          ? { output: null, error: "ERROR: no existe la relación mala", aborted: true }
          : { output: { results: [{ columns: [], rows: [], totalRows: 0, truncated: false, totalIsLowerBound: false, affected: 1 }], elapsedMs: 1 }, error: null, aborted: false };
      case "tx_finish":
        return null;
      case "run_sql_dry":
        return {
          results: [{ columns: [], rows: [], totalRows: 0, truncated: false, totalIsLowerBound: false, affected: 1 }],
          elapsedMs: 2,
        };
      case "search_objects":
        return [
          { schema: "public", name: "orders", kind: "table", detail: null, oid: 1 },
          { schema: "public", name: "totals", kind: "table", detail: null, oid: 2 },
          { schema: "public", name: "order_total", kind: "function", detail: "id bigint", oid: 3 },
        ];
      case "search_database_relations":
        if (args.database === "postgres") throw "permiso denegado";
        return [
          { schema: "public", name: "invoices", kind: "table", detail: null, oid: 11 },
          { schema: "billing", name: "invoice_lines", kind: "view", detail: null, oid: 12 },
        ];
      case "completion_fks":
        return [];
      case "table_structure":
        return structureOf(String(args.table));
      case "object_ddl":
        return `CREATE TABLE "public"."${String(args.name)}" (\n    "id" bigint NOT NULL\n);\n`;
      case "open_text_file":
        return openedFile;
      case "save_text_file":
        return { path: "C:/scripts/consulta.sql", name: "consulta.sql", content: "" };
      case "test_connection": {
        const failure = testConnectionError?.(args.profile as Record<string, unknown>);
        if (failure) throw failure;
        const engine = (args.profile as { engine?: string } | undefined)?.engine;
        return engine === "mongodb" ? "MongoDB 8.0.3" : engine === "sqlite" ? "SQLite 3.50.0" : "PostgreSQL 16";
      }
      case "reset_app_data":
        if (args.confirm !== "BORRAR") throw "confirmación incorrecta";
        profilesCleared = true;
        return 1;
      case "drop_object":
        if (dropError) throw dropError;
        return `DROP TABLE "${String(args.schema)}"."${String(args.name)}"`;
      case "create_database":
        if (createError) throw createError;
        return `CREATE DATABASE "${String(args.name)}"`;
      case "drop_database":
        if (dropError) throw dropError;
        return `DROP DATABASE "${String(args.database)}"`;
      case "compare_tables":
        return {
          columns: ["id", "total"],
          rows: [
            { kind: "changed", a: ["2", "10"], b: ["2", "99"], changed: [1] },
            { kind: "added", a: null, b: ["5", "1"], changed: [] },
          ],
          counts: { added: 1, removed: 0, changed: 1, same: 7 },
          onlyInA: ["meta"],
          onlyInB: [],
          duplicateKeys: 0,
          truncated: false,
          scannedA: 8,
          scannedB: 9,
        };
      case "import_rows":
        if (importError) throw importError;
        return { inserted: (args.rows as unknown[]).length, rolledBack: args.dryRun === true };
      default:
        throw new Error("comando no simulado: " + cmd);
    }
  }),
}));

import { format as formatSql } from "sql-formatter";
import { parseFilter } from "./filters";
import { toJsonRows, toTsv, tryParseJson } from "./clipboard";
import { emptyPending, pendingCount, pkOf, rowKeyOf, stageCellEdit, stageDelete, summarize, toChangeSet } from "./editing";
import { findDangers } from "./sqlscan";
import { typeFamily } from "./components/StructureView";
import App from "./App";

const emptyRects = Object.assign([], { item: () => null });
Range.prototype.getClientRects = () => emptyRects as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);

beforeEach(() => {
  profilesCleared = false;
  withMongoProfile = false;
  withSqliteProfile = false;
  withRedisProfile = false;
  redisProduction = false;
  aiGrants = [];
  productionMongo = false;
  extraTable = false;
  billingSchema = false;
  writableTables = 0;
  needsConsent = false;
  mongoConnectError = "";
  mongoFindError = "";
  mongoSystemDbs = false;
  boolColumn = false;
  reconnectFails = false;
  createError = null;
  testConnectionError = null;
  writeAccess = { superuser: false, writableTables: 0, creatableSchemas: 0 };
  writeAccessError = null;
  pickedSqlite = null;
  localStorage.removeItem("hyrax-recent");
  localStorage.removeItem("hyrax-quick-access");
  localStorage.removeItem("hyrax-session");
  calls.length = 0;
  failDatabases = false;
  readOnlyState = true;
  holdRuns = false;
  productionProfile = false;
  applyError = null;
  saveResult = "C:/tmp/export.csv";
  pendingRun = null;
  planJson = false;
  openedFile = null;
  importError = null;
  dropError = null;
  localStorage.clear();
  // Las pruebas de MongoDB parten de la tabla y del árbol, salvo las que prueban el valor por omisión.
  setLang("es");
  localStorage.setItem("hyrax-mongo-view", "table");
  localStorage.setItem("hyrax-mongo-viewer", "tree");
});
afterEach(cleanup);

/** Las conexiones de la portada están escondidas: se despliegan y se busca el botón. */
async function onStart(user: ReturnType<typeof userEvent.setup>, name: string | RegExp) {
  const toggle = await screen.findByRole("button", { name: /^(Conexiones|Connections)\s*\d+$/ });
  if (toggle.getAttribute("aria-expanded") !== "true") await user.click(toggle);
  return screen.findByRole("button", { name });
}

describe("navegador", () => {
  it("al abrir el servidor lista sus bases de datos", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));

    expect(await screen.findByText("erp_db")).toBeTruthy();
    expect(await screen.findByText("postgres")).toBeTruthy();
    expect(await screen.findByText("public")).toBeTruthy();
  });

  it("un segundo clic mientras conecta no cierra el servidor", async () => {
    const user = userEvent.setup();
    render(<App />);
    const row = await inSidebar().findByText("dev_erp");
    await user.click(row);
    await user.click(row);
    await user.click(row);

    expect(await screen.findByText("erp_db")).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "connect_profile").length).toBe(1);
  });

  it("si falla la lista de bases muestra el error en vez de quedarse cargando", async () => {
    failDatabases = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));

    expect(await screen.findByText(/permiso denegado/)).toBeTruthy();
    expect(screen.queryByText("Cargando…")).toBeNull();
  });

  it("reintenta cargar las bases al reabrir un servidor ya conectado", async () => {
    failDatabases = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText(/permiso denegado/);

    failDatabases = false;
    await user.click(inSidebar().getByText("dev_erp"));
    expect(await screen.findByText("erp_db")).toBeTruthy();
    expect(screen.queryByText(/permiso denegado/)).toBeNull();
  });

  it("al abrir otra base muestra sus tablas", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await user.click(await screen.findByText("erp_db"));

    await waitFor(() => expect(calls.some((c) => c.cmd === "connect_profile" && c.args.database === "erp_db")).toBe(true));
    const publics = await screen.findAllByText("public");
    await user.click(publics[publics.length - 1]);
    expect(await screen.findByText("orders")).toBeTruthy();
  });

  it("el editor SQL abre en solo lectura y pide confirmación para habilitar escritura", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(screen.getAllByTitle("Nuevo editor SQL")[0]);

    const chip = await screen.findByText("Solo lectura", { selector: "button *, button" });
    await user.click(chip);
    expect(await screen.findByText(/Vas a permitir escrituras/)).toBeTruthy();
    expect(calls.some((c) => c.cmd === "set_read_only")).toBe(false);

    await user.click(screen.getByRole("button", { name: "Habilitar escritura" }));
    expect(await screen.findByText("Escritura habilitada")).toBeTruthy();
    const call = calls.find((c) => c.cmd === "set_read_only");
    expect(call?.args.enabled).toBe(false);

    await user.click(screen.getByText("Escritura habilitada"));
    expect(await screen.findByText("Solo lectura", { selector: "button *, button" })).toBeTruthy();
  });

  it("una consulta en curso muestra Cancelar y lo envía al backend", async () => {
    holdRuns = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(screen.getAllByTitle("Nuevo editor SQL")[0]);

    await user.click(await screen.findByText("Ejecutar"));
    const cancel = await screen.findByText("Cancelar");
    await user.click(cancel);

    await waitFor(() => expect(calls.some((c) => c.cmd === "cancel_query")).toBe(true));
    expect(await screen.findByText("Ejecutar")).toBeTruthy();
  });

  async function openSql(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(screen.getAllByTitle("Nuevo editor SQL")[0]);
  }

  it("el editor pide el esquema para autocompletar", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openSql(user);
    await waitFor(() => expect(calls.some((c) => c.cmd === "completion_schema")).toBe(true));
  });

  it("guarda lo ejecutado en el historial y permite recargarlo", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openSql(user);
    await user.click(await screen.findByText("Ejecutar"));
    await screen.findByText("Historial (1)");

    await user.click(screen.getByText("Historial (1)"));
    const item = await screen.findByTitle("SELECT 1;");
    expect(item).toBeTruthy();
    await user.click(item);
    expect(screen.queryByText("Clic para cargar la consulta en el editor")).toBeNull();
  });

  it("Explicar envía EXPLAIN y muestra el plan como texto", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openSql(user);
    await user.click(await screen.findByText("Explicar"));

    const sent = calls.filter((c) => c.cmd === "run_sql").map((c) => String(c.args.sql));
    expect(sent[sent.length - 1]).toBe("EXPLAIN (FORMAT JSON) SELECT 1");
    expect(await screen.findByText(/Seq Scan on orders/)).toBeTruthy();
    expect(screen.getByText("Plan de ejecución")).toBeTruthy();
  });

  it("Analizar solo está disponible en solo lectura", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openSql(user);
    const analyze = (await screen.findByText("Analizar")) as HTMLButtonElement;
    expect(analyze.disabled).toBe(false);

    await user.click(screen.getByText("Solo lectura"));
    await user.click(await screen.findByRole("button", { name: "Habilitar escritura" }));
    await screen.findByText("Escritura habilitada");
    expect((screen.getByText("Analizar") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("formateo", () => {
  it("pone las palabras clave en mayúsculas y ordena la consulta", () => {
    const out = formatSql("select id,total from orders where id=1", { language: "postgresql", keywordCase: "upper", tabWidth: 2 });
    expect(out).toContain("SELECT");
    expect(out).toContain("FROM");
    expect(out.includes("\n")).toBe(true);
  });
});

describe("filtros de columna", () => {
  it("interpreta los operadores escritos en la caja", () => {
    expect(parseFilter("a", "")).toBeNull();
    expect(parseFilter("a", "  ")).toBeNull();
    expect(parseFilter("a", "foo")).toEqual({ column: "a", op: "contains", value: "foo" });
    expect(parseFilter("a", "=foo")).toEqual({ column: "a", op: "equals", value: "foo" });
    expect(parseFilter("a", "!= foo")).toEqual({ column: "a", op: "not_equals", value: "foo" });
    expect(parseFilter("a", ">=5")).toEqual({ column: "a", op: "gte", value: "5" });
    expect(parseFilter("a", "<5")).toEqual({ column: "a", op: "lt", value: "5" });
    expect(parseFilter("a", "^ab")).toEqual({ column: "a", op: "starts_with", value: "ab" });
    expect(parseFilter("a", "null")).toEqual({ column: "a", op: "is_null", value: null });
    expect(parseFilter("a", "!null")).toEqual({ column: "a", op: "not_null", value: null });
    expect(parseFilter("a", ">")).toBeNull();
  });

  async function openOrders(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await inSidebar().findByText("dev_erp"));
    await user.click(await screen.findByText("erp_db"));
    const orders = await screen.findByText("orders");
    await user.dblClick(orders);
    await screen.findByLabelText("Filtrar total");
  }

  it("envía los filtros al backend con un pequeño retraso y reinicia la página", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openOrders(user);

    await user.type(screen.getByLabelText("Filtrar total"), ">5");
    await waitFor(() => {
      const last = calls.filter((c) => c.cmd === "table_data").pop();
      expect(last?.args.filters).toEqual([{ column: "total", op: "gt", value: "5" }]);
      expect(last?.args.offset).toBe(0);
    });
    expect(screen.getByText(/con filtros/)).toBeTruthy();
  });

  it("limpiar filtros vuelve a pedir la tabla sin filtros", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openOrders(user);
    await user.type(screen.getByLabelText("Filtrar total"), "9");
    await screen.findByText(/Limpiar filtros/);
    await waitFor(() => {
      expect(calls.filter((c) => c.cmd === "table_data").pop()?.args.filters).toHaveLength(1);
    });

    await user.click(screen.getByText(/Limpiar filtros/));
    await waitFor(() => {
      expect(calls.filter((c) => c.cmd === "table_data").pop()?.args.filters).toEqual([]);
    });
  });
});

describe("exportación", () => {
  it("exporta la tabla filtrada al archivo elegido", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await user.click(await screen.findByText("erp_db"));
    await user.dblClick(await screen.findByText("orders"));
    await user.type(await screen.findByLabelText("Filtrar id"), "=7");
    await waitFor(() => {
      expect(calls.filter((c) => c.cmd === "table_data").pop()?.args.filters).toHaveLength(1);
    });

    await user.click(screen.getAllByText("Exportar")[0]);
    await user.click(await screen.findByText("CSV"));

    await waitFor(() => expect(calls.some((c) => c.cmd === "export_table")).toBe(true));
    const call = calls.find((c) => c.cmd === "export_table");
    expect(call?.args.format).toBe("csv");
    expect(call?.args.path).toBe("C:/tmp/export.csv");
    expect(call?.args.filters).toEqual([{ column: "id", op: "equals", value: "7" }]);
    expect(await screen.findByText(/Se exportaron 3 filas/)).toBeTruthy();
  });

  it("si cancelas el diálogo no exporta nada", async () => {
    saveResult = null;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await user.click(await screen.findByText("erp_db"));
    await user.dblClick(await screen.findByText("orders"));
    await screen.findByLabelText("Filtrar id");

    await user.click(screen.getAllByText("Exportar")[0]);
    await user.click(await screen.findByText("JSON"));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.some((c) => c.cmd === "export_table")).toBe(false);
  });

  it("exporta la consulta del editor SQL", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(screen.getAllByTitle("Nuevo editor SQL")[0]);

    await user.click(await screen.findByText("Exportar"));
    await user.click(await screen.findByText("SQL INSERT"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "export_sql")).toBe(true));
    const call = calls.find((c) => c.cmd === "export_sql");
    expect(call?.args.format).toBe("sql");
    expect(call?.args.sql).toBe("SELECT 1;");
  });
});

describe("portapapeles", () => {
  it("TSV entrecomilla tabulaciones, saltos y comillas; NULL sale vacío", () => {
    expect(toTsv(["a", "b"], [["1", null], ["x\ty", 'say "hi"'], ["l1\nl2", "ok"]])).toBe(
      'a\tb\n1\t\n"x\ty"\t"say ""hi"""\n"l1\nl2"\tok',
    );
  });

  it("JSON de filas conserva NULL y el orden de columnas", () => {
    const out = JSON.parse(toJsonRows(["b", "a"], [["1", null]]));
    expect(out).toEqual([{ b: "1", a: null }]);
    expect(Object.keys(out[0])).toEqual(["b", "a"]);
  });

  it("detecta JSON solo en objetos y arreglos válidos", () => {
    expect(tryParseJson('{"a":1}')).toEqual({ a: 1 });
    expect(tryParseJson(" [1,2] ")).toEqual([1, 2]);
    expect(tryParseJson("123")).toBeUndefined();
    expect(tryParseJson("{roto")).toBeUndefined();
    expect(tryParseJson(null)).toBeUndefined();
  });
});

describe("rejilla de datos", () => {
  async function openOrdersTab(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await inSidebar().findByText("dev_erp"));
    await user.click(await screen.findByText("erp_db"));
    await user.dblClick(await screen.findByText("orders"));
    await screen.findByLabelText("Filtrar total");
  }

  const lastOrder = () => calls.filter((c) => c.cmd === "table_data").pop()?.args.order;

  it("clic ordena por una columna y Mayús+clic añade más columnas al orden", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openOrdersTab(user);

    await user.click(screen.getByText("id", { selector: "th" }));
    await waitFor(() => expect(lastOrder()).toEqual([{ column: "id", descending: false }]));

    await user.keyboard("{Shift>}");
    await user.click(screen.getByText("total", { selector: "th" }));
    await user.keyboard("{/Shift}");
    await waitFor(() =>
      expect(lastOrder()).toEqual([
        { column: "id", descending: false },
        { column: "total", descending: false },
      ]),
    );

    await user.keyboard("{Shift>}");
    await user.click(screen.getByText("total", { selector: "th" }));
    await user.keyboard("{/Shift}");
    await waitFor(() =>
      expect(lastOrder()).toEqual([
        { column: "id", descending: false },
        { column: "total", descending: true },
      ]),
    );

    await user.click(screen.getByText("meta", { selector: "th" }));
    await waitFor(() => expect(lastOrder()).toEqual([{ column: "meta", descending: false }]));
  });

  it("sin orden elegido ordena por clave primaria y pide la tabla una sola vez", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openOrdersTab(user);
    await new Promise((r) => setTimeout(r, 100));

    const requests = calls.filter((c) => c.cmd === "table_data");
    expect(requests).toHaveLength(1);
    expect(requests[0].args.order).toEqual([{ column: "id", descending: false }]);

    await user.click(screen.getByText("total", { selector: "th" }));
    await user.click(screen.getByText("total", { selector: "th" }));
    await user.click(screen.getByText("total", { selector: "th" }));
    await waitFor(() => expect(lastOrder()).toEqual([{ column: "id", descending: false }]));
  });

  it("selecciona filas y las copia como TSV", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openOrdersTab(user);

    await user.click(screen.getByTitle(/seleccionar fila/));
    expect(await screen.findByText("1 fila seleccionada")).toBeTruthy();
    await user.click(screen.getByText(/Copiar TSV/));
    expect(await navigator.clipboard.readText()).toBe('id\ttotal\tmeta\n1\t10\t"{""a"":{""b"":2}}"');
    expect(await screen.findByText("Copiado")).toBeTruthy();

    await user.click(screen.getByText("Quitar selección"));
    expect(screen.queryByText("1 fila seleccionada")).toBeNull();
  });

  it("muestra el JSON formateado en el inspector y permite ver el valor crudo", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openOrdersTab(user);

    await user.click(screen.getByText('{"a":{"b":2}}'));
    expect(await screen.findByText(/"b": 2/)).toBeTruthy();

    await user.click(screen.getByText("Crudo"));
    const raw = await screen.findAllByText('{"a":{"b":2}}');
    expect(raw.some((el) => el.tagName === "PRE")).toBe(true);
  });
});

describe("cambios pendientes (lógica pura)", () => {
  const pkA = { id: "1" };

  it("editar una celda registra el valor original y volver al original lo quita", () => {
    let p = stageCellEdit(emptyPending, "k1", pkA, "name", "Ana", "Beto");
    expect(p.updates.k1).toEqual({ pk: pkA, original: { name: "Ana" }, set: { name: "Beto" } });
    p = stageCellEdit(p, "k1", pkA, "age", null, "30");
    expect(p.updates.k1.set).toEqual({ name: "Beto", age: "30" });
    expect(p.updates.k1.original).toEqual({ name: "Ana", age: null });
    p = stageCellEdit(p, "k1", pkA, "name", "Ana", "Ana");
    expect(Object.keys(p.updates.k1.set)).toEqual(["age"]);
    p = stageCellEdit(p, "k1", pkA, "age", null, null);
    expect(p.updates).toEqual({});
    expect(pendingCount(p)).toBe(0);
  });

  it("marcar para eliminar descarta las ediciones de esa fila y se puede deshacer", () => {
    let p = stageCellEdit(emptyPending, "k1", pkA, "name", "Ana", "Beto");
    p = stageDelete(p, [{ key: "k1", pk: pkA }]);
    expect(p.updates).toEqual({});
    expect(p.deletes).toEqual({ k1: pkA });
    p = stageDelete(p, [{ key: "k1", pk: pkA }]);
    expect(p.deletes).toEqual({});
  });

  it("arma el conjunto de cambios sin las columnas por defecto de las filas nuevas", () => {
    const p = {
      ...emptyPending,
      updates: { k1: { pk: pkA, original: { a: "1" }, set: { a: "2" } } },
      deletes: { k2: { id: "2" } },
      inserts: [
        {
          id: 1,
          values: {
            name: { mode: "value" as const, value: "N" },
            age: { mode: "null" as const },
            id: { mode: "default" as const },
          },
        },
      ],
    };
    expect(toChangeSet(p)).toEqual({
      updates: [{ pk: pkA, original: { a: "1" }, set: { a: "2" } }],
      deletes: [{ pk: { id: "2" } }],
      inserts: [{ values: { name: { mode: "value", value: "N" }, age: { mode: "null" } } }],
    });
    expect(summarize(p)).toBe("1 fila modificada · 1 fila nueva · 1 fila eliminada");
    expect(rowKeyOf([0, 2], ["a", "b", null])).toBe('["a",null]');
    expect(pkOf(["id"], [1], ["x", "7"])).toEqual({ id: "7" });
  });
});

describe("detección de sentencias peligrosas", () => {
  it("avisa de DELETE/UPDATE sin WHERE, TRUNCATE y DROP", () => {
    expect(findDangers("DELETE FROM t").map((d) => d.label)).toEqual([expect.stringContaining("DELETE sin WHERE")]);
    expect(findDangers("update t set a = 1")[0].label).toContain("UPDATE sin WHERE");
    expect(findDangers("TRUNCATE t")[0].label).toContain("TRUNCATE");
    expect(findDangers("drop table t")[0].label).toContain("DROP");
    expect(findDangers("ALTER TABLE t DROP COLUMN a")[0].label).toContain("ALTER");
  });

  it("no avisa cuando hay WHERE ni con texto engañoso en comentarios o cadenas", () => {
    expect(findDangers("DELETE FROM t WHERE id = 1")).toEqual([]);
    expect(findDangers("UPDATE t SET a = 1 WHERE b = 2; SELECT 1")).toEqual([]);
    expect(findDangers("SELECT 'DELETE FROM t' -- DROP TABLE t")).toEqual([]);
    expect(findDangers("SELECT 1 /* TRUNCATE t */")).toEqual([]);
    expect(findDangers("DELETE FROM t -- WHERE id = 1")[0].label).toContain("DELETE sin WHERE");
  });

  it("revisa cada sentencia por separado y recorta el texto mostrado", () => {
    const found = findDangers("SELECT 1; DELETE FROM a; UPDATE b SET x = 1 WHERE y = 2; DROP TABLE c");
    expect(found.map((d) => d.statement)).toEqual(["DELETE FROM a", "DROP TABLE c"]);
    expect(findDangers("DELETE FROM " + "x".repeat(300))[0].statement.length).toBeLessThanOrEqual(120);
    expect(findDangers("SELECT '😀'; DELETE FROM t")[0].statement).toBe("DELETE FROM t");
  });
});

describe("atajos de las pestañas", () => {
  const ctrlW = () => fireEvent.keyDown(window, { key: "w", ctrlKey: true });
  const ctrlShiftT = () => fireEvent.keyDown(window, { key: "T", ctrlKey: true, shiftKey: true });
  const tabTitles = () => [...document.querySelectorAll(".tab-title")].map((e) => e.textContent);

  async function openTableAndSql(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await inSidebar().findByText("dev_erp"));
    await user.click(await screen.findByText("erp_db"));
    await user.dblClick(await screen.findByText("orders"));
    await screen.findByLabelText("Filtrar total");
    await user.click(screen.getAllByTitle(/Nuevo editor SQL/)[0]);
  }

  it("Ctrl+W cierra la pestaña activa y Ctrl+Shift+T las devuelve en su sitio", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openTableAndSql(user);
    expect(tabTitles()).toEqual(["orders", "SQL 1"]);

    ctrlW();
    await waitFor(() => expect(tabTitles()).toEqual(["orders"]));
    ctrlW();
    await waitFor(() => expect(tabTitles()).toEqual([]));

    ctrlShiftT();
    await waitFor(() => expect(tabTitles()).toEqual(["orders"]));
    ctrlShiftT();
    await waitFor(() => expect(tabTitles()).toEqual(["orders", "SQL 1"]));
    ctrlShiftT();
    expect(tabTitles()).toEqual(["orders", "SQL 1"]);
  });

  it("Ctrl+W no descarta cambios sin aplicar", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await user.click(await screen.findByText("erp_db"));
    await user.dblClick(await screen.findByText("orders"));
    await screen.findByLabelText("Filtrar total");
    await user.click(screen.getByText("Editar datos"));
    await user.dblClick(screen.getByText("10"));
    const input = await screen.findByLabelText("Editar celda");
    await user.clear(input);
    await user.type(input, "11{Enter}");
    await screen.findByText("1 cambio pendiente");

    ctrlW();
    expect(await screen.findByText(/cambios sin aplicar/)).toBeTruthy();
    expect(tabTitles()).toEqual(["orders"]);
  });
});

describe("edición de datos en el visor", () => {
  async function openOrdersEditable(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await inSidebar().findByText("dev_erp"));
    await user.click(await screen.findByText("erp_db"));
    await user.dblClick(await screen.findByText("orders"));
    await screen.findByLabelText("Filtrar total");
  }

  const applied = () => calls.find((c) => c.cmd === "apply_changes")?.args.changes;

  it("con la sesión en solo lectura no se puede editar y se explica por qué", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openOrdersEditable(user);
    const button = screen.getByText("Editar datos").closest("button") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toContain("solo lectura");
  });

  it("en producción no se pueden marcar filas para eliminar", async () => {
    readOnlyState = false;
    productionProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await openOrdersEditable(user);
    await user.click(screen.getByText("Editar datos"));
    await user.click(screen.getByTitle(/seleccionar fila/));
    const button = (await screen.findByText("Marcar para eliminar")).closest("button") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe("En producción no se borran filas");
  });

  it("edita una celda, revisa el SQL y aplica en una transacción", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    await openOrdersEditable(user);

    await user.click(screen.getByText("Editar datos"));
    await user.dblClick(screen.getByText("10"));
    const input = await screen.findByLabelText("Editar celda");
    await user.clear(input);
    await user.type(input, "11{Enter}");

    expect(await screen.findByText("1 cambio pendiente")).toBeTruthy();
    expect(screen.getByText("11")).toBeTruthy();
    expect(calls.some((c) => c.cmd === "apply_changes")).toBe(false);

    await user.click(screen.getByText("Revisar y aplicar…"));
    expect(await screen.findByText(/UPDATE "public"."orders"/)).toBeTruthy();
    expect(calls.some((c) => c.cmd === "apply_changes")).toBe(false);

    await user.click(screen.getByRole("button", { name: "Aplicar cambios" }));
    await waitFor(() => expect(applied()).toBeTruthy());
    expect(applied()).toEqual({
      updates: [{ pk: { id: "1" }, original: { total: "10" }, set: { total: "11" } }],
      deletes: [],
      inserts: [],
    });
    expect(await screen.findByText(/Cambios aplicados en una transacción/)).toBeTruthy();
    expect(screen.queryByText(/cambio pendiente/)).toBeNull();
  });

  it("las columnas boolean se editan con una lista true / false / NULL", async () => {
    readOnlyState = false;
    boolColumn = true;
    const user = userEvent.setup();
    render(<App />);
    await openOrdersEditable(user);
    await user.click(screen.getByText("Editar datos"));

    await user.dblClick(screen.getByText("t"));
    const select = (await screen.findByLabelText("Editar celda")) as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    expect(select.value).toBe("true");
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(["true", "false", "NULL"]);

    await user.selectOptions(select, "false");
    expect(await screen.findByText("1 cambio pendiente")).toBeTruthy();
    expect(screen.getByText("false")).toBeTruthy();

    await user.dblClick(screen.getByText("false"));
    await user.selectOptions(await screen.findByLabelText("Editar celda"), "null");
    expect(await screen.findByText("NULL")).toBeTruthy();

    await user.dblClick(screen.getByText("NULL"));
    await user.selectOptions(await screen.findByLabelText("Editar celda"), "true");
    expect(screen.queryByText(/cambio pendiente/)).toBeNull();

    await user.dblClick(screen.getAllByText("t").find((el) => el.tagName === "TD")!);
    await user.keyboard("{Escape}");
    expect(screen.queryByLabelText("Editar celda")).toBeNull();
  });

  it("volver a escribir el valor original no deja cambios pendientes", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    await openOrdersEditable(user);
    await user.click(screen.getByText("Editar datos"));
    await user.dblClick(screen.getByText("10"));
    const input = await screen.findByLabelText("Editar celda");
    await user.clear(input);
    await user.type(input, "10{Enter}");
    expect(screen.queryByText(/cambio pendiente/)).toBeNull();
  });

  it("Escape cancela la edición y las columnas de clave primaria no se editan", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    await openOrdersEditable(user);
    await user.click(screen.getByText("Editar datos"));

    await user.dblClick(screen.getByText("10"));
    await user.type(await screen.findByLabelText("Editar celda"), "999{Escape}");
    expect(screen.queryByLabelText("Editar celda")).toBeNull();
    expect(screen.queryByText(/cambio pendiente/)).toBeNull();

    const pkCell = screen.getAllByText("1").find((el) => el.tagName === "TD" && !el.classList.contains("rownum"))!;
    await user.dblClick(pkCell);
    expect(screen.queryByLabelText("Editar celda")).toBeNull();
  });

  it("marca filas para eliminar y las envía solo al aplicar", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    await openOrdersEditable(user);
    await user.click(screen.getByText("Editar datos"));

    await user.click(screen.getByTitle(/seleccionar fila/));
    await user.click(await screen.findByText("Marcar para eliminar"));
    expect(await screen.findByText("1 cambio pendiente")).toBeTruthy();
    expect(calls.some((c) => c.cmd === "apply_changes")).toBe(false);

    await user.click(screen.getByText("Revisar y aplicar…"));
    await screen.findByText(/UPDATE "public"."orders"/);
    await user.click(screen.getByRole("button", { name: "Aplicar cambios" }));
    await waitFor(() => expect(applied()).toBeTruthy());
    expect(applied()).toEqual({ updates: [], deletes: [{ pk: { id: "1" } }], inserts: [] });
  });

  it("añade una fila nueva y envía solo las columnas que se llenaron", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    await openOrdersEditable(user);
    await user.click(screen.getByText("Editar datos"));

    await user.click(screen.getByText("Nueva fila"));
    await user.type(await screen.findByLabelText("Nuevo total"), "55");
    await user.click(screen.getAllByTitle("Poner NULL")[2]);
    expect(await screen.findByText("1 cambio pendiente")).toBeTruthy();

    await user.click(screen.getByText("Revisar y aplicar…"));
    await screen.findByText(/UPDATE "public"."orders"/);
    await user.click(screen.getByRole("button", { name: "Aplicar cambios" }));
    await waitFor(() => expect(applied()).toBeTruthy());
    expect(applied()).toEqual({
      updates: [],
      deletes: [],
      inserts: [{ values: { total: { mode: "value", value: "55" }, meta: { mode: "null" } } }],
    });
  });

  it("si el servidor rechaza los cambios muestra el motivo y conserva lo pendiente", async () => {
    readOnlyState = false;
    applyError = "Cambio 1 de 1: La fila ya no existe o cambió. No se aplicó ningún cambio.";
    const user = userEvent.setup();
    render(<App />);
    await openOrdersEditable(user);
    await user.click(screen.getByText("Editar datos"));
    await user.dblClick(screen.getByText("10"));
    const input = await screen.findByLabelText("Editar celda");
    await user.clear(input);
    await user.type(input, "12{Enter}");
    await user.click(screen.getByText("Revisar y aplicar…"));
    await screen.findByText(/UPDATE "public"."orders"/);
    await user.click(screen.getByRole("button", { name: "Aplicar cambios" }));

    expect(await screen.findByText(/No se aplicó ningún cambio/)).toBeTruthy();
    await user.click(screen.getByText("Cerrar", { selector: "button" }));
    expect(screen.getByText("1 cambio pendiente")).toBeTruthy();
  });
});

describe("seguridad en producción y en el editor SQL", () => {
  async function openSqlTab(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(screen.getAllByTitle("Nuevo editor SQL")[0]);
  }

  it("F4 sobre el nombre de una tabla en el editor abre sus datos", async () => {
    localStorage.removeItem("hyrax-history:p1");
    const user = userEvent.setup();
    render(<App />);
    await openSqlTab(user);
    await waitFor(() => expect(calls.some((c) => c.cmd === "completion_schema")).toBe(true));
    const content = document.querySelector<HTMLElement>(".cm-content")!;
    const editor = EditorView.findFromDOM(content)!;
    act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: "SELECT * FROM orders" }, selection: { anchor: 16 } }));
    fireEvent.keyDown(content, { key: "F4", code: "F4" });
    await waitFor(() => expect(calls.find((c) => c.cmd === "table_data")?.args.table).toBe("orders"));

    act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: "SELECT * FROM nada" }, selection: { anchor: 16 } }));
    fireEvent.keyDown(content, { key: "F4", code: "F4" });
    expect(await screen.findByText("No hay ninguna tabla o vista llamada nada.")).toBeTruthy();
  });

  async function openTransaction(user: ReturnType<typeof userEvent.setup>, sql: string) {
    localStorage.removeItem("hyrax-history:p1");
    readOnlyState = false;
    render(<App />);
    await openSqlTab(user);
    await user.click(await screen.findByRole("button", { name: "Transacción manual" }));
    await screen.findByText("Transacción abierta");
    const editor = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-content")!)!;
    act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: sql }, selection: { anchor: 0 } }));
    await user.click(screen.getByRole("button", { name: "Ejecutar" }));
  }

  it("en una transacción manual se ejecuta en su conexión y nada se guarda hasta confirmar", async () => {
    const user = userEvent.setup();
    await openTransaction(user, "UPDATE orders SET total = 1 WHERE id = 1");
    expect(await screen.findByText(/1 ejecuciones sin confirmar/)).toBeTruthy();
    expect(calls.some((c) => c.cmd === "run_sql")).toBe(false);
    expect(screen.queryByRole("button", { name: "Probar (ROLLBACK)" })).toBeNull();
    expect(calls.some((c) => c.cmd === "tx_finish")).toBe(false);

    await user.click(screen.getByRole("button", { name: "Confirmar cambios" }));
    expect(await screen.findByText("Transacción confirmada: los cambios quedaron guardados.")).toBeTruthy();
    expect(calls.find((c) => c.cmd === "tx_finish")?.args).toEqual({ tx: "tx1", commit: true });
    expect(screen.queryByText("Transacción abierta")).toBeNull();
  });

  it("tras un error en la transacción solo se puede revertir", async () => {
    const user = userEvent.setup();
    await openTransaction(user, "SELECT * FROM mala");
    expect(await screen.findByText("Hubo un error: solo se puede revertir.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Confirmar cambios" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Revertir" }));
    await waitFor(() => expect(calls.find((c) => c.cmd === "tx_finish")?.args.commit).toBe(false));
  });

  it("el editor subraya lo que el servidor objeta, sin ejecutar la consulta", async () => {
    localStorage.removeItem("hyrax-history:p1");
    const user = userEvent.setup();
    render(<App />);
    await openSqlTab(user);
    await waitFor(() => expect(document.querySelector(".cm-content")).not.toBeNull());
    const editor = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-content")!)!;
    const type = (insert: string) =>
      act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert }, selection: { anchor: insert.length } }));

    type("SELECT 1;\nSELECT totl FROM orders");
    expect(await screen.findByText('column "totl" does not exist', undefined, { timeout: 4000 })).toBeTruthy();
    expect(calls.find((c) => c.cmd === "check_sql")?.args.sql).toBe("SELECT totl FROM orders");
    expect(document.querySelector(".cm-problem")?.textContent).toBe("totl");
    expect(calls.some((c) => c.cmd === "run_sql")).toBe(false);

    type("SELECT total FROM orders");
    await waitFor(() => expect(screen.queryByText('column "totl" does not exist')).toBeNull());
    expect(document.querySelector(".cm-problem")).toBeNull();
  });

  it("en producción habilitar escritura exige escribir el nombre de la base", async () => {
    productionProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await openSqlTab(user);
    expect((await screen.findAllByText("PRODUCCIÓN")).length).toBeGreaterThan(0);

    await user.click(screen.getByText("Solo lectura"));
    const confirm = await screen.findByRole("button", { name: "Habilitar escritura" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);

    await user.type(screen.getByLabelText("Nombre de la base para confirmar"), "postg");
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.type(screen.getByLabelText("Nombre de la base para confirmar"), "x");
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.clear(screen.getByLabelText("Nombre de la base para confirmar"));
    await user.type(screen.getByLabelText("Nombre de la base para confirmar"), "postgres");
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    expect(calls.some((c) => c.cmd === "set_read_only")).toBe(false);

    await user.click(confirm);
    await waitFor(() => expect(calls.find((c) => c.cmd === "set_read_only")?.args.enabled).toBe(false));
    expect(calls.find((c) => c.cmd === "set_read_only")?.args.confirm).toBe("postgres");
  });

  async function loadDangerousStatement(user: ReturnType<typeof userEvent.setup>) {
    localStorage.setItem(
      "hyrax-history:p1",
      JSON.stringify([{ sql: "DELETE FROM orders", at: 1, ms: 1, ok: true }]),
    );
    readOnlyState = false;
    render(<App />);
    await openSqlTab(user);
    await user.click(await screen.findByText("Historial (1)"));
    await user.click(await screen.findByTitle("DELETE FROM orders"));
  }

  it("una sentencia peligrosa pide confirmación y se puede cancelar", async () => {
    const user = userEvent.setup();
    await loadDangerousStatement(user);
    await user.click(screen.getByText("Ejecutar"));

    expect(await screen.findByText("Sentencia peligrosa")).toBeTruthy();
    expect(screen.getByText(/DELETE sin WHERE/)).toBeTruthy();
    expect(calls.some((c) => c.cmd === "run_sql")).toBe(false);

    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByText("Sentencia peligrosa")).toBeNull();
    expect(calls.some((c) => c.cmd === "run_sql")).toBe(false);
  });

  it("desde el aviso se puede probar con ROLLBACK o ejecutar de todos modos", async () => {
    const user = userEvent.setup();
    await loadDangerousStatement(user);
    await user.click(screen.getByText("Ejecutar"));
    await user.click(await screen.findByRole("button", { name: "Probar con ROLLBACK" }));

    await waitFor(() => expect(calls.some((c) => c.cmd === "run_sql_dry")).toBe(true));
    expect(calls.find((c) => c.cmd === "run_sql_dry")?.args.sql).toBe("DELETE FROM orders");
    expect(calls.some((c) => c.cmd === "run_sql")).toBe(false);
    expect(await screen.findByText(/se revirtió \(ROLLBACK\)/)).toBeTruthy();

    await user.click(screen.getByText("Ejecutar"));
    await user.click(await screen.findByRole("button", { name: "Ejecutar de todos modos" }));
    await waitFor(() => expect(calls.some((c) => c.cmd === "run_sql")).toBe(true));
    expect(calls.find((c) => c.cmd === "run_sql")?.args.sql).toBe("DELETE FROM orders");
  });

  it("el botón de ensayo solo existe con la escritura habilitada", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openSqlTab(user);
    expect(screen.queryByText("Probar (ROLLBACK)")).toBeNull();

    await user.click(await screen.findByText("Solo lectura"));
    await user.click(await screen.findByRole("button", { name: "Habilitar escritura" }));
    await user.click(await screen.findByText("Probar (ROLLBACK)"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "run_sql_dry")).toBe(true));
  });

  it("la escritura se desactiva sola a los 10 minutos", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<App />);
      await openSqlTab(user);
      await user.click(await screen.findByText("Solo lectura"));
      await user.click(await screen.findByRole("button", { name: "Habilitar escritura" }));
      await screen.findByText("Escritura habilitada");
      expect(calls.filter((c) => c.cmd === "set_read_only")).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 100);
      await waitFor(() => expect(calls.filter((c) => c.cmd === "set_read_only")).toHaveLength(2));
      expect(calls.filter((c) => c.cmd === "set_read_only")[1].args.enabled).toBe(true);
      expect(calls.filter((c) => c.cmd === "set_read_only")[0].args.confirm).toBeNull();
      expect(await screen.findByText(/se desactivó sola tras 10 minutos/)).toBeTruthy();
      expect(await screen.findByText("Solo lectura")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("credenciales, TLS e historial", () => {
  async function openEditDialog(user: ReturnType<typeof userEvent.setup>) {
    await inSidebar().findByText("dev_erp");
    await user.click(screen.getAllByTitle("Editar")[0]);
    await screen.findByText("Editar conexión");
  }

  it("la contraseña guardada nunca se muestra: solo se indica que existe y vacío la conserva", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openEditDialog(user);

    const password = screen.getByPlaceholderText("Guardada en el sistema (vacío = conservar)") as HTMLInputElement;
    expect(password.value).toBe("");
    expect(document.body.innerHTML).not.toContain('value="x"');

    await user.click(screen.getByText("Guardar"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "save_profile")).toBe(true));
    const saved = calls.find((c) => c.cmd === "save_profile")?.args.profile as Record<string, unknown>;
    expect(saved.password).toBe("");
  });

  it("al verificar el certificado aparece el campo de la CA y al no verificar, un aviso", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openEditDialog(user);

    expect(screen.queryByLabelText(/Certificado de la CA/)).toBeNull();
    await user.selectOptions(screen.getByLabelText("SSL"), "require");
    expect(await screen.findByText(/un intermediario podría suplantar/)).toBeTruthy();

    await user.selectOptions(screen.getByLabelText("SSL"), "verify");
    const ca = await screen.findByLabelText(/Certificado de la CA/);
    expect(screen.queryByText(/un intermediario podría suplantar/)).toBeNull();
    await user.type(ca, "C:/certs/ca.pem");

    await user.click(screen.getByText("Guardar"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "save_profile")).toBe(true));
    const saved = calls.find((c) => c.cmd === "save_profile")?.args.profile as Record<string, unknown>;
    expect(saved.sslMode).toBe("verify");
    expect(saved.caCertPath).toBe("C:/certs/ca.pem");
  });

  async function openSqlEditor(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(screen.getAllByTitle("Nuevo editor SQL")[0]);
  }

  it("se puede desactivar el historial y entonces no se guarda nada", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openSqlEditor(user);

    await user.click(await screen.findByText("Historial"));
    await user.click(screen.getByLabelText("Guardar historial"));
    await user.click(screen.getByText("Ejecutar"));
    await screen.findByText("Ejecutar");
    await waitFor(() => expect(calls.some((c) => c.cmd === "run_sql")).toBe(true));
    expect(screen.queryByText(/Historial \(\d+\)/)).toBeNull();
    expect(localStorage.getItem("hyrax-history:p1")).toBeNull();
    expect(localStorage.getItem("hyrax-history-enabled")).toBe("off");
  });

  it("en producción el límite de tiempo no ofrece la opción sin límite", async () => {
    productionProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await openSqlEditor(user);
    await screen.findByText("Límite");
    expect(screen.queryByRole("option", { name: "Sin límite" })).toBeNull();
    expect(screen.getByRole("option", { name: "5 min" })).toBeTruthy();
  });

  it("fuera de producción sí existe la opción sin límite", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openSqlEditor(user);
    expect(await screen.findByRole("option", { name: "Sin límite" })).toBeTruthy();
  });

  it("eliminar una conexión borra también su historial local", async () => {
    localStorage.setItem("hyrax-history:p1", JSON.stringify([{ sql: "SELECT 42", at: 1, ms: 1, ok: true }]));
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(screen.getAllByTitle("Eliminar")[0]);
    await user.click(await screen.findByText("Eliminar", { selector: "button.danger" }));

    await waitFor(() => expect(calls.some((c) => c.cmd === "delete_profile")).toBe(true));
    await waitFor(() => expect(localStorage.getItem("hyrax-history:p1")).toBeNull());
  });
});

type User = ReturnType<typeof userEvent.setup>;

async function connectAndOpenOrders(user: User) {
  await user.click(await inSidebar().findByText("dev_erp"));
  await screen.findByText("erp_db");
  await user.click(await screen.findByText("erp_db"));
  await user.click(await screen.findByText("orders"));
  await user.dblClick(screen.getByText("orders"));
  await screen.findByText("Contar exacto");
}

function setEditor(text: string, cursor: number) {
  const dom = document.querySelector(".cm-editor") as HTMLElement;
  const view = EditorView.findFromDOM(dom)!;
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: cursor } });
}

describe("etapa 9: navegar el esquema", () => {
  it("Ctrl+N abre la paleta de objetos, filtra y abre la tabla elegida", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");

    await user.keyboard("{Control>}n{/Control}");
    const search = await screen.findByRole("textbox", { name: "Ir a objeto" });
    await screen.findByText("order_total(id bigint)");
    await user.type(search, "tot");
    await user.keyboard("{Enter}");

    await waitFor(() => {
      const open = calls.filter((c) => c.cmd === "table_data").pop();
      expect(open?.args.table).toBe("totals");
    });
  });

  it("abrir una tabla desde Ctrl+N despliega el árbol hasta ella aunque esté plegado y filtrado", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await user.click(await inSidebar().findByText("erp_db"));
    await inSidebar().findByText("orders");
    // Se pliega la carpeta del motor (sin cambiar de base) y se deja un filtro que escondería la tabla.
    await user.click(inSidebar().getByText("PostgreSQL"));
    await user.type(screen.getByPlaceholderText("Filtrar tablas…"), "zzz");
    expect(inSidebar().queryByText("orders")).toBeNull();

    await user.keyboard("{Control>}n{/Control}");
    const search = await screen.findByRole("textbox", { name: "Ir a objeto" });
    await screen.findByText("order_total(id bigint)");
    await user.type(search, "orders");
    await user.keyboard("{Enter}");

    const row = await waitFor(() => {
      const found = document.querySelector(".sidebar [data-revealed]");
      expect(found?.textContent).toContain("orders");
      return found!;
    });
    expect(row.classList.contains("active")).toBe(true);
    expect((screen.getByPlaceholderText("Filtrar tablas…") as HTMLInputElement).value).toBe("");
  });

  it("abrir desde la búsqueda entre bases despliega la base y el schema de la tabla", async () => {
    billingSchema = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");

    await user.keyboard("{Control>}{Shift>}n{/Shift}{/Control}");
    await user.type(await screen.findByRole("textbox", { name: "Buscar en todas las bases" }), "invoice_l");
    await screen.findByText("invoice_lines");
    await user.keyboard("{Enter}");

    await waitFor(() => expect(document.querySelector(".sidebar [data-revealed]")?.textContent).toContain("invoice_lines"));
    expect(calls.some((c) => c.cmd === "list_relations" && c.args.id === "p1::erp_db" && c.args.schema === "billing")).toBe(true);
  });

  it("la portada va sin barra de pestañas aunque haya conexiones abiertas", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    expect(document.querySelector(".tabbar")).toBeNull();

    await user.click(inSidebar().getByText("dev_erp"));
    await screen.findByText("erp_db");
    expect(document.querySelector(".tabbar")).toBeNull();

    // Con una pestaña abierta aparece la barra, con su botón de editor nuevo.
    await user.click(screen.getAllByTitle("Nuevo editor SQL")[0]);
    await waitFor(() => expect(document.querySelector(".tabbar .new-sql")?.textContent?.trim()).toBe("SQL"));
  });

  it("la barra lateral se esconde y vuelve, con su botón o con Ctrl+B, y se recuerda", async () => {
    localStorage.removeItem("hyrax-sidebar-hidden");
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    const app = () => document.querySelector(".app")!;

    await user.click(screen.getByRole("button", { name: "Ocultar la barra lateral (Ctrl+B)" }));
    expect(app().classList.contains("no-sidebar")).toBe(true);
    expect(localStorage.getItem("hyrax-sidebar-hidden")).toBe("1");
    await user.click(screen.getByRole("button", { name: "Mostrar la barra lateral (Ctrl+B)" }));
    expect(app().classList.contains("no-sidebar")).toBe(false);

    await user.keyboard("{Control>}b{/Control}");
    expect(app().classList.contains("no-sidebar")).toBe(true);
    cleanup();
    render(<App />);
    expect(await screen.findByRole("button", { name: "Mostrar la barra lateral (Ctrl+B)" })).toBeTruthy();
    // Abrir una conexión desde la portada devuelve la barra: es donde se ve.
    await user.click(await screen.findByRole("button", { name: /^Conexiones\s*\d+$/ }));
    await user.click(within(document.querySelector(".tab-content") as HTMLElement).getByRole("button", { name: /dev_erp/ }));
    expect(app().classList.contains("no-sidebar")).toBe(false);
    localStorage.removeItem("hyrax-sidebar-hidden");
  });

  it("el filtro del árbol busca en toda la base abierta, sin desplegar schemas ni conectar a otras", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await user.click(await inSidebar().findByText("erp_db"));
    await inSidebar().findByText("orders");
    const box = screen.getByPlaceholderText("Filtrar tablas…");
    const connections = calls.filter((c) => c.cmd === "connect_profile").length;

    // «totals» no está entre lo cargado en el árbol: solo la encuentra la lectura de toda la base.
    await user.type(box, "tot");
    expect((await inSidebar().findAllByText("totals")).length).toBeGreaterThan(0);
    expect(inSidebar().queryByText("orders")).toBeNull();
    expect(inSidebar().queryByText("information_schema")).toBeNull();
    expect(inSidebar().queryByText(/order_total/)).toBeNull();

    await user.clear(box);
    await user.type(box, "zzz");
    expect((await inSidebar().findAllByText("Sin coincidencias")).length).toBeGreaterThan(0);
    expect(calls.filter((c) => c.cmd === "connect_profile").length).toBe(connections);

    await user.clear(box);
    expect(await inSidebar().findByText("orders")).toBeTruthy();
    expect(inSidebar().getAllByText("information_schema").length).toBeGreaterThan(0);
  });

  it("las tablas abiertas quedan en recientes, se pueden fijar como favoritas y abrirlas conecta si hace falta", async () => {
    const user = userEvent.setup();
    const first = render(<App />);
    await connectAndOpenOrders(user);
    const recent = await inSidebar().findByText("orders · public");
    expect(inSidebar().getByText("Recientes")).toBeTruthy();

    await user.click(within(recent.closest(".tree-row") as HTMLElement).getByTitle("Añadir a favoritos"));
    expect(inSidebar().getByText("Favoritos")).toBeTruthy();
    expect(inSidebar().queryByText("Recientes")).toBeNull();
    expect(JSON.parse(localStorage.getItem("hyrax-quick-access")!).favorites).toEqual([{ session: "p1::erp_db", schema: "public", table: "orders", kind: "table" }]);

    // Al reabrir la aplicación no hay sesiones: pulsar la favorita conecta, abre la tabla y la despliega.
    first.unmount();
    calls.length = 0;
    render(<App />);
    await user.click(await inSidebar().findByText("orders · public"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "connect_profile" && c.args.database === "erp_db")).toBe(true));
    await waitFor(() => expect(calls.some((c) => c.cmd === "table_data" && c.args.table === "orders")).toBe(true));
    await waitFor(() => expect(document.querySelector(".sidebar [data-revealed]")?.textContent).toContain("orders"));
  });

  it("al reabrir vuelven las pestañas y el SQL sin guardar, sin conectar hasta que se pide", async () => {
    const user = userEvent.setup();
    const first = render(<App />);
    await connectAndOpenOrders(user);
    await user.click(document.querySelector(".tabbar .new-sql") as HTMLElement);
    await waitFor(() => expect(document.querySelector(".cm-editor")).not.toBeNull());
    setEditor("SELECT 'sin guardar';", 0);
    await waitFor(() => expect(localStorage.getItem("hyrax-session")).toContain("sin guardar"));

    first.unmount();
    calls.length = 0;
    render(<App />);
    expect(await screen.findByText("SELECT 'sin guardar';")).toBeTruthy();
    expect(calls.some((c) => c.cmd === "connect_profile" || c.cmd === "table_data")).toBe(false);

    await user.click(screen.getAllByRole("button", { name: "Conectar y abrir" })[0]);
    await waitFor(() => expect(calls.some((c) => c.cmd === "connect_profile" && c.args.database === "erp_db")).toBe(true));
    // Las dos pestañas eran de la misma base: ambas quedan vivas, y el editor con su texto.
    await waitFor(() => expect(screen.queryAllByRole("button", { name: "Conectar y abrir" })).toHaveLength(0));
    await waitFor(() => expect(document.querySelector(".cm-content")?.textContent).toContain("sin guardar"));
  });

  it("con el historial desactivado el texto de los editores no se guarda", async () => {
    localStorage.setItem("hyrax-history-enabled", "off");
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);
    await user.click(document.querySelector(".tabbar .new-sql") as HTMLElement);
    await waitFor(() => expect(document.querySelector(".cm-editor")).not.toBeNull());
    setEditor("SELECT 'privado';", 0);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(localStorage.getItem("hyrax-session")).toContain("orders");
    expect(localStorage.getItem("hyrax-session")).not.toContain("privado");
    localStorage.removeItem("hyrax-history-enabled");
  });

  it("el pie de la barra lateral enseña los atajos y al pulsarlos abre la paleta", async () => {
    const user = userEvent.setup();
    render(<App />);
    const footer = await screen.findByRole("navigation", { name: "Atajos de teclado" });
    const goto = within(footer).getByRole("button", { name: /Ir a objeto/ }) as HTMLButtonElement;
    expect(goto.disabled).toBe(true);
    expect(goto.textContent).toContain("CtrlN");

    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await waitFor(() => expect(goto.disabled).toBe(false));
    await user.click(goto);
    expect(await screen.findByRole("textbox", { name: "Ir a objeto" })).toBeTruthy();
  });

  it("Ctrl+Mayús+N busca tablas en todas las bases, avisa de las que no se pudieron leer y conecta al abrir", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");

    await user.keyboard("{Control>}{Shift>}n{/Shift}{/Control}");
    const search = await screen.findByRole("textbox", { name: "Buscar en todas las bases" });
    await user.type(search, "invoice_l");
    expect(await screen.findByText("invoice_lines")).toBeTruthy();
    expect(screen.getByText(/erp_db · billing · vista/)).toBeTruthy();
    expect(await screen.findByText("No se pudo leer: postgres")).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "search_database_relations").map((c) => c.args.database).sort()).toEqual([
      "erp_db",
      "postgres",
    ]);
    expect(calls.some((c) => c.cmd === "connect_profile" && c.args.database === "erp_db")).toBe(false);

    await user.keyboard("{Enter}");
    await waitFor(() => expect(calls.some((c) => c.cmd === "connect_profile" && c.args.database === "erp_db")).toBe(true));
    await waitFor(() => {
      const open = calls.filter((c) => c.cmd === "table_data").pop();
      expect(open?.args).toMatchObject({ id: "p1::erp_db", schema: "billing", table: "invoice_lines" });
    });
  });

  it("la búsqueda entre bases reutiliza el índice al volver a abrirla", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");

    await user.keyboard("{Control>}{Shift>}n{/Shift}{/Control}");
    await screen.findByText("invoices");
    await user.keyboard("{Escape}");
    const reads = calls.filter((c) => c.cmd === "search_database_relations").length;
    await user.keyboard("{Control>}{Shift>}n{/Shift}{/Control}");
    await screen.findByText("invoices");
    expect(calls.filter((c) => c.cmd === "search_database_relations").length).toBe(reads);
  });

  it("Ctrl+Enter en la paleta abre el DDL y una función siempre abre su DDL", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");

    await user.keyboard("{Control>}n{/Control}");
    await user.type(await screen.findByRole("textbox", { name: "Ir a objeto" }), "order_total");
    await user.keyboard("{Enter}");
    await waitFor(() => {
      const ddl = calls.filter((c) => c.cmd === "object_ddl").pop();
      expect(ddl?.args).toMatchObject({ name: "order_total", kind: "function", oid: 3 });
    });
    expect(await screen.findByText(/DDL de public\.order_total/)).toBeTruthy();
  });

  it("Ctrl+Mayús+A abre la paleta de comandos y ejecuta uno", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");

    await user.keyboard("{Control>}{Shift>}a{/Shift}{/Control}");
    await user.type(await screen.findByRole("textbox", { name: "Comandos" }), "nuevo editor");
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Ejecutar todo")).toBeTruthy();
  });

  it("la estructura da color a cada tipo de dato según su familia", () => {
    expect(["bigint", "character varying(10)", "timestamp without time zone", "boolean", "jsonb", "text[]", "uuid", "double precision", "interval", "point"].map(typeFamily)).toEqual(["number", "text", "time", "bool", "json", "json", "id", "number", "time", "other"]);
  });

  it("la pestaña Estructura muestra FKs, referencias, índices y estadísticas", async () => {
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);
    await user.click(screen.getByText("Estructura"));

    expect(await screen.findByText("Claves foráneas (1)")).toBeTruthy();
    expect(screen.getByText("orders_total_fk")).toBeTruthy();
    expect(screen.getByText("public.totals (id)")).toBeTruthy();
    expect(screen.getByText("Referenciada por (1)")).toBeTruthy();
    expect(screen.getByText("public.order_items (order_id)")).toBeTruthy();
    expect(screen.getByText("Índices (1)")).toBeTruthy();
    expect(screen.getByText("monto")).toBeTruthy();
    expect(screen.getByText("16.0 KB")).toBeTruthy();
  });

  it("la pestaña DDL pide el DDL de la tabla", async () => {
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);
    await user.click(screen.getByText("DDL"));
    await waitFor(() => {
      const ddl = calls.filter((c) => c.cmd === "object_ddl").pop();
      expect(ddl?.args).toMatchObject({ schema: "public", name: "orders", kind: "table" });
    });
  });

  it("de una clave foránea se llega al registro relacionado con el filtro correcto", async () => {
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);

    await user.click(await screen.findByLabelText("Ir al registro relacionado de total"));
    await waitFor(() => {
      const open = calls.filter((c) => c.cmd === "table_data").pop();
      expect(open?.args.table).toBe("totals");
      expect(open?.args.filters).toEqual([{ column: "id", op: "equals", value: "10" }]);
    });
    expect(await screen.findByDisplayValue("=10")).toBeTruthy();
  });

  it("desde una fila se ve quién la referencia y se abre esa tabla filtrada", async () => {
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);
    await user.click(await screen.findByTitle(/Clic: seleccionar fila/));

    const select = await screen.findByLabelText("Ir a los registros que referencian esta fila");
    await user.selectOptions(select, "0");
    await waitFor(() => {
      const open = calls.filter((c) => c.cmd === "table_data").pop();
      expect(open?.args.table).toBe("order_items");
      expect(open?.args.filters).toEqual([{ column: "order_id", op: "equals", value: "1" }]);
    });
  });
});

describe("etapa 10: consola SQL", () => {
  async function openEditor(user: User) {
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(screen.getAllByTitle("Nuevo editor SQL")[0]);
    await screen.findByText("Ejecutar todo");
  }

  const lastSql = () =>
    String(calls.filter((c) => c.cmd === "run_sql").pop()?.args.sql);

  it("Ejecutar corre solo la sentencia donde está el cursor y Ejecutar todo corre el script", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openEditor(user);
    const script = "SELECT 1;\n\nSELECT 2;\nSELECT 3;";
    setEditor(script, script.indexOf("SELECT 2") + 3);

    await user.click(screen.getByText("Ejecutar"));
    await waitFor(() => expect(lastSql()).toBe("SELECT 2;"));

    await user.click(screen.getByText("Ejecutar todo"));
    await waitFor(() => expect(lastSql()).toBe(script));
  });

  it("los parámetros :nombre piden valores y se envían como literales escapados", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openEditor(user);
    setEditor("SELECT * FROM orders WHERE id = :id AND note = :note", 5);

    await user.click(screen.getByText("Ejecutar"));
    const id = await screen.findByLabelText(":id");
    await user.type(id, "7");
    await user.type(screen.getByLabelText(":note"), "O'Brien");
    await user.click(within(screen.getByRole("dialog", { name: "Parámetros" })).getByText("Ejecutar"));

    await waitFor(() => expect(lastSql()).toBe("SELECT * FROM orders WHERE id = '7' AND note = 'O''Brien'"));
  });

  it("cancelar el diálogo de parámetros no ejecuta nada", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openEditor(user);
    setEditor("SELECT :x", 3);
    const before = calls.filter((c) => c.cmd === "run_sql").length;

    await user.click(screen.getByText("Ejecutar"));
    await screen.findByLabelText(":x");
    await user.click(screen.getByText("Cancelar"));
    expect(calls.filter((c) => c.cmd === "run_sql").length).toBe(before);
  });

  it("Explicar con JSON muestra el plan en árbol y resalta el nodo más costoso", async () => {
    planJson = true;
    const user = userEvent.setup();
    render(<App />);
    await openEditor(user);
    await user.click(screen.getByText("Explicar"));

    expect((await screen.findAllByText("Seq Scan en orders")).length).toBeGreaterThan(0);
    expect(screen.getByText("Index Scan en customers con customers_pkey")).toBeTruthy();
    const worst = await screen.findByText(/Nodo más costoso:/);
    expect(worst.textContent).toContain("Seq Scan en orders");
    expect(document.querySelector(".plan-node.hot")).not.toBeNull();
  });

  it("abre un script .sql en el editor y lo guarda con el nombre elegido", async () => {
    openedFile = { path: "C:/scripts/reporte.sql", name: "reporte.sql", content: "SELECT 42;" };
    const user = userEvent.setup();
    render(<App />);
    await openEditor(user);

    await user.click(screen.getByText("Abrir…"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "open_text_file")).toBe(true));
    await waitFor(() => {
      const view = EditorView.findFromDOM(document.querySelector(".cm-editor") as HTMLElement)!;
      expect(view.state.doc.toString()).toBe("SELECT 42;");
    });
    expect(screen.getAllByText("reporte.sql").length).toBeGreaterThan(0);

    await user.click(screen.getByText("Guardar"));
    await waitFor(() => {
      const save = calls.filter((c) => c.cmd === "save_text_file").pop();
      expect(save?.args).toMatchObject({ content: "SELECT 42;", defaultName: "reporte.sql", path: "C:/scripts/reporte.sql" });
    });
  });
});

describe("etapa 11: datos avanzados", () => {
  it("la vista de fila muestra el JSON con formato y deja editar hacia los cambios pendientes", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);
    await user.click(await screen.findByTitle(/Clic: seleccionar fila/));
    await user.click(await screen.findByText("Ver fila"));

    const meta = (await screen.findByLabelText(/^meta/)) as HTMLTextAreaElement;
    expect(meta.value).toBe('{\n  "a": {\n    "b": 2\n  }\n}');
    expect(screen.getByText("JSON")).toBeTruthy();
    expect((screen.getByLabelText(/^id/) as HTMLTextAreaElement).readOnly).toBe(true);

    await user.click(within(screen.getByRole("dialog", { name: "Fila como formulario" })).getByTitle("Cerrar"));
    expect(screen.queryByRole("dialog", { name: "Fila como formulario" })).toBeNull();
  });

  it("en modo edición la vista de fila añade el cambio a los pendientes", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);
    await user.click(await screen.findByText("Editar datos"));
    await user.click(await screen.findByTitle(/Clic: seleccionar fila/));
    await user.click(await screen.findByText("Ver fila"));

    const total = (await screen.findByLabelText(/^total/)) as HTMLTextAreaElement;
    await user.clear(total);
    await user.type(total, "99");
    await user.click(screen.getByText("Añadir a cambios pendientes"));

    expect(await screen.findByText("1 cambio pendiente")).toBeTruthy();
  });

  it("importar: asigna columnas por nombre, ensaya con ROLLBACK e importa", async () => {
    readOnlyState = false;
    openedFile = { path: "C:/datos/pedidos.csv", name: "pedidos.csv", content: "id;total;nota\n1;10;x\n2;;y\n" };
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);

    await user.click(screen.getByText("Importar…"));
    await user.click(await screen.findByText("Elegir archivo…"));
    expect(await screen.findByText(/2 filas · 3 columnas/)).toBeTruthy();
    expect((screen.getByLabelText("Origen de id") as HTMLSelectElement).value).toBe("0");
    expect((screen.getByLabelText("Origen de total") as HTMLSelectElement).value).toBe("1");
    expect((screen.getByLabelText("Origen de meta") as HTMLSelectElement).value).toBe("");

    await user.click(screen.getByText("Ensayar (ROLLBACK)"));
    await screen.findByText(/Ensayo correcto: se insertarían 2 filas/);
    const dry = calls.filter((c) => c.cmd === "import_rows").pop();
    expect(dry?.args).toMatchObject({
      schema: "public",
      table: "orders",
      columns: ["id", "total"],
      rows: [["1", "10"], ["2", null]],
      dryRun: true,
    });

    await user.click(screen.getByText("Importar 2 filas"));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "import_rows").pop()?.args.dryRun).toBe(false));
    expect(await screen.findByText(/Se importaron 2 filas en una sola transacción/)).toBeTruthy();
  });

  it("importar muestra el error del servidor con el número de fila", async () => {
    readOnlyState = false;
    importError = "Fila 2: ERROR: invalid input syntax for type integer\nNo se importó nada.";
    openedFile = { path: "C:/datos/p.json", name: "p.json", content: '[{"id":1,"total":"x"},{"id":2}]' };
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);

    await user.click(screen.getByText("Importar…"));
    await user.click(await screen.findByText("Elegir archivo…"));
    await user.click(await screen.findByText("Ensayar (ROLLBACK)"));
    expect(await screen.findByText(/Fila 2: ERROR/)).toBeTruthy();
  });

  it("importar exige escritura habilitada", async () => {
    openedFile = { path: "C:/datos/p.csv", name: "p.csv", content: "id\n1\n" };
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);
    await user.click(screen.getByText("Importar…"));
    await user.click(await screen.findByText("Elegir archivo…"));
    await screen.findByText(/solo lectura: habilita la escritura para ensayar o importar/);
    expect((screen.getByText("Ensayar (ROLLBACK)") as HTMLButtonElement).disabled).toBe(true);
  });

  it("fijar dos resultados y compararlos muestra añadidas, eliminadas y modificadas", async () => {
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);

    await user.click(screen.getByText("Fijar"));
    await screen.findByText(/Resultado fijado/);
    await user.click(screen.getByText("Fijar"));
    await user.click(await screen.findByText(/Comparar \(2\)/));

    expect(await screen.findByText("Comparar resultados")).toBeTruthy();
    expect(screen.getByText(/1 iguales/)).toBeTruthy();
    expect(screen.getByText(/0 añadidas/)).toBeTruthy();
  });

  it("la edición sigue disponible con filtros activos y los cambios pendientes sobreviven al filtro", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    await connectAndOpenOrders(user);

    await user.type(await screen.findByLabelText("Filtrar total"), ">5");
    await waitFor(() => {
      const last = calls.filter((c) => c.cmd === "table_data").pop();
      expect(last?.args.filters).toEqual([{ column: "total", op: "gt", value: "5" }]);
    });
    const edit = screen.getByText("Editar datos").closest("button") as HTMLButtonElement;
    expect(edit.disabled).toBe(false);
    await user.click(edit);

    await user.dblClick(await screen.findByText("10"));
    const input = await screen.findByLabelText("Editar celda");
    await user.clear(input);
    await user.type(input, "11{Enter}");
    expect(await screen.findByText("1 cambio pendiente")).toBeTruthy();

    await user.click(screen.getByText(/Limpiar filtros/));
    await waitFor(() => {
      const last = calls.filter((c) => c.cmd === "table_data").pop();
      expect(last?.args.filters).toEqual([]);
    });
    expect(screen.getByText("1 cambio pendiente")).toBeTruthy();
  });

  it("la rejilla virtualizada solo dibuja las filas visibles de un resultado grande", async () => {
    const user = userEvent.setup();
    const { default: ResultGrid } = await import("./components/ResultGrid");
    const rows = Array.from({ length: 5000 }, (_, i) => [String(i + 1), `fila ${i + 1}`]);
    render(
      <ResultGrid
        result={{ columns: ["id", "texto"], rows, totalRows: 5000, truncated: false, totalIsLowerBound: false, affected: null }}
      />,
    );
    const rendered = document.querySelectorAll("tbody tr:not(.spacer-row)").length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(120);
    expect(document.querySelector(".spacer-row")).not.toBeNull();
    expect(screen.queryByText("fila 4000")).toBeNull();
    void user;
  });

  it("un resultado pequeño no se virtualiza", async () => {
    const { default: ResultGrid } = await import("./components/ResultGrid");
    const rows = Array.from({ length: 50 }, (_, i) => [String(i + 1)]);
    render(
      <ResultGrid
        result={{ columns: ["id"], rows, totalRows: 50, truncated: false, totalIsLowerBound: false, affected: null }}
      />,
    );
    expect(document.querySelectorAll("tbody tr").length).toBe(50);
    expect(document.querySelector(".spacer-row")).toBeNull();
  });

  it("el tirador de la cabecera estira la columna y el doble clic la ajusta al contenido", async () => {
    const { default: ResultGrid } = await import("./components/ResultGrid");
    const make = (v: string) => ({
      columns: ["id", "texto"],
      rows: [["1", v]],
      totalRows: 1,
      truncated: false,
      totalIsLowerBound: false,
      affected: null,
    });
    const { rerender } = render(<ResultGrid result={make("corto")} />);
    const handles = () => document.querySelectorAll<HTMLElement>(".col-resizer");
    const widthOf = (i: number) => document.querySelectorAll<HTMLElement>("colgroup col")[i + 1].style.width;
    expect(document.querySelector("colgroup")).toBeNull();

    fireEvent.mouseDown(handles()[1], { clientX: 100 });
    fireEvent.mouseMove(window, { clientX: 300 });
    fireEvent.mouseUp(window);
    expect(widthOf(1)).toBe("320px");
    expect(document.querySelector(".grid.sized")).not.toBeNull();

    fireEvent.doubleClick(handles()[1]);
    expect(widthOf(1)).toBe("95px");

    // Otro resultado reinicia los anchos.
    rerender(<ResultGrid result={make("otro")} />);
    expect(document.querySelector("colgroup")).toBeNull();
  });

  it("el ancho de una columna nunca baja del mínimo", async () => {
    const { clampWidth, MIN_COL_WIDTH, MAX_COL_WIDTH } = await import("./components/ResultGrid");
    expect(clampWidth(-20)).toBe(MIN_COL_WIDTH);
    expect(clampWidth(99999)).toBe(MAX_COL_WIDTH);
    expect(clampWidth(200.4)).toBe(200);
  });
});

describe("menú contextual y eliminar", () => {
  async function showOrders(user: User) {
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(await screen.findByText("erp_db"));
    return screen.findByText("orders");
  }

  const dialog = () => screen.getByRole("dialog", { name: "Confirmar eliminación" });
  const dropButton = () => within(dialog()).getByRole("button", { name: "Eliminar" }) as HTMLButtonElement;

  it("clic derecho en una tabla ofrece las acciones, y Escape cierra el menú", async () => {
    const user = userEvent.setup();
    render(<App />);
    fireEvent.contextMenu(await showOrders(user));

    const menu = await screen.findByRole("menu");
    const labels = within(menu).getAllByRole("menuitem").map((i) => i.textContent?.trim());
    expect(labels).toEqual([
      "Abrir datos",
      "Ver DDL",
      "Modificar tabla…",
      "Diagrama ER de esta tabla",
      "Comparar con otra tabla…",
      "Nueva consulta SELECT",
      "Copiar nombre",
      "Añadir a favoritos",
      "Eliminar tabla…",
    ]);

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("«Comparar con otra tabla…» compara las tablas completas con la clave primaria por defecto", async () => {
    extraTable = true;
    const user = userEvent.setup();
    render(<App />);
    fireEvent.contextMenu(await showOrders(user));
    await user.click(await screen.findByRole("menuitem", { name: /Comparar con otra tabla/ }));

    const cmp = await screen.findByRole("dialog", { name: "Comparar tablas completas" });
    // la clave por defecto es la primaria de la tabla de origen
    const id = await within(cmp).findByRole("checkbox", { name: "id" });
    await waitFor(() => expect((id as HTMLInputElement).checked).toBe(true));
    expect((within(cmp).getByRole("checkbox", { name: "total" }) as HTMLInputElement).checked).toBe(false);
    // origen y destino son la misma tabla hasta que se elija otra
    expect(within(cmp).getByRole("button", { name: /Comparar$/ })).toHaveProperty("disabled", true);
    await waitFor(() => expect((within(cmp).getAllByRole("combobox")[2] as HTMLSelectElement).options.length).toBeGreaterThan(1));
    await user.selectOptions(within(cmp).getAllByRole("combobox")[2], "customers");
    await user.click(within(cmp).getByRole("button", { name: /Comparar$/ }));

    expect(await within(cmp).findByText(/Filas leídas: 8 en A y 9 en B/)).toBeTruthy();
    expect(within(cmp).getByText(/meta \(solo A\)/)).toBeTruthy();
    const call = calls.find((c) => c.cmd === "compare_tables");
    expect(call?.args).toMatchObject({ sourceSchema: "public", sourceTable: "orders", targetTable: "customers", keyColumns: ["id"] });
  });

  it("«Nueva consulta SELECT» abre un editor con la consulta lista", async () => {
    const user = userEvent.setup();
    render(<App />);
    fireEvent.contextMenu(await showOrders(user));
    await user.click(await screen.findByRole("menuitem", { name: /Nueva consulta SELECT/ }));

    await screen.findByText("Ejecutar todo");
    const view = EditorView.findFromDOM(document.querySelector(".cm-editor") as HTMLElement)!;
    expect(view.state.doc.toString()).toBe('SELECT *\nFROM "public"."orders"\nLIMIT 100;');
  });

  it("eliminar una tabla exige habilitar la escritura y escribir su nombre exacto", async () => {
    const user = userEvent.setup();
    render(<App />);
    fireEvent.contextMenu(await showOrders(user));
    await user.click(await screen.findByRole("menuitem", { name: /Eliminar tabla/ }));

    expect(dropButton().disabled).toBe(true);
    expect(within(dialog()).getByText(/La escritura está deshabilitada/)).toBeTruthy();
    expect(within(dialog()).getByText('DROP TABLE "public"."orders";')).toBeTruthy();

    await user.click(within(dialog()).getByText("Habilitar escritura"));
    await waitFor(() => expect(within(dialog()).queryByText(/La escritura está deshabilitada/)).toBeNull());
    expect(dropButton().disabled).toBe(true);

    const input = within(dialog()).getByLabelText("Escribe el nombre para confirmar");
    await user.type(input, "Orders");
    expect(dropButton().disabled).toBe(true);
    await user.clear(input);
    await user.type(input, "orders");
    expect(dropButton().disabled).toBe(false);

    const before = calls.filter((c) => c.cmd === "list_relations").length;
    await user.click(dropButton());
    await waitFor(() => {
      const drop = calls.filter((c) => c.cmd === "drop_object").pop();
      expect(drop?.args).toEqual({
        id: "p1::erp_db",
        schema: "public",
        name: "orders",
        kind: "table",
        cascade: false,
        confirm: "orders",
      });
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Confirmar eliminación" })).toBeNull());
    expect(calls.filter((c) => c.cmd === "list_relations").length).toBeGreaterThan(before);
  });

  it("CASCADE se pide aparte y se ve en el SQL antes de ejecutar", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    fireEvent.contextMenu(await showOrders(user));
    await user.click(await screen.findByRole("menuitem", { name: /Eliminar tabla/ }));

    await user.click(within(dialog()).getByRole("checkbox"));
    expect(within(dialog()).getByText('DROP TABLE "public"."orders" CASCADE;')).toBeTruthy();
    await user.type(within(dialog()).getByLabelText("Escribe el nombre para confirmar"), "orders");
    await user.click(dropButton());
    await waitFor(() => expect(calls.filter((c) => c.cmd === "drop_object").pop()?.args.cascade).toBe(true));
  });

  it("si el servidor rechaza la eliminación, el diálogo sigue abierto con el error", async () => {
    readOnlyState = false;
    dropError = 'ERROR: cannot drop table orders because other objects depend on it';
    const user = userEvent.setup();
    render(<App />);
    fireEvent.contextMenu(await showOrders(user));
    await user.click(await screen.findByRole("menuitem", { name: /Eliminar tabla/ }));
    await user.type(within(dialog()).getByLabelText("Escribe el nombre para confirmar"), "orders");
    await user.click(dropButton());

    expect(await within(dialog()).findByText(/other objects depend on it/)).toBeTruthy();
    expect(dropButton().disabled).toBe(false);
  });

  it("dar acceso a la IA pide nivel, duración y alias, y se puede revocar", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(inSidebar().getAllByTitle("Acceso para IA")[1]);
    const dlg = await screen.findByRole("dialog", { name: "Acceso para IA" });
    expect(within(dlg).getByText(/pasa por el proveedor del modelo/)).toBeTruthy();
    await user.selectOptions(within(dlg).getByLabelText("Nivel de acceso"), "structure");
    await user.selectOptions(within(dlg).getByLabelText("Duración del acceso"), "30");
    await user.clear(within(dlg).getByLabelText("Alias para la IA"));
    await user.type(within(dlg).getByLabelText("Alias para la IA"), "erp");
    await user.click(within(dlg).getByRole("button", { name: "Dar acceso" }));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "mcp_grant").pop()?.args).toEqual({ id: "p1", level: "structure", minutes: 30, alias: "erp", confirm: null, database: "postgres" }));
    expect(await within(dlg).findByText(/Acceso activo/)).toBeTruthy();
    expect(within(dlg).getByText("SELECT 1")).toBeTruthy();
    await user.click(within(dlg).getByRole("button", { name: "Revocar acceso" }));
    await waitFor(() => expect(calls.some((c) => c.cmd === "mcp_revoke")).toBe(true));
    expect(await within(dlg).findByRole("button", { name: "Dar acceso" })).toBeTruthy();
  });

  it("el acceso para la IA comparte la base que tienes abierta, no la del perfil", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await user.click(await screen.findByText("erp_db"));
    await screen.findByText("orders");
    await user.click(inSidebar().getAllByTitle("Acceso para IA")[1]);
    const dlg = await screen.findByRole("dialog", { name: "Acceso para IA" });
    const select = within(dlg).getByLabelText("Base de datos para la IA") as HTMLSelectElement;
    expect(select.value).toBe("erp_db");
    expect([...select.options].map((o) => o.value).sort()).toEqual(["erp_db", "postgres"]);
    await user.click(within(dlg).getByRole("button", { name: "Dar acceso" }));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "mcp_grant").pop()?.args).toMatchObject({ id: "p1", database: "erp_db" }));
  });

  it("una conexión de Redis también tiene el candado de acceso para la IA", async () => {
    withRedisProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("redis_demo");
    const locks = inSidebar().getAllByTitle("Acceso para IA");
    // Cabecera + la de la conexión de PostgreSQL + la de Redis.
    expect(locks.length).toBe(3);
    await user.click(locks[locks.length - 1]);
    const dlg = await screen.findByRole("dialog", { name: "Acceso para IA" });
    expect(within(dlg).getByLabelText("Nivel de acceso")).toBeTruthy();
  });

  it("los datos sensibles se ocultan salvo que se marque el interruptor", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(inSidebar().getAllByTitle("Acceso para IA")[1]);
    const dlg = await screen.findByRole("dialog", { name: "Acceso para IA" });
    const box = within(dlg).getByRole("checkbox", { name: /Mostrar datos sensibles/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    await user.click(box);
    expect(within(dlg).getByRole("alert").textContent).toContain("proveedor del modelo");
    await user.click(within(dlg).getByRole("button", { name: "Dar acceso" }));
    await waitFor(() => expect(calls.find((c) => c.cmd === "mcp_grant")?.args.showSensitive).toBe(true));
  });

  it("al dar acceso avisa si el usuario de la base puede escribir", async () => {
    writableTables = 12;
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(inSidebar().getAllByTitle("Acceso para IA")[1]);
    const dlg = await screen.findByRole("dialog", { name: "Acceso para IA" });
    await user.click(within(dlg).getByRole("button", { name: "Dar acceso" }));
    expect(await within(dlg).findByText(/tablas con escritura: 12/)).toBeTruthy();
    expect(calls.find((c) => c.cmd === "mcp_write_access")?.args).toEqual({ id: "p1" });
  });

  it("para limitar la IA a un schema escribe el SQL del usuario sin ejecutar nada", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(inSidebar().getAllByTitle("Acceso para IA")[1]);
    const dlg = await screen.findByRole("dialog", { name: "Acceso para IA" });
    await user.click(within(dlg).getByRole("button", { name: "Limitar la IA a algunos schemas" }));
    const before = calls.length;
    await user.click(await within(dlg).findByRole("checkbox", { name: "public" }));
    const sql = within(dlg).getByLabelText("SQL del usuario limitado").textContent!;
    expect(sql).toContain('GRANT SELECT ON ALL TABLES IN SCHEMA "public" TO "hyrax_ai";');
    expect(calls.slice(before).map((c) => c.cmd)).not.toContain("run_sql");
  });

  it("en producción dar acceso a la IA exige escribir el nombre de la conexión", async () => {
    productionProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(inSidebar().getAllByTitle("Acceso para IA")[1]);
    const dlg = await screen.findByRole("dialog", { name: "Acceso para IA" });
    expect(within(dlg).getByText(/Es una conexión de producción/)).toBeTruthy();
    const give = within(dlg).getByRole("button", { name: "Dar acceso" }) as HTMLButtonElement;
    expect(give.disabled).toBe(true);
    await user.type(within(dlg).getByLabelText("Escribe el nombre de la conexión para confirmar"), "dev_erp");
    expect(give.disabled).toBe(false);
    await user.click(give);
    await waitFor(() => expect(calls.filter((c) => c.cmd === "mcp_grant").pop()?.args).toMatchObject({ id: "p1", level: "data", confirm: "dev_erp" }));
  });

  it("en producción, si la cuenta puede escribir pide una confirmación antes de dar acceso a la IA", async () => {
    productionProfile = true;
    needsConsent = true;
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(inSidebar().getAllByTitle("Acceso para IA")[1]);
    const dlg = await screen.findByRole("dialog", { name: "Acceso para IA" });
    await user.type(within(dlg).getByLabelText("Escribe el nombre de la conexión para confirmar"), "dev_erp");
    const give = within(dlg).getByRole("button", { name: "Dar acceso" }) as HTMLButtonElement;
    await user.click(give);
    expect(await within(dlg).findByText(/puede escribir en producción/)).toBeTruthy();
    expect(calls.some((c) => c.cmd === "mcp_grant")).toBe(false);
    expect(give.disabled).toBe(true);
    await user.click(within(dlg).getByRole("checkbox", { name: /Entiendo el riesgo/ }));
    await user.click(give);
    await waitFor(() => expect(calls.filter((c) => c.cmd === "mcp_grant").pop()?.args).toMatchObject({ confirm: "dev_erp", acceptWrites: true }));
  });

  it("el panel de acceso para IA muestra el comando de registro y el estado de cada conexión, y abre su configuración", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(screen.getAllByRole("button", { name: "Acceso para IA" })[0]);
    const panel = await screen.findByRole("dialog", { name: "Acceso para IA" });
    expect((await within(panel).findByLabelText("Comando para registrar el servidor MCP")).textContent).toBe('claude mcp add hyrax --scope user -- "C:\Hyrax\hyrax-mcp.exe"');
    expect(within(panel).getByText("Apagado")).toBeTruthy();
    await user.click(within(panel).getByRole("button", { name: "Configurar el acceso de dev_erp" }));
    expect((await screen.findAllByRole("dialog", { name: "Acceso para IA" })).length).toBe(2);
  });

  it("el panel de acceso para IA muestra los accesos activos y permite revocarlos", async () => {
    aiGrants = [{ id: "p1", alias: "erp", level: "data", production: false, engine: "postgres", secondsLeft: 1800 }];
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(screen.getAllByRole("button", { name: "Acceso para IA" })[0]);
    const panel = await screen.findByRole("dialog", { name: "Acceso para IA" });
    expect(await within(panel).findByText("Estructura y datos")).toBeTruthy();
    await user.click(within(panel).getByRole("button", { name: "Revocar el acceso de dev_erp" }));
    await waitFor(() => expect(calls.some((c) => c.cmd === "mcp_revoke" && (c.args as { id: string }).id === "p1")).toBe(true));
    expect(await within(panel).findByText("Apagado")).toBeTruthy();
  });

  it("en producción no se ofrece eliminar tablas ni bases de datos", async () => {
    productionProfile = true;
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    fireEvent.contextMenu(await showOrders(user));
    expect(await screen.findByRole("menuitem", { name: /Copiar nombre/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Eliminar tabla/ })).toBeNull();
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.contextMenu(await screen.findByText("erp_db"));
    expect(await screen.findByRole("menuitem", { name: /Copiar nombre/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Eliminar base de datos/ })).toBeNull();
    expect(calls.some((c) => c.cmd === "drop_object" || c.cmd === "drop_database")).toBe(false);
  });

  it("eliminar una base de datos pide el nombre y la saca del árbol", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    fireEvent.contextMenu(await screen.findByText("erp_db"));
    await user.click(await screen.findByRole("menuitem", { name: /Eliminar base de datos/ }));

    expect(within(dialog()).getByText('DROP DATABASE "erp_db";')).toBeTruthy();
    expect(dropButton().disabled).toBe(true);
    await user.type(within(dialog()).getByLabelText("Escribe el nombre para confirmar"), "erp_db");
    await user.click(dropButton());

    await waitFor(() => {
      const drop = calls.filter((c) => c.cmd === "drop_database").pop();
      expect(drop?.args).toEqual({ id: "p1", database: "erp_db", force: false, confirm: "erp_db" });
    });
    await waitFor(() => expect(screen.queryByText("erp_db")).toBeNull());
    expect(await screen.findByText("Base de datos erp_db eliminada.")).toBeTruthy();
  });

  it("eliminar una tabla cierra sus pestañas abiertas", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    const orders = await showOrders(user);
    await user.dblClick(orders);
    await screen.findByText("Contar exacto");
    fireEvent.contextMenu(screen.getAllByText("orders")[0]);
    await user.click(await screen.findByRole("menuitem", { name: /Eliminar tabla/ }));
    await user.type(within(dialog()).getByLabelText("Escribe el nombre para confirmar"), "orders");
    await user.click(dropButton());

    await waitFor(() => expect(screen.queryByText("Contar exacto")).toBeNull());
  });
});

describe("borrar conexiones y contraseñas guardadas", () => {
  const openReset = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.keyboard("{Control>}{Shift>}a{/Shift}{/Control}");
    await user.type(await screen.findByRole("textbox", { name: "Comandos" }), "borrar conexiones");
    await user.keyboard("{Enter}");
    return await screen.findByRole("dialog", { name: "Borrar datos guardados" });
  };

  it("exige escribir BORRAR y luego deja la lista de conexiones vacía", async () => {
    const user = userEvent.setup();
    localStorage.setItem("hyrax-history:p1", JSON.stringify([{ sql: "select 1", at: 1, ms: 1, ok: true }]));
    render(<App />);
    await inSidebar().findByText("dev_erp");

    const dialog = await openReset(user);
    const confirm = within(dialog).getByRole("button", { name: "Borrar todo" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(calls.some((c) => c.cmd === "reset_app_data")).toBe(false);

    await user.type(within(dialog).getByRole("textbox", { name: "Escribe BORRAR para confirmar" }), "borrar");
    expect(confirm.disabled).toBe(true); // es sensible a mayúsculas

    await user.clear(within(dialog).getByRole("textbox", { name: "Escribe BORRAR para confirmar" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Escribe BORRAR para confirmar" }), "BORRAR");
    expect(confirm.disabled).toBe(false);
    await user.click(confirm);

    await waitFor(() => expect(calls.find((c) => c.cmd === "reset_app_data")?.args).toEqual({ confirm: "BORRAR" }));
    await waitFor(() => expect(inSidebar().queryByText("dev_erp")).toBeNull());
    expect(screen.queryByRole("dialog", { name: "Borrar datos guardados" })).toBeNull();
    expect(localStorage.getItem("hyrax-history:p1")).toBeNull();
  });

  it("conserva el historial si se desmarca la opción, y cancelar no borra nada", async () => {
    const user = userEvent.setup();
    localStorage.setItem("hyrax-history:p1", JSON.stringify([{ sql: "select 1", at: 1, ms: 1, ok: true }]));
    render(<App />);
    await inSidebar().findByText("dev_erp");

    let dialog = await openReset(user);
    await user.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    expect(calls.some((c) => c.cmd === "reset_app_data")).toBe(false);
    expect(inSidebar().getByText("dev_erp")).toBeTruthy();

    dialog = await openReset(user);
    await user.click(within(dialog).getByRole("checkbox"));
    await user.type(within(dialog).getByRole("textbox", { name: "Escribe BORRAR para confirmar" }), "BORRAR");
    await user.click(within(dialog).getByRole("button", { name: "Borrar todo" }));
    await waitFor(() => expect(inSidebar().queryByText("dev_erp")).toBeNull());
    expect(localStorage.getItem("hyrax-history:p1")).not.toBeNull();
    localStorage.removeItem("hyrax-history:p1");
  });
});

describe("conexión por motor", () => {
  const openNew = async (user: ReturnType<typeof userEvent.setup>) => {
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(screen.getByTitle("Nueva conexión"));
    return await screen.findByRole("radiogroup", { name: "Motor" });
  };

  it("al crear se elige la categoría y el motor; PostgreSQL es el predeterminado y MongoDB cambia los campos", async () => {
    const user = userEvent.setup();
    const picker = await openNew(user);
    const categories = screen.getByRole("radiogroup", { name: "Categoría" });
    expect(within(categories).getByRole("radio", { name: "Relacional" }).getAttribute("aria-checked")).toBe("true");
    expect(within(picker).getByRole("radio", { name: "PostgreSQL" }).getAttribute("aria-checked")).toBe("true");
    // Dentro de una categoría solo se ofrecen sus motores.
    expect(within(picker).queryByRole("radio", { name: "MongoDB" })).toBeNull();
    expect(screen.getByText("Conectar por un túnel SSH")).toBeTruthy();

    await user.click(within(categories).getByRole("radio", { name: "Documentos" }));
    expect(within(categories).getByRole("radio", { name: "Documentos" }).getAttribute("aria-checked")).toBe("true");
    const documents = screen.getByRole("radiogroup", { name: "Motor" });
    expect(within(documents).queryByRole("radio", { name: "PostgreSQL" })).toBeNull();
    expect(within(documents).getByRole("radio", { name: "MongoDB" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Base de autenticación")).toBeTruthy();
    expect(screen.getByText("Base de datos (opcional)")).toBeTruthy();
    expect(screen.queryByText("Conectar por un túnel SSH")).toBeNull();
    expect((screen.getByLabelText(/^Puerto/) as HTMLInputElement).value).toBe("27017");
  });

  it("pegar una cadena mongodb+srv avisa de que no está soportada", async () => {
    const user = userEvent.setup();
    await openNew(user);
    const box = screen.getByPlaceholderText(/postgresql:\/\/usuario:clave@host:5432/);
    fireEvent.paste(box, { clipboardData: { getData: () => "mongodb+srv://ana:s3@c.example.net/ventas" } });
    expect(await screen.findByText(/mongodb\+srv:\/\/ no están soportadas/)).toBeTruthy();
  });

  it("pegar una cadena mongodb cambia el motor y rellena los campos; Probar y Guardar mandan engine mongodb", async () => {
    const user = userEvent.setup();
    await openNew(user);
    const box = screen.getByPlaceholderText(/postgresql:\/\/usuario:clave@host:5432/);
    fireEvent.paste(box, {
      clipboardData: { getData: () => "mongodb://ana:s3@mongo.example.com:27017/ventas?authSource=admin&tls=true" },
    });

    expect(await screen.findByText(/Cadena aplicada\./)).toBeTruthy();
    expect(within(screen.getByRole("radiogroup", { name: "Motor" })).getByRole("radio", { name: "MongoDB" }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByLabelText("Host") as HTMLInputElement).value).toBe("mongo.example.com");

    await user.click(screen.getByText("Probar"));
    expect(await screen.findByText("MongoDB 8.0.3")).toBeTruthy();
    const tested = calls.filter((c) => c.cmd === "test_connection").pop();
    expect(tested?.args.profile).toMatchObject({
      engine: "mongodb",
      host: "mongo.example.com",
      user: "ana",
      sslMode: "verify",
      mongo: { authSource: "admin" },
    });

    await user.click(screen.getByText("Guardar"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "save_profile")).toBe(true));
    const saved = calls.filter((c) => c.cmd === "save_profile").pop();
    expect(saved?.args.profile).toMatchObject({ engine: "mongodb", database: "ventas" });
  });

  it("al editar una conexión no se puede cambiar el motor ni pegar una cadena de otro", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.hover(inSidebar().getByText("dev_erp"));
    await user.click(screen.getByTitle("Editar"));
    await screen.findByText("Editar conexión");
    expect(screen.queryByRole("radiogroup", { name: "Motor" })).toBeNull();

    fireEvent.paste(screen.getByPlaceholderText(/postgresql:\/\/usuario:clave@host:5432/), {
      clipboardData: { getData: () => "mongodb://h/db" },
    });
    expect(await screen.findByText(/es de PostgreSQL; la cadena es de otro motor/)).toBeTruthy();
  });
});

describe("Redis", () => {
  const openRedis = async (user: ReturnType<typeof userEvent.setup>) => {
    withRedisProfile = true;
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(inSidebar().getByText("redis_demo"));
    await inSidebar().findByText("db0");
  };
  const openServerMenu = async (user: ReturnType<typeof userEvent.setup>, item: string) => {
    await user.click(inSidebar().getByTitle("Más acciones"));
    await user.click(await screen.findByRole("menuitem", { name: item }));
  };
  const openKey = async (user: ReturnType<typeof userEvent.setup>, key: string) => {
    if (!inSidebar().queryByText(key.split(":")[0])) await user.click(inSidebar().getByText("db0"));
    // Las claves con «:» cuelgan de carpetas: se abren las que hagan falta y se pulsa la hoja.
    const parts = key.split(":");
    for (const folder of parts.slice(0, -1)) {
      const row = await inSidebar().findByText(folder);
      if (!inSidebar().queryByTitle(key)) await user.click(row);
    }
    await user.click(parts.length > 1 ? await inSidebar().findByTitle(key) : await inSidebar().findByText(key));
  };
  const enableWriting = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", { name: /Solo lectura/ }));
    await user.click(screen.getByRole("button", { name: "Habilitar escritura" }));
    await waitFor(() => expect(calls.some((c) => c.cmd === "kv_set_read_only" && c.args.enabled === false)).toBe(true));
  };

  it("conecta con kv_connect, lista las bases con su número de claves y las claves de la base abierta", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    expect(calls.filter((c) => c.cmd === "kv_connect").pop()?.args).toEqual({ id: "r1" });
    // Solo se ven las bases con claves (más la inicial); el resto se muestra bajo demanda.
    expect(inSidebar().getByText("db0")).toBeTruthy();
    expect(inSidebar().queryByText("db1")).toBeNull();
    await user.click(inSidebar().getByText(/Mostrar bases vacías \(2\)/));
    expect(inSidebar().getByText("db1")).toBeTruthy();

    await user.click(inSidebar().getByText("db0"));
    // «user:1» cuelga de la carpeta «user» (con su contador); las demás claves quedan en la raíz.
    for (const key of ["user", "greeting", "config"]) expect(await inSidebar().findByText(key)).toBeTruthy();
    expect(inSidebar().queryByTitle("user:1")).toBeNull();
    await user.click(inSidebar().getByText("user"));
    expect(await inSidebar().findByTitle("user:1")).toBeTruthy();
    const scan = calls.filter((c) => c.cmd === "kv_scan").pop()?.args;
    expect(scan).toMatchObject({ id: "r1", db: 0, cursor: "0", pattern: "", kind: null });
    // Redis no ofrece nada de SQL: ni «Nuevo editor SQL» ni el botón de la barra.
    expect(inSidebar().getAllByTitle("Abrir consola").length).toBeGreaterThan(0);
    expect(screen.queryByTitle(/Nuevo editor SQL en/)).toBeNull();
  });

  it("«Ver claves» las muestra en la pantalla principal sin desplegar el árbol, y desde ahí se abre una", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await user.click(within(inSidebar().getByText("db0").closest(".tree-row") as HTMLElement).getByTitle("Ver claves"));
    expect(calls.filter((c) => c.cmd === "kv_scan").pop()?.args).toMatchObject({ db: 0, pattern: "" });
    const row = await screen.findByRole("button", { name: "greeting" });
    expect(screen.getByText("1 min")).toBeTruthy();
    await user.type(screen.getByLabelText("Buscar claves por patrón"), "user:*{Enter}");
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_scan").pop()?.args).toMatchObject({ pattern: "user:*", cursor: "0" }));
    expect(row).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: "user:1" }));
    expect(await screen.findByText("Ana")).toBeTruthy();
    expect(calls.map((c) => c.cmd)).not.toContain("kv_apply");
  });

  it("filtrar por patrón y tipo vuelve a pedir las claves con ese filtro", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await user.click(inSidebar().getByText("db0"));
    await inSidebar().findByText("greeting");
    const pattern = inSidebar().getByLabelText("Patrón de claves");
    await user.type(pattern, "user:*{Enter}");
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_scan").pop()?.args).toMatchObject({ pattern: "user:*", cursor: "0" }));
    await user.selectOptions(inSidebar().getByLabelText("Tipo de clave"), "hash");
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_scan").pop()?.args).toMatchObject({ kind: "hash" }));
  });

  it("abre una clave en una pestaña, en solo lectura, con sus botones de cambio desactivados", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openKey(user, "user:1");
    expect(await screen.findByText("Ana")).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "kv_value").pop()?.args).toMatchObject({ id: "r1", db: 0, key: "user:1", position: "0" });
    const remove = document.querySelector(".tab-body button.danger") as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    expect((screen.getByRole("button", { name: /Renombrar/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /Duplicar/ }) as HTMLButtonElement).disabled).toBe(true);
    const edits = screen.getAllByRole("button", { name: "Editar el campo" }) as HTMLButtonElement[];
    expect(edits).toHaveLength(2);
    expect(edits.every((b) => b.disabled)).toBe(true);
  });

  it("con la escritura habilitada se puede añadir un campo, y el cambio sale como una operación tipada", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openKey(user, "user:1");
    await screen.findByText("Ana");
    await enableWriting(user);

    await user.click(screen.getByRole("button", { name: /Añadir un campo/ }));
    const dialog = await screen.findByRole("dialog", { name: "Añadir un campo" });
    await user.type(within(dialog).getByLabelText("Campo"), "email");
    await user.type(within(dialog).getByLabelText("Valor"), "ana@example.com");
    await user.click(within(dialog).getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(calls.some((c) => c.cmd === "kv_apply")).toBe(true));
    expect(calls.filter((c) => c.cmd === "kv_apply").pop()?.args).toMatchObject({
      id: "r1",
      db: 0,
      key: "user:1",
      mutation: { op: "hashSet", field: "email", value: "ana@example.com" },
    });
  });

  it("un texto JSON se puede ver embellecido y como bytes", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openKey(user, "config");
    expect(await screen.findByText(/"a":1/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "JSON" }));
    expect(screen.getByText(/"b": \[/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Hex" }));
    expect(screen.getByText(/0000 7B 22 61 22/)).toBeTruthy();
  });

  it("renombrar abre la clave con el nombre nuevo y duplicar abre la copia", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openKey(user, "greeting");
    await screen.findByText("hola");
    await enableWriting(user);

    const scansBefore = calls.filter((c) => c.cmd === "kv_scan").length;
    await user.click(screen.getByRole("button", { name: /Renombrar/ }));
    let dialog = await screen.findByRole("dialog", { name: "Renombrar la clave" });
    const input = within(dialog).getByLabelText("Nombre nuevo");
    await user.clear(input);
    await user.type(input, "saludo");
    await user.click(within(dialog).getByRole("button", { name: "Renombrar" }));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_apply").pop()?.args.mutation).toEqual({ op: "rename", to: "saludo", overwrite: false }));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_value").pop()?.args.key).toBe("saludo"));
    // El árbol vuelve a leer las claves: ya no debe seguir mostrando el nombre viejo.
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_scan").length).toBeGreaterThan(scansBefore));

    await user.click(screen.getByRole("button", { name: /Duplicar/ }));
    dialog = await screen.findByRole("dialog", { name: "Duplicar la clave" });
    await user.click(within(dialog).getByRole("checkbox"));
    await user.click(within(dialog).getByRole("button", { name: "Duplicar" }));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_apply").pop()?.args.mutation).toMatchObject({ op: "copy", overwrite: true }));
  });

  it("nueva clave crea con una operación `create` y abre la clave", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await user.click(inSidebar().getByTitle("Nueva clave…"));
    const dialog = await screen.findByRole("dialog", { name: "Nueva clave" });
    await user.type(within(dialog).getByLabelText("Nombre de la clave"), "ranking:2");
    await user.selectOptions(within(dialog).getByLabelText("Tipo"), "zset");
    await user.type(within(dialog).getByLabelText("Miembro"), "ana");
    await user.type(within(dialog).getByLabelText("Puntuación"), "10");
    await user.type(within(dialog).getByLabelText(/Segundos hasta que caduque/), "300");
    await user.click(within(dialog).getByRole("button", { name: "Crear" }));
    await waitFor(() => expect(calls.some((c) => c.cmd === "kv_apply")).toBe(true));
    expect(calls.filter((c) => c.cmd === "kv_apply").pop()?.args).toMatchObject({
      key: "ranking:2",
      mutation: { op: "create", kind: "zset", name: "ana", value: "10", seconds: 300 },
    });
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_value").pop()?.args.key).toBe("ranking:2"));
  });

  it("una clave cuyo nombre no es UTF-8 se abre por sus bytes", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await user.click(inSidebar().getByText("db0"));
    await user.click(await inSidebar().findByText(/^bin.key$/));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_value").pop()?.args.key).toEqual({ hex: "62696eff6b6579" }));
    expect(await screen.findByText(/se abre por sus bytes/)).toBeTruthy();
  });

  it("la caducidad cuenta hacia atrás sin pedir nada y la clave se puede releer sola cada cierto tiempo", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await openRedis(user);
      await openKey(user, "greeting");
      expect(await screen.findByText("Caduca en 1 min")).toBeTruthy();
      const infoCalls = () => calls.filter((c) => c.cmd === "kv_key_info").length;
      const before = infoCalls();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await screen.findByText("Caduca en 40 s")).toBeTruthy();
      expect(infoCalls()).toBe(before);

      await user.selectOptions(screen.getByLabelText("Actualizar solo"), "5");
      await vi.advanceTimersByTimeAsync(5_100);
      await waitFor(() => expect(infoCalls()).toBe(before + 1));
      // Al releer, la cuenta vuelve a partir de lo que dice el servidor.
      expect(await screen.findByText("Caduca en 1 min")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("borrar una carpeta muestra la vista previa y no borra hasta habilitar la escritura y confirmar", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await user.click(inSidebar().getByText("db0"));
    fireEvent.contextMenu(await inSidebar().findByText("user"));
    await user.click(await screen.findByText("Eliminar las claves de la carpeta…"));
    expect(await screen.findByText("Coinciden 2 claves.")).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "kv_bulk_preview").pop()?.args).toEqual({ id: "r1", db: 0, pattern: "user:*", kind: null });
    // En solo lectura el botón de borrar sigue desactivado.
    const remove = screen.getByRole("button", { name: "Borrar 2 claves" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    expect(screen.getByText("Habilita la escritura para borrar.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Solo lectura/ }));
    await user.click(screen.getByRole("button", { name: "Habilitar escritura" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Borrar 2 claves" }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("button", { name: "Borrar 2 claves" }));
    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === "kv_bulk_delete").pop()?.args).toEqual({ id: "r1", db: 0, pattern: "user:*", kind: null, expected: 2, confirm: null }),
    );
  });

  it("en producción no se ofrece el borrado masivo de claves", async () => {
    redisProduction = true;
    const user = userEvent.setup();
    await openRedis(user);
    await user.click(inSidebar().getByText("db0"));
    fireEvent.contextMenu(await inSidebar().findByText("user"));
    expect(await screen.findByText(/Exportar la carpeta/)).toBeTruthy();
    expect(screen.queryByText("Eliminar las claves de la carpeta…")).toBeNull();
    expect(calls.some((c) => c.cmd === "kv_bulk_delete" || c.cmd === "kv_bulk_preview")).toBe(false);
  });

  it("la consola ejecuta órdenes y muestra el rechazo de las bloqueadas como respuesta", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await user.click(inSidebar().getAllByTitle("Abrir consola")[0]);
    const input = await screen.findByLabelText("Orden de Redis");
    await user.type(input, "GET greeting{Enter}");
    expect(await screen.findByText('"hola"')).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "kv_command").pop()?.args).toEqual({ id: "r1", db: 0, line: "GET greeting" });
    await user.type(input, "FLUSHALL{Enter}");
    expect(await screen.findByText(/FLUSHALL no se puede ejecutar desde la consola/)).toBeTruthy();
    // La flecha hacia arriba recupera la última orden.
    await user.keyboard("{ArrowUp}");
    expect((screen.getByLabelText("Orden de Redis") as HTMLInputElement).value).toBe("FLUSHALL");
  });

  it("un HyperLogLog muestra su estimación y cualquier texto se puede ver en bits", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openKey(user, "visitors");
    expect(await screen.findByText(/HyperLogLog: unos 3 elementos distintos/)).toBeTruthy();
    // No se ofrece como texto roto: hay vista hexadecimal y de bits.
    await user.click(screen.getByRole("button", { name: "Bits" }));
    const bits = await screen.findByLabelText("Bits del valor");
    expect(bits.textContent).toContain("01001000 01011001 01001100 01001100 00000001");
    expect(bits.textContent).toContain("11111111");
    expect(screen.getByText(/Bits a 1 en lo mostrado: 21./)).toBeTruthy();
  });

  it("un conjunto ordenado puede verse como coordenadas de geolocalización", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openKey(user, "places");
    await screen.findByText("madrid");
    await user.click(screen.getByRole("button", { name: "Ver coordenadas" }));
    expect(await screen.findByText("-3.70380")).toBeTruthy();
    expect(screen.getByText("40.41680")).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "kv_geo_positions").pop()?.args).toEqual({ id: "r1", db: 0, key: "places", members: ["madrid", "nave"] });
    // Un miembro sin coordenadas sale con un guion, y se pueden ocultar.
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(2);
    await user.click(screen.getByRole("button", { name: "Ocultar coordenadas" }));
    expect(screen.queryByText("-3.70380")).toBeNull();
  });

  it("un documento RedisJSON se ve formateado y se reemplaza entero con la escritura habilitada", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openKey(user, "profile");
    expect(await screen.findByText(/Documento RedisJSON \(object/)).toBeTruthy();
    expect(screen.getByLabelText("Documento JSON").textContent).toContain('"name": "Ana"');
    expect((screen.getByRole("button", { name: /Editar el JSON/ }) as HTMLButtonElement).disabled).toBe(true);
    await enableWriting(user);
    await user.click(screen.getByRole("button", { name: /Editar el JSON/ }));
    const box = (await screen.findByLabelText("Documento")) as HTMLTextAreaElement;
    // Un JSON roto no llega al backend.
    await user.clear(box);
    await user.click(box);
    await user.paste("{roto");
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText(/El JSON no es válido/)).toBeTruthy();
    expect(calls.some((c) => c.cmd === "kv_apply" && (c.args.mutation as { op: string }).op === "jsonSet")).toBe(false);
    await user.clear(box);
    await user.click(box);
    await user.paste('{"name": "Luis", "n": 2}');
    await user.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === "kv_apply").pop()?.args).toMatchObject({ key: "profile", mutation: { op: "jsonSet", json: '{"name":"Luis","n":2}' } }),
    );
  });

  it("una serie temporal muestra su información y sus muestras, y añade una muestra con la escritura habilitada", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openKey(user, "temperature");
    expect(await screen.findByText("room=kitchen")).toBeTruthy();
    expect(screen.getByText(/Muestras más recientes \(2 de 3\)/)).toBeTruthy();
    expect(screen.getByText("22.4")).toBeTruthy();
    await enableWriting(user);
    await user.click(screen.getByRole("button", { name: /Añadir una muestra/ }));
    await user.type(await screen.findByLabelText("Valor"), "23");
    await user.click(screen.getByRole("button", { name: "Añadir" }));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_apply").pop()?.args).toMatchObject({ key: "temperature", mutation: { op: "tsAdd", timestamp: null, value: 23 } }));
  });

  it("una estructura probabilística muestra su información", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openKey(user, "seen");
    expect(await screen.findByText(/Estructura probabilística: Bloom/)).toBeTruthy();
    expect(screen.getByText("Capacity")).toBeTruthy();
    expect(screen.getByText("1000")).toBeTruthy();
  });

  it("la búsqueda del panel lista los índices y consulta con la consulta como argumento", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openServerMenu(user, "Panel del servidor");
    await user.click(await screen.findByRole("button", { name: "Búsqueda" }));
    expect(await screen.findByText("title (TEXT), price (NUMERIC)")).toBeTruthy();
    await user.click(within(screen.getByText("idx").closest("tr") as HTMLElement).getByRole("button", { name: "Buscar" }));
    expect((screen.getByLabelText("Índice de búsqueda") as HTMLInputElement).value).toBe("idx");
    await user.type(screen.getByLabelText("Consulta de búsqueda"), "@title:hola");
    await user.click(screen.getAllByRole("button", { name: "Buscar" }).pop()!);
    expect(await screen.findByLabelText("Resultado de la búsqueda")).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "kv_search").pop()?.args).toEqual({ id: "r1", db: 0, index: "idx", query: "@title:hola", limit: 20 });
    expect(screen.getByLabelText("Resultado de la búsqueda").textContent).toContain('"doc:1"');
  });

  it("Pub/Sub: escucha canales con su propia suscripción, muestra los mensajes y publica solo con la escritura habilitada", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await openRedis(user);
      await openServerMenu(user, "Pub/Sub");
      // Sin canales ni patrones no se suscribe.
      await user.click(await screen.findByRole("button", { name: /Escuchar/ }));
      expect(await screen.findByText("Indica al menos un canal o un patrón.")).toBeTruthy();
      expect(calls.some((c) => c.cmd === "kv_subscribe")).toBe(false);

      await user.type(screen.getByLabelText("Canales"), "pedidos, avisos");
      await user.type(screen.getByLabelText("Patrones"), "eventos:*");
      await user.click(screen.getByRole("button", { name: /Escuchar/ }));
      await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_subscribe").pop()?.args).toEqual({ id: "r1", channels: ["pedidos", "avisos"], patterns: ["eventos:*"], seconds: 300 }));
      expect(await screen.findByText(/Escuchando… 0 mensajes/)).toBeTruthy();
      // La interfaz sondea cada poco y muestra lo recibido (pidiendo desde el último visto).
      await vi.advanceTimersByTimeAsync(800);
      expect(await screen.findByText("nuevo pedido #7")).toBeTruthy();
      expect(calls.filter((c) => c.cmd === "kv_pubsub_poll")[0].args).toEqual({ id: "r1", subId: 1, after: 0 });
      await vi.advanceTimersByTimeAsync(800);
      await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_pubsub_poll").pop()?.args.after).toBe(1));

      // En solo lectura no se publica.
      const publish = screen.getByRole("button", { name: "Publicar" }) as HTMLButtonElement;
      // El canal donde publicar se rellena con el primero que se escucha.
      expect((screen.getByLabelText("Canal donde publicar") as HTMLInputElement).value).toBe("pedidos");
      await user.type(screen.getByLabelText("Mensaje a publicar"), "hola");
      expect(publish.disabled).toBe(true);
      await enableWriting(user);
      await waitFor(() => expect((screen.getByRole("button", { name: "Publicar" }) as HTMLButtonElement).disabled).toBe(false));
      await user.click(screen.getByRole("button", { name: "Publicar" }));
      await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_publish").pop()?.args).toEqual({ id: "r1", db: 0, channel: "pedidos", message: "hola" }));
      expect(await screen.findByText(/2 suscriptores lo recibieron/)).toBeTruthy();

      // Detener corta la suscripción en el servidor.
      await user.click(screen.getByRole("button", { name: /Detener/ }));
      await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_unsubscribe").pop()?.args).toEqual({ id: "r1", subId: 1 }));
      expect(await screen.findByText(/Suscripción terminada: detenida/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("exportar claves muestra cuántas son y las omitidas, y guarda el JSON con un nombre propio", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await user.click(inSidebar().getByText("db0"));
    await inSidebar().findByText("greeting");
    fireEvent.contextMenu(inSidebar().getByText("db0"));
    await user.click(await screen.findByText("Exportar las claves…"));
    expect(await screen.findByText(/3 claves \(2\.0 KB\) listas para guardar/)).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "kv_export").pop()?.args).toEqual({ id: "r1", db: 0, pattern: "", kind: null });
    expect(screen.getByText(/1 claves se omitieron/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Guardar…/ }));
    await waitFor(() => {
      const save = calls.filter((c) => c.cmd === "save_text_file").pop();
      expect(save?.args.content).toBe('{"format":"hyrax-redis-export"}');
      expect(String(save?.args.defaultName)).toMatch(/^redis-db0-.*\.json$/);
    });
  });

  it("importar claves muestra la vista previa y solo importa con la escritura habilitada", async () => {
    openedFile = { path: "C:/x/claves.json", name: "claves.json", content: '{"format":"hyrax-redis-export","version":1,"keys":[]}' };
    const user = userEvent.setup();
    await openRedis(user);
    await user.click(inSidebar().getByText("db0"));
    await inSidebar().findByText("greeting");
    fireEvent.contextMenu(inSidebar().getByText("db0"));
    await user.click(await screen.findByText("Importar claves…"));
    expect(await screen.findByText(/2 claves válidas de 2/)).toBeTruthy();
    expect(screen.getByText(/1 ya existen en esta base/)).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "kv_import_preview").pop()?.args).toMatchObject({ id: "r1", db: 0 });
    const run = screen.getByRole("button", { name: "Importar 2 claves" }) as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(screen.getByText("Habilita la escritura para importar.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Solo lectura/ }));
    await user.click(screen.getByRole("button", { name: "Habilitar escritura" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Importar 2 claves" }) as HTMLButtonElement).disabled).toBe(false));
    // Reemplazar es una opción aparte, no la de por defecto.
    expect((screen.getByLabelText(/No pisar las que ya existen/) as HTMLInputElement).checked).toBe(true);
    await user.click(screen.getByRole("button", { name: "Importar 2 claves" }));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_import").pop()?.args).toMatchObject({ id: "r1", db: 0, mode: "skip", confirm: null }));
    expect(await screen.findByText(/Se importaron 2 claves/)).toBeTruthy();
  });

  it("en producción importar pide escribir «importar N»", async () => {
    redisProduction = true;
    openedFile = { path: "C:/x/claves.json", name: "claves.json", content: "{}" };
    const user = userEvent.setup();
    await openRedis(user);
    await user.click(inSidebar().getByText("db0"));
    await inSidebar().findByText("greeting");
    fireEvent.contextMenu(inSidebar().getByText("db0"));
    await user.click(await screen.findByText("Importar claves…"));
    await screen.findByText(/2 claves válidas de 2/);
    await user.click(screen.getByRole("button", { name: /Solo lectura/ }));
    await user.type(screen.getByLabelText("Dirección del servidor para confirmar"), "127.0.0.1:6379");
    await user.click(screen.getByRole("button", { name: "Habilitar escritura" }));
    const run = await screen.findByRole("button", { name: "Importar 2 claves" });
    await waitFor(() => expect((run as HTMLButtonElement).disabled).toBe(true));
    await user.click(screen.getByLabelText(/Reemplazar las que ya existen/));
    await user.type(screen.getByLabelText("Confirmación de la importación"), "importar 2");
    await waitFor(() => expect((run as HTMLButtonElement).disabled).toBe(false));
    await user.click(run);
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_import").pop()?.args).toMatchObject({ mode: "overwrite", confirm: "importar 2" }));
  });

  it("el panel del servidor muestra el resumen, los clientes (sin cerrar en solo lectura), las consultas lentas y analiza las claves", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openServerMenu(user, "Panel del servidor");
    expect(await screen.findByText("Redis 7.2.4")).toBeTruthy();
    expect(screen.getByText(/90\.0%/)).toBeTruthy();
    expect(screen.getByText("1 h 1 min")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Clientes" }));
    expect(await screen.findByText("worker")).toBeTruthy();
    // En solo lectura no se cierra ningún cliente, y a esta aplicación nunca.
    expect((screen.getByLabelText("Cerrar el cliente 9") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("Cerrar el cliente 3") as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByRole("button", { name: "Consultas lentas" }));
    expect(await screen.findByText("SORT biglist")).toBeTruthy();
    expect(screen.getByText("15 ms")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Claves" }));
    await user.click(screen.getByRole("button", { name: /Analizar/ }));
    expect(await screen.findByText("big:key")).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "kv_analyze_keys").pop()?.args).toEqual({ id: "r1", db: 0, sample: 1000 });
    await user.click(screen.getByRole("button", { name: "Abrir" }));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_value").pop()?.args.key).toBe("big:key"));
  });

  it("cerrar un cliente desde el panel exige la escritura habilitada", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openServerMenu(user, "Panel del servidor");
    await user.click(await screen.findByRole("button", { name: "Clientes" }));
    await screen.findByText("worker");
    await user.click(screen.getByRole("button", { name: /Solo lectura/ }));
    await user.click(screen.getByRole("button", { name: "Habilitar escritura" }));
    await waitFor(() => expect((screen.getByLabelText("Cerrar el cliente 9") as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByLabelText("Cerrar el cliente 3") as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByLabelText("Cerrar el cliente 9"));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_kill_client").pop()?.args).toEqual({ id: "r1", clientId: 9 }));
  });

  it("un stream muestra sus grupos de consumidores y permite confirmar entradas pendientes con la escritura habilitada", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await openKey(user, "jobs");
    expect(await screen.findByText("g1")).toBeTruthy();
    expect(screen.getByText("10-1")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Detalle" }));
    expect((await screen.findAllByText("c1", { selector: "code" })).length).toBe(2); // en consumidores y en pendientes
    const confirm = await screen.findByRole("button", { name: "Confirmar" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await enableWriting(user);
    await user.click(screen.getByRole("button", { name: "Confirmar" }));
    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === "kv_apply").pop()?.args).toMatchObject({ key: "jobs", mutation: { op: "streamAck", group: "g1", ids: ["5-0"] } }),
    );
  });

  it("la consola completa órdenes y claves con Tab y muestra la sintaxis de la orden", async () => {
    const user = userEvent.setup();
    await openRedis(user);
    await user.click(inSidebar().getAllByTitle("Abrir consola")[0]);
    const input = (await screen.findByLabelText("Orden de Redis")) as HTMLInputElement;
    await user.type(input, "hg");
    const list = await screen.findByRole("listbox");
    expect(within(list).getByText("HGETALL")).toBeTruthy();
    await user.keyboard("{Tab}");
    expect(input.value).toBe("HGET ");
    // La sintaxis sale del servidor (COMMAND DOCS).
    expect(await screen.findByText("HGET key field")).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "kv_command_help").pop()?.args).toEqual({ id: "r1", db: 0, name: "hget" });
    // Las claves salen de una muestra leída con SCAN.
    await user.type(input, "gre");
    await user.keyboard("{Tab}");
    expect(input.value).toBe("HGET greeting ");
    await user.type(input, "name{Enter}");
    expect(calls.filter((c) => c.cmd === "kv_command").pop()?.args).toEqual({ id: "r1", db: 0, line: "HGET greeting name" });
  });

  it("en producción, habilitar la escritura pide escribir la dirección del servidor", async () => {
    redisProduction = true;
    const user = userEvent.setup();
    await openRedis(user);
    await openKey(user, "greeting");
    await screen.findByText("hola");
    await user.click(screen.getByRole("button", { name: /Solo lectura/ }));
    const enable = screen.getByRole("button", { name: "Habilitar escritura" }) as HTMLButtonElement;
    expect(enable.disabled).toBe(true);
    await user.type(screen.getByLabelText("Dirección del servidor para confirmar"), "127.0.0.1:6379");
    expect(enable.disabled).toBe(false);
    await user.click(enable);
    await waitFor(() => expect(calls.filter((c) => c.cmd === "kv_set_read_only").pop()?.args).toEqual({ id: "r1", enabled: false, confirm: "127.0.0.1:6379" }));
  });
});

describe("formulario de conexión de Redis", () => {
  it("pide dirección, usuario opcional y base numerada, no una base con nombre, y entiende redis://", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(screen.getByTitle("Nueva conexión"));
    await user.click(within(await screen.findByRole("radiogroup", { name: "Categoría" })).getByRole("radio", { name: "Clave-valor" }));
    expect(within(screen.getByRole("radiogroup", { name: "Motor" })).getByRole("radio", { name: "Redis" })).toBeTruthy();
    expect((screen.getByLabelText("Puerto") as HTMLInputElement).value).toBe("6379");
    expect(screen.queryByLabelText("Base de datos")).toBeNull();
    // Redis admite túnel SSH.
    expect(screen.getByLabelText(/Conectar por un túnel SSH/)).toBeTruthy();
    expect(screen.getByLabelText("Base numerada (0 por omisión)")).toBeTruthy();
    expect(screen.getByLabelText("Usuario (opcional)")).toBeTruthy();

    fireEvent.paste(screen.getByLabelText(/Cadena de conexión/), { clipboardData: { getData: () => "rediss://lector:S3@cache.example.com:6380/3" } });
    await waitFor(() => expect((screen.getByLabelText("Host") as HTMLInputElement).value).toBe("cache.example.com"));
    expect((screen.getByLabelText("Puerto") as HTMLInputElement).value).toBe("6380");
    expect((screen.getByLabelText("Usuario (opcional)") as HTMLInputElement).value).toBe("lector");
    expect((screen.getByLabelText("Base numerada (0 por omisión)") as HTMLInputElement).value).toBe("3");

    // Con túnel SSH no se puede verificar el certificado TLS: se avisa y se pide otra opción.
    await user.click(screen.getByLabelText(/Conectar por un túnel SSH/));
    expect(await screen.findByText(/Con un túnel SSH no se puede verificar el certificado TLS de Redis/)).toBeTruthy();
    await user.click(screen.getByLabelText(/Conectar por un túnel SSH/));
    expect(screen.queryByText(/Con un túnel SSH no se puede verificar el certificado TLS de Redis/)).toBeNull();

    await user.click(screen.getByText("Probar"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "test_connection")).toBe(true));
    expect(calls.filter((c) => c.cmd === "test_connection").pop()?.args.profile).toMatchObject({
      engine: "redis",
      host: "cache.example.com",
      port: 6380,
      user: "lector",
      sslMode: "verify",
      redis: { db: 3 },
    });
  });
});

describe("SQLite en la barra lateral y el editor", () => {
  const connectSqlite = async (user: ReturnType<typeof userEvent.setup>) => {
    withSqliteProfile = true;
    render(<App />);
    await user.click(await onStart(user, /Conectar con ventas_lite/));
    await inSidebar().findByText("ventas.db");
  };
  const itemsOf = async () => (await screen.findAllByRole("menuitem")).map((i) => i.textContent ?? "");

  it("conecta con el archivo del perfil y muestra su base y su versión", async () => {
    const user = userEvent.setup();
    await connectSqlite(user);
    const connect = calls.filter((c) => c.cmd === "connect_profile").pop()?.args;
    expect(connect).toMatchObject({ id: "sq1", database: "ventas.db" });
    expect(inSidebar().getByTitle("SQLite 3.50.0")).toBeTruthy();
    expect(inSidebar().getByTitle("/datos/ventas.db")).toBeTruthy();
  });

  it("los menús no ofrecen operaciones, diagrama ER, comparar, revisar ni crear o eliminar bases", async () => {
    const user = userEvent.setup();
    await connectSqlite(user);

    fireEvent.contextMenu(inSidebar().getByText("ventas_lite"));
    let items = await itemsOf();
    expect(items.some((i) => /Nuevo editor SQL/.test(i))).toBe(true);
    for (const hidden of [/Operaciones/, /Crear base de datos/]) expect(items.some((i) => hidden.test(i)), String(hidden)).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.contextMenu(inSidebar().getByText("ventas.db"));
    items = await itemsOf();
    expect(items.some((i) => /Nuevo editor SQL/.test(i))).toBe(true);
    for (const hidden of [/Operaciones/, /Revisar diseño/, /Crear base de datos/, /Eliminar base de datos/]) {
      expect(items.some((i) => hidden.test(i)), String(hidden)).toBe(false);
    }
    fireEvent.keyDown(document, { key: "Escape" });

    await user.click(inSidebar().getByText("main"));
    fireEvent.contextMenu(inSidebar().getByText("main"));
    items = await itemsOf();
    expect(items.some((i) => /Refrescar schema/.test(i))).toBe(true);
    for (const hidden of [/Diagrama ER/, /Comparar/, /Revisar diseño/]) expect(items.some((i) => hidden.test(i)), String(hidden)).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.contextMenu(await inSidebar().findByText("pedidos"));
    items = await itemsOf();
    expect(items.some((i) => /Abrir datos/.test(i)) && items.some((i) => /Ver DDL/.test(i))).toBe(true);
    for (const hidden of [/Diagrama ER/, /Comparar con otra tabla/]) expect(items.some((i) => hidden.test(i)), String(hidden)).toBe(false);
  });

  it("el editor SQL no ofrece Explicar ni Analizar y la paleta no ofrece las herramientas que faltan", async () => {
    const user = userEvent.setup();
    await connectSqlite(user);
    await user.click(screen.getAllByTitle("Nuevo editor SQL")[0]);
    expect(await screen.findByText("Ejecutar todo")).toBeTruthy();
    expect(screen.queryByText("Explicar")).toBeNull();
    expect(screen.queryByText("Analizar")).toBeNull();

    await user.keyboard("{Control>}{Shift>}a{/Shift}{/Control}");
    const box = await screen.findByRole("textbox", { name: "Comandos" });
    await user.type(box, "diagrama");
    expect(screen.queryByText(/Diagrama ER del schema/)).toBeNull();
    await user.clear(box);
    await user.type(box, "operaciones");
    expect(screen.queryByText(/Abrir operaciones/)).toBeNull();
    await user.clear(box);
    await user.type(box, "revisión");
    expect(screen.queryByText("Revisión de diseño")).toBeNull();
  });

  it("PostgreSQL sigue ofreciendo todo eso", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con dev_erp/));
    await inSidebar().findByText("erp_db");
    fireEvent.contextMenu(inSidebar().getByText("dev_erp"));
    const items = await itemsOf();
    expect(items.some((i) => /Operaciones/.test(i)) && items.some((i) => /Crear base de datos/.test(i))).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    await user.click(screen.getAllByTitle("Nuevo editor SQL")[0]);
    expect(await screen.findByText("Explicar")).toBeTruthy();
  });
});

describe("conexión SQLite", () => {
  const WIN_PATH = String.raw`C:\datos\ventas.db`;
  const openSqliteForm = async (user: ReturnType<typeof userEvent.setup>) => {
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(screen.getByTitle("Nueva conexión"));
    const engines = await screen.findByRole("radiogroup", { name: "Motor" });
    await user.click(within(engines).getByRole("radio", { name: "SQLite" }));
  };

  it("pide el archivo en vez de host, usuario y túnel, y solo guarda la ruta", async () => {
    const user = userEvent.setup();
    pickedSqlite = WIN_PATH;
    await openSqliteForm(user);

    for (const label of ["Host", "Puerto", "Base de datos", "Usuario", "Contraseña", "SSL"]) {
      expect(screen.queryByLabelText(label), label).toBeNull();
    }
    expect(screen.queryByLabelText(/Cadena de conexión/)).toBeNull();
    expect(screen.queryByLabelText(/Conectar por un túnel SSH/)).toBeNull();
    const test = screen.getByText("Probar") as HTMLButtonElement;
    expect(test.disabled).toBe(true);

    await user.click(screen.getByText("Elegir…"));
    const path = screen.getByLabelText("Archivo de la base de datos") as HTMLInputElement;
    await waitFor(() => expect(path.value).toBe(WIN_PATH));
    // El nombre sugerido es el del archivo, también con rutas de Windows.
    expect(screen.getByPlaceholderText("ventas.db")).toBeTruthy();

    await user.click(test);
    expect(await screen.findByText("SQLite 3.50.0")).toBeTruthy();
    const tested = calls.filter((c) => c.cmd === "test_connection").pop()?.args.profile as Record<string, unknown>;
    expect(tested).toMatchObject({ engine: "sqlite", sqlite: { path: WIN_PATH }, readOnly: true });

    await user.click(screen.getByText("Guardar"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "save_profile")).toBe(true));
    const saved = calls.filter((c) => c.cmd === "save_profile").pop()?.args.profile as Record<string, unknown>;
    expect(saved).toMatchObject({ engine: "sqlite", name: "ventas.db", sqlite: { path: WIN_PATH } });
  });

  it("cancelar el selector deja la ruta como estaba, y se puede escribir a mano", async () => {
    const user = userEvent.setup();
    pickedSqlite = null;
    await openSqliteForm(user);
    await user.type(screen.getByLabelText("Archivo de la base de datos"), "/home/ana/app.sqlite");
    await user.click(screen.getByText("Elegir…"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "pick_sqlite_file")).toBe(true));
    expect((screen.getByLabelText("Archivo de la base de datos") as HTMLInputElement).value).toBe("/home/ana/app.sqlite");
    expect((screen.getByText("Probar") as HTMLButtonElement).disabled).toBe(false);
  });

  it("volver a PostgreSQL restablece el formulario de servidor", async () => {
    const user = userEvent.setup();
    await openSqliteForm(user);
    await user.type(screen.getByLabelText("Archivo de la base de datos"), "/tmp/a.db");
    await user.click(within(screen.getByRole("radiogroup", { name: "Motor" })).getByRole("radio", { name: "PostgreSQL" }));
    expect(screen.getByLabelText("Host")).toBeTruthy();
    expect(screen.queryByLabelText("Archivo de la base de datos")).toBeNull();
    expect((screen.getByLabelText("Puerto") as HTMLInputElement).value).toBe("5432");
  });
});

describe("túnel SSH con agente", () => {
  it("al elegir el agente se sueltan la clave y la contraseña y Probar manda useAgent con la identidad", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(screen.getByTitle("Nueva conexión"));
    await screen.findByRole("radiogroup", { name: "Motor" });
    await user.click(screen.getByLabelText(/Conectar por un túnel SSH/));
    await user.type(screen.getByLabelText("Host SSH"), "bastion.example.com");
    await user.type(screen.getByLabelText("Usuario SSH"), "deploy");
    await user.type(screen.getByLabelText(/Clave privada/), "C:/keys/id_ed25519");
    await user.type(screen.getByLabelText("Frase de la clave"), "FRASE-SECRETA");

    await user.click(screen.getByLabelText(/Usar el agente SSH/));
    expect(screen.queryByLabelText(/Clave privada/)).toBeNull();
    expect(screen.queryByLabelText("Frase de la clave")).toBeNull();
    expect(screen.queryByLabelText("Contraseña SSH")).toBeNull();
    await user.type(screen.getByLabelText(/Identidad del agente/), "work-laptop");

    await user.type(screen.getByLabelText("Host"), "db.internal");
    await user.type(screen.getByLabelText("Base de datos"), "app");
    await user.type(screen.getByLabelText("Usuario"), "ana");
    await user.click(screen.getByText("Probar"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "test_connection")).toBe(true));
    const tested = calls.filter((c) => c.cmd === "test_connection").pop()?.args.profile as { ssh: Record<string, unknown> };
    expect(tested.ssh).toMatchObject({ enabled: true, useAgent: true, agentIdentity: "work-laptop", keyPath: null, secret: "" });
    expect(JSON.stringify(tested)).not.toContain("FRASE-SECRETA");

    // Dejar de usar el agente olvida la identidad.
    await user.click(screen.getByLabelText(/Usar el agente SSH/));
    expect(screen.queryByLabelText(/Identidad del agente/)).toBeNull();
    expect(screen.getByLabelText(/Clave privada/)).toBeTruthy();
  });
});

describe("saltos SSH", () => {
  it("cada servidor de la cadena pide su propia huella, y no se puede guardar hasta confiar en todas", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(screen.getByTitle("Nueva conexión"));
    await screen.findByRole("radiogroup", { name: "Motor" });
    await user.type(screen.getByLabelText("Host"), "db.internal");
    await user.type(screen.getByLabelText("Base de datos"), "app");
    await user.type(screen.getByLabelText("Usuario"), "ana");
    await user.click(screen.getByLabelText(/Conectar por un túnel SSH/));
    await user.type(screen.getByLabelText("Host SSH"), "final.example.com");
    await user.type(screen.getByLabelText("Usuario SSH"), "deploy");

    await user.click(screen.getByText("Añadir un salto SSH antes del servidor"));
    const jump = screen.getByRole("group", { name: /Salto SSH 1/ });
    await user.type(within(jump).getByLabelText("Host SSH (salto 1)"), "bastion.example.com");
    await user.type(within(jump).getByLabelText("Usuario SSH (salto 1)"), "jump");
    await user.type(within(jump).getByLabelText("Contraseña SSH (salto 1)"), "CLAVE-DEL-SALTO");

    const save = () => screen.getByText("Guardar") as HTMLButtonElement;
    expect(save().disabled).toBe(true);

    // El salto se presenta primero: la huella aparece en su recuadro, no en el del servidor final.
    testConnectionError = (profile) => {
      const ssh = profile.ssh as { fingerprint: string | null; jumps: { fingerprint: string | null }[] };
      if (!ssh.jumps[0].fingerprint) return "HYRAX_SSH_UNKNOWN_KEY:SHA256:huellaSalto@0";
      if (!ssh.fingerprint) return "HYRAX_SSH_UNKNOWN_KEY:SHA256:huellaFinal";
      return null;
    };
    await user.click(screen.getByText("Probar"));
    await within(jump).findByText("SHA256:huellaSalto");
    expect(screen.getAllByText(/SHA256:huella/)).toHaveLength(1);
    await user.click(within(jump).getByText("Confiar en esta huella"));
    expect(within(jump).getByText("SHA256:huellaSalto")).toBeTruthy();
    expect(save().disabled).toBe(true);

    await user.click(screen.getByText("Probar"));
    await screen.findByText("SHA256:huellaFinal");
    await user.click(screen.getByText("Confiar en esta huella"));
    await waitFor(() => expect(save().disabled).toBe(false));

    await user.click(screen.getByText("Probar"));
    expect(await screen.findByText("PostgreSQL 16")).toBeTruthy();
    await user.click(save());
    await waitFor(() => expect(calls.some((c) => c.cmd === "save_profile")).toBe(true));
    const saved = calls.filter((c) => c.cmd === "save_profile").pop()?.args.profile as {
      ssh: { fingerprint: string; jumps: { host: string; fingerprint: string; secret: string; jumps: unknown[] }[] };
    };
    expect(saved.ssh.fingerprint).toBe("SHA256:huellaFinal");
    expect(saved.ssh.jumps).toHaveLength(1);
    expect(saved.ssh.jumps[0]).toMatchObject({ host: "bastion.example.com", fingerprint: "SHA256:huellaSalto", secret: "CLAVE-DEL-SALTO", jumps: [] });
  });

  it("un cambio de clave en un salto nombra el salto y la huella esperada; cambiar el host de un salto olvida su huella; hay un máximo", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(screen.getByTitle("Nueva conexión"));
    await screen.findByRole("radiogroup", { name: "Motor" });
    await user.type(screen.getByLabelText("Host"), "db.internal");
    await user.type(screen.getByLabelText("Base de datos"), "app");
    await user.type(screen.getByLabelText("Usuario"), "ana");
    await user.click(screen.getByLabelText(/Conectar por un túnel SSH/));
    await user.type(screen.getByLabelText("Host SSH"), "final.example.com");
    await user.type(screen.getByLabelText("Usuario SSH"), "deploy");
    await user.click(screen.getByText("Añadir un salto SSH antes del servidor"));
    const jump = screen.getByRole("group", { name: /Salto SSH 1/ });
    await user.type(within(jump).getByLabelText("Host SSH (salto 1)"), "bastion.example.com");
    await user.type(within(jump).getByLabelText("Usuario SSH (salto 1)"), "jump");

    testConnectionError = (profile) => {
      const ssh = profile.ssh as { jumps: { fingerprint: string | null }[] };
      return ssh.jumps[0].fingerprint ? "HYRAX_SSH_CHANGED_KEY:SHA256:nueva@0" : "HYRAX_SSH_UNKNOWN_KEY:SHA256:vieja@0";
    };
    await user.click(screen.getByText("Probar"));
    await user.click(await within(jump).findByText("Confiar en esta huella"));
    await user.click(screen.getByText("Probar"));
    const alert = await screen.findByText(/Salto SSH 1: .*cambió/);
    expect(alert.textContent).toContain("Esperada: SHA256:vieja");
    expect(alert.textContent).toContain("Recibida: SHA256:nueva");

    // Cambiar el host del salto invalida la huella en la que se había confiado.
    await user.type(within(jump).getByLabelText("Host SSH (salto 1)"), "2");
    expect(within(jump).queryByText("SHA256:vieja")).toBeNull();

    // Máximo de saltos.
    await user.click(screen.getByText("Añadir un salto SSH antes del servidor"));
    await user.click(screen.getByText("Añadir un salto SSH antes del servidor"));
    expect(screen.queryByText("Añadir un salto SSH antes del servidor")).toBeNull();
    expect(screen.getAllByRole("group", { name: /Salto SSH \d/ })).toHaveLength(3);
  });
});

describe("pantalla de inicio", () => {
  it("lista las conexiones con su motor y los botones de nueva conexión por motor", async () => {
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    const start = await onStart(user, /Conectar con mongo_demo/);
    expect(within(start).getByText("MongoDB")).toBeTruthy();
    const pg = screen.getByRole("button", { name: /Conectar con dev_erp/ });
    expect(within(pg).getByText("PostgreSQL")).toBeTruthy();
    expect(within(pg).getByText("u@h")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /Nueva conexión MongoDB/ }));
    const picker = await screen.findByRole("radiogroup", { name: "Motor" });
    expect(within(picker).getByRole("radio", { name: "MongoDB" }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByLabelText(/^Puerto/) as HTMLInputElement).value).toBe("27017");
  });

  it("muestra las bases de datos con su logo y las que aún no existen como «Próximamente», sin acción", async () => {
    const user = userEvent.setup();
    render(<App />);
    const grid = await screen.findByRole("list", { name: "Bases de datos" });
    for (const name of ["PostgreSQL", "MongoDB", "SQLite", "Redis"]) {
      expect(within(grid).getByRole("button", { name: new RegExp("Nueva conexión " + name) }), name).toBeTruthy();
    }
    for (const name of ["MySQL", "MariaDB", "SQL Server"]) {
      expect(within(grid).getByText(name), name).toBeTruthy();
      expect(within(grid).queryByRole("button", { name: new RegExp(name) }), name).toBeNull();
    }
    expect(within(grid).getAllByText("Próximamente")).toHaveLength(3);
    // Cada motor con logo lleva su dibujo; los que no, un monograma.
    expect(grid.querySelectorAll("svg path").length).toBeGreaterThanOrEqual(6);
    expect(within(grid).getByText("SQL")).toBeTruthy();

    await user.click(within(grid).getByRole("button", { name: /Nueva conexión Redis/ }));
    expect((await screen.findByLabelText("Puerto") as HTMLInputElement).value).toBe("6379");
  });

  it("marcar producción avisa si el usuario puede escribir, y el aviso caduca al cambiar los datos", async () => {
    writeAccess = { superuser: false, writableTables: 7, creatableSchemas: 1 };
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /Nueva conexión PostgreSQL/ }));
    await user.click(screen.getByRole("checkbox", { name: /Marcar como producción/ }));
    expect(await screen.findByText(/Permisos excesivos: el usuario puede escribir \(tablas con escritura: 7; schemas donde puede crear: 1\)/)).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "connection_write_access").pop()?.args.profile).toMatchObject({ production: true, engine: "postgres" });

    await user.type(screen.getByLabelText("Host"), "x");
    expect(screen.queryByText(/Permisos excesivos/)).toBeNull();
    writeAccess = { superuser: false, writableTables: 0, creatableSchemas: 0 };
    await user.click(screen.getByRole("button", { name: "Comprobar permisos" }));
    expect(await screen.findByText(/El usuario no puede escribir en esta base/)).toBeTruthy();
  });

  it("si los permisos no se pueden comprobar lo dice, y solo se miran en PostgreSQL de producción", async () => {
    writeAccessError = "sin conexión";
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /Nueva conexión PostgreSQL/ }));
    await user.click(screen.getByRole("button", { name: "Probar" }));
    expect(calls.map((c) => c.cmd)).not.toContain("connection_write_access");
    await user.click(screen.getByRole("checkbox", { name: /Marcar como producción/ }));
    expect(await screen.findByText("No se pudieron comprobar los permisos del usuario de la base.")).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: "Documentos" }));
    expect(screen.queryByRole("button", { name: "Comprobar permisos" })).toBeNull();
  });

  it("Nueva conexión PostgreSQL abre el formulario de PostgreSQL", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /Nueva conexión PostgreSQL/ }));
    const picker = await screen.findByRole("radiogroup", { name: "Motor" });
    expect(within(picker).getByRole("radio", { name: "PostgreSQL" }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByLabelText(/^Puerto/) as HTMLInputElement).value).toBe("5432");
  });

  it("abrir una conexión desde el inicio la conecta y la deja como reciente", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con dev_erp/));
    await waitFor(() => expect(calls.some((c) => c.cmd === "connect_profile" && c.args.id === "p1")).toBe(true));
    expect(JSON.parse(localStorage.getItem("hyrax-recent") ?? "[]")).toEqual(["p1"]);
  });

  it("las conexiones están escondidas hasta pulsar la flecha, que dice cuántas hay", async () => {
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    const toggle = await screen.findByRole("button", { name: /^Conexiones\s*2$/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: /^Conectar con / })).toBeNull();
    await user.click(toggle);
    expect(screen.getAllByRole("button", { name: /^Conectar con / })).toHaveLength(2);
    await user.click(toggle);
    expect(screen.queryByRole("button", { name: /^Conectar con / })).toBeNull();
  });

  it("las recientes van primero", async () => {
    withMongoProfile = true;
    localStorage.setItem("hyrax-recent", JSON.stringify(["m1"]));
    const user = userEvent.setup();
    render(<App />);
    await onStart(user, /Conectar con dev_erp/);
    const names = screen.getAllByRole("button", { name: /^Conectar con / }).map((b) => b.getAttribute("title"));
    expect(names).toEqual(["Conectar con mongo_demo", "Conectar con dev_erp"]);
  });
});

describe("MongoDB: explorar", () => {
  const openCollection = async (user: ReturnType<typeof userEvent.setup>) => {
    withMongoProfile = true;
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    await user.click(await inSidebar().findByText("ventas"));
    await user.dblClick(await inSidebar().findByText("orders"));
    await screen.findByText("Ana");
  };

  it("oculta las bases del sistema (admin, config, local) y deja mostrarlas", async () => {
    withMongoProfile = true;
    mongoSystemDbs = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));

    expect(await inSidebar().findByText("ventas")).toBeTruthy();
    expect(inSidebar().queryByText("admin")).toBeNull();
    expect(inSidebar().queryByText("config")).toBeNull();
    expect(inSidebar().queryByText("local")).toBeNull();

    await user.click(inSidebar().getByText("Mostrar bases del sistema (3)"));
    expect(inSidebar().getByText("admin")).toBeTruthy();
    expect(inSidebar().getByText("config")).toBeTruthy();
    expect(inSidebar().getByText("local")).toBeTruthy();

    await user.click(inSidebar().getByText("Ocultar bases del sistema"));
    expect(inSidebar().queryByText("admin")).toBeNull();
  });

  it("conectar desde el inicio abre la sesión y lista bases y colecciones", async () => {
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));

    expect(await inSidebar().findByText("ventas")).toBeTruthy();
    expect(calls.some((c) => c.cmd === "mongo_connect" && c.args.id === "m1")).toBe(true);
    expect(calls.some((c) => c.cmd === "connect_profile")).toBe(false);
    expect(JSON.parse(localStorage.getItem("hyrax-recent") ?? "[]")).toEqual(["m1"]);

    await user.click(inSidebar().getByText("ventas"));
    expect(await inSidebar().findByText("orders")).toBeTruthy();
    expect(inSidebar().getByText("open_orders")).toBeTruthy();
    expect(calls.find((c) => c.cmd === "mongo_list_collections")?.args).toEqual({ id: "m1", database: "ventas" });
  });

  it("el filtro del árbol también filtra las colecciones de las bases de MongoDB abiertas", async () => {
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    await user.click(await inSidebar().findByText("ventas"));
    await inSidebar().findByText("orders");
    await user.type(screen.getByPlaceholderText("Filtrar tablas…"), "open");
    expect(inSidebar().getByText("open_orders")).toBeTruthy();
    expect(inSidebar().queryByText("orders")).toBeNull();
    await user.type(screen.getByPlaceholderText("Filtrar tablas…"), "zzz");
    expect(inSidebar().getByText("Sin coincidencias")).toBeTruthy();
  });

  it("abrir una colección muestra sus documentos con los tipos resumidos y pide la primera página", async () => {
    const user = userEvent.setup();
    await openCollection(user);

    expect(screen.getByText("507f1f77bcf86cd799439011")).toBeTruthy(); // ObjectId como texto
    expect(screen.getByText("Beto")).toBeTruthy();
    expect(screen.getByText("41")).toBeTruthy(); // Int32 sin el envoltorio
    expect(screen.getByText('{ city: "Lima" }')).toBeTruthy();
    const find = calls.filter((c) => c.cmd === "mongo_find").pop();
    expect(find?.args).toMatchObject({
      id: "m1",
      database: "ventas",
      collection: "orders",
      filter: "",
      sort: "",
      projection: "",
      skip: 0,
      limit: 51,
    });
    expect(await screen.findByText(/≈ 3 documentos \(estimado\)/)).toBeTruthy();
    expect(await screen.findByText("1–3 de ≈ 3")).toBeTruthy();
  });

  it("el filtro rápido se convierte en JSON, vuelve a la primera página y valida antes de enviar", async () => {
    const user = userEvent.setup();
    await openCollection(user);
    const before = calls.filter((c) => c.cmd === "mongo_find").length;

    await user.type(screen.getByRole("textbox", { name: "Filtro" }), "age>30 name~be{Enter}");
    await waitFor(() => expect(calls.filter((c) => c.cmd === "mongo_find").length).toBe(before + 1));
    const sent = calls.filter((c) => c.cmd === "mongo_find").pop();
    expect(JSON.parse(String(sent?.args.filter))).toEqual({ age: { $gt: 30 }, name: { $regex: "be", $options: "i" } });

    await user.clear(screen.getByRole("textbox", { name: "Filtro" }));
    await user.type(screen.getByRole("textbox", { name: "Filtro" }), "esto no se entiende{Enter}");
    expect(await screen.findByText(/No entiendo/)).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "mongo_find").length).toBe(before + 1); // no se envió nada
  });

  it("orden y campos se envían como JSON", async () => {
    const user = userEvent.setup();
    await openCollection(user);
    await user.click(screen.getByRole("button", { name: "Orden y campos" }));
    await user.type(screen.getByRole("textbox", { name: "Orden" }), "-age");
    await user.type(screen.getByRole("textbox", { name: "Campos" }), "name -_id");
    await user.click(screen.getByRole("button", { name: "Buscar" }));
    await waitFor(() => {
      const sent = calls.filter((c) => c.cmd === "mongo_find").pop();
      expect(sent?.args.sort).toBe('{"age":-1}');
      expect(sent?.args.projection).toBe('{"name":1,"_id":0}');
    });
  });

  it("el visor de documento muestra el árbol con los tipos BSON", async () => {
    const user = userEvent.setup();
    await openCollection(user);
    const row = screen.getByText("Ana").closest("tr") as HTMLElement;
    await user.click(within(row).getAllByRole("cell")[0]); // número de fila: selecciona la fila
    await user.click(await screen.findByRole("button", { name: "Ver documento" }));

    const viewer = await screen.findByRole("complementary", { name: "Documento" });
    expect(within(viewer).getByText("ObjectId")).toBeTruthy();
    expect(within(viewer).getAllByText("int").length).toBeGreaterThan(0);
    expect(within(viewer).getByText('"Ana"')).toBeTruthy();
    expect(within(viewer).getByText("addr")).toBeTruthy();
    expect(within(viewer).getByText('"Lima"')).toBeTruthy();
  });

  it("Contar exacto usa el filtro aplicado", async () => {
    const user = userEvent.setup();
    await openCollection(user);
    await user.type(screen.getByRole("textbox", { name: "Filtro" }), "age>20{Enter}");
    await user.click(await screen.findByRole("button", { name: "Contar exacto" }));
    expect(await screen.findByText(/2 documentos con el filtro/)).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "mongo_count").pop()?.args).toMatchObject({
      id: "m1",
      collection: "orders",
      filter: '{"age":{"$gt":20}}',
    });
  });

  it("un error del servidor se muestra en la pestaña", async () => {
    mongoFindError = "MongoDB: Operation exceeded time limit";
    const user = userEvent.setup();
    withMongoProfile = true;
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    await user.click(await inSidebar().findByText("ventas"));
    await user.dblClick(await inSidebar().findByText("orders"));
    expect(await screen.findByText(/Operation exceeded time limit/)).toBeTruthy();
  });

  it("si falla la conexión muestra el aviso y no abre el árbol", async () => {
    mongoConnectError = "No se pudo conectar con MongoDB: Server selection timeout";
    const user = userEvent.setup();
    withMongoProfile = true;
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    expect(await screen.findByText(/No se pudo conectar: .*Server selection timeout/)).toBeTruthy();
    expect(inSidebar().queryByText("ventas")).toBeNull();
  });

  it("PostgreSQL y MongoDB pueden estar conectados a la vez, cada uno con su árbol", async () => {
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con dev_erp/));
    await inSidebar().findByText("erp_db");
    await user.click(inSidebar().getByText("mongo_demo"));
    await inSidebar().findByText("ventas");

    // Los dos árboles siguen abiertos y cada motor usó sus propios comandos.
    expect(inSidebar().getByText("erp_db")).toBeTruthy();
    expect(inSidebar().getByText("ventas")).toBeTruthy();
    expect(calls.some((c) => c.cmd === "connect_profile" && c.args.id === "p1")).toBe(true);
    expect(calls.some((c) => c.cmd === "mongo_connect" && c.args.id === "m1")).toBe(true);

    // Desconectar uno no cierra el otro.
    await user.click(inSidebar().getAllByTitle("Desconectar")[1]);
    await waitFor(() => expect(inSidebar().queryByText("ventas")).toBeNull());
    expect(inSidebar().getByText("erp_db")).toBeTruthy();
  });

  it("reconectar vuelve a abrir la sesión de PostgreSQL sin cerrar el árbol", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con dev_erp/));
    await inSidebar().findByText("erp_db");

    await user.click(inSidebar().getByTitle("Reconectar (usa las credenciales guardadas)"));
    await waitFor(() => expect(calls.some((c) => c.cmd === "reconnect_profile" && c.args.id === "p1")).toBe(true));
    expect(inSidebar().getByText("erp_db")).toBeTruthy();
    expect(calls.filter((c) => c.cmd === "connect_profile")).toHaveLength(1);
    expect(screen.queryByText(/No se pudo reconectar/)).toBeNull();
  });

  it("si reconectar falla se avisa y el árbol queda como estaba", async () => {
    reconnectFails = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con dev_erp/));
    await inSidebar().findByText("erp_db");

    await user.click(inSidebar().getByTitle("Reconectar (usa las credenciales guardadas)"));
    expect(await screen.findByText(/No se pudo reconectar dev_erp \/ erp_db: connection refused/)).toBeTruthy();
    expect(inSidebar().getByText("erp_db")).toBeTruthy();
  });

  it("reconectar una conexión de MongoDB abre la sesión de nuevo y recarga las bases", async () => {
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    await inSidebar().findByText("ventas");

    await user.click(inSidebar().getByTitle("Reconectar (usa las credenciales guardadas)"));
    await waitFor(() => expect(calls.filter((c) => c.cmd === "mongo_connect")).toHaveLength(2));
    expect(await inSidebar().findByText("ventas")).toBeTruthy();
  });

  it("desconectar cierra el árbol de la conexión", async () => {
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    await inSidebar().findByText("ventas");
    await user.click(inSidebar().getByTitle("Desconectar"));
    await waitFor(() => expect(inSidebar().queryByText("ventas")).toBeNull());
    expect(calls.some((c) => c.cmd === "disconnect_profile" && c.args.id === "m1")).toBe(true);
  });
});

describe("vista JSON de MongoDB", () => {
  const openCollection = async (user: ReturnType<typeof userEvent.setup>) => {
    withMongoProfile = true;
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    await user.click(await inSidebar().findByText("ventas"));
    await user.dblClick(await inSidebar().findByText("orders"));
    await screen.findByText("Ana");
  };

  it("la colección alterna entre tabla y una lista de documentos en JSON legible", async () => {
    const user = userEvent.setup();
    await openCollection(user);
    const view = screen.getByRole("group", { name: "Vista" });
    expect(within(view).getByRole("button", { name: "Tabla" }).className).toContain("active");

    await user.click(within(view).getByRole("button", { name: "JSON" }));
    const list = await screen.findByLabelText("Documentos en JSON");
    // Los números salen como números, no como {"$numberInt":"30"}; los tipos sin equivalente en JSON se conservan.
    expect(list.textContent).toContain('"name": "Ana"');
    expect(list.textContent).toContain('"age": 30');
    expect(list.textContent).toContain('"$oid": "507f1f77bcf86cd799439011"');
    expect(list.textContent).not.toContain("$numberInt");
    expect(within(list).getAllByRole("button", { name: /Copiar/ })).toHaveLength(3);
    expect(screen.queryByRole("table")).toBeNull();

    await user.click(within(view).getByRole("button", { name: "Tabla" }));
    expect(await screen.findByText("Beto")).toBeTruthy();
    expect(screen.queryByLabelText("Documentos en JSON")).toBeNull();
  });

  it("el visor de un documento alterna entre árbol y JSON", async () => {
    const user = userEvent.setup();
    await openCollection(user);
    const row = screen.getByText("Ana").closest("tr") as HTMLElement;
    await user.click(within(row).getAllByRole("cell")[0]);
    await user.click(await screen.findByRole("button", { name: "Ver documento" }));

    const viewer = await screen.findByRole("complementary", { name: "Documento" });
    expect(within(viewer).getByText("ObjectId")).toBeTruthy(); // árbol por omisión

    await user.click(within(viewer).getByRole("button", { name: "JSON" }));
    expect(viewer.textContent).toContain('"city": "Lima"');
    expect(viewer.textContent).toContain('"age": 30');
    expect(within(viewer).queryByText("ObjectId")).toBeNull();

    await user.click(within(viewer).getByRole("button", { name: "Árbol" }));
    expect(within(viewer).getByText("ObjectId")).toBeTruthy();
  });
});

describe("MongoDB: autocompletado de la búsqueda", () => {
  const openCollection = async (user: ReturnType<typeof userEvent.setup>) => {
    withMongoProfile = true;
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    await user.click(await inSidebar().findByText("ventas"));
    await user.dblClick(await inSidebar().findByText("orders"));
    await screen.findByText("Ana");
    return screen.getByRole("textbox", { name: "Filtro" }) as HTMLInputElement;
  };
  const options = () => screen.queryAllByRole("option").map((o) => o.textContent ?? "");

  it("sugiere campos al escribir, incluidos los anidados, y los acepta con el teclado", async () => {
    const user = userEvent.setup();
    const filter = await openCollection(user);

    await user.type(filter, "ag");
    expect(await screen.findByRole("listbox")).toBeTruthy();
    expect(options()[0]).toContain("age");

    await user.keyboard("{ArrowDown}{Tab}");
    expect(filter.value).toBe("age=");

    // Tras aceptar el campo aparecen enseguida los valores vistos.
    await waitFor(() => expect(options().some((o) => o.startsWith("41"))).toBe(true));
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(filter.value).toBe("age=41");
    // Y esa Enter solo aceptó la sugerencia: no lanzó la búsqueda.
    expect(calls.filter((c) => c.cmd === "mongo_find").length).toBe(1);
  });

  it("encuentra campos anidados por lo que se escribe", async () => {
    const user = userEvent.setup();
    const filter = await openCollection(user);
    await user.type(filter, "cit");
    await screen.findByRole("listbox");
    expect(options().some((o) => o.startsWith("addr.city"))).toBe(true);
  });

  it("con un campo completo ofrece los operadores, y con el operador, los valores", async () => {
    const user = userEvent.setup();
    const filter = await openCollection(user);
    await user.type(filter, "age");
    await screen.findByRole("listbox");
    expect(options().some((o) => o.startsWith("age >") && o.includes("mayor que"))).toBe(true);

    await user.type(filter, ">");
    await waitFor(() => expect(options().some((o) => o.startsWith("30"))).toBe(true));
  });

  it("Esc cierra la lista, Ctrl+Espacio la abre y Enter sin elegir lanza la búsqueda", async () => {
    const user = userEvent.setup();
    const filter = await openCollection(user);
    await user.type(filter, "na");
    await screen.findByRole("listbox");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();

    await user.clear(filter);
    await user.click(filter);
    await user.keyboard("{Control>} {/Control}");
    expect(await screen.findByRole("listbox")).toBeTruthy();
    expect(options()[0]).toContain("_id");
    await user.keyboard("{Escape}");

    await user.type(filter, "name=Ana{Enter}");
    await waitFor(() => expect(calls.filter((c) => c.cmd === "mongo_find").length).toBe(2));
    expect(JSON.parse(String(calls.filter((c) => c.cmd === "mongo_find").pop()?.args.filter))).toEqual({ name: "Ana" });
  });

  it("se puede elegir con el ratón y el campo conserva el foco", async () => {
    const user = userEvent.setup();
    const filter = await openCollection(user);
    await user.type(filter, "nam");
    const option = (await screen.findAllByRole("option")).find((o) => (o.textContent ?? "").startsWith("name"))!;
    await user.click(option);
    expect(filter.value).toBe("name=");
    expect(document.activeElement).toBe(filter);
  });

  it("también ayuda en el JSON y en el orden", async () => {
    const user = userEvent.setup();
    const filter = await openCollection(user);
    await user.type(filter, '{{ "ag');
    await screen.findByRole("listbox");
    await user.keyboard("{Tab}");
    expect(filter.value).toBe('{ "age"');

    await user.clear(filter);
    await user.click(screen.getByRole("button", { name: "Orden y campos" }));
    const sort = screen.getByRole("textbox", { name: "Orden" }) as HTMLInputElement;
    await user.type(sort, "-na");
    await screen.findByRole("listbox");
    await user.keyboard("{Tab}");
    expect(sort.value).toBe("-name");
  });
});

describe("vista de documentos al estilo mongosh", () => {
  const openCollection = async (user: ReturnType<typeof userEvent.setup>) => {
    withMongoProfile = true;
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    await user.click(await inSidebar().findByText("ventas"));
    await user.dblClick(await inSidebar().findByText("orders"));
    await screen.findByText("Ana");
  };

  it("la vista Documentos muestra ObjectId('…') y claves sin comillas, como Compass", async () => {
    const user = userEvent.setup();
    await openCollection(user);
    await user.click(within(screen.getByRole("group", { name: "Vista" })).getByRole("button", { name: "Documentos" }));
    const list = await screen.findByLabelText("Lista de documentos");
    expect(list.textContent).toContain("_id: ObjectId('507f1f77bcf86cd799439011')");
    expect(list.textContent).toContain('name: "Ana"');
    expect(list.textContent).toContain("age: 30");
    expect(list.textContent).toContain("addr: {");
    expect(list.textContent).not.toContain("$oid");
    expect(within(list).getAllByRole("button", { name: /Copiar/ })).toHaveLength(3);
  });

  it("el visor tiene Árbol, Documento y JSON", async () => {
    const user = userEvent.setup();
    await openCollection(user);
    const row = screen.getByText("Ana").closest("tr") as HTMLElement;
    await user.click(within(row).getAllByRole("cell")[0]);
    await user.click(await screen.findByRole("button", { name: "Ver documento" }));
    const viewer = await screen.findByRole("complementary", { name: "Documento" });

    await user.click(within(viewer).getByRole("button", { name: "Documento" }));
    expect(viewer.textContent).toContain("_id: ObjectId('507f1f77bcf86cd799439011')");
    expect(viewer.textContent).toContain('city: "Lima"');

    await user.click(within(viewer).getByRole("button", { name: "JSON" }));
    expect(viewer.textContent).toContain('"$oid": "507f1f77bcf86cd799439011"');
  });
});

describe("MongoDB: formato por omisión y preferencia", () => {
  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    withMongoProfile = true;
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    await user.click(await inSidebar().findByText("ventas"));
    await user.dblClick(await inSidebar().findByText("orders"));
  };

  it("sin preferencia guardada abre la lista de documentos al estilo mongosh y el visor en modo Documento", async () => {
    localStorage.removeItem("hyrax-mongo-view");
    localStorage.removeItem("hyrax-mongo-viewer");
    const user = userEvent.setup();
    await open(user);

    const list = await screen.findByLabelText("Lista de documentos");
    expect(list.textContent).toContain("_id: ObjectId('507f1f77bcf86cd799439011')");
    expect(within(screen.getByRole("group", { name: "Vista" })).getByRole("button", { name: "Documentos" }).className).toContain("active");

    // El visor se abre desde la tabla (que tiene selección de filas) y arranca en «Documento».
    await user.click(within(screen.getByRole("group", { name: "Vista" })).getByRole("button", { name: "Tabla" }));
    const row = (await screen.findByText("Ana")).closest("tr") as HTMLElement;
    await user.click(within(row).getAllByRole("cell")[0]);
    await user.click(await screen.findByRole("button", { name: "Ver documento" }));
    const viewer = await screen.findByRole("complementary", { name: "Documento" });
    expect(within(viewer).getByRole("button", { name: "Documento" }).className).toContain("active");
    expect(viewer.textContent).toContain("ObjectId('507f1f77bcf86cd799439011')");
  });

  it("recuerda la vista elegida al abrir otra colección", async () => {
    localStorage.removeItem("hyrax-mongo-view");
    const user = userEvent.setup();
    await open(user);
    await screen.findByLabelText("Lista de documentos");
    await user.click(within(screen.getByRole("group", { name: "Vista" })).getByRole("button", { name: "JSON" }));
    expect(localStorage.getItem("hyrax-mongo-view")).toBe("json");

    cleanup();
    await open(userEvent.setup());
    const list = await screen.findByLabelText("Documentos en JSON");
    expect(list.textContent).toContain('"$oid"');
  });

  it("si el almacenamiento falla usa el valor por omisión sin romperse", async () => {
    const original = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) {
      if (key.startsWith("hyrax-mongo-")) throw new Error("sin acceso");
      return original.call(this, key);
    };
    try {
      const user = userEvent.setup();
      await open(user);
      expect(await screen.findByLabelText("Lista de documentos")).toBeTruthy();
    } finally {
      Storage.prototype.getItem = original;
    }
  });
});

describe("ajustes e idioma", () => {
  it("el botón de ajustes abre el diálogo y cambiar el idioma se aplica al instante y se recuerda", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");

    await user.click(inSidebar().getByRole("button", { name: "Ajustes" }));
    const dialog = await screen.findByRole("dialog", { name: "Ajustes" });
    expect(within(dialog).getByRole("heading", { name: "Ajustes" })).toBeTruthy();

    await user.selectOptions(within(dialog).getByLabelText("Idioma"), "en");
    expect(getLang()).toBe("en");
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeTruthy();
    expect(localStorage.getItem("hyrax-lang")).toBe("en");

    await user.selectOptions(screen.getByLabelText("Language"), "es");
    expect(await screen.findByRole("dialog", { name: "Ajustes" })).toBeTruthy();
    expect(localStorage.getItem("hyrax-lang")).toBe("es");
  });

  it("desde los ajustes se cambia el tema y se llega a borrar los datos guardados", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(inSidebar().getByRole("button", { name: "Ajustes" }));
    const dialog = await screen.findByRole("dialog", { name: "Ajustes" });

    await user.click(within(dialog).getByRole("button", { name: "Oscuro" }));
    expect(localStorage.getItem("hyrax-theme")).toBe("dark");
    await user.click(within(dialog).getByRole("button", { name: "Claro" }));
    expect(localStorage.getItem("hyrax-theme")).toBe("light");
    await user.click(within(dialog).getByRole("button", { name: "Cálido" }));
    expect(localStorage.getItem("hyrax-theme")).toBe("warm");
    expect(document.documentElement.getAttribute("data-mode")).toBe("light");

    await user.click(within(dialog).getByRole("button", { name: /Borrar conexiones y contraseñas guardadas/ }));
    expect(screen.queryByRole("dialog", { name: "Ajustes" })).toBeNull();
    expect(await screen.findByRole("dialog", { name: "Borrar datos guardados" })).toBeTruthy();
  });

  it("Cerrar cierra el diálogo", async () => {
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.click(inSidebar().getByRole("button", { name: "Ajustes" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Ajustes" })).getByRole("button", { name: "Cerrar" }));
    expect(screen.queryByRole("dialog", { name: "Ajustes" })).toBeNull();
  });
});

describe("interfaz en inglés", () => {
  const SPANISH = /[áéíóúñ¿¡]/;
  const noSpanish = (el: HTMLElement | Element) => {
    const found = (el.textContent ?? "").match(/.{0,30}[áéíóúñ¿¡].{0,30}/g);
    expect(found, "texto en español en la interfaz en inglés").toBeNull();
    expect(SPANISH.test(el.textContent ?? "")).toBe(false);
  };
  const attrs = (root: ParentNode) =>
    [...root.querySelectorAll("[title],[aria-label],[placeholder]")]
      .flatMap((e) => [e.getAttribute("title"), e.getAttribute("aria-label"), e.getAttribute("placeholder")])
      .filter((v): v is string => !!v);

  it("la pantalla de inicio y la barra lateral salen en inglés, sin acentos del español", async () => {
    setLang("en");
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText("Desktop database client")).toBeTruthy();
    expect(screen.getByRole("button", { name: "New PostgreSQL connection" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New MongoDB connection" })).toBeTruthy();
    expect(screen.getByText("Connections")).toBeTruthy();
    expect(await onStart(user, "Connect to mongo_demo")).toBeTruthy();
    expect(screen.getByText(/New connections open in read-only mode\./)).toBeTruthy();
    noSpanish(document.body);
    expect(attrs(document.body).filter((a) => SPANISH.test(a))).toEqual([]);
  });

  it("el formulario de conexión de MongoDB sale en inglés", async () => {
    setLang("en");
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "New MongoDB connection" }));
    const dialog = await screen.findByRole("radiogroup", { name: "Engine" });
    expect(dialog).toBeTruthy();
    expect(screen.getByText("Authentication database")).toBeTruthy();
    expect(screen.getByText("Database (optional)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Test" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    const modal = document.querySelector(".modal") as HTMLElement;
    noSpanish(modal);
    expect(attrs(modal).filter((a) => SPANISH.test(a))).toEqual([]);
  });

  it("el formulario de conexión de PostgreSQL con túnel SSH sale en inglés", async () => {
    setLang("en");
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "New PostgreSQL connection" }));
    await user.click(screen.getByLabelText(/Connect through an SSH tunnel/));
    expect(screen.getByText("SSH host")).toBeTruthy();
    expect(screen.getByText(/Press “Test” to see the server's fingerprint/)).toBeTruthy();
    noSpanish(document.querySelector(".modal") as HTMLElement);
  });

  it("la colección de MongoDB sale en inglés: vistas, filtro, sugerencias y visor", async () => {
    setLang("en");
    localStorage.setItem("hyrax-mongo-view", "table");
    localStorage.setItem("hyrax-mongo-viewer", "doc");
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, "Connect to mongo_demo"));
    await user.click(await inSidebar().findByText("ventas"));
    await user.dblClick(await inSidebar().findByText("orders"));
    await screen.findByText("Ana");

    const view = screen.getByRole("group", { name: "View" });
    expect(within(view).getByRole("button", { name: "Documents" })).toBeTruthy();
    expect(within(view).getByRole("button", { name: "Table" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Exact count" })).toBeTruthy();
    expect(screen.getByText(/≈ 3 documents \(estimated\)/)).toBeTruthy();

    // sugerencias
    await user.type(screen.getByRole("textbox", { name: "Filter" }), "age");
    const list = await screen.findByRole("listbox");
    expect(list.textContent).toContain("greater than");
    await user.keyboard("{Escape}");

    // visor
    const row = screen.getByText("Ana").closest("tr") as HTMLElement;
    await user.click(within(row).getAllByRole("cell")[0]);
    await user.click(await screen.findByRole("button", { name: "View document" }));
    const viewer = await screen.findByRole("complementary", { name: "Document" });
    expect(within(viewer).getByRole("button", { name: "Tree" })).toBeTruthy();
    noSpanish(document.body);
    expect(attrs(document.body).filter((a) => SPANISH.test(a))).toEqual([]);
  });

  it("una consulta de MongoDB mal escrita da el error en inglés", async () => {
    setLang("en");
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, "Connect to mongo_demo"));
    await user.click(await inSidebar().findByText("ventas"));
    await user.dblClick(await inSidebar().findByText("orders"));
    await screen.findByText("Ana");
    await user.type(screen.getByRole("textbox", { name: "Filter" }), "this makes no sense{Enter}");
    expect(await screen.findByText(/I do not understand “this makes no sense”/)).toBeTruthy();
  });

  it("los ajustes cambian el idioma de toda la aplicación sin recargar", async () => {
    setLang("en");
    const user = userEvent.setup();
    render(<App />);
    await screen.findByText("Connections");
    await user.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    await user.selectOptions(within(dialog).getByLabelText("Language"), "es");
    // el diálogo y la pantalla de inicio de detrás cambian al instante
    expect(await screen.findByRole("dialog", { name: "Ajustes" })).toBeTruthy();
    expect(screen.getByText("Conexiones")).toBeTruthy();
    expect(screen.getByText("Cliente de bases de datos de escritorio")).toBeTruthy();
    expect(getLang()).toBe("es");
  });

  it("borrar los datos guardados pide ERASE en inglés y el backend lo recibe tal cual", async () => {
    setLang("en");
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    await user.keyboard("{Control>}{Shift>}a{/Shift}{/Control}");
    await user.type(await screen.findByRole("textbox", { name: "Commands" }), "erase saved");
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Erase saved data" });
    noSpanish(dialog);
    const confirm = within(dialog).getByRole("button", { name: "Erase everything" }) as HTMLButtonElement;
    const input = within(dialog).getByRole("textbox", { name: "Type ERASE to confirm" });
    await user.type(input, "BORRAR");
    expect(confirm.disabled).toBe(true); // la palabra es la del idioma actual
    await user.clear(input);
    await user.type(input, "ERASE");
    expect(confirm.disabled).toBe(false);
    await user.click(confirm);
    await waitFor(() => expect(calls.find((c) => c.cmd === "reset_app_data")?.args).toEqual({ confirm: "ERASE" }));
  });
});

describe("interfaz en inglés: PostgreSQL", () => {
  const SPANISH = /[áéíóúñ¿¡]/;
  const check = (label: string, root: ParentNode = document.body) => {
    const text = (root as HTMLElement).textContent ?? "";
    const found = text.match(/.{0,40}[áéíóúñ¿¡].{0,40}/g);
    if (found) throw new Error(`${label}: texto en español → ${found.join(" || ")}`);
    const attrs = [...root.querySelectorAll("[title],[aria-label],[placeholder]")]
      .flatMap((e) => [e.getAttribute("title"), e.getAttribute("aria-label"), e.getAttribute("placeholder")])
      .filter((v): v is string => !!v && SPANISH.test(v));
    expect(attrs, `${label}: atributos en español`).toEqual([]);
  };

  it("la tabla, su estructura, el DDL, el editor SQL, la importación y el borrado salen en inglés", async () => {
    setLang("en");
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(await screen.findByText("erp_db"));
    await user.click(await screen.findByText("orders"));
    await user.dblClick(screen.getByText("orders"));
    await screen.findByText("Exact count");
    check("tabla");

    await user.click(screen.getByText("Structure"));
    await screen.findByText(/Foreign keys \(1\)/);
    check("estructura");

    await user.click(screen.getByText("DDL"));
    await screen.findByText("Open in SQL editor");
    check("DDL");

    await user.click(screen.getByText("Data"));
    await user.click(await screen.findByText("Import…"));
    const importDialog = await screen.findByRole("dialog", { name: "Import data" });
    check("importar", importDialog);
    await user.click(within(importDialog).getByRole("button", { name: "Close" }));

    await user.click(screen.getByRole("button", { name: /SQL$/ }));
    await screen.findByText("Run all");
    check("editor SQL");
  });

  it("el menú contextual y el diálogo de eliminar salen en inglés", async () => {
    setLang("en");
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(await screen.findByText("erp_db"));
    fireEvent.contextMenu(await screen.findByText("orders"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent?.trim())).toEqual([
      "Open data",
      "View DDL",
      "Modify table…",
      "ER diagram of this table",
      "Compare with another table…",
      "New SELECT query",
      "Copy name",
      "Add to favorites",
      "Drop table…",
    ]);
    check("menú", menu);
    await user.click(within(menu).getByRole("menuitem", { name: /Drop table/ }));
    const dialog = await screen.findByRole("dialog", { name: "Confirm deletion" });
    expect(within(dialog).getByText(/cannot be undone/)).toBeTruthy();
    expect(within(dialog).getByText("Will run:")).toBeTruthy();
    check("eliminar", dialog);
  });

  it("el chip de modo y la confirmación de escritura salen en inglés", async () => {
    setLang("en");
    const user = userEvent.setup();
    render(<App />);
    await user.click(await inSidebar().findByText("dev_erp"));
    await screen.findByText("erp_db");
    await user.click(await screen.findByText("erp_db"));
    await user.dblClick(await screen.findByText("orders"));
    await screen.findByText("Exact count");
    await user.click(screen.getAllByRole("button", { name: /Read-only/ })[0]);
    const dialog = document.querySelector(".modal") as HTMLElement;
    expect(within(dialog).getByText(/You are about to allow writes on/)).toBeTruthy();
    check("modo escritura", dialog);
  });
});

describe("errores del backend en inglés", () => {
  it("un error de conexión que llega en español de Rust se muestra en inglés", async () => {
    setLang("en");
    mongoConnectError = "No se pudo conectar con MongoDB: Server selection timeout";
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, "Connect to mongo_demo"));
    expect(await screen.findByText("Could not connect: Could not connect to MongoDB: Server selection timeout")).toBeTruthy();
  });

  it("el error de una consulta de MongoDB mantiene el detalle del servidor y traduce la plantilla", async () => {
    setLang("en");
    mongoFindError = "El nombre de la colección no es válido.";
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, "Connect to mongo_demo"));
    await user.click(await inSidebar().findByText("ventas"));
    await user.dblClick(await inSidebar().findByText("orders"));
    expect(await screen.findByText("The collection name is not valid.")).toBeTruthy();
  });

  it("en español el mensaje queda como lo manda el backend", async () => {
    mongoFindError = "El nombre de la colección no es válido.";
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    await user.click(await inSidebar().findByText("ventas"));
    await user.dblClick(await inSidebar().findByText("orders"));
    expect(await screen.findByText("El nombre de la colección no es válido.")).toBeTruthy();
  });
});

describe("crear una base de datos", () => {
  const openDialog = async (user: ReturnType<typeof userEvent.setup>) => {
    render(<App />);
    await user.click(await onStart(user, /Conectar con dev_erp/));
    await inSidebar().findByText("erp_db");
    fireEvent.contextMenu(inSidebar().getByText("dev_erp"));
    await user.click(await screen.findByRole("menuitem", { name: /Crear base de datos/ }));
    return screen.findByRole("dialog", { name: "Crear base de datos" });
  };
  const createButton = (d: HTMLElement) => within(d).getByRole("button", { name: "Crear" }) as HTMLButtonElement;

  it("el clic derecho en la conexión ofrece crear, y con la escritura habilitada crea la base", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    const d = await openDialog(user);
    expect(createButton(d).disabled).toBe(true);

    await user.type(within(d).getByLabelText("Nombre de la nueva base"), "nueva_base");
    expect(within(d).getByText('CREATE DATABASE "nueva_base";')).toBeTruthy();
    await user.click(createButton(d));

    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === "create_database").pop()?.args).toEqual({ id: "p1", name: "nueva_base" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Crear base de datos" })).toBeNull());
    expect(calls.filter((c) => c.cmd === "list_databases").length).toBeGreaterThan(1);
  });

  it("con la sesión en solo lectura no deja crear hasta habilitar la escritura", async () => {
    const user = userEvent.setup();
    const d = await openDialog(user);
    await user.type(within(d).getByLabelText("Nombre de la nueva base"), "nueva_base");
    expect(createButton(d).disabled).toBe(true);
    expect(within(d).getByText(/La escritura está deshabilitada/)).toBeTruthy();

    await user.click(within(d).getByRole("button", { name: "Habilitar escritura" }));
    await waitFor(() => expect(createButton(d).disabled).toBe(false));
    expect(calls.some((c) => c.cmd === "create_database")).toBe(false);
  });

  it("avisa de un nombre repetido y muestra el error del servidor", async () => {
    readOnlyState = false;
    createError = 'ERROR: permission denied to create database';
    const user = userEvent.setup();
    const d = await openDialog(user);
    const input = within(d).getByLabelText("Nombre de la nueva base");

    await user.type(input, "erp_db");
    expect(within(d).getByText("Ya existe una base con ese nombre.")).toBeTruthy();
    expect(createButton(d).disabled).toBe(true);

    await user.clear(input);
    await user.type(input, "otra");
    await user.click(createButton(d));
    expect(await within(d).findByText(/permission denied to create database/)).toBeTruthy();
    expect(createButton(d).disabled).toBe(false);
  });

  it("el menú de una base también ofrece crear", async () => {
    readOnlyState = false;
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con dev_erp/));
    fireEvent.contextMenu(await inSidebar().findByText("postgres"));
    expect(await screen.findByRole("menuitem", { name: /Crear base de datos/ })).toBeTruthy();
  });
});


describe("carpetas de conexiones por categoría y motor", () => {
  const folderLabels = () =>
    Array.from((document.querySelector("aside") as HTMLElement).querySelectorAll(".tree-folder > .tree-row .label")).map(
      (el) => el.textContent,
    );
  const stored = () => JSON.parse(localStorage.getItem("hyrax-sidebar-folders") ?? "{}");
  const hiddenBody = (name: string, level: number) => {
    let node: Element | null = inSidebar().getByText(name);
    for (let i = 0; i <= level; i++) node = node?.parentElement?.closest(".tree-folder-body") ?? null;
    return node?.hasAttribute("hidden");
  };

  it("agrupa las conexiones por categoría y, dentro, por motor, y ya no etiqueta cada una con «Mongo»", async () => {
    localStorage.removeItem("hyrax-sidebar-folders");
    withMongoProfile = true;
    render(<App />);
    await inSidebar().findByText("dev_erp");

    expect(folderLabels()).toEqual(["Relacional", "PostgreSQL", "Documentos", "MongoDB"]);
    const pgBody = inSidebar().getByText("dev_erp").closest(".tree-folder-body");
    const mongoBody = inSidebar().getByText("mongo_demo").closest(".tree-folder-body");
    expect(pgBody).not.toBe(mongoBody);
    // La carpeta del motor está dentro de la de su categoría.
    expect(pgBody?.parentElement?.parentElement?.closest(".tree-folder-body")).not.toBeNull();
    expect(inSidebar().queryByText("Mongo")).toBeNull();
  });

  it("el clic derecho en una carpeta ofrece una conexión nueva de su motor, aunque no haya nada que reordenar", async () => {
    localStorage.removeItem("hyrax-sidebar-folders");
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    fireEvent.contextMenu(inSidebar().getByText("PostgreSQL"));
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Nueva conexión PostgreSQL"]);
    expect(screen.queryByRole("separator")).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "Nueva conexión PostgreSQL" }));
    const picker = await screen.findByRole("radiogroup", { name: "Motor" });
    expect(within(picker).getByRole("radio", { name: "PostgreSQL" }).getAttribute("aria-checked")).toBe("true");
  });

  it("sin conexiones de una categoría no aparece su carpeta", async () => {
    localStorage.removeItem("hyrax-sidebar-folders");
    render(<App />);
    await inSidebar().findByText("dev_erp");
    expect(folderLabels()).toEqual(["Relacional", "PostgreSQL"]);
  });

  it("bajar o subir una categoría cambia el orden y se recuerda", async () => {
    localStorage.removeItem("hyrax-sidebar-folders");
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    // La primera categoría solo puede bajar y la última solo subir; un motor solo en su categoría no se mueve.
    expect(inSidebar().getAllByTitle("Bajar carpeta")).toHaveLength(1);
    expect(inSidebar().getAllByTitle("Subir carpeta")).toHaveLength(1);

    await user.click(inSidebar().getByTitle("Bajar carpeta"));
    expect(folderLabels()).toEqual(["Documentos", "MongoDB", "Relacional", "PostgreSQL"]);
    expect(stored().categories).toEqual(["document", "relational", "keyvalue"]);

    await user.click(inSidebar().getByTitle("Subir carpeta"));
    expect(folderLabels()).toEqual(["Relacional", "PostgreSQL", "Documentos", "MongoDB"]);
  });

  it("el orden guardado se aplica al abrir y una carpeta se pliega sin perder su contenido", async () => {
    localStorage.setItem(
      "hyrax-sidebar-folders",
      JSON.stringify({ categories: ["document", "relational"], order: ["postgres", "mongodb"], collapsed: [] }),
    );
    withMongoProfile = true;
    const user = userEvent.setup();
    render(<App />);
    await inSidebar().findByText("dev_erp");
    expect(folderLabels()).toEqual(["Documentos", "MongoDB", "Relacional", "PostgreSQL"]);

    await user.click(inSidebar().getByText("PostgreSQL"));
    expect(hiddenBody("dev_erp", 0)).toBe(true);
    expect(stored().collapsed).toEqual(["postgres"]);

    await user.click(inSidebar().getByText("PostgreSQL"));
    expect(hiddenBody("dev_erp", 0)).toBe(false);

    await user.click(inSidebar().getByText("Relacional"));
    expect(hiddenBody("dev_erp", 1)).toBe(true);
    expect(stored().collapsed).toEqual(["relational"]);
  });

  it("lo guardado con el formato anterior (una carpeta por motor) sigue valiendo", async () => {
    localStorage.setItem("hyrax-sidebar-folders", JSON.stringify({ order: ["mongodb", "postgres"], collapsed: ["postgres"] }));
    withMongoProfile = true;
    render(<App />);
    await inSidebar().findByText("dev_erp");
    expect(folderLabels()).toEqual(["Relacional", "PostgreSQL", "Documentos", "MongoDB"]);
    expect(hiddenBody("dev_erp", 0)).toBe(true);
    expect(hiddenBody("mongo_demo", 0)).toBe(false);
  });

  it("conectar desde el inicio abre las carpetas plegadas de esa conexión", async () => {
    localStorage.setItem(
      "hyrax-sidebar-folders",
      JSON.stringify({ categories: ["relational", "document"], order: ["postgres", "mongodb"], collapsed: ["relational", "postgres"] }),
    );
    const user = userEvent.setup();
    render(<App />);
    await user.click(await onStart(user, /Conectar con dev_erp/));
    await inSidebar().findByText("erp_db");
    expect(hiddenBody("dev_erp", 0)).toBe(false);
    expect(hiddenBody("dev_erp", 1)).toBe(false);
  });

  it("mover una carpeta solo cambia su lugar entre las carpetas visibles", async () => {
    const { moveWithin } = await import("./components/Sidebar");
    const order = ["a", "b", "c", "d"];
    expect(moveWithin(order, ["a", "b", "c", "d"], "b", 1)).toEqual(["a", "c", "b", "d"]);
    expect(moveWithin(order, ["a", "b", "c", "d"], "b", -1)).toEqual(["b", "a", "c", "d"]);
    // Con «c» oculta, bajar «b» lo pasa por encima de la vecina visible «d».
    expect(moveWithin(order, ["a", "b", "d"], "b", 1)).toEqual(["a", "c", "d", "b"]);
    // Los extremos no se mueven.
    expect(moveWithin(order, order, "a", -1)).toBe(order);
    expect(moveWithin(order, order, "d", 1)).toBe(order);
    expect(moveWithin(order, order, "x", 1)).toBe(order);
  });
});

describe("crear una colección de MongoDB", () => {
  const openDialog = async (user: ReturnType<typeof userEvent.setup>) => {
    withMongoProfile = true;
    render(<App />);
    await user.click(await onStart(user, /Conectar con mongo_demo/));
    fireEvent.contextMenu(await inSidebar().findByText("ventas"));
    await user.click(await screen.findByRole("menuitem", { name: /Crear colección/ }));
    return screen.findByRole("dialog", { name: "Crear colección" });
  };
  const createButton = (d: HTMLElement) => within(d).getByRole("button", { name: "Crear" }) as HTMLButtonElement;
  const unlock = async (user: ReturnType<typeof userEvent.setup>, d: HTMLElement) => {
    await user.click(within(d).getByRole("button", { name: "Habilitar escritura" }));
    await waitFor(() => expect(within(d).queryByRole("button", { name: "Habilitar escritura" })).toBeNull());
  };

  it("crear una colección exige habilitar antes la escritura", async () => {
    const user = userEvent.setup();
    const d = await openDialog(user);
    await user.type(within(d).getByLabelText("Nombre de la nueva colección"), "clientes");
    expect(createButton(d).disabled).toBe(true);
    await unlock(user, d);
    expect(calls.filter((c) => c.cmd === "mongo_set_read_only").pop()?.args).toMatchObject({ id: "m1", enabled: false, database: "ventas" });
    expect(createButton(d).disabled).toBe(false);
  });

  it("el clic derecho en una base ofrece crear y muestra la operación antes de ejecutarla", async () => {
    const user = userEvent.setup();
    const d = await openDialog(user);
    await unlock(user, d);
    expect(createButton(d).disabled).toBe(true);

    await user.type(within(d).getByLabelText("Nombre de la nueva colección"), "clientes");
    expect(within(d).getByText('db.createCollection("clientes")')).toBeTruthy();
    await user.click(createButton(d));

    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === "mongo_create_collection").pop()?.args).toEqual({
        id: "m1",
        database: "ventas",
        name: "clientes",
        confirm: "",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Crear colección" })).toBeNull());
    expect(calls.filter((c) => c.cmd === "mongo_list_collections").length).toBeGreaterThan(1);
  });

  it("avisa de un nombre repetido o reservado y muestra el error del servidor", async () => {
    createError = "MongoDB: not authorized";
    const user = userEvent.setup();
    const d = await openDialog(user);
    await unlock(user, d);
    const input = within(d).getByLabelText("Nombre de la nueva colección");

    await user.type(input, "orders");
    expect(within(d).getByText("Ya existe una colección con ese nombre.")).toBeTruthy();
    expect(createButton(d).disabled).toBe(true);

    await user.clear(input);
    await user.type(input, "system.x");
    expect(createButton(d).disabled).toBe(true);

    await user.clear(input);
    await user.type(input, "otra");
    await user.click(createButton(d));
    expect(await within(d).findByText(/not authorized/)).toBeTruthy();
    expect(createButton(d).disabled).toBe(false);
  });

  it("en producción pide escribir el nombre de la base antes de crear", async () => {
    const user = userEvent.setup();
    withMongoProfile = true;
    productionMongo = true;
    const d = await openDialog(user);
    await user.type(within(d).getByLabelText("Nombre de la nueva colección"), "nueva");
    expect(createButton(d).disabled).toBe(true);

    await user.type(within(d).getByLabelText("Nombre de la base ventas"), "ventas");
    expect(createButton(d).disabled).toBe(true);
    await unlock(user, d);
    expect(createButton(d).disabled).toBe(false);
    await user.click(createButton(d));
    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === "mongo_create_collection").pop()?.args).toMatchObject({ confirm: "ventas" }),
    );
  });
});
