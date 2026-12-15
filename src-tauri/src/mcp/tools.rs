//! Las herramientas que se le ofrecen a la IA. Todas leen: ninguna escribe, borra ni cambia estructura.
//! PostgreSQL, MongoDB y Redis (SQLite llega después). Cada una exige un acceso activo con el nivel suficiente.

use std::time::Duration;

use serde_json::{json, Value};

use super::channel::Context;
use super::grants::Level;
use super::mask;
use crate::db;
use crate::models::Engine;
use crate::mongo::{browse, inspect, query};
use crate::relational::RelationalEngine;

/// Filas, tiempo y tamaño máximos de una respuesta.
pub const MAX_ROWS: usize = 200;
pub const QUERY_TIMEOUT_MS: u64 = 10_000;
const MAX_DOCS_DEFAULT: i64 = 20;
const ANSWER_BUDGET: usize = 200 * 1024;

/// Resultado de una herramienta: la conexión (alias) y la consulta para la auditoría, y el valor o el error.
pub struct Done {
    pub connection: String,
    pub query: Option<String>,
    pub result: Result<(Value, Option<u64>), String>,
}

impl Done {
    pub fn plain(result: Result<(Value, Option<u64>), String>) -> Done {
        Done { connection: "-".to_string(), query: None, result }
    }
    fn fail(connection: &str, query: Option<String>, message: impl Into<String>) -> Done {
        Done { connection: connection.to_string(), query, result: Err(message.into()) }
    }
}

fn text_arg<'a>(args: &'a Value, name: &str) -> Result<&'a str, String> {
    args.get(name)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("Falta el argumento «{name}»."))
}

/// Un documento de MongoDB dado como texto JSON o como objeto. Ausente: vacío.
fn doc_text(args: &Value, name: &str) -> String {
    match args.get(name) {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

/// El mensaje de error para la IA: sin las pistas que Hyrax escribe para personas («desactívalo desde la barra del
/// editor…») y con un largo máximo.
fn clip(message: String) -> String {
    let cleaned = message.split("
Hyrax:").next().unwrap_or(&message).trim();
    cleaned.chars().take(500).collect()
}

/// Acepta la petición si hay acceso activo con el nivel pedido y el motor correcto. Devuelve el id, el alias y si los
/// datos sensibles salen sin ocultar: la marca de producción se vuelve a mirar en cada petición.
fn admit(ctx: &Context, args: &Value, needs: Level, engine: Engine) -> Result<(String, String, bool, Option<String>), Done> {
    let alias = text_arg(args, "connection").map_err(|e| Done::fail("-", None, e))?.to_string();
    let (id, grant) = ctx.grants.admit(&alias, needs).map_err(|e| Done::fail(&alias, None, e))?;
    if grant.engine != engine {
        return Err(Done::fail(&alias, None, "Esa herramienta no es para el motor de esa conexión."));
    }
    let reveal = grant.reveal && !grant.production && !ctx.backends.is_production(&id);
    Ok((id, alias, reveal, grant.database))
}

pub fn is_tool(tool: &str) -> bool {
    super::kv_tools::is_tool(tool)
        || matches!(
        tool,
        "list_schemas" | "list_tables" | "describe_table" | "run_query" | "explain" | "list_databases" | "list_collections" | "describe_collection" | "find" | "count" | "aggregate"
    )
}

pub async fn run(ctx: &Context, tool: &str, args: &Value) -> Done {
    match tool {
        "list_schemas" | "list_tables" | "describe_table" | "run_query" | "explain" => postgres(ctx, tool, args).await,
        "list_databases" | "list_collections" | "describe_collection" | "find" | "count" | "aggregate" => mongo(ctx, tool, args).await,
        _ if super::kv_tools::is_tool(tool) => redis(ctx, tool, args).await,
        _ => Done::plain(Err("Herramienta desconocida.".to_string())),
    }
}

// --- PostgreSQL -----------------------------------------------------------------------------------

async fn postgres(ctx: &Context, tool: &str, args: &Value) -> Done {
    let needs = if matches!(tool, "run_query" | "explain") { Level::Data } else { Level::Structure };
    let (id, alias, reveal, database) = match admit(ctx, args, needs, Engine::Postgres) {
        Ok(ok) => ok,
        Err(done) => return done,
    };
    let sql = matches!(tool, "run_query" | "explain").then(|| text_arg(args, "sql").map(str::to_string));
    let sql = match sql {
        Some(Ok(s)) => Some(s),
        Some(Err(e)) => return Done::fail(&alias, None, e),
        None => None,
    };
    let audit_query = sql.clone();
    let outcome = postgres_call(ctx, &id, database.as_deref(), tool, args, sql, reveal).await;
    Done { connection: alias, query: audit_query, result: outcome.map_err(clip) }
}

async fn postgres_call(ctx: &Context, id: &str, database: Option<&str>, tool: &str, args: &Value, sql: Option<String>, reveal: bool) -> Result<(Value, Option<u64>), String> {
    // La base es la que el usuario compartió al dar el acceso: ninguna herramienta recibe un nombre de base.
    let session = ctx.backends.pg_in(id, database).await?;
    let engine: &dyn RelationalEngine = session.as_ref();
    match tool {
        "list_schemas" => {
            let names: Vec<String> = engine.list_schemas().await?.into_iter().filter(|s| !s.is_system).map(|s| s.name).collect();
            let n = names.len() as u64;
            Ok((json!(names), Some(n)))
        }
        "list_tables" => {
            let schema = text_arg(args, "schema")?;
            let tables = engine.list_relations(schema).await?;
            let n = tables.len() as u64;
            Ok((serde_json::to_value(tables).map_err(|e| e.to_string())?, Some(n)))
        }
        "describe_table" => {
            let (schema, table) = (text_arg(args, "schema")?, text_arg(args, "table")?);
            let structure = engine.table_structure(schema, table).await?;
            let mut value = serde_json::to_value(structure).map_err(|e| e.to_string())?;
            if let Some(columns) = value.get_mut("columns").and_then(Value::as_array_mut) {
                for column in columns {
                    let masked = column.get("name").and_then(Value::as_str).is_some_and(mask::is_sensitive) && !reveal;
                    if let Some(obj) = column.as_object_mut() {
                        obj.insert("masked".to_string(), Value::Bool(masked));
                    }
                }
            }
            Ok((value, None))
        }
        "run_query" | "explain" => {
            let sql = sql.unwrap_or_default();
            if let Some(word) = mask::mentions_sensitive(&sql).filter(|_| !reveal) {
                return Err(format!("La consulta menciona «{word}», que parece un dato sensible: la IA no puede consultarlo."));
            }
            let explain = tool == "explain";
            let text = if explain {
                if crate::sqlscan::mentions_any(&sql, &["analyze", "analyse"]).is_some() {
                    return Err("EXPLAIN ANALYZE ejecuta la consulta: no está permitido. Usa explain sin ANALYZE.".to_string());
                }
                db::check_ai_sql(&sql)?;
                if crate::sqlscan::first_keyword(&sql) == "explain" {
                    sql
                } else {
                    format!("EXPLAIN (FORMAT TEXT) {sql}")
                }
            } else {
                sql
            };
            let mut sets = db::run_ai_query(&session, &text, MAX_ROWS, QUERY_TIMEOUT_MS).await?;
            let mut set = if sets.is_empty() { Default::default() } else { sets.remove(0) };
            let masked = if reveal { mask::cut_cells(&mut set) } else { mask::mask_result(&mut set) };
            let cut = mask::fit_rows(&mut set.rows, ANSWER_BUDGET);
            let n = set.rows.len() as u64;
            Ok((
                json!({ "columns": set.columns, "rows": set.rows, "rowCount": n, "truncated": set.truncated || cut, "maskedColumns": masked }),
                Some(n),
            ))
        }
        _ => Err("Herramienta desconocida.".to_string()),
    }
}

// --- Redis ----------------------------------------------------------------------------------------

async fn redis(ctx: &Context, tool: &str, args: &Value) -> Done {
    let needs = if tool == "get_key" { Level::Data } else { Level::Structure };
    let (id, alias, reveal, _) = match admit(ctx, args, needs, Engine::Redis) {
        Ok(ok) => ok,
        Err(done) => return done,
    };
    let audit_query = super::kv_tools::audit_text(tool, args);
    let outcome = async {
        let session = ctx.backends.redis(&id).await?;
        super::kv_tools::run(&session, tool, args, reveal).await
    }
    .await;
    Done { connection: alias, query: audit_query, result: outcome.map_err(clip) }
}

// --- MongoDB --------------------------------------------------------------------------------------

fn mongo_limit(args: &Value) -> i64 {
    args.get("limit").and_then(Value::as_i64).unwrap_or(MAX_DOCS_DEFAULT).clamp(1, query::MAX_LIMIT)
}

fn page_value(page: browse::FindPage, reveal: bool) -> (Value, Option<u64>) {
    let mut masked = 0usize;
    let mut docs: Vec<Value> = page
        .documents
        .iter()
        .map(|text| {
            let (value, count) = if reveal { (mask::plain_document(text), 0) } else { mask::masked_document(text) };
            masked += count;
            value
        })
        .collect();
    let mut cut = page.truncated;
    while !docs.is_empty() && serde_json::to_string(&docs).map(|s| s.len()).unwrap_or(usize::MAX) > ANSWER_BUDGET {
        docs.truncate(docs.len() / 2);
        cut = true;
    }
    let n = docs.len() as u64;
    (json!({ "documents": docs, "count": n, "truncated": cut, "maskedFields": masked }), Some(n))
}

async fn mongo(ctx: &Context, tool: &str, args: &Value) -> Done {
    let needs = if matches!(tool, "find" | "count" | "aggregate") { Level::Data } else { Level::Structure };
    let (id, alias, reveal, _) = match admit(ctx, args, needs, Engine::Mongodb) {
        Ok(ok) => ok,
        Err(done) => return done,
    };
    // Lo que se registra en la auditoría: el filtro o el pipeline pedidos.
    let audit_query = match tool {
        "find" | "count" => Some(doc_text(args, "filter")).filter(|s| !s.is_empty()),
        "aggregate" => Some(doc_text(args, "pipeline")).filter(|s| !s.is_empty()),
        _ => None,
    };
    let outcome = mongo_call(ctx, &id, tool, args, reveal).await;
    Done { connection: alias, query: audit_query, result: outcome.map_err(clip) }
}

async fn mongo_call(ctx: &Context, id: &str, tool: &str, args: &Value, reveal: bool) -> Result<(Value, Option<u64>), String> {
    let timeout = Duration::from_millis(QUERY_TIMEOUT_MS);
    // Antes de abrir nada: lo que mencione un campo sensible se rechaza (ocultar la salida no impide deducirlo).
    for name in ["filter", "sort", "projection", "pipeline"] {
        if let Some(word) = mask::mentions_sensitive_text(&doc_text(args, name)).filter(|_| !reveal) {
            return Err(format!("La consulta menciona «{word}», que parece un dato sensible: la IA no puede consultarlo."));
        }
    }
    for name in ["projection", "pipeline", "filter"] {
        if !reveal && mask::reshapes_field_names(&doc_text(args, name)) {
            return Err("$objectToArray no está permitido en las consultas de la IA: esconde los nombres de los campos que se enmascaran.".to_string());
        }
    }
    let handle = ctx.backends.mongo(id).await?;
    let client = &handle.client;
    match tool {
        "list_databases" => {
            let list = browse::list_databases(client, &handle.database).await?;
            let n = list.len() as u64;
            Ok((serde_json::to_value(list).map_err(|e| e.to_string())?, Some(n)))
        }
        "list_collections" => {
            let list = browse::list_collections(client, text_arg(args, "database")?).await?;
            let n = list.len() as u64;
            Ok((serde_json::to_value(list).map_err(|e| e.to_string())?, Some(n)))
        }
        "describe_collection" => {
            let (database, collection) = (text_arg(args, "database")?, text_arg(args, "collection")?);
            let indexes = inspect::indexes(client, database, collection).await?;
            let stats = inspect::stats(client, database, collection).await?;
            Ok((json!({ "indexes": indexes, "stats": stats }), None))
        }
        "find" => {
            let (database, collection) = (text_arg(args, "database")?, text_arg(args, "collection")?);
            let params = browse::FindParams {
                filter: query::parse_document(&doc_text(args, "filter"), "El filtro")?,
                sort: query::parse_document(&doc_text(args, "sort"), "El orden")?,
                projection: query::parse_document(&doc_text(args, "projection"), "La proyección")?,
                skip: 0,
                limit: mongo_limit(args),
                timeout,
            };
            Ok(page_value(browse::find(client, database, collection, params).await?, reveal))
        }
        "count" => {
            let (database, collection) = (text_arg(args, "database")?, text_arg(args, "collection")?);
            let filter = query::parse_document(&doc_text(args, "filter"), "El filtro")?;
            let n = browse::count(client, database, collection, filter, timeout).await?;
            Ok((json!({ "count": n }), Some(1)))
        }
        "aggregate" => {
            let (database, collection) = (text_arg(args, "database")?, text_arg(args, "collection")?);
            let pipeline = query::parse_pipeline(&doc_text(args, "pipeline"))?;
            Ok(page_value(browse::aggregate(client, database, collection, pipeline, mongo_limit(args), timeout).await?, reveal))
        }
        _ => Err("Herramienta desconocida.".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_exactly_its_tools_and_none_writes() {
        for tool in ["list_schemas", "list_tables", "describe_table", "run_query", "explain", "list_databases", "list_collections", "describe_collection", "find", "count", "aggregate", "list_redis_databases", "scan_keys", "key_info", "get_key"] {
            assert!(is_tool(tool), "{tool}");
        }
        for tool in ["insert", "update", "delete", "drop", "execute", "run_command", "apply", "write", "ping", ""] {
            assert!(!is_tool(tool), "{tool}");
        }
    }

    #[test]
    fn the_stdio_server_offers_exactly_the_tools_the_app_implements() {
        let source = include_str!("../bin/hyrax-mcp.rs");
        let mut offered: Vec<String> = source
            .match_indices("tool(")
            .filter_map(|(i, _)| {
                let rest = source[i + 5..].trim_start();
                rest.strip_prefix('"').map(|r| r.split('"').next().unwrap_or("").to_string())
            })
            .collect();
        offered.sort();
        let mut implemented: Vec<String> = ["list_schemas", "list_tables", "describe_table", "run_query", "explain", "list_databases", "list_collections", "describe_collection", "find", "count", "aggregate", "list_redis_databases", "scan_keys", "key_info", "get_key"].map(String::from).to_vec();
        implemented.push("list_connections".to_string());
        implemented.sort();
        assert_eq!(offered, implemented);
        for name in &offered {
            assert!(is_tool(name) || name == "list_connections", "{name}");
        }
    }

    #[test]
    fn errors_for_the_ai_drop_the_hints_written_for_people() {
        let raw = "ERROR: cannot execute DELETE in a read-only transaction
Hyrax: esta sesión está en modo solo lectura. Desactívalo desde la barra del editor SQL para escribir.".to_string();
        assert_eq!(clip(raw), "ERROR: cannot execute DELETE in a read-only transaction");
        assert_eq!(clip("x".repeat(900)).chars().count(), 500);
        assert_eq!(clip("Sin pista".to_string()), "Sin pista");
    }

    #[test]
    fn text_arguments_are_trimmed_and_required() {
        let args = json!({ "sql": "  SELECT 1  ", "empty": "   ", "n": 3 });
        assert_eq!(text_arg(&args, "sql").unwrap(), "SELECT 1");
        assert!(text_arg(&args, "empty").is_err() && text_arg(&args, "n").is_err() && text_arg(&args, "missing").is_err());
    }

    #[test]
    fn mongo_documents_come_as_text_or_object() {
        assert_eq!(doc_text(&json!({ "filter": "{\"a\":1}" }), "filter"), "{\"a\":1}");
        assert_eq!(doc_text(&json!({ "filter": { "a": 1 } }), "filter"), "{\"a\":1}");
        assert_eq!(doc_text(&json!({}), "filter"), "");
        assert_eq!(mongo_limit(&json!({})), 20);
        assert_eq!(mongo_limit(&json!({ "limit": 5000 })), 200);
        assert_eq!(mongo_limit(&json!({ "limit": -4 })), 1);
    }
}
