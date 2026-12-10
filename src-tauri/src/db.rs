use std::error::Error;
use std::pin::pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use futures_util::TryStreamExt;
use tokio_postgres::config::SslMode as PgSslMode;
use tokio_postgres::error::SqlState;
use tokio_postgres::{CancelToken, Client, Config, NoTls, SimpleQueryMessage};

use crate::models::*;
use crate::relational::{Dialect, POSTGRES};

pub const COUNT_CAP: u64 = 100_000;
pub const TABLE_TIMEOUT_MS: u64 = 60_000;
pub const COUNT_TIMEOUT_MS: u64 = 300_000;
pub const PROD_MAX_TIMEOUT_MS: u64 = 300_000;
pub const WRITE_WINDOW_SECS: u64 = 600;

pub struct Session {
    pub client: Client,
    pub cancel: CancelToken,
    pub ssl: SslMode,
    pub gate: tokio::sync::RwLock<()>,
    pub production: bool,
    pub database: String,
    pub ca_cert_path: Option<String>,
    pub read_only: AtomicBool,
    pub write_since: Mutex<Option<Instant>>,
    pub write_window: Duration,
    /// Túnel SSH de esta sesión (si lo hay); se cierra al soltar la sesión.
    pub tunnel: Option<crate::tunnel::Tunnel>,
}

pub fn describe(e: &tokio_postgres::Error) -> String {
    if let Some(db) = e.as_db_error() {
        let code = db.code();
        if code == &SqlState::QUERY_CANCELED {
            return if db.message().contains("statement timeout") {
                "Tiempo de espera agotado: la consulta superó el límite configurado.".to_string()
            } else {
                "Consulta cancelada.".to_string()
            };
        }
        let mut text = format!("{}: {}", db.severity(), db.message());
        if let Some(detail) = db.detail() {
            text.push_str(&format!("\nDetalle: {detail}"));
        }
        if let Some(hint) = db.hint() {
            text.push_str(&format!("\nSugerencia: {hint}"));
        }
        if code == &SqlState::READ_ONLY_SQL_TRANSACTION {
            text.push_str(
                "\nHyrax: esta sesión está en modo solo lectura. Desactívalo desde la barra del editor SQL para escribir.",
            );
        }
        return text;
    }
    let mut text = e.to_string();
    let mut source = e.source();
    while let Some(inner) = source {
        text.push_str(": ");
        text.push_str(&inner.to_string());
        source = inner.source();
    }
    text
}

pub(crate) fn err(e: tokio_postgres::Error) -> String {
    describe(&e)
}

pub fn quote_ident(name: &str) -> String {
    POSTGRES.quote_ident(name)
}

pub fn quote_literal(value: &str) -> String {
    POSTGRES.quote_literal(value)
}

fn like_escape(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

pub fn build_where(filters: &[ColumnFilter]) -> Result<String, String> {
    build_where_for(&POSTGRES, filters)
}

/// La cláusula `WHERE` de los filtros de columna, escrita con el dialecto del motor.
pub fn build_where_for(dialect: &dyn Dialect, filters: &[ColumnFilter]) -> Result<String, String> {
    let mut parts = Vec::new();
    for filter in filters {
        let column = dialect.quote_ident(&filter.column);
        let value = filter.value.as_deref().unwrap_or("");
        if value.contains('\0') {
            return Err("El filtro contiene un carácter no válido.".to_string());
        }
        let literal = |v: &str| dialect.quote_literal(v);
        let part = match filter.op {
            FilterOp::IsNull => format!("{column} IS NULL"),
            FilterOp::NotNull => format!("{column} IS NOT NULL"),
            FilterOp::Contains => dialect.text_match(&column, &literal(&format!("%{}%", like_escape(value)))),
            FilterOp::StartsWith => dialect.text_match(&column, &literal(&format!("{}%", like_escape(value)))),
            FilterOp::Equals => format!("{column} = {}", literal(value)),
            FilterOp::NotEquals => format!("{column} <> {}", literal(value)),
            FilterOp::Gt => format!("{column} > {}", literal(value)),
            FilterOp::Gte => format!("{column} >= {}", literal(value)),
            FilterOp::Lt => format!("{column} < {}", literal(value)),
            FilterOp::Lte => format!("{column} <= {}", literal(value)),
        };
        parts.push(part);
    }
    Ok(if parts.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", parts.join(" AND "))
    })
}

pub fn table_select_sql(
    schema: &str,
    table: &str,
    filters: &[ColumnFilter],
    order: &[SortKey],
    page: Option<(u32, u64)>,
) -> Result<String, String> {
    table_select_sql_for(&POSTGRES, schema, table, filters, order, page)
}

/// El `SELECT` de una tabla con filtros, orden y página, escrito con el dialecto del motor.
pub fn table_select_sql_for(
    dialect: &dyn Dialect,
    schema: &str,
    table: &str,
    filters: &[ColumnFilter],
    order: &[SortKey],
    page: Option<(u32, u64)>,
) -> Result<String, String> {
    let mut sql = format!("SELECT * FROM {}.{}", dialect.quote_ident(schema), dialect.quote_ident(table));
    sql.push_str(&build_where_for(dialect, filters)?);
    if !order.is_empty() {
        let keys: Vec<String> = order
            .iter()
            .map(|k| format!("{} {}", dialect.quote_ident(&k.column), if k.descending { "DESC" } else { "ASC" }))
            .collect();
        sql.push_str(&format!(" ORDER BY {}", keys.join(", ")));
    }
    if let Some((limit, offset)) = page {
        sql.push_str(&format!(" LIMIT {limit} OFFSET {offset}"));
    }
    Ok(sql)
}

fn tls_connector(verify: bool, ca_cert_path: Option<&str>) -> Result<postgres_native_tls::MakeTlsConnector, String> {
    let mut builder = native_tls::TlsConnector::builder();
    if verify {
        if let Some(path) = ca_cert_path.filter(|p| !p.trim().is_empty()) {
            let pem = std::fs::read(path)
                .map_err(|e| format!("No se pudo leer el certificado de la CA ({path}): {e}"))?;
            let cert = native_tls::Certificate::from_pem(&pem)
                .map_err(|e| format!("El certificado de la CA no es un PEM válido: {e}"))?;
            builder.add_root_certificate(cert);
        }
    } else {
        builder
            .danger_accept_invalid_certs(true)
            .danger_accept_invalid_hostnames(true);
    }
    let connector = builder.build().map_err(|e| e.to_string())?;
    Ok(postgres_native_tls::MakeTlsConnector::new(connector))
}

pub fn check_write_unlock(production: bool, database: &str, confirm: Option<&str>) -> Result<(), String> {
    if production && confirm != Some(database) {
        return Err(format!(
            "Esta es una conexión de producción: para habilitar la escritura hay que confirmar escribiendo el nombre de la base de datos ({database})."
        ));
    }
    Ok(())
}

pub fn effective_timeout(session: &Session, requested_ms: u64) -> u64 {
    effective_timeout_for(session.production, requested_ms)
}

/// En producción una consulta nunca corre sin límite de tiempo ni más de `PROD_MAX_TIMEOUT_MS`.
pub fn effective_timeout_for(production: bool, requested_ms: u64) -> u64 {
    if production && (requested_ms == 0 || requested_ms > PROD_MAX_TIMEOUT_MS) {
        PROD_MAX_TIMEOUT_MS
    } else {
        requested_ms
    }
}

pub async fn connect(profile: &ConnectionProfile) -> Result<Session, String> {
    let mut cfg = Config::new();
    let tunnel = if profile.ssh.enabled {
        Some(crate::tunnel::open(&profile.ssh, &profile.host, profile.port).await?)
    } else {
        None
    };
    // Con túnel se conecta al puerto local, pero `host` sigue siendo el real para verificar el certificado.
    cfg.host(&profile.host);
    if tunnel.is_some() {
        cfg.hostaddr(std::net::Ipv4Addr::LOCALHOST.into());
    }
    cfg.port(tunnel.as_ref().map_or(profile.port, |t| t.local_port))
        .dbname(&profile.database)
        .user(&profile.user)
        .password(&profile.password)
        .connect_timeout(Duration::from_secs(10))
        .application_name("Hyrax Studio");

    let make = |client: Client| Session {
        cancel: client.cancel_token(),
        client,
        ssl: profile.ssl_mode,
        gate: tokio::sync::RwLock::new(()),
        production: profile.production,
        database: profile.database.clone(),
        ca_cert_path: profile.ca_cert_path.clone(),
        read_only: AtomicBool::new(profile.read_only),
        write_since: Mutex::new(None),
        write_window: Duration::from_secs(WRITE_WINDOW_SECS),
        tunnel: None,
    };

    let mut session = match profile.ssl_mode {
        SslMode::Disable => {
            cfg.ssl_mode(PgSslMode::Disable);
            let (client, connection) = cfg.connect(NoTls).await.map_err(err)?;
            tokio::spawn(async move {
                let _ = connection.await;
            });
            make(client)
        }
        SslMode::Require | SslMode::Verify => {
            cfg.ssl_mode(PgSslMode::Require);
            let verify = profile.ssl_mode == SslMode::Verify;
            let tls = tls_connector(verify, profile.ca_cert_path.as_deref())?;
            let (client, connection) = cfg.connect(tls).await.map_err(err)?;
            tokio::spawn(async move {
                let _ = connection.await;
            });
            make(client)
        }
    };

    session.tunnel = tunnel;
    if profile.read_only {
        set_read_only(&session.client, true).await?;
    }
    Ok(session)
}

pub async fn cancel(session: &Session) -> Result<(), String> {
    match session.ssl {
        SslMode::Disable => session.cancel.cancel_query(NoTls).await.map_err(err),
        SslMode::Require => session
            .cancel
            .cancel_query(tls_connector(false, None)?)
            .await
            .map_err(err),
        SslMode::Verify => session
            .cancel
            .cancel_query(tls_connector(true, session.ca_cert_path.as_deref())?)
            .await
            .map_err(err),
    }
}

pub async fn set_read_only(client: &Client, enabled: bool) -> Result<(), String> {
    let value = if enabled { "on" } else { "off" };
    client
        .batch_execute(&format!("SET default_transaction_read_only = {value}"))
        .await
        .map_err(err)
}

pub fn window_expired(since: Option<Instant>, now: Instant, window: Duration) -> bool {
    since.is_some_and(|started| now.saturating_duration_since(started) >= window)
}

pub async fn apply_mode(session: &Session, read_only: bool) -> Result<bool, String> {
    set_read_only(&session.client, read_only).await?;
    let actual = is_read_only(&session.client).await?;
    session.read_only.store(actual, Ordering::SeqCst);
    *session.write_since.lock().unwrap() = if actual { None } else { Some(Instant::now()) };
    Ok(actual)
}

pub async fn enforce_write_window(session: &Session) {
    let since = *session.write_since.lock().unwrap();
    if window_expired(since, Instant::now(), session.write_window) {
        let _ = apply_mode(session, true).await;
    }
}

/// En producción el editor no ejecuta sentencias destructivas (DROP, TRUNCATE, DELETE). El ensayo con ROLLBACK sí se permite.
pub fn refuse_destructive_in_production(production: bool, sql: &str) -> Result<(), String> {
    if production {
        if let Some(word) = crate::sqlscan::destructive(sql) {
            return Err(format!(
                "Esta conexión está marcada como producción: el editor no ejecuta sentencias destructivas ({word}). Hazlo desde una conexión que no sea de producción."
            ));
        }
    }
    Ok(())
}

pub fn guard_read_only(session: &Session, sql: &str) -> Result<(), String> {
    if session.read_only.load(Ordering::SeqCst) && crate::sqlscan::switches_to_read_write(sql) {
        return Err(
            "La sesión está en modo solo lectura: no se permite cambiar el modo de transacción desde SQL. Usa el botón de modo del editor."
                .to_string(),
        );
    }
    Ok(())
}

pub(crate) async fn set_timeout(client: &Client, timeout_ms: u64) -> Result<(), String> {
    client
        .batch_execute(&format!("SET statement_timeout = {timeout_ms}"))
        .await
        .map_err(err)
}

pub async fn is_read_only(client: &Client) -> Result<bool, String> {
    let row = client
        .query_one("SHOW default_transaction_read_only", &[])
        .await
        .map_err(err)?;
    Ok(row.get::<_, String>(0) == "on")
}

pub async fn server_version(client: &Client) -> Result<String, String> {
    let row = client.query_one("SELECT version()", &[]).await.map_err(err)?;
    Ok(row.get::<_, String>(0))
}

pub async fn list_databases(client: &Client) -> Result<Vec<String>, String> {
    let rows = client
        .query(
            "SELECT datname::text FROM pg_database WHERE NOT datistemplate AND datallowconn ORDER BY datname",
            &[],
        )
        .await
        .map_err(err)?;
    Ok(rows.iter().map(|r| r.get(0)).collect())
}

pub async fn list_schemas(client: &Client) -> Result<Vec<SchemaInfo>, String> {
    let rows = client
        .query(
            "SELECT nspname::text FROM pg_namespace \
             WHERE nspname NOT LIKE 'pg\\_toast%' AND nspname NOT LIKE 'pg\\_temp%' \
             ORDER BY nspname",
            &[],
        )
        .await
        .map_err(err)?;
    let mut schemas: Vec<SchemaInfo> = rows
        .iter()
        .map(|r| {
            let name: String = r.get(0);
            let is_system = name.starts_with("pg_") || name == "information_schema";
            SchemaInfo { name, is_system }
        })
        .collect();
    schemas.sort_by(|a, b| a.is_system.cmp(&b.is_system).then_with(|| a.name.cmp(&b.name)));
    Ok(schemas)
}

pub async fn completion_schema(client: &Client) -> Result<Vec<CompletionTable>, String> {
    let rows = client
        .query(
            "SELECT n.nspname::text, c.relname::text, array_agg(a.attname::text ORDER BY a.attnum)              FROM pg_class c              JOIN pg_namespace n ON n.oid = c.relnamespace              JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped              WHERE c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition                AND n.nspname NOT IN ('pg_catalog','information_schema')                AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'              GROUP BY n.nspname, c.relname              ORDER BY 1, 2              LIMIT 3000",
            &[],
        )
        .await
        .map_err(err)?;
    Ok(rows
        .iter()
        .map(|r| CompletionTable {
            schema: r.get(0),
            table: r.get(1),
            columns: r.get(2),
        })
        .collect())
}

pub async fn list_relations(client: &Client, schema: &str) -> Result<Vec<RelationInfo>, String> {
    let rows = client
        .query(
            "SELECT c.relname::text, c.relkind::text FROM pg_class c \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition \
             ORDER BY c.relname",
            &[&schema],
        )
        .await
        .map_err(err)?;
    Ok(rows
        .iter()
        .map(|r| {
            let kind: String = r.get(1);
            let kind = match kind.as_str() {
                "r" | "p" => "table",
                "v" => "view",
                "m" => "matview",
                _ => "foreign",
            };
            RelationInfo {
                name: r.get(0),
                kind: kind.to_string(),
            }
        })
        .collect())
}

pub async fn list_columns(
    client: &Client,
    schema: &str,
    table: &str,
) -> Result<Vec<ColumnInfo>, String> {
    let rows = client
        .query(
            "SELECT a.attname::text, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull, \
                    pg_get_expr(d.adbin, d.adrelid), \
                    EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid \
                            AND i.indisprimary AND a.attnum = ANY(i.indkey)) \
             FROM pg_attribute a \
             JOIN pg_class c ON c.oid = a.attrelid \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
             WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
             ORDER BY a.attnum",
            &[&schema, &table],
        )
        .await
        .map_err(err)?;
    Ok(rows
        .iter()
        .map(|r| ColumnInfo {
            name: r.get(0),
            data_type: r.get(1),
            nullable: r.get(2),
            default: r.get(3),
            is_primary_key: r.get(4),
        })
        .collect())
}

pub async fn run_simple(
    session: &Session,
    sql: &str,
    limit: usize,
    timeout_ms: u64,
) -> Result<Vec<ResultSet>, String> {
    set_timeout(&session.client, timeout_ms).await?;
    let stream = session.client.simple_query_raw(sql).await.map_err(err)?;
    let mut stream = pin!(stream);
    let mut results = Vec::new();
    let mut current: Option<ResultSet> = None;
    let mut capped = false;

    while let Some(message) = stream.try_next().await.map_err(err)? {
        match message {
            SimpleQueryMessage::RowDescription(columns) => {
                current = Some(ResultSet {
                    columns: columns.iter().map(|c| c.name().to_string()).collect(),
                    ..ResultSet::default()
                });
            }
            SimpleQueryMessage::Row(row) => {
                let set = current.get_or_insert_with(|| ResultSet {
                    columns: row.columns().iter().map(|c| c.name().to_string()).collect(),
                    ..ResultSet::default()
                });
                set.total_rows += 1;
                if set.rows.len() < limit {
                    set.rows
                        .push((0..row.len()).map(|i| row.get(i).map(str::to_string)).collect());
                } else {
                    set.truncated = true;
                }
                if set.total_rows >= COUNT_CAP {
                    set.truncated = true;
                    set.total_is_lower_bound = true;
                    capped = true;
                    break;
                }
            }
            SimpleQueryMessage::CommandComplete(count) => {
                let mut set = current.take().unwrap_or_default();
                if set.columns.is_empty() {
                    set.affected = Some(count);
                }
                results.push(set);
            }
            _ => {}
        }
    }

    if capped {
        if let Some(set) = current.take() {
            results.push(set);
        }
        let _ = cancel(session).await;
    }
    Ok(results)
}

pub async fn run_sql(
    session: &Session,
    sql: &str,
    limit: usize,
    timeout_ms: u64,
) -> Result<QueryOutput, String> {
    guard_read_only(session, sql)?;
    refuse_destructive_in_production(session.production, sql)?;
    let started = Instant::now();
    let results = run_simple(session, sql, limit, timeout_ms).await?;
    Ok(QueryOutput {
        results,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

pub async fn run_sql_dry(
    session: &Session,
    sql: &str,
    limit: usize,
    timeout_ms: u64,
) -> Result<QueryOutput, String> {
    if let Some(word) = crate::sqlscan::transaction_control(sql) {
        return Err(format!(
            "El ensayo con ROLLBACK no admite sentencias de control de transacción ({word}). Quítalas o ejecuta la consulta normalmente."
        ));
    }
    guard_read_only(session, sql)?;
    let started = Instant::now();
    session.client.batch_execute("BEGIN").await.map_err(err)?;
    let outcome = run_simple(session, sql, limit, timeout_ms).await;
    let rollback = match session.client.batch_execute("ROLLBACK").await {
        Ok(()) => Ok(()),
        Err(_) => session.client.batch_execute("ROLLBACK").await,
    };
    let results = outcome?;
    rollback.map_err(err)?;
    Ok(QueryOutput {
        results,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// Funciones que no escriben datos pero que una IA no tiene por qué llamar: cambian ajustes, cierran sesiones, leen
/// archivos del servidor o abren otras conexiones.
const AI_DENIED_FUNCTIONS: [&str; 27] = [
    "set_config",
    "pg_terminate_backend",
    "pg_cancel_backend",
    "pg_reload_conf",
    "pg_rotate_logfile",
    "pg_read_file",
    "pg_read_binary_file",
    "pg_stat_file",
    "lo_import",
    "lo_export",
    "lo_unlink",
    "lo_create",
    "lo_creat",
    "lo_put",
    "lo_from_bytea",
    "lo_truncate",
    "lo_truncate64",
    "lowrite",
    "pg_switch_wal",
    "pg_promote",
    "pg_wal_replay_pause",
    "pg_wal_replay_resume",
    // Ejecutan el SQL que reciben como texto: con ellas se saltaría todo lo demás.
    "ts_stat",
    "ts_rewrite",
    "connectby",
    "pg_import_system_collations",
    "pg_sync_replication_slots",
];

/// Familias enteras que se rechazan por el comienzo del nombre.
const AI_DENIED_PREFIXES: [&str; 30] = [
    // Reparten un JSON por claves: el enmascarado, que va por el nombre de la columna, ya no reconoce el secreto
    // (`jsonb_each_text(to_jsonb(t))`).
    "json_each",
    "jsonb_each",
    "json_populate",
    "jsonb_populate",
    "json_to_record",
    "jsonb_to_record",
    "hstore",
    // Catálogos que guardan valores de las columnas (los más frecuentes, los histogramas) o el texto de otras consultas.
    "pg_stats",
    "pg_statistic",
    "pg_stat_statements",
    "pg_stat_activity",
    "pg_prepared_",
    "dblink",
    "crosstab",
    "query_to_xml",
    "cursor_to_xml",
    "table_to_xml",
    "schema_to_xml",
    "database_to_xml",
    "pg_advisory",
    "pg_try_advisory",
    "pg_logical",
    "pg_replication_",
    "pg_create_",
    "pg_drop_",
    "pg_copy_",
    "pg_backup_",
    "pg_stat_reset",
    "pg_ls_",
    "pg_log_",
];

/// `row_to_json(t)` y `to_jsonb(t)` se permiten porque su salida se enmascara campo a campo, pero si la misma consulta
/// también saca claves del resultado (`to_jsonb(t) ->> ('pass' || 'word')`) el enmascarado ya no ve el secreto.
const AI_JSON_BUILDERS: [&str; 3] = ["to_json", "to_jsonb", "row_to_json"];
const AI_JSON_EXTRACTORS: [&str; 6] = ["json_extract_path", "jsonb_extract_path", "jsonb_path", "json_array_elements", "jsonb_array_elements", "jsonb_object_keys"];

/// Lo que se le permite ejecutar a una IA: una sola sentencia de lectura. Segunda capa: la primera es la transacción
/// `READ ONLY` y, detrás de todo, los permisos del usuario de la base.
pub fn check_ai_sql(sql: &str) -> Result<(), String> {
    match crate::sqlscan::statement_count(sql) {
        0 => return Err("La consulta está vacía.".to_string()),
        1 => {}
        _ => return Err("Solo se admite una sentencia por consulta.".to_string()),
    }
    if !matches!(crate::sqlscan::first_keyword(sql).as_str(), "select" | "with" | "values" | "table" | "show" | "explain") {
        return Err("Solo se admiten consultas de lectura (SELECT, WITH, VALUES, TABLE, SHOW o EXPLAIN).".to_string());
    }
    let names = crate::sqlscan::code_with_names(sql).to_lowercase();
    // `U&"pg\005Fread\005Ffile"` es otra forma de escribir un nombre, que aquí no se puede leer.
    if names.contains("u&\"") {
        return Err("Los identificadores con escapes Unicode (prefijo U&) no están permitidos en las consultas de la IA.".to_string());
    }
    let denied = names
        .split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .find(|w| AI_DENIED_FUNCTIONS.contains(w) || AI_DENIED_PREFIXES.iter().any(|p| w.starts_with(p)));
    if let Some(name) = denied {
        return Err(format!("La función {name} no está permitida en las consultas de la IA."));
    }
    let words: Vec<&str> = names.split(|c: char| !(c.is_alphanumeric() || c == '_')).collect();
    if words.iter().any(|w| AI_JSON_BUILDERS.contains(w)) {
        let extractor = words.iter().find(|w| AI_JSON_EXTRACTORS.iter().any(|p| w.starts_with(p)));
        if let Some(name) = extractor {
            return Err(format!("La función {name} no está permitida junto a to_json, to_jsonb o row_to_json en las consultas de la IA."));
        }
        if names.contains("->") || names.contains("#>") {
            return Err("Los operadores -> y #> no están permitidos junto a to_json, to_jsonb o row_to_json en las consultas de la IA.".to_string());
        }
    }
    Ok(())
}

/// Ejecuta una consulta de la IA dentro de una transacción de solo lectura que siempre se revierte.
pub async fn run_ai_query(session: &Session, sql: &str, limit: usize, timeout_ms: u64) -> Result<Vec<ResultSet>, String> {
    check_ai_sql(sql)?;
    // La conexión de la IA es una sola: sin este turno, dos peticiones a la vez mezclarían sus transacciones y una
    // consulta podría ejecutarse fuera de la suya.
    let _gate = session.gate.write().await;
    session.client.batch_execute("BEGIN READ ONLY").await.map_err(err)?;
    let outcome = run_single(session, sql, limit, timeout_ms).await;
    if session.client.batch_execute("ROLLBACK").await.is_err() {
        let _ = session.client.batch_execute("ROLLBACK").await;
    }
    outcome
}

/// Antes de ejecutar, el servidor **prepara** el texto: con el protocolo extendido PostgreSQL rechaza más de una
/// sentencia, la lea como la lea el escáner de Hyrax. Sin esto, un `COMMIT` escondido saldría de la solo lectura.
async fn run_single(session: &Session, sql: &str, limit: usize, timeout_ms: u64) -> Result<Vec<ResultSet>, String> {
    set_timeout(&session.client, timeout_ms).await?;
    session.client.prepare(sql).await.map_err(err)?;
    run_simple(session, sql, limit, timeout_ms).await
}

async fn estimated_rows(client: &Client, schema: &str, table: &str) -> Result<Option<i64>, String> {
    let rows = client
        .query(
            "SELECT c.reltuples::bigint, c.relkind::text FROM pg_class c \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = $1 AND c.relname = $2",
            &[&schema, &table],
        )
        .await
        .map_err(err)?;
    Ok(rows.first().and_then(|r| {
        let tuples: i64 = r.get(0);
        let kind: String = r.get(1);
        if tuples < 0 || !matches!(kind.as_str(), "r" | "p" | "m") {
            None
        } else {
            Some(tuples)
        }
    }))
}

pub async fn table_page(
    session: &Session,
    schema: &str,
    table: &str,
    limit: u32,
    offset: u64,
    filters: &[ColumnFilter],
    order: &[SortKey],
) -> Result<TablePage, String> {
    let sql = table_select_sql(schema, table, filters, order, Some((limit, offset)))?;

    let started = Instant::now();
    let mut sets = run_simple(session, &sql, limit as usize, TABLE_TIMEOUT_MS).await?;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let result = if sets.is_empty() {
        ResultSet::default()
    } else {
        sets.remove(0)
    };
    let estimated_rows = if filters.is_empty() {
        estimated_rows(&session.client, schema, table).await?
    } else {
        None
    };
    Ok(TablePage {
        result,
        estimated_rows,
        elapsed_ms,
    })
}

pub async fn count_rows(
    session: &Session,
    schema: &str,
    table: &str,
    filters: &[ColumnFilter],
) -> Result<i64, String> {
    set_timeout(&session.client, COUNT_TIMEOUT_MS).await?;
    let sql = format!(
        "SELECT count(*) FROM {}.{}{}",
        quote_ident(schema),
        quote_ident(table),
        build_where(filters)?
    );
    let row = session.client.query_one(&sql, &[]).await.map_err(err)?;
    Ok(row.get(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn profile(read_only: bool) -> Option<ConnectionProfile> {
        Some(ConnectionProfile {
            id: "test".into(),
            name: "test".into(),
            host: std::env::var("HYRAX_TEST_HOST").ok()?,
            port: std::env::var("HYRAX_TEST_PORT").ok()?.parse().ok()?,
            database: std::env::var("HYRAX_TEST_DB").ok()?,
            user: std::env::var("HYRAX_TEST_USER").ok()?,
            password: std::env::var("HYRAX_TEST_PASSWORD").ok()?,
            ssl_mode: SslMode::Disable,
            read_only,
            production: false,
            ca_cert_path: None,
            has_password: false,
            ssh: Default::default(),
            engine: Default::default(),
            mongo: Default::default(),
            sqlite: Default::default(),
            redis: Default::default(),
        })
    }

    #[test]
    fn quotes_identifiers_with_embedded_quotes() {
        assert_eq!(quote_ident("a\"b"), "\"a\"\"b\"");
        assert_eq!(quote_ident("plain"), "\"plain\"");
    }

    #[test]
    fn ai_sql_allows_one_read_and_nothing_else() {
        for sql in ["SELECT 1", "  select * from t where a = 'x; DELETE'", "WITH a AS (SELECT 1) SELECT * FROM a;", "VALUES (1)", "TABLE t", "SHOW all", "EXPLAIN SELECT 1", "-- hola
SELECT 2"] {
            assert!(check_ai_sql(sql).is_ok(), "{sql}");
        }
        for sql in [
            "", "   ", "-- solo un comentario", "SELECT 1; SELECT 2", "SELECT 1; DROP TABLE t",
            "DELETE FROM t", "DROP TABLE t", "TRUNCATE t", "INSERT INTO t VALUES (1)", "UPDATE t SET a = 1", "CREATE TABLE t (a int)",
            "COMMIT", "BEGIN", "SET x = 1", "RESET ALL", "COPY t TO PROGRAM 'x'", "CALL p()", "DO $$ BEGIN END $$", "GRANT ALL ON t TO u", "VACUUM",
            "SELECT set_config('a','b',false)", "SELECT PG_TERMINATE_BACKEND(1)", "select pg_read_file('x')", "SELECT lo_import('/x')", "SELECT dblink('a','b')",
        ] {
            assert!(check_ai_sql(sql).is_err(), "{sql}");
        }
        // Las funciones prohibidas dentro de una cadena o un comentario no cuentan.
        assert!(check_ai_sql("SELECT 'set_config' -- pg_terminate_backend").is_ok());
    }

    #[test]
    fn ai_sql_cannot_hide_a_forbidden_function() {
        for sql in [
            r#"SELECT "set_config"('default_transaction_read_only', 'off', false)"#,
            r#"SELECT pg_catalog."pg_read_file"('x')"#,
            r#"SELECT * FROM public."dblink"('c', 'q') AS t(a int)"#,
            r#"SELECT U&"pg\005Fread\005Ffile"('x')"#,
            "SELECT dblink_send_query('c', 'DELETE FROM t')",
            "SELECT query_to_xml('select dblink_exec(1)', true, true, '')",
            "SELECT * FROM ts_stat('select password from users')",
            "SELECT * FROM crosstab('select 1') AS t(a int)",
            "SELECT pg_advisory_lock(1)",
            "SELECT * FROM pg_logical_slot_get_changes('s', NULL, NULL)",
            "SELECT lo_put(1, 0, 'x')",
            // `$1$` no abre una cadena: lo que sigue se sigue mirando.
            "SELECT $1$ , pg_terminate_backend(1) , $1$",
        ] {
            assert!(check_ai_sql(sql).is_err(), "{sql}");
        }
        for sql in [r#"SELECT "created_at", "my column" FROM "Orders""#, "SELECT 'U&\"x' AS label", "SELECT lower(name) FROM t"] {
            assert!(check_ai_sql(sql).is_ok(), "{sql}");
        }
    }

    #[test]
    fn ai_sql_refuses_what_turns_a_row_into_values_or_reads_statistics() {
        for sql in [
            "SELECT * FROM jsonb_each_text(to_jsonb((SELECT t FROM users t LIMIT 1)))",
            "SELECT to_jsonb(t) ->> ('pass' || 'word') FROM users t",
            "SELECT to_jsonb(t) #>> '{a}' FROM users t",
            "SELECT jsonb_path_query(to_jsonb(t), '$.x') FROM users t",
            "SELECT * FROM json_each_text('{}')",
            "SELECT * FROM jsonb_populate_record(NULL::users, '{}')",
            "SELECT * FROM pg_stats WHERE tablename = 'users'",
            "SELECT most_common_vals FROM pg_catalog.pg_stats",
            "SELECT * FROM pg_statistic",
            "SELECT query FROM pg_stat_statements",
            "SELECT query FROM pg_stat_activity",
        ] {
            assert!(check_ai_sql(sql).is_err(), "{sql}");
        }
        for sql in ["SELECT row_to_json(t) FROM users t", "SELECT to_jsonb(t) FROM users t", "SELECT payload ->> 'a' FROM events", "SELECT json_agg(id) FROM users", "SELECT jsonb_build_object('id', id) FROM users", "SELECT count(*) FROM pg_stat_user_tables"] {
            assert!(check_ai_sql(sql).is_ok(), "{sql}");
        }
    }

    #[test]
    fn production_writes_need_the_exact_database_name() {
        assert!(check_write_unlock(false, "erp", None).is_ok());
        assert!(check_write_unlock(false, "erp", Some("lo-que-sea")).is_ok());
        assert!(check_write_unlock(true, "erp", Some("erp")).is_ok());
        let missing = check_write_unlock(true, "erp", None).unwrap_err();
        assert!(missing.contains("producción") && missing.contains("erp"), "{missing}");
        assert!(check_write_unlock(true, "erp", Some("")).is_err());
        assert!(check_write_unlock(true, "erp", Some("ERP")).is_err());
        assert!(check_write_unlock(true, "erp", Some("erp ")).is_err());
    }

    #[test]
    fn certificate_verification_reports_unreadable_or_invalid_ca_files() {
        let missing = tls_connector(true, Some("C:\\no\\existe\\ca.pem")).err().unwrap();
        assert!(missing.contains("No se pudo leer el certificado"), "{missing}");

        let bogus = std::env::temp_dir().join(format!("hyrax-bogus-ca-{}.pem", std::process::id()));
        std::fs::write(&bogus, "esto no es un certificado").unwrap();
        let invalid = tls_connector(true, Some(bogus.to_str().unwrap())).err().unwrap();
        assert!(invalid.contains("PEM"), "{invalid}");
        let _ = std::fs::remove_file(&bogus);

        assert!(tls_connector(true, None).is_ok());
        assert!(tls_connector(true, Some("  ")).is_ok());
        assert!(tls_connector(false, None).is_ok());
    }

    #[tokio::test]
    #[ignore]
    async fn navigates_a_real_server() {
        let profile = profile(true).expect("faltan variables HYRAX_TEST_*");
        let session = connect(&profile).await.expect("conexion");
        let client = &session.client;
        println!("{}", server_version(client).await.unwrap());

        let databases = list_databases(client).await.unwrap();
        assert!(databases.contains(&profile.database));
        assert!(!databases.iter().any(|d| d.starts_with("template")));

        let schemas = list_schemas(client).await.unwrap();
        assert!(schemas.iter().any(|s| s.name == "public"));

        let completion = completion_schema(client).await.unwrap();
        assert!(!completion.is_empty());
        assert!(completion.iter().all(|t| !t.columns.is_empty()));
        assert!(completion.iter().all(|t| t.schema != "pg_catalog"));

        let relations = list_relations(client, "public").await.unwrap();
        let table = relations
            .iter()
            .find(|r| r.kind == "table")
            .expect("public sin tablas");

        let columns = list_columns(client, "public", &table.name).await.unwrap();
        assert!(!columns.is_empty());

        let page = table_page(
            &session,
            "public",
            &table.name,
            5,
            0,
            &[],
            &[SortKey { column: columns[0].name.clone(), descending: true }],
        )
            .await
            .unwrap();
        assert_eq!(page.result.columns.len(), columns.len());
        assert!(page.result.rows.len() <= 5);

        let count = count_rows(&session, "public", &table.name, &[]).await.unwrap();
        println!("count: {count}");

        let out = run_sql(&session, "SELECT 1 AS a, NULL::text AS b; SELECT 2 WHERE false", 100, 0)
            .await
            .unwrap();
        assert_eq!(out.results.len(), 2);
        assert_eq!(out.results[0].rows[0][0].as_deref(), Some("1"));
        assert_eq!(out.results[0].rows[0][1], None);
        assert_eq!(out.results[1].columns.len(), 1);
        assert!(out.results[1].rows.is_empty());

        let bad = run_sql(&session, "SELEC 1", 100, 0).await.unwrap_err();
        assert!(bad.contains("syntax"));
    }

    #[test]
    fn write_window_expires_only_after_the_configured_time() {
        let start = Instant::now();
        let window = Duration::from_secs(600);
        assert!(!window_expired(None, start + Duration::from_secs(9999), window));
        assert!(!window_expired(Some(start), start, window));
        assert!(!window_expired(Some(start), start + Duration::from_secs(599), window));
        assert!(window_expired(Some(start), start + Duration::from_secs(600), window));
        assert!(window_expired(Some(start), start + Duration::from_secs(3600), window));
    }

    #[tokio::test]
    #[ignore]
    async fn read_only_sessions_cannot_switch_themselves_to_write_from_sql() {
        let session = connect(&profile(true).unwrap()).await.unwrap();
        let attempts = [
            "SET default_transaction_read_only = off",
            "BEGIN READ WRITE",
            "SELECT set_config('default_transaction_read_only', 'off', false)",
            "RESET ALL",
            "ALTER ROLE nadie SET default_transaction_read_only = off",
            "DO $$ BEGIN EXECUTE 'SET default_transaction_read_only = off'; END $$",
        ];
        for sql in attempts {
            let error = run_sql(&session, sql, 10, 0).await.unwrap_err();
            assert!(error.contains("solo lectura"), "{sql} -> {error}");
        }
        assert!(is_read_only(&session.client).await.unwrap());

        let fine = run_sql(&session, "SELECT 'read_only' AS note", 10, 0).await.unwrap();
        assert_eq!(fine.results[0].rows[0][0].as_deref(), Some("read_only"));
        assert!(is_read_only(&session.client).await.unwrap());
    }

    #[tokio::test]
    #[ignore]
    async fn write_mode_expires_on_the_server_even_if_the_ui_does_nothing() {
        let var = |name: &str| std::env::var(name).expect("faltan variables HYRAX_WRITE_TEST_*");
        let mut profile = tls_profile(SslMode::Disable, None);
        profile.read_only = true;
        assert_eq!(var("HYRAX_WRITE_TEST_DB"), "scratch");
        let mut session = connect(&profile).await.unwrap();

        assert!(!apply_mode(&session, false).await.unwrap());
        assert!(!session.read_only.load(Ordering::SeqCst));
        session.write_window = Duration::from_millis(300);

        enforce_write_window(&session).await;
        assert!(!is_read_only(&session.client).await.unwrap());

        tokio::time::sleep(Duration::from_millis(400)).await;
        enforce_write_window(&session).await;
        assert!(is_read_only(&session.client).await.unwrap());
        assert!(session.read_only.load(Ordering::SeqCst));
        assert!(session.write_since.lock().unwrap().is_none());

        assert!(apply_mode(&session, true).await.unwrap());
    }

    #[tokio::test]
    #[ignore]
    async fn read_only_mode_is_enforced_and_togglable() {
        let session = connect(&profile(true).unwrap()).await.unwrap();
        assert!(is_read_only(&session.client).await.unwrap());

        let blocked = run_sql(&session, "CREATE TEMP TABLE hyrax_probe (a int)", 10, 0)
            .await
            .unwrap_err();
        println!("{blocked}");
        assert!(blocked.contains("solo lectura"));

        set_read_only(&session.client, false).await.unwrap();
        assert!(!is_read_only(&session.client).await.unwrap());
        set_read_only(&session.client, true).await.unwrap();
        assert!(is_read_only(&session.client).await.unwrap());

        let writable = connect(&profile(false).unwrap()).await.unwrap();
        assert!(!is_read_only(&writable.client).await.unwrap());
    }

    #[tokio::test]
    #[ignore]
    async fn statement_timeout_aborts_long_queries() {
        let session = connect(&profile(true).unwrap()).await.unwrap();
        let started = Instant::now();
        let error = run_sql(&session, "SELECT pg_sleep(30)", 10, 400).await.unwrap_err();
        println!("{error}");
        assert!(error.contains("Tiempo de espera"));
        assert!(started.elapsed() < Duration::from_secs(5));

        let ok = run_sql(&session, "SELECT 1", 10, 0).await.unwrap();
        assert_eq!(ok.results[0].rows[0][0].as_deref(), Some("1"));
    }

    fn tls_profile(mode: SslMode, ca: Option<String>) -> ConnectionProfile {
        let var = |name: &str| std::env::var(name).expect("faltan variables HYRAX_WRITE_TEST_*");
        ConnectionProfile {
            id: "tls".into(),
            name: "tls".into(),
            host: var("HYRAX_WRITE_TEST_HOST"),
            port: var("HYRAX_WRITE_TEST_PORT").parse().unwrap(),
            database: var("HYRAX_WRITE_TEST_DB"),
            user: var("HYRAX_WRITE_TEST_USER"),
            password: var("HYRAX_WRITE_TEST_PASSWORD"),
            ssl_mode: mode,
            read_only: true,
            production: false,
            ca_cert_path: ca,
            has_password: false,
            ssh: Default::default(),
            engine: Default::default(),
            mongo: Default::default(),
            sqlite: Default::default(),
            redis: Default::default(),
        }
    }

    async fn uses_tls(session: &Session) -> bool {
        let out = run_sql(
            session,
            "SELECT ssl::text FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
            10,
            0,
        )
        .await
        .unwrap();
        out.results[0].rows[0][0].as_deref() == Some("true")
    }

    #[tokio::test]
    #[ignore]
    async fn tls_modes_encrypt_and_verification_checks_the_certificate() {
        let ca = std::env::var("HYRAX_TLS_CA_PATH").expect("falta HYRAX_TLS_CA_PATH");

        let plain = connect(&tls_profile(SslMode::Disable, None)).await.unwrap();
        assert!(!uses_tls(&plain).await);

        let required = connect(&tls_profile(SslMode::Require, None)).await.unwrap();
        assert!(uses_tls(&required).await);

        let untrusted = connect(&tls_profile(SslMode::Verify, None)).await.err().unwrap();
        println!("sin CA: {untrusted}");

        let verified = connect(&tls_profile(SslMode::Verify, Some(ca.clone()))).await.unwrap();
        assert!(uses_tls(&verified).await);

        let mut wrong_host = tls_profile(SslMode::Verify, Some(ca));
        wrong_host.host = "localhost".into();
        let by_name = connect(&wrong_host).await.unwrap();
        assert!(uses_tls(&by_name).await);
    }

    #[tokio::test]
    #[ignore]
    async fn cancelling_works_on_a_verified_tls_session() {
        let ca = std::env::var("HYRAX_TLS_CA_PATH").expect("falta HYRAX_TLS_CA_PATH");
        let session = Arc::new(connect(&tls_profile(SslMode::Verify, Some(ca))).await.unwrap());
        let runner = session.clone();
        let handle = tokio::spawn(async move { run_sql(&runner, "SELECT pg_sleep(30)", 10, 0).await });

        tokio::time::sleep(Duration::from_millis(500)).await;
        cancel(&session).await.unwrap();
        assert_eq!(handle.await.unwrap().unwrap_err(), "Consulta cancelada.");
        assert!(uses_tls(&session).await);
    }

    #[tokio::test]
    #[ignore]
    async fn running_query_can_be_cancelled() {
        let session = Arc::new(connect(&profile(true).unwrap()).await.unwrap());
        let runner = session.clone();
        let handle = tokio::spawn(async move { run_sql(&runner, "SELECT pg_sleep(30)", 10, 0).await });

        tokio::time::sleep(Duration::from_millis(400)).await;
        let started = Instant::now();
        cancel(&session).await.unwrap();
        let result = handle.await.unwrap();

        assert_eq!(result.unwrap_err(), "Consulta cancelada.");
        assert!(started.elapsed() < Duration::from_secs(5));

        let ok = run_sql(&session, "SELECT 1", 10, 0).await.unwrap();
        assert_eq!(ok.results[0].rows[0][0].as_deref(), Some("1"));
    }

    #[tokio::test]
    #[ignore]
    async fn huge_results_are_capped_without_loading_everything() {
        let session = connect(&profile(true).unwrap()).await.unwrap();
        let out = run_sql(&session, "SELECT g FROM generate_series(1, 2000000) g", 1000, 0)
            .await
            .unwrap();
        let set = &out.results[0];
        assert_eq!(set.rows.len(), 1000);
        assert!(set.truncated);
        assert!(set.total_is_lower_bound);
        assert_eq!(set.total_rows, COUNT_CAP);

        let ok = run_sql(&session, "SELECT 7", 10, 0).await.unwrap();
        assert_eq!(ok.results[0].rows[0][0].as_deref(), Some("7"));
    }

    #[tokio::test]
    #[ignore]
    async fn explain_returns_a_plan_column_with_one_line_per_row() {
        let session = connect(&profile(true).unwrap()).await.unwrap();
        let plain = run_sql(&session, "EXPLAIN SELECT 1", 100, 0).await.unwrap();
        assert_eq!(plain.results[0].columns, vec!["QUERY PLAN".to_string()]);
        assert!(!plain.results[0].rows.is_empty());

        let analyzed = run_sql(&session, "EXPLAIN (ANALYZE, BUFFERS) SELECT 1", 100, 0)
            .await
            .unwrap();
        let text: Vec<String> = analyzed.results[0]
            .rows
            .iter()
            .filter_map(|r| r[0].clone())
            .collect();
        assert!(text.iter().any(|l| l.contains("Execution Time")));
    }

    fn filter(column: &str, op: FilterOp, value: Option<&str>) -> ColumnFilter {
        ColumnFilter {
            column: column.to_string(),
            op,
            value: value.map(str::to_string),
        }
    }

    #[test]
    fn where_clause_escapes_values_and_identifiers() {
        assert_eq!(build_where(&[]).unwrap(), "");
        let sql = build_where(&[
            filter("na\"me", FilterOp::Contains, Some("50%_off")),
            filter("age", FilterOp::Gte, Some("18")),
            filter("note", FilterOp::IsNull, None),
        ])
        .unwrap();
        assert_eq!(
            sql,
            " WHERE \"na\"\"me\"::text ILIKE E'%50\\\\%\\\\_off%' AND \"age\" >= '18' AND \"note\" IS NULL"
        );
        let quoted = build_where(&[filter("a", FilterOp::Equals, Some("it's"))]).unwrap();
        assert_eq!(quoted, " WHERE \"a\" = 'it''s'");
        assert!(build_where(&[filter("a", FilterOp::Equals, Some("x\0y"))]).is_err());
    }

    #[test]
    fn select_sql_orders_by_several_columns_in_priority_order() {
        let order = [
            SortKey { column: "last".into(), descending: false },
            SortKey { column: "a\"ge".into(), descending: true },
        ];
        let sql = table_select_sql("public", "people", &[], &order, Some((50, 100))).unwrap();
        assert_eq!(
            sql,
            "SELECT * FROM \"public\".\"people\" ORDER BY \"last\" ASC, \"a\"\"ge\" DESC LIMIT 50 OFFSET 100"
        );
        let plain = table_select_sql("public", "people", &[], &[], None).unwrap();
        assert_eq!(plain, "SELECT * FROM \"public\".\"people\"");
    }

    #[tokio::test]
    #[ignore]
    async fn filters_narrow_the_page_and_resist_injection() {
        let session = connect(&profile(true).unwrap()).await.unwrap();
        let relations = list_relations(&session.client, "public").await.unwrap();
        let table = relations.iter().find(|r| r.kind == "table").unwrap();
        let columns = list_columns(&session.client, "public", &table.name).await.unwrap();
        let first = &columns[0].name;

        let all = table_page(&session, "public", &table.name, 50, 0, &[], &[])
            .await
            .unwrap();
        assert!(all.estimated_rows.is_some() || all.result.rows.len() <= 50);
        let sample = all.result.rows[0][0].clone().unwrap();

        let exact = table_page(
            &session,
            "public",
            &table.name,
            50,
            0,
            &[filter(first, FilterOp::Equals, Some(&sample))],
            &[],
        )
        .await
        .unwrap();
        assert!(!exact.result.rows.is_empty());
        assert!(exact.result.rows.iter().all(|r| r[0].as_deref() == Some(sample.as_str())));
        assert!(exact.estimated_rows.is_none());

        let none = table_page(
            &session,
            "public",
            &table.name,
            50,
            0,
            &[filter(first, FilterOp::Contains, Some("__no_existe__"))],
            &[],
        )
        .await
        .unwrap();
        assert!(none.result.rows.is_empty());

        let hostile = table_page(
            &session,
            "public",
            &table.name,
            50,
            0,
            &[filter(first, FilterOp::Contains, Some("'; DROP TABLE x; --"))],
            &[],
        )
        .await
        .unwrap();
        assert!(hostile.result.rows.is_empty());

        let filtered_count = count_rows(
            &session,
            "public",
            &table.name,
            &[filter(first, FilterOp::Equals, Some(&sample))],
        )
        .await
        .unwrap();
        assert_eq!(filtered_count as usize, exact.result.rows.len());
    }

    #[tokio::test]
    #[ignore]
    async fn exports_csv_json_and_sql_with_types() {
        use crate::export::export_query;

        let session = connect(&profile(true).unwrap()).await.unwrap();
        let sql = "SELECT 1 AS id, 'x,\"y' AS note, NULL::text AS gap, true AS ok, 2.50::numeric AS price, '{\"k\": [1, 2]}'::jsonb AS doc \
                   UNION ALL SELECT 2, 'it''s', 'z', false, 0.1, NULL";
        let dir = std::env::temp_dir().join(format!("hyrax-export-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let csv_path = dir.join("out.csv");
        let n = export_query(&session, sql, ExportFormat::Csv, csv_path.to_str().unwrap(), "\"t\"")
            .await
            .unwrap();
        assert_eq!(n, 2);
        let csv = std::fs::read_to_string(&csv_path).unwrap();
        assert!(csv.starts_with('\u{feff}'));
        let lines: Vec<&str> = csv.trim_start_matches('\u{feff}').split("\r\n").collect();
        assert_eq!(lines[0], "id,note,gap,ok,price,doc");
        assert_eq!(lines[1], "1,\"x,\"\"y\",,t,2.50,\"{\"\"k\"\": [1, 2]}\"");

        let json_path = dir.join("out.json");
        export_query(&session, sql, ExportFormat::Json, json_path.to_str().unwrap(), "\"t\"")
            .await
            .unwrap();
        let raw_json = std::fs::read_to_string(&json_path).unwrap();
        assert!(raw_json.contains("\"price\":2.50"));
        let parsed: serde_json::Value = serde_json::from_str(&raw_json).unwrap();
        assert_eq!(parsed[0]["id"], 1);
        assert_eq!(parsed[0]["note"], "x,\"y");
        assert!(parsed[0]["gap"].is_null());
        assert_eq!(parsed[0]["ok"], true);
        assert_eq!(parsed[0]["price"], 2.5);
        assert_eq!(parsed[0]["doc"]["k"][1], 2);
        assert_eq!(parsed[1]["ok"], false);
        assert_eq!(parsed[1]["note"], "it's");

        let sql_path = dir.join("out.sql");
        export_query(&session, sql, ExportFormat::Sql, sql_path.to_str().unwrap(), "\"public\".\"t\"")
            .await
            .unwrap();
        let inserts = std::fs::read_to_string(&sql_path).unwrap();
        assert!(inserts.contains(
            "INSERT INTO \"public\".\"t\" (\"id\", \"note\", \"gap\", \"ok\", \"price\", \"doc\") VALUES (1, 'x,\"y', NULL, TRUE, 2.50, '{\"k\": [1, 2]}');"
        ));
        assert!(inserts.contains("(2, 'it''s', 'z', FALSE, 0.1, NULL);"));

        let empty_path = dir.join("empty.json");
        let zero = export_query(&session, "SELECT 1 AS a WHERE false", ExportFormat::Json, empty_path.to_str().unwrap(), "\"t\"")
            .await
            .unwrap();
        assert_eq!(zero, 0);
        assert_eq!(std::fs::read_to_string(&empty_path).unwrap().trim(), "[]");

        let bad_path = dir.join("bad.csv");
        let failed = export_query(&session, "SELEC 1", ExportFormat::Csv, bad_path.to_str().unwrap(), "\"t\"").await;
        assert!(failed.is_err());
        assert!(!bad_path.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
