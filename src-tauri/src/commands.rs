use std::path::PathBuf;
use std::sync::Arc;

use tauri::{AppHandle, Manager, State};

use crate::connimport;
use crate::creating;
use crate::db::Session;
use crate::mcp::privileges::{self, WriteAccess};
use crate::models::*;
use crate::kv;
use crate::manual_tx::{self, ManualTransaction, TransactionRun, Transactions};
use crate::mongo;
use crate::edit::{ApplyResult, ChangeSet};
use crate::files::{self, ApprovedPaths, Kind};
use crate::relational::{Operations, RelationalEngine, TableRef};
use crate::scripts;
use crate::sqlcheck::{self, SqlProblem};
use crate::sessions::{self, Sessions};
use crate::sqlite::{self, SqliteSession};
use crate::tablecmp;
use crate::{db, dropping, profiles, schema, secrets, tunnel};

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    migrate_legacy_profiles(&dir);
    Ok(dir)
}

/// Antes la app se llamaba PgDesk (`dev.osen.pgdesk`): copia sus perfiles **una sola vez**.
/// La marca `.legacy-checked` evita que, tras borrar las conexiones, reaparezcan desde la carpeta antigua.
fn migrate_legacy_profiles(dir: &std::path::Path) {
    let marker = dir.join(LEGACY_MARKER);
    if marker.exists() {
        return;
    }
    let target = dir.join("profiles.json");
    if !target.exists() {
        if let Some(legacy) = legacy_profiles_file(dir).filter(|p| p.is_file()) {
            let _ = std::fs::create_dir_all(dir);
            let _ = std::fs::copy(&legacy, &target);
        }
    }
    mark_legacy_checked(dir);
}

const LEGACY_MARKER: &str = ".legacy-checked";

fn legacy_profiles_file(dir: &std::path::Path) -> Option<PathBuf> {
    Some(dir.parent()?.join("dev.osen.pgdesk").join("profiles.json"))
}

fn mark_legacy_checked(dir: &std::path::Path) {
    let _ = std::fs::create_dir_all(dir);
    let _ = std::fs::write(dir.join(LEGACY_MARKER), b"");
}

fn ssh_secret_key(id: &str) -> String {
    format!("ssh:{id}")
}

/// Secreto de un salto SSH (el índice es su posición en la cadena, desde 0).
fn ssh_jump_secret_key(id: &str, index: usize) -> String {
    format!("ssh:{id}:jump{index}")
}

/// Todas las entradas SSH posibles de una conexión: el servidor final y cada salto.
fn all_ssh_secret_keys(id: &str) -> Vec<String> {
    std::iter::once(ssh_secret_key(id))
        .chain((0..tunnel::MAX_JUMPS).map(|i| ssh_jump_secret_key(id, i)))
        .collect()
}

fn load_hop_secret(hop: &mut SshSettings, key: &str) -> Result<(), String> {
    if !hop.use_agent && hop.secret.is_empty() && !hop.clear_secret {
        hop.secret = secrets::get(key)?.unwrap_or_default();
    }
    Ok(())
}

/// Completa con lo guardado en el almacén del sistema lo que la interfaz dejó vacío.
pub(crate) fn load_secrets(profile: &mut ConnectionProfile) -> Result<(), String> {
    if profile.password.is_empty() {
        profile.password = secrets::get(&profile.id)?.unwrap_or_default();
    }
    if profile.ssh.enabled {
        let id = profile.id.clone();
        load_hop_secret(&mut profile.ssh, &ssh_secret_key(&id))?;
        for (i, hop) in profile.ssh.jumps.iter_mut().enumerate() {
            load_hop_secret(hop, &ssh_jump_secret_key(&id, i))?;
        }
    }
    Ok(())
}

/// Quién recibiría las credenciales guardadas: servidor, puerto, usuario y salto SSH.
fn credential_target(host: &str, port: u16, user: &str, ssh: &SshSettings) -> Vec<(String, u16, String)> {
    let mut out = vec![(host.to_string(), port, user.to_string())];
    if ssh.enabled {
        out.push((ssh.host.clone(), ssh.port, ssh.user.clone()));
        out.extend(ssh.jumps.iter().map(|j| (j.host.clone(), j.port, j.user.clone())));
    }
    out
}

fn profile_target(p: &ConnectionProfile) -> Vec<(String, u16, String)> {
    credential_target(&p.host, p.port, &p.user, &p.ssh)
}

/// Si el formulario dejó vacío un secreto de SSH que `load_secrets` rellenaría con el guardado.
fn ssh_secret_would_load(ssh: &SshSettings) -> bool {
    ssh.enabled && (hop_would_load(ssh) || ssh.jumps.iter().any(hop_would_load))
}

fn hop_would_load(hop: &SshSettings) -> bool {
    !hop.use_agent && hop.secret.is_empty() && !hop.clear_secret
}

/// Como `load_secrets`, pero para un perfil que viene del formulario (probar, permisos): si ya hay uno guardado con
/// ese id y el destino cambió (servidor, puerto, usuario o SSH), las contraseñas guardadas no se mandan al destino
/// nuevo y hay que escribirlas otra vez. Un perfil sin guardar no tiene nada que cargar.
fn load_form_secrets(app: &AppHandle, profile: &mut ConnectionProfile) -> Result<(), String> {
    if let Ok(saved) = profiles::find(&config_dir(app)?, &profile.id) {
        if profile_target(&saved) != profile_target(profile) {
            if profile.password.is_empty() || ssh_secret_would_load(&profile.ssh) {
                return Err("Cambiaste el servidor, el puerto o el usuario: por seguridad la contraseña guardada no se envía al destino nuevo. Escríbela de nuevo (y la del túnel SSH, si usas uno) o guarda primero la conexión.".to_string());
            }
        }
    }
    load_secrets(profile)
}

async fn session(state: &State<'_, Sessions>, id: &str) -> Result<Arc<Session>, String> {
    let found = state.pg(id);
    if matches!(&found, Some(s) if s.client.is_closed()) {
        drop(state.pg_remove(id));
        return Err("La conexión se cerró. Vuelve a conectarte.".to_string());
    }
    let session = found.ok_or_else(|| "La conexión no está abierta.".to_string())?;
    db::enforce_write_window(&session).await;
    Ok(session)
}

/// La sesión de SQLite de una clave (`id` de la conexión, o `id::archivo`), si esa conexión es de SQLite.
fn sqlite_session(state: &State<'_, Sessions>, key: &str) -> Option<Arc<SqliteSession>> {
    state.get::<SqliteSession>(sessions::split_key(key).map_or(key, |(id, _)| id))
}

/// La sesión de una base vista como motor relacional: las pantallas relacionales no necesitan saber cuál es.
async fn relational(state: &State<'_, Sessions>, id: &str) -> Result<Arc<dyn RelationalEngine>, String> {
    if let Some(sqlite) = sqlite_session(state, id) {
        sqlite.enforce_write_window().await;
        return Ok(sqlite);
    }
    let session: Arc<dyn RelationalEngine> = session(state, id).await?;
    Ok(session)
}

/// La sesión de una base vista con la capacidad de operaciones del servidor.
async fn operations(state: &State<'_, Sessions>, id: &str) -> Result<Arc<dyn Operations>, String> {
    let session: Arc<dyn Operations> = session(state, id).await?;
    Ok(session)
}

async fn drop_profile_sessions(state: &State<'_, Sessions>, profile_id: &str) {
    state.remove(profile_id);
}

#[tauri::command]
pub fn list_profiles(app: AppHandle) -> Result<Vec<ConnectionProfile>, String> {
    let dir = config_dir(&app)?;
    let mut list = profiles::load(&dir)?;
    let mut migrated = false;
    for profile in list.iter_mut() {
        if !profile.password.is_empty() {
            secrets::set(&profile.id, &profile.password)?;
            if secrets::get(&profile.id)?.as_deref() != Some(profile.password.as_str()) {
                return Err(
                    "No se pudo verificar que la contraseña quedó guardada en el almacén del sistema; el archivo de conexiones no se modificó."
                        .to_string(),
                );
            }
            migrated = true;
        }
        profile.has_password = secrets::get(&profile.id).ok().flatten().is_some();
        profile.password.clear();
        let id = profile.id.clone();
        let stored = |key: String| secrets::get(&key).ok().flatten().is_some();
        profile.ssh.has_secret = profile.ssh.enabled && stored(ssh_secret_key(&id));
        profile.ssh.secret.clear();
        for (i, hop) in profile.ssh.jumps.iter_mut().enumerate() {
            hop.has_secret = profile.ssh.enabled && !hop.use_agent && stored(ssh_jump_secret_key(&id, i));
            hop.secret.clear();
        }
    }
    if migrated {
        profiles::store(&dir, &list)?;
    }
    Ok(list)
}

/// Con agente SSH no hay clave ni contraseña propias: no se conserva ningún secreto ni ruta de clave,
/// y el secreto que hubiera guardado se borra.
fn apply_agent_rules(ssh: &mut SshSettings) {
    if ssh.use_agent {
        ssh.key_path = None;
        ssh.secret.clear();
        ssh.clear_secret = true;
    } else {
        ssh.agent_identity = None;
    }
}

/// Guarda en el almacén del sistema los secretos SSH (del servidor final y de cada salto) y deja el perfil sin
/// ninguno, listo para escribirse en disco. Un secreto solo se conserva si el túnel está activo; si se desactiva
/// o se pide olvidarlo, se borra, y también los de saltos que ya no existen.
fn store_ssh_secrets(id: &str, ssh: &mut SshSettings) -> Result<(), String> {
    if ssh.jumps.len() > tunnel::MAX_JUMPS {
        return Err(format!("Se admiten como máximo {} saltos SSH.", tunnel::MAX_JUMPS));
    }
    let enabled = ssh.enabled;
    let write = |key: String, hop: &mut SshSettings| -> Result<(), String> {
        apply_agent_rules(hop);
        if !enabled || hop.clear_secret {
            secrets::delete(&key)?;
        }
        if enabled && !hop.secret.is_empty() {
            secrets::set(&key, &hop.secret)?;
        }
        hop.secret.clear();
        hop.has_secret = false;
        hop.clear_secret = false;
        Ok(())
    };
    write(ssh_secret_key(id), ssh)?;
    let count = ssh.jumps.len();
    for (i, hop) in ssh.jumps.iter_mut().enumerate() {
        hop.jumps.clear();
        write(ssh_jump_secret_key(id, i), hop)?;
    }
    for i in count..tunnel::MAX_JUMPS {
        secrets::delete(&ssh_jump_secret_key(id, i))?;
    }
    Ok(())
}

#[tauri::command]
pub fn save_profile(app: AppHandle, profile: ConnectionProfile) -> Result<(), String> {
    let mut profile = profile;
    if !profile.password.is_empty() {
        secrets::set(&profile.id, &profile.password)?;
    }
    if profile.engine == Engine::Sqlite {
        sqlite::normalize(&mut profile);
    }
    profile.password.clear();
    profile.has_password = false;
    store_ssh_secrets(&profile.id, &mut profile.ssh)?;
    profiles::save(&config_dir(&app)?, profile)
}

#[tauri::command]
pub async fn delete_profile(
    app: AppHandle,
    state: State<'_, Sessions>,
    id: String,
) -> Result<(), String> {
    drop_profile_sessions(&state, &id).await;
    secrets::delete(&id)?;
    for key in all_ssh_secret_keys(&id) {
        secrets::delete(&key)?;
    }
    profiles::delete(&config_dir(&app)?, &id)
}

/// Palabra que el usuario debe escribir para borrar todo lo guardado: la del idioma de la interfaz
/// (español o inglés). El backend acepta las dos.
const RESET_CONFIRMS: [&str; 2] = ["BORRAR", "ERASE"];

fn reset_word_ok(typed: &str) -> bool {
    RESET_CONFIRMS.contains(&typed)
}

/// Borra todas las conexiones guardadas y sus contraseñas (y claves SSH) del almacén del sistema.
/// Cierra las sesiones abiertas. Devuelve cuántas conexiones había.
#[tauri::command]
pub async fn reset_app_data(
    app: AppHandle,
    state: State<'_, Sessions>,
    transactions: State<'_, Transactions>,
    confirm: String,
) -> Result<usize, String> {
    if !reset_word_ok(&confirm) {
        return Err("Para borrar todo hay que escribir BORRAR (o ERASE).".to_string());
    }
    let dir = config_dir(&app)?;
    transactions.clear();
    state.clear();
    reset_in(&dir)
}

/// Lógica del borrado total sobre una carpeta de configuración (separada para poder probarla sin la app).
fn reset_in(dir: &std::path::Path) -> Result<usize, String> {
    // Si el archivo está dañado no se pueden conocer los ids: se borra igual.
    let mut list = profiles::load(dir).unwrap_or_default();
    // También los de la copia antigua de PgDesk, si sigue en disco, para no dejar sus contraseñas huérfanas.
    if let Some(legacy_dir) = legacy_profiles_file(dir).and_then(|p| p.parent().map(|d| d.to_path_buf())) {
        for p in profiles::load(&legacy_dir).unwrap_or_default() {
            if !list.iter().any(|x| x.id == p.id) {
                list.push(p);
            }
        }
    }

    let mut failures = Vec::new();
    for profile in &list {
        let results = std::iter::once(secrets::delete(&profile.id))
            .chain(all_ssh_secret_keys(&profile.id).into_iter().map(|key| secrets::delete(&key)))
            .chain(std::iter::once(secrets::delete_legacy(&profile.id)));
        for result in results {
            if let Err(e) = result {
                failures.push(e);
            }
        }
    }
    // Los archivos se borran al final: si algo falló arriba, se puede reintentar sin perder la lista.
    if !failures.is_empty() {
        failures.dedup();
        return Err(format!(
            "No se borró todo; se conservaron las conexiones para poder reintentar. {}",
            failures.join(" ")
        ));
    }
    profiles::clear(dir)?;
    crate::mcp::consent::clear(dir)?;
    // La copia antigua de PgDesk también se va: si no, volvería a copiarse o seguiría en disco.
    if let Some(legacy) = legacy_profiles_file(dir) {
        match std::fs::remove_file(&legacy) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("No se pudo borrar la copia antigua de PgDesk ({}): {e}", legacy.display())),
        }
    }
    mark_legacy_checked(dir);
    Ok(list.len())
}

// ---------------------------------------------------------------------------------------------
// MongoDB (fase M1: explorar en solo lectura)
// ---------------------------------------------------------------------------------------------

async fn mongo_session(state: &State<'_, Sessions>, id: &str) -> Result<Arc<mongo::MongoSession>, String> {
    state
        .get::<mongo::MongoSession>(id)
        .ok_or_else(|| "La conexión de MongoDB no está abierta. Vuelve a conectarte.".to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoConnectInfo {
    pub version: String,
    pub read_only: bool,
}

#[tauri::command]
pub async fn mongo_connect(
    app: AppHandle,
    state: State<'_, Sessions>,
    id: String,
) -> Result<MongoConnectInfo, String> {
    let mut profile = profiles::find(&config_dir(&app)?, &id)?;
    if profile.engine != Engine::Mongodb {
        return Err("La conexión no es de MongoDB.".to_string());
    }
    load_secrets(&mut profile)?;
    let client = mongo::connect(&profile).await?;
    let version = mongo::version(&client).await?;
    let session = mongo::MongoSession::new(client, profile.production, profile.database.trim().to_string());
    state.insert(&id, Arc::new(session));
    // En M1 todo es de solo lectura: no hay ningún comando de escritura.
    Ok(MongoConnectInfo { version, read_only: true })
}

#[tauri::command]
pub async fn mongo_disconnect(state: State<'_, Sessions>, id: String) -> Result<(), String> {
    state.remove_typed::<mongo::MongoSession>(&id);
    Ok(())
}

#[tauri::command]
pub async fn mongo_list_databases(
    state: State<'_, Sessions>,
    id: String,
) -> Result<Vec<mongo::browse::DatabaseInfo>, String> {
    let s = mongo_session(&state, &id).await?;
    mongo::browse::list_databases(&s.client, &s.default_db).await
}

#[tauri::command]
pub async fn mongo_list_collections(
    state: State<'_, Sessions>,
    id: String,
    database: String,
) -> Result<Vec<mongo::browse::CollectionInfo>, String> {
    let s = mongo_session(&state, &id).await?;
    mongo::browse::list_collections(&s.client, &database).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mongo_find(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    filter: String,
    sort: String,
    projection: String,
    skip: u64,
    limit: i64,
    timeout_ms: u64,
) -> Result<mongo::browse::FindPage, String> {
    let s = mongo_session(&state, &id).await?;
    let params = mongo::browse::FindParams {
        filter: mongo::query::parse_document(&filter, "El filtro")?,
        sort: mongo::query::parse_document(&sort, "El orden")?,
        projection: mongo::query::parse_document(&projection, "La proyección")?,
        skip,
        limit,
        timeout: mongo::query::effective_timeout(timeout_ms, s.production),
    };
    mongo::browse::find(&s.client, &database, &collection, params).await
}

#[tauri::command]
pub async fn mongo_aggregate(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    pipeline: String,
    limit: i64,
    timeout_ms: u64,
) -> Result<mongo::browse::FindPage, String> {
    let s = mongo_session(&state, &id).await?;
    let stages = mongo::query::parse_pipeline(&pipeline)?;
    let timeout = mongo::query::effective_timeout(timeout_ms, s.production);
    mongo::browse::aggregate(&s.client, &database, &collection, stages, limit, timeout).await
}

/// Índices de una colección, con su tamaño y cuántas veces se han usado.
#[tauri::command]
pub async fn mongo_indexes(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
) -> Result<Vec<mongo::inspect::IndexInfo>, String> {
    let s = mongo_session(&state, &id).await?;
    mongo::inspect::indexes(&s.client, &database, &collection).await
}

/// `explain` de una consulta `find` (JSON extendido canónico). Con `executionStats` el servidor la ejecuta para medirla.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mongo_explain_find(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    filter: String,
    sort: String,
    projection: String,
    verbosity: String,
    timeout_ms: u64,
) -> Result<String, String> {
    let s = mongo_session(&state, &id).await?;
    mongo::explain::explain_find(
        &s.client,
        &database,
        &collection,
        mongo::query::parse_document(&filter, "El filtro")?,
        mongo::query::parse_document(&sort, "El orden")?,
        mongo::query::parse_document(&projection, "La proyección")?,
        0,
        None,
        mongo::query::effective_timeout(timeout_ms, s.production),
        &verbosity,
    )
    .await
}

/// Exporta todos los documentos que cumplen la consulta a un archivo JSON, NDJSON o CSV (con un tope).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mongo_export(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    filter: String,
    sort: String,
    projection: String,
    format: mongo::export::Format,
    path: String,
) -> Result<mongo::export::ExportResult, String> {
    let s = mongo_session(&state, &id).await?;
    let q = mongo::export::Query {
        filter: mongo::query::parse_document(&filter, "El filtro")?,
        sort: mongo::query::parse_document(&sort, "El orden")?,
        projection: mongo::query::parse_document(&projection, "La proyección")?,
        timeout: mongo::query::effective_timeout(10 * 60_000, s.production),
    };
    mongo::export::export_find(&s.client, &database, &collection, q, format, &path).await
}

/// Estadísticas de almacenamiento de una colección.
#[tauri::command]
pub async fn mongo_collection_stats(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
) -> Result<mongo::inspect::CollectionStats, String> {
    let s = mongo_session(&state, &id).await?;
    mongo::inspect::stats(&s.client, &database, &collection).await
}

/// Ejecuta una orden del shell de MongoDB (subconjunto de solo lectura de la sintaxis de mongosh).
#[tauri::command]
pub async fn mongo_shell(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    input: String,
) -> Result<mongo::shell::ShellOutput, String> {
    let s = mongo_session(&state, &id).await?;
    let command = mongo::shell::parse(&input)?;
    mongo::shell::run(&s, &database, command).await
}

/// Crea una colección vacía. Exige la escritura habilitada y, en producción, escribir el nombre de la base.
#[tauri::command]
pub async fn mongo_create_collection(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    name: String,
    confirm: String,
) -> Result<String, String> {
    let s = mongo_session(&state, &id).await?;
    mongo_gate(&s, &database, &confirm)?;
    mongo::browse::create_collection(&s.client, &database, &name).await
}

#[tauri::command]
pub async fn mongo_count(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    filter: String,
    timeout_ms: u64,
) -> Result<u64, String> {
    let s = mongo_session(&state, &id).await?;
    let filter = mongo::query::parse_document(&filter, "El filtro")?;
    let timeout = mongo::query::effective_timeout(timeout_ms, s.production);
    mongo::browse::count(&s.client, &database, &collection, filter, timeout).await
}

#[tauri::command]
pub async fn mongo_estimated_count(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
) -> Result<u64, String> {
    let s = mongo_session(&state, &id).await?;
    mongo::browse::estimated_count(&s.client, &database, &collection).await
}

#[tauri::command]
pub async fn test_connection(app: AppHandle, profile: ConnectionProfile) -> Result<String, String> {
    let mut profile = profile;
    load_form_secrets(&app, &mut profile)?;
    if profile.engine == Engine::Mongodb {
        return mongo::test(&profile).await;
    }
    if profile.engine == Engine::Sqlite {
        return sqlite::test(profile).await;
    }
    if profile.engine == Engine::Redis {
        return kv::test(&profile).await;
    }
    let session = db::connect(&profile).await?;
    db::server_version(&session.client).await
}

/// Qué podría escribir el usuario de una conexión PostgreSQL que se está configurando (se avisa al marcarla como
/// producción). Abre una conexión de solo lectura, consulta el catálogo y la cierra.
#[tauri::command]
pub async fn connection_write_access(app: AppHandle, profile: ConnectionProfile) -> Result<WriteAccess, String> {
    let mut profile = profile;
    load_form_secrets(&app, &mut profile)?;
    write_access_of(profile).await
}

/// La comprobación en sí, con las contraseñas ya resueltas.
pub(crate) async fn write_access_of(mut profile: ConnectionProfile) -> Result<WriteAccess, String> {
    if profile.engine != Engine::Postgres {
        return Err("Los permisos del usuario solo se comprueban en PostgreSQL.".to_string());
    }
    load_secrets(&mut profile)?;
    profile.read_only = true;
    let session = db::connect(&profile).await?;
    privileges::write_access(&session).await
}

#[tauri::command]
pub async fn connect_profile(
    app: AppHandle,
    state: State<'_, Sessions>,
    id: String,
    database: String,
) -> Result<ConnectInfo, String> {
    let mut profile = profiles::find(&config_dir(&app)?, &id)?;
    if profile.engine == Engine::Mongodb {
        return Err("El explorador de MongoDB llega en la fase M1. Por ahora puedes crear la conexión y probarla.".to_string());
    }
    if profile.engine == Engine::Redis {
        return Err("La conexión de Redis se abre con su propio explorador de claves.".to_string());
    }
    if profile.engine == Engine::Sqlite {
        // Un archivo es una sola base: da igual el nombre que pida la interfaz, se abre el archivo del perfil.
        let (session, version) = sqlite::open(profile).await?;
        let read_only = session.is_read_only();
        state.insert(&id, Arc::new(session));
        return Ok(ConnectInfo { version, read_only });
    }
    load_secrets(&mut profile)?;
    profile.database = database.clone();
    let session = db::connect(&profile).await?;
    let version = db::server_version(&session.client).await?;
    let read_only = db::is_read_only(&session.client).await?;
    drop(state.pg_insert(&format!("{id}::{database}"), Arc::new(session)));
    Ok(ConnectInfo { version, read_only })
}

/// Vuelve a abrir cada sesión abierta de una conexión con las credenciales guardadas, sin cerrar las pestañas.
/// La sesión vieja se reemplaza solo cuando la nueva conectó; si una base falla, esa conserva la anterior.
/// Las sesiones nuevas arrancan en solo lectura, como al conectar por primera vez.
#[tauri::command]
pub async fn reconnect_profile(
    app: AppHandle,
    state: State<'_, Sessions>,
    id: String,
) -> Result<ReconnectResult, String> {
    let databases: Vec<String> = state.pg_of(&id).into_iter().map(|(database, _)| database).collect();
    let mut result = ReconnectResult { reconnected: Vec::new(), failed: Vec::new() };
    if let Some(open) = state.get::<SqliteSession>(&id) {
        let database = RelationalEngine::database_name(open.as_ref()).to_string();
        let profile = profiles::find(&config_dir(&app)?, &id)?;
        match sqlite::open(profile).await {
            Ok((session, version)) => {
                let read_only = session.is_read_only();
                state.insert(&id, Arc::new(session));
                result.reconnected.push(ReconnectedSession {
                    key: format!("{id}::{database}"),
                    info: ConnectInfo { version, read_only },
                });
            }
            Err(error) => result.failed.push(ReconnectFailure { database, error }),
        }
        return Ok(result);
    }
    if databases.is_empty() {
        return Ok(result);
    }
    let mut profile = profiles::find(&config_dir(&app)?, &id)?;
    load_secrets(&mut profile)?;
    for database in databases {
        let key = format!("{id}::{database}");
        let mut p = profile.clone();
        p.database = database.clone();
        let opened = async {
            let session = db::connect(&p).await?;
            let version = db::server_version(&session.client).await?;
            let read_only = db::is_read_only(&session.client).await?;
            Ok::<_, String>((session, ConnectInfo { version, read_only }))
        }
        .await;
        match opened {
            Ok((session, info)) => {
                drop(state.pg_insert(&key, Arc::new(session)));
                result.reconnected.push(ReconnectedSession { key, info });
            }
            Err(error) => result.failed.push(ReconnectFailure { database, error }),
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn disconnect(state: State<'_, Sessions>, transactions: State<'_, Transactions>, id: String) -> Result<(), String> {
    transactions.drop_of(&id);
    drop(state.pg_remove(&id));
    // Un archivo SQLite se cierra entero: la clave es `id::archivo` y no hay más sesiones de esa conexión.
    state.remove_typed::<SqliteSession>(sessions::split_key(&id).map_or(id.as_str(), |(profile, _)| profile));
    Ok(())
}

#[tauri::command]
pub async fn disconnect_profile(
    state: State<'_, Sessions>,
    transactions: State<'_, Transactions>,
    id: String,
) -> Result<(), String> {
    transactions.drop_of(&id);
    drop_profile_sessions(&state, &id).await;
    Ok(())
}

#[tauri::command]
pub async fn set_read_only(
    state: State<'_, Sessions>,
    id: String,
    enabled: bool,
    confirm: Option<String>,
) -> Result<bool, String> {
    let engine = relational(&state, &id).await?;
    if !enabled {
        db::check_write_unlock(engine.is_production(), engine.database_name(), confirm.as_deref())?;
    }
    engine.set_read_only(enabled).await
}

#[tauri::command]
pub async fn cancel_query(state: State<'_, Sessions>, id: String) -> Result<(), String> {
    relational(&state, &id).await?.cancel().await
}

#[tauri::command]
pub async fn list_databases(state: State<'_, Sessions>, id: String) -> Result<Vec<String>, String> {
    relational(&state, &id).await?.list_databases().await
}

#[tauri::command]
pub async fn completion_schema(
    state: State<'_, Sessions>,
    id: String,
) -> Result<Vec<CompletionTable>, String> {
    relational(&state, &id).await?.completion_schema().await
}

#[tauri::command]
pub async fn list_schemas(state: State<'_, Sessions>, id: String) -> Result<Vec<SchemaInfo>, String> {
    relational(&state, &id).await?.list_schemas().await
}

#[tauri::command]
pub async fn list_relations(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
) -> Result<Vec<RelationInfo>, String> {
    relational(&state, &id).await?.list_relations(&schema).await
}

#[tauri::command]
pub async fn list_columns(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
    table: String,
) -> Result<Vec<ColumnInfo>, String> {
    relational(&state, &id).await?.columns(&schema, &table).await
}

#[tauri::command]
pub async fn table_data(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
    table: String,
    limit: u32,
    offset: u64,
    filters: Vec<ColumnFilter>,
    order: Vec<SortKey>,
) -> Result<TablePage, String> {
    let limit = limit.clamp(1, 5000);
    relational(&state, &id).await?.table_page(&schema, &table, limit, offset, &filters, &order).await
}

#[tauri::command]
pub async fn count_rows(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
    table: String,
    filters: Vec<ColumnFilter>,
) -> Result<i64, String> {
    relational(&state, &id).await?.count_rows(&schema, &table, &filters).await
}

#[tauri::command]
pub async fn run_sql(
    state: State<'_, Sessions>,
    id: String,
    sql: String,
    limit: u32,
    timeout_ms: u64,
) -> Result<QueryOutput, String> {
    relational(&state, &id).await?.run_sql(&sql, limit.clamp(1, 10000) as usize, timeout_ms).await
}

#[tauri::command]
pub async fn export_table(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
    table: String,
    filters: Vec<ColumnFilter>,
    order: Vec<SortKey>,
    format: ExportFormat,
    path: String,
) -> Result<ExportResult, String> {
    let rows = relational(&state, &id)
        .await?
        .export_table(&schema, &table, &filters, &order, format, &path)
        .await?;
    Ok(ExportResult { rows })
}

#[tauri::command]
pub async fn export_sql(
    state: State<'_, Sessions>,
    id: String,
    sql: String,
    format: ExportFormat,
    path: String,
) -> Result<ExportResult, String> {
    let rows = relational(&state, &id).await?.export_sql(&sql, format, &path).await?;
    Ok(ExportResult { rows })
}

#[tauri::command]
pub async fn preview_changes(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
    table: String,
    changes: ChangeSet,
) -> Result<Vec<String>, String> {
    relational(&state, &id).await?.preview_changes(&schema, &table, &changes).await
}

#[tauri::command]
pub async fn apply_changes(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
    table: String,
    changes: ChangeSet,
) -> Result<ApplyResult, String> {
    relational(&state, &id).await?.apply_changes(&schema, &table, &changes).await
}

#[tauri::command]
pub async fn search_objects(state: State<'_, Sessions>, id: String) -> Result<Vec<ObjectRef>, String> {
    relational(&state, &id).await?.search_objects().await
}

/// Tablas y vistas de una base de la conexión, para buscar entre todas las bases. Si la base ya tiene sesión abierta
/// la usa; si no, abre una sesión temporal de solo lectura, lee el catálogo y la cierra al terminar, sin dejar
/// sesiones nuevas en la aplicación.
#[tauri::command]
pub async fn search_database_relations(
    app: AppHandle,
    state: State<'_, Sessions>,
    id: String,
    database: String,
) -> Result<Vec<ObjectRef>, String> {
    if let Some(sqlite) = state.get::<SqliteSession>(&id) {
        let objects = RelationalEngine::search_objects(sqlite.as_ref()).await?;
        return Ok(objects.into_iter().filter(|o| o.kind == "table" || o.kind == "view").collect());
    }
    let open = state.pg(&format!("{id}::{database}"));
    if let Some(session) = open.filter(|s| !s.client.is_closed()) {
        let _gate = session.gate.read().await;
        return schema::search_relations(&session.client).await;
    }
    let mut profile = profiles::find(&config_dir(&app)?, &id)?;
    if profile.engine == Engine::Mongodb {
        return Err("El explorador de MongoDB llega en la fase M1. Por ahora puedes crear la conexión y probarla.".to_string());
    }
    load_secrets(&mut profile)?;
    profile.database = database;
    profile.read_only = true;
    let session = db::connect(&profile).await?;
    schema::search_relations(&session.client).await
}

/// Compara dos esquemas (de la misma base o de bases distintas): los cambios que hay que aplicar al destino para que
/// quede como el origen. Solo lee; el script lo arma y lo muestra la interfaz.
#[tauri::command]
pub async fn schema_compare(
    state: State<'_, Sessions>,
    source_id: String,
    source_schema: String,
    target_id: String,
    target_schema: String,
) -> Result<crate::schema_diff::Comparison, String> {
    let source = relational(&state, &source_id).await?;
    let target = relational(&state, &target_id).await?;
    source.compare_schema(&source_schema, target, &target_schema).await
}

/// Revisión de diseño: malas prácticas en un esquema (o en todos los de usuario con `schema = None`).
#[tauri::command]
pub async fn design_review(
    state: State<'_, Sessions>,
    id: String,
    schema: Option<String>,
) -> Result<Vec<crate::review::Finding>, String> {
    relational(&state, &id).await?.design_review(schema.as_deref()).await
}

/// Datos del diagrama entidad-relación: un esquema entero o una tabla con las que se relacionan con ella.
#[tauri::command]
pub async fn er_graph(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
    table: Option<String>,
    depth: u8,
) -> Result<crate::er::ErGraph, String> {
    relational(&state, &id).await?.er_graph(&schema, table.as_deref(), depth).await
}

/// Vista de operaciones (sesiones, bloqueos, estadísticas, roles…). Son consultas fijas de solo lectura.
#[tauri::command]
pub async fn ops_view(state: State<'_, Sessions>, id: String, view: String) -> Result<ResultSet, String> {
    operations(&state, &id).await?.ops_view(&view).await
}

/// Cancela la consulta de una sesión del servidor (`terminate = false`) o la termina (`true`).
#[tauri::command]
pub async fn ops_signal(
    state: State<'_, Sessions>,
    id: String,
    pid: i32,
    terminate: bool,
    confirm: String,
) -> Result<(), String> {
    operations(&state, &id).await?.ops_signal(pid, terminate, &confirm).await
}

#[tauri::command]
pub async fn table_structure(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
    table: String,
) -> Result<TableStructure, String> {
    relational(&state, &id).await?.table_structure(&schema, &table).await
}

#[tauri::command]
pub async fn object_ddl(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
    name: String,
    kind: String,
    oid: Option<u32>,
) -> Result<String, String> {
    relational(&state, &id).await?.object_ddl(&schema, &name, &kind, oid).await
}

#[tauri::command]
pub async fn completion_fks(state: State<'_, Sessions>, id: String) -> Result<Vec<ForeignKey>, String> {
    relational(&state, &id).await?.completion_fks().await
}

#[tauri::command]
pub async fn import_rows(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
    table: String,
    columns: Vec<String>,
    rows: Vec<Vec<Option<String>>>,
    dry_run: bool,
) -> Result<ImportResult, String> {
    relational(&state, &id).await?.import_rows(&schema, &table, &columns, &rows, dry_run).await
}

#[tauri::command]
pub async fn drop_object(
    state: State<'_, Sessions>,
    id: String,
    schema: String,
    name: String,
    kind: String,
    cascade: bool,
    confirm: String,
) -> Result<String, String> {
    relational(&state, &id).await?.drop_object(&schema, &name, &kind, cascade, &confirm).await
}

#[tauri::command]
pub async fn drop_database(
    app: AppHandle,
    state: State<'_, Sessions>,
    id: String,
    database: String,
    force: bool,
    confirm: String,
) -> Result<String, String> {
    dropping::check_confirm(&database, &confirm)?;
    dropping::drop_database_sql(&database, force)?;

    // Solo se permite si el usuario habilitó la escritura en alguna base de este servidor.
    let write_enabled = state
        .pg_of(&id)
        .iter()
        .any(|(_, s)| !s.read_only.load(std::sync::atomic::Ordering::SeqCst));
    if !write_enabled {
        return Err(
            "Para eliminar una base de datos hay que habilitar antes la escritura en este servidor (botón de modo de cualquiera de sus bases)."
                .to_string(),
        );
    }

    let mut profile = profiles::find(&config_dir(&app)?, &id)?;
    dropping::refuse_in_production(profile.production)?;
    load_secrets(&mut profile)?;
    // Se cierra nuestra propia sesión a esa base: si no, ella misma impediría eliminarla.
    let own = state.pg_remove(&format!("{id}::{database}"));
    drop(own);
    dropping::drop_database(&profile, &database, force, &confirm).await
}

/// Crea una base de datos. Como eliminarla, exige haber habilitado antes la escritura en este servidor.
#[tauri::command]
pub async fn create_database(
    app: AppHandle,
    state: State<'_, Sessions>,
    id: String,
    name: String,
) -> Result<String, String> {
    creating::create_database_sql(&name)?;
    let write_enabled = state
        .pg_of(&id)
        .iter()
        .any(|(_, s)| !s.read_only.load(std::sync::atomic::Ordering::SeqCst));
    if !write_enabled {
        return Err(
            "Para crear una base de datos hay que habilitar antes la escritura en este servidor (botón de modo de cualquiera de sus bases)."
                .to_string(),
        );
    }
    let mut profile = profiles::find(&config_dir(&app)?, &id)?;
    load_secrets(&mut profile)?;
    creating::create_database(&profile, &name).await
}

#[tauri::command]
pub async fn open_text_file(
    app: AppHandle,
    approved: State<'_, ApprovedPaths>,
    kind: String,
) -> Result<Option<FileContent>, String> {
    files::pick_and_read(&app, &approved, Kind::parse(&kind)?).await
}

/// Elige el archivo de una base SQLite con el diálogo nativo. Devuelve solo la ruta (o `None` si se cancela).
#[tauri::command]
pub async fn pick_sqlite_file(app: AppHandle) -> Result<Option<String>, String> {
    files::pick_sqlite_path(&app).await
}

/// Elige un `data-sources.json` de DBeaver o un `servers.json` de pgAdmin y devuelve lo que se podría importar.
/// No guarda nada ni lee contraseñas; guardar lo que el usuario marque va por `save_profile`.
#[tauri::command]
pub async fn import_connections_preview(app: AppHandle) -> Result<Option<connimport::Preview>, String> {
    let Some(text) = files::pick_json_text(&app, connimport::MAX_IMPORT_BYTES).await? else {
        return Ok(None);
    };
    let existing = profiles::load(&config_dir(&app)?)?;
    connimport::parse(&text, &existing).map(Some)
}

#[tauri::command]
pub async fn save_text_file(
    app: AppHandle,
    approved: State<'_, ApprovedPaths>,
    content: String,
    default_name: String,
    path: Option<String>,
) -> Result<Option<FileContent>, String> {
    files::save(&app, &approved, &content, &default_name, path.as_deref()).await
}

#[tauri::command]
pub async fn save_image_file(
    app: AppHandle,
    approved: State<'_, ApprovedPaths>,
    data_base64: String,
    default_name: String,
    extension: String,
) -> Result<Option<FileContent>, String> {
    files::save_image(&app, &approved, &data_base64, &default_name, &extension).await
}

/// Carpeta de scripts que el usuario eligió (si todavía existe).
fn scripts_dir(app: &AppHandle) -> Result<PathBuf, String> {
    scripts::saved_dir(&config_dir(app)?).ok_or_else(|| "Todavía no hay una carpeta de scripts. Elige una.".to_string())
}

#[tauri::command]
pub async fn get_scripts_dir(app: AppHandle) -> Result<Option<String>, String> {
    Ok(scripts::saved_dir(&config_dir(&app)?).map(|d| d.to_string_lossy().into_owned()))
}

/// Abre el diálogo nativo para elegir la carpeta de scripts y la recuerda.
#[tauri::command]
pub async fn choose_scripts_dir(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let handle = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || handle.dialog().file().blocking_pick_folder())
        .await
        .map_err(|e| e.to_string())?;
    let Some(picked) = picked else {
        return Ok(None);
    };
    let dir = picked.into_path().map_err(|e| e.to_string())?;
    scripts::set_dir(&config_dir(&app)?, &dir)?;
    Ok(Some(dir.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn list_scripts(app: AppHandle) -> Result<Vec<scripts::ScriptInfo>, String> {
    scripts::list(&scripts_dir(&app)?).await
}

#[tauri::command]
pub async fn read_script(app: AppHandle, name: String) -> Result<String, String> {
    scripts::read(&scripts_dir(&app)?, &name).await
}

#[tauri::command]
pub async fn write_script(app: AppHandle, name: String, content: String, overwrite: bool) -> Result<String, String> {
    scripts::write(&scripts_dir(&app)?, &name, &content, overwrite).await
}

#[tauri::command]
pub async fn delete_script(app: AppHandle, name: String) -> Result<(), String> {
    scripts::delete(&scripts_dir(&app)?, &name).await
}

/// Compara dos tablas completas (sin tope de filas), en la misma conexión o en dos distintas. Solo lee.
#[tauri::command]
pub async fn compare_tables(
    state: State<'_, Sessions>,
    source_id: String,
    source_schema: String,
    source_table: String,
    target_id: String,
    target_schema: String,
    target_table: String,
    key_columns: Vec<String>,
    max_rows: u32,
) -> Result<tablecmp::TableDiff, String> {
    let a = relational(&state, &source_id).await?;
    let b = relational(&state, &target_id).await?;
    a.compare_tables(
        TableRef { schema: &source_schema, table: &source_table },
        b,
        TableRef { schema: &target_schema, table: &target_table },
        &key_columns,
        max_rows as usize,
    )
    .await
}

// ---- MongoDB: escritura (M3). Todas pasan por `mongo_gate`: ventana de escritura y, en producción, el nombre de la base.

fn mongo_gate(s: &mongo::MongoSession, database: &str, confirm: &str) -> Result<(), String> {
    if !s.writable() {
        return Err("La conexión de MongoDB está en solo lectura. Habilita la escritura para cambiar datos.".to_string());
    }
    if s.production && confirm != database {
        return Err("En producción hay que escribir el nombre de la base de datos para confirmar.".to_string());
    }
    Ok(())
}

/// Habilita o deshabilita la escritura (10 minutos). En producción hay que escribir el nombre de la base.
#[tauri::command]
pub async fn mongo_set_read_only(
    state: State<'_, Sessions>,
    id: String,
    enabled: bool,
    confirm: Option<String>,
    database: String,
) -> Result<bool, String> {
    let s = mongo_session(&state, &id).await?;
    if !enabled && s.production && confirm.as_deref() != Some(database.as_str()) {
        return Err("En producción hay que escribir el nombre de la base de datos para confirmar.".to_string());
    }
    s.set_writable(!enabled);
    Ok(enabled)
}

#[tauri::command]
pub async fn mongo_insert(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    documents: Vec<String>,
    confirm: String,
) -> Result<String, String> {
    let s = mongo_session(&state, &id).await?;
    mongo_gate(&s, &database, &confirm)?;
    let docs = documents
        .iter()
        .enumerate()
        .map(|(i, t)| mongo::write::parse_doc(t, &format!("El documento {}", i + 1)))
        .collect::<Result<Vec<_>, _>>()?;
    let (n, op) = mongo::write::insert_documents(&s.client, &database, &collection, docs).await?;
    Ok(format!("{op} → {n}"))
}

#[tauri::command]
pub async fn mongo_replace(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    original: String,
    replacement: String,
    confirm: String,
) -> Result<String, String> {
    let s = mongo_session(&state, &id).await?;
    mongo_gate(&s, &database, &confirm)?;
    let original = mongo::write::parse_doc(&original, "El documento original")?;
    let replacement = mongo::write::parse_doc(&replacement, "El documento nuevo")?;
    mongo::write::replace_document(&s.client, &database, &collection, original, replacement).await
}

#[tauri::command]
pub async fn mongo_delete(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    original: String,
    confirm: String,
) -> Result<String, String> {
    let s = mongo_session(&state, &id).await?;
    mongo_gate(&s, &database, &confirm)?;
    let original = mongo::write::parse_doc(&original, "El documento original")?;
    mongo::write::delete_document(&s.client, &database, &collection, original).await
}

/// Cuántos documentos coinciden con el filtro y unos ejemplos. No escribe, así que no pide la puerta.
#[tauri::command]
pub async fn mongo_preview_many(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    filter: String,
) -> Result<mongo::write::ManyPreview, String> {
    let s = mongo_session(&state, &id).await?;
    let filter = mongo::query::parse_document(&filter, "El filtro")?;
    mongo::write::preview_many(&s.client, &database, &collection, filter).await
}

/// Borra los documentos que coinciden; `expected` es lo que mostró la vista previa. Sin filtro hay que escribir
/// además el nombre de la colección (`confirm_all`).
#[tauri::command]
pub async fn mongo_delete_many(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    filter: String,
    expected: u64,
    confirm: String,
    confirm_all: String,
) -> Result<String, String> {
    let s = mongo_session(&state, &id).await?;
    dropping::refuse_in_production(s.production)?;
    mongo_gate(&s, &database, &confirm)?;
    let filter = mongo::query::parse_document(&filter, "El filtro")?;
    if filter.is_empty() && confirm_all != collection {
        return Err("Sin filtro se borra toda la colección: escribe su nombre para confirmar.".to_string());
    }
    let (n, op) = mongo::write::delete_many(&s.client, &database, &collection, filter, expected).await?;
    Ok(format!("{op} → {n}"))
}

#[tauri::command]
pub async fn mongo_update_many(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    filter: String,
    update: String,
    expected: u64,
    confirm: String,
    confirm_all: String,
) -> Result<String, String> {
    let s = mongo_session(&state, &id).await?;
    mongo_gate(&s, &database, &confirm)?;
    let filter = mongo::query::parse_document(&filter, "El filtro")?;
    if filter.is_empty() && confirm_all != collection {
        return Err("Sin filtro se modifica toda la colección: escribe su nombre para confirmar.".to_string());
    }
    let update = mongo::query::parse_document(&update, "La actualización")?;
    let (n, op) = mongo::write::update_many(&s.client, &database, &collection, filter, update, expected).await?;
    Ok(format!("{op} → {n}"))
}

/// Elimina una colección: además de la ventana de escritura, siempre hay que escribir su nombre.
#[tauri::command]
pub async fn mongo_drop_collection(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    confirm: String,
    confirm_database: String,
) -> Result<String, String> {
    let s = mongo_session(&state, &id).await?;
    dropping::refuse_in_production(s.production)?;
    mongo_gate(&s, &database, &confirm_database)?;
    if confirm != collection {
        return Err("Escribe el nombre de la colección para confirmar.".to_string());
    }
    mongo::write::drop_collection(&s.client, &database, &collection).await
}

#[tauri::command]
pub async fn mongo_drop_database(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    confirm: String,
) -> Result<String, String> {
    let s = mongo_session(&state, &id).await?;
    dropping::refuse_in_production(s.production)?;
    mongo_gate(&s, &database, &database)?;
    if confirm != database {
        return Err("Escribe el nombre de la base de datos para confirmar.".to_string());
    }
    mongo::write::drop_database(&s.client, &database).await
}

#[tauri::command]
pub async fn mongo_create_index(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    spec: mongo::write::IndexSpec,
    confirm: String,
) -> Result<String, String> {
    let s = mongo_session(&state, &id).await?;
    mongo_gate(&s, &database, &confirm)?;
    let (name, op) = mongo::write::create_index(&s.client, &database, &collection, spec).await?;
    Ok(format!("{op} → {name}"))
}

#[tauri::command]
pub async fn mongo_drop_index(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    name: String,
    confirm: String,
) -> Result<String, String> {
    let s = mongo_session(&state, &id).await?;
    dropping::refuse_in_production(s.production)?;
    mongo_gate(&s, &database, &confirm)?;
    mongo::write::drop_index(&s.client, &database, &collection, &name).await
}

/// Importa NDJSON, JSON o CSV. Con `dry_run` solo cuenta qué pasaría.
#[tauri::command]
pub async fn mongo_import(
    state: State<'_, Sessions>,
    id: String,
    database: String,
    collection: String,
    content: String,
    format: mongo::write::ImportFormat,
    detect_types: bool,
    dry_run: bool,
    confirm: String,
) -> Result<mongo::write::ImportReport, String> {
    let s = mongo_session(&state, &id).await?;
    if !dry_run {
        mongo_gate(&s, &database, &confirm)?;
    }
    let docs = mongo::write::parse_import(&content, format, detect_types)?;
    mongo::write::import(&s.client, &database, &collection, docs, dry_run).await
}

#[tauri::command]
pub async fn run_sql_dry(
    state: State<'_, Sessions>,
    id: String,
    sql: String,
    limit: u32,
    timeout_ms: u64,
) -> Result<QueryOutput, String> {
    relational(&state, &id).await?.run_sql_dry(&sql, limit.clamp(1, 10000) as usize, timeout_ms).await
}

// ---------------------------------------------------------------------------------------------
// Transacción manual (PostgreSQL)
// ---------------------------------------------------------------------------------------------

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransactionInfo {
    pub tx: String,
    pub idle_seconds: u64,
}

/// La sesión de origen tiene que seguir abierta y en escritura: si se volvió a solo lectura, solo queda revertir.
async fn writable_origin(state: &State<'_, Sessions>, key: &str) -> Result<Arc<Session>, String> {
    let origin = session(state, key).await?;
    if origin.read_only.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("La sesión está en solo lectura: habilita la escritura para usar la transacción, o revierte.".to_string());
    }
    Ok(origin)
}

/// Aviso del editor: lo que el servidor objetaría a una sentencia, sin ejecutarla.
#[tauri::command]
pub async fn check_sql(state: State<'_, Sessions>, id: String, sql: String) -> Result<Option<SqlProblem>, String> {
    let session = session(&state, &id).await?;
    sqlcheck::check(&session, &sql).await
}

#[tauri::command]
pub async fn tx_begin(
    app: AppHandle,
    state: State<'_, Sessions>,
    transactions: State<'_, Transactions>,
    id: String,
) -> Result<TransactionInfo, String> {
    let origin = writable_origin(&state, &id).await?;
    let (profile_id, _) = sessions::split_key(&id).ok_or_else(|| "La conexión no está abierta.".to_string())?;
    let mut profile = profiles::find(&config_dir(&app)?, profile_id)?;
    load_secrets(&mut profile)?;
    profile.database = origin.database.clone();
    profile.read_only = false;
    let session = manual_tx::begin(&profile).await?;
    let idle_seconds = manual_tx::idle_secs(session.production);
    let tx = transactions.add(ManualTransaction { session, origin: id });
    Ok(TransactionInfo { tx, idle_seconds })
}

#[tauri::command]
pub async fn tx_run(
    state: State<'_, Sessions>,
    transactions: State<'_, Transactions>,
    tx: String,
    sql: String,
    limit: u32,
    timeout_ms: u64,
) -> Result<TransactionRun, String> {
    let transaction = transactions.get(&tx)?;
    writable_origin(&state, &transaction.origin).await?;
    manual_tx::run(&transaction.session, &sql, limit.clamp(1, 10000) as usize, timeout_ms).await
}

#[tauri::command]
pub async fn tx_finish(
    state: State<'_, Sessions>,
    transactions: State<'_, Transactions>,
    tx: String,
    commit: bool,
) -> Result<(), String> {
    if commit {
        // Se comprueba antes de retirarla: si no se puede confirmar, sigue abierta para revertir o rehabilitar.
        let transaction = transactions.get(&tx)?;
        writable_origin(&state, &transaction.origin).await?;
    }
    match transactions.take(&tx) {
        Some(transaction) => manual_tx::finish(&transaction.session, commit).await,
        None if commit => Err("La transacción ya no está abierta: no se confirmó nada.".to_string()),
        None => Ok(()),
    }
}

#[tauri::command]
pub async fn tx_cancel(transactions: State<'_, Transactions>, tx: String) -> Result<(), String> {
    db::cancel(&transactions.get(&tx)?.session).await
}

// ---------------------------------------------------------------------------------------------
// Redis (familia clave-valor)
// ---------------------------------------------------------------------------------------------

fn kv_session(state: &State<'_, Sessions>, id: &str) -> Result<Arc<kv::KvSession>, String> {
    state
        .get::<kv::KvSession>(id)
        .ok_or_else(|| "La conexión de Redis no está abierta. Vuelve a conectarte.".to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KvConnectInfo {
    pub version: String,
    pub read_only: bool,
}

#[tauri::command]
pub async fn kv_connect(app: AppHandle, state: State<'_, Sessions>, id: String) -> Result<KvConnectInfo, String> {
    let mut profile = profiles::find(&config_dir(&app)?, &id)?;
    if profile.engine != Engine::Redis {
        return Err("La conexión no es de Redis.".to_string());
    }
    load_secrets(&mut profile)?;
    let session = kv::open(&profile).await?;
    let version = kv::version(&session).await?;
    state.insert(&id, Arc::new(session));
    // Siempre se abre en solo lectura: la escritura se habilita después y vence sola.
    Ok(KvConnectInfo { version, read_only: true })
}

#[tauri::command]
pub async fn kv_disconnect(state: State<'_, Sessions>, id: String) -> Result<(), String> {
    state.remove_typed::<kv::KvSession>(&id);
    Ok(())
}

#[tauri::command]
pub async fn kv_databases(state: State<'_, Sessions>, id: String) -> Result<Vec<kv::browse::DbInfo>, String> {
    kv::browse::databases(kv_session(&state, &id)?.as_ref()).await
}

#[tauri::command]
pub async fn kv_scan(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    cursor: String,
    pattern: String,
    count: u32,
    kind: Option<String>,
) -> Result<kv::browse::ScanPage, String> {
    kv::browse::scan(kv_session(&state, &id)?.as_ref(), db, &cursor, &pattern, count, kind.as_deref()).await
}

#[tauri::command]
pub async fn kv_key_info(state: State<'_, Sessions>, id: String, db: i64, key: kv::KvKey) -> Result<kv::browse::KeyInfo, String> {
    kv::browse::key_info(kv_session(&state, &id)?.as_ref(), db, &key.bytes()?).await
}

#[tauri::command]
pub async fn kv_value(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    key: kv::KvKey,
    position: String,
    count: u32,
) -> Result<kv::browse::KeyValue, String> {
    kv::browse::value(kv_session(&state, &id)?.as_ref(), db, &key.bytes()?, &position, count).await
}

/// Habilita o deshabilita la escritura (10 minutos). En producción hay que escribir `host:puerto`.
/// `enabled` es «solo lectura activado», igual que en MongoDB; devuelve el modo que quedó.
#[tauri::command]
pub async fn kv_set_read_only(
    state: State<'_, Sessions>,
    id: String,
    enabled: bool,
    confirm: Option<String>,
) -> Result<bool, String> {
    let s = kv_session(&state, &id)?;
    if !enabled && s.production && confirm.as_deref() != Some(s.label.as_str()) {
        return Err(format!(
            "En producción hay que escribir la dirección del servidor ({}) para habilitar la escritura.",
            s.label
        ));
    }
    s.set_writable(!enabled);
    Ok(enabled)
}

/// ¿Sigue habilitada la escritura? Vence sola; la interfaz lo consulta para volver a mostrar «solo lectura».
#[tauri::command]
pub async fn kv_read_only(state: State<'_, Sessions>, id: String) -> Result<bool, String> {
    Ok(!kv_session(&state, &id)?.writable())
}

#[tauri::command]
pub async fn kv_apply(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    key: kv::KvKey,
    mutation: kv::write::Mutation,
) -> Result<kv::write::ApplyResult, String> {
    kv::write::apply(kv_session(&state, &id)?.as_ref(), db, &key.bytes()?, &mutation).await
}

/// Se suscribe a canales y patrones (conexión aparte, con límites). Los mensajes se piden con `kv_pubsub_poll`.
#[tauri::command]
pub async fn kv_subscribe(
    state: State<'_, Sessions>,
    id: String,
    channels: Vec<String>,
    patterns: Vec<String>,
    seconds: u64,
) -> Result<kv::pubsub::Subscribed, String> {
    kv::pubsub::subscribe(kv_session(&state, &id)?.as_ref(), &channels, &patterns, seconds).await
}

#[tauri::command]
pub async fn kv_pubsub_poll(state: State<'_, Sessions>, id: String, sub_id: u64, after: u64) -> Result<kv::pubsub::Polled, String> {
    kv::pubsub::poll(kv_session(&state, &id)?.as_ref(), sub_id, after)
}

#[tauri::command]
pub async fn kv_unsubscribe(state: State<'_, Sessions>, id: String, sub_id: u64) -> Result<(), String> {
    kv::pubsub::unsubscribe(kv_session(&state, &id)?.as_ref(), sub_id)
}

/// Publica un mensaje en un canal: es una escritura, exige la escritura habilitada.
#[tauri::command]
pub async fn kv_publish(state: State<'_, Sessions>, id: String, db: i64, channel: String, message: String) -> Result<u64, String> {
    kv::pubsub::publish(kv_session(&state, &id)?.as_ref(), db, &channel, &message).await
}

/// Exporta claves (por patrón y tipo) como JSON. No escribe nada en Redis: la interfaz guarda el archivo.
#[tauri::command]
pub async fn kv_export(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    pattern: String,
    kind: Option<String>,
) -> Result<kv::transfer::Exported, String> {
    kv::transfer::export(kv_session(&state, &id)?.as_ref(), db, &pattern, kind.as_deref()).await
}

/// Qué traería importar este JSON a la base (cuántas claves, de qué tipo, cuántas ya existen). No escribe.
#[tauri::command]
pub async fn kv_import_preview(state: State<'_, Sessions>, id: String, db: i64, json: String) -> Result<kv::transfer::ImportPreview, String> {
    kv::transfer::preview(kv_session(&state, &id)?.as_ref(), db, &json).await
}

/// Importa claves de un JSON exportado. Solo con la escritura habilitada; en producción pide escribir `importar N`.
#[tauri::command]
pub async fn kv_import(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    json: String,
    mode: kv::transfer::Mode,
    confirm: Option<String>,
) -> Result<kv::transfer::Imported, String> {
    kv::transfer::import(kv_session(&state, &id)?.as_ref(), db, &json, mode, confirm.as_deref()).await
}

/// Índices de búsqueda de RediSearch (si el servidor tiene el módulo). Solo lee.
#[tauri::command]
pub async fn kv_search_indexes(state: State<'_, Sessions>, id: String) -> Result<Vec<kv::modules::SearchIndex>, String> {
    kv::modules::search_indexes(kv_session(&state, &id)?.as_ref()).await
}

/// Busca en un índice (`FT.SEARCH`). Solo lee; la consulta viaja como argumento, nunca pegada a una orden.
#[tauri::command]
pub async fn kv_search(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    index: String,
    query: String,
    limit: u32,
) -> Result<String, String> {
    kv::modules::search(kv_session(&state, &id)?.as_ref(), db, &index, &query, limit).await
}

/// Resumen del servidor (`INFO`). Solo lee.
#[tauri::command]
pub async fn kv_server_summary(state: State<'_, Sessions>, id: String) -> Result<kv::admin::ServerSummary, String> {
    kv::admin::server_summary(kv_session(&state, &id)?.as_ref()).await
}

#[tauri::command]
pub async fn kv_clients(state: State<'_, Sessions>, id: String) -> Result<Vec<kv::admin::ClientInfo>, String> {
    kv::admin::clients(kv_session(&state, &id)?.as_ref()).await
}

/// Cierra un cliente por su id: solo con la escritura habilitada.
#[tauri::command]
pub async fn kv_kill_client(state: State<'_, Sessions>, id: String, client_id: u64) -> Result<(), String> {
    kv::admin::kill_client(kv_session(&state, &id)?.as_ref(), client_id).await
}

#[tauri::command]
pub async fn kv_slowlog(state: State<'_, Sessions>, id: String, count: usize) -> Result<Vec<kv::admin::SlowEntry>, String> {
    kv::admin::slowlog(kv_session(&state, &id)?.as_ref(), count).await
}

/// Muestreo de claves de una base: las más grandes, las que no caducan y el reparto por tipo.
#[tauri::command]
pub async fn kv_analyze_keys(state: State<'_, Sessions>, id: String, db: i64, sample: usize) -> Result<kv::admin::Analysis, String> {
    kv::admin::analyze(kv_session(&state, &id)?.as_ref(), db, sample).await
}

#[tauri::command]
pub async fn kv_stream_groups(state: State<'_, Sessions>, id: String, db: i64, key: kv::KvKey) -> Result<Vec<kv::streams::GroupInfo>, String> {
    kv::streams::groups(kv_session(&state, &id)?.as_ref(), db, &key.bytes()?).await
}

#[tauri::command]
pub async fn kv_stream_consumers(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    key: kv::KvKey,
    group: String,
) -> Result<Vec<kv::streams::ConsumerInfo>, String> {
    kv::streams::consumers(kv_session(&state, &id)?.as_ref(), db, &key.bytes()?, &group).await
}

#[tauri::command]
pub async fn kv_stream_pending(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    key: kv::KvKey,
    group: String,
    count: usize,
) -> Result<Vec<kv::streams::PendingEntry>, String> {
    kv::streams::pending(kv_session(&state, &id)?.as_ref(), db, &key.bytes()?, &group, count).await
}

/// Coordenadas de los miembros de un conjunto ordenado de geolocalización. Solo lee.
#[tauri::command]
pub async fn kv_geo_positions(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    key: kv::KvKey,
    members: Vec<String>,
) -> Result<Vec<Option<kv::browse::GeoPoint>>, String> {
    kv::browse::geo_positions(kv_session(&state, &id)?.as_ref(), db, &key.bytes()?, &members).await
}

/// Ayuda de una orden (resumen y sintaxis) a partir de `COMMAND DOCS`. Solo lee.
#[tauri::command]
pub async fn kv_command_help(state: State<'_, Sessions>, id: String, db: i64, name: String) -> Result<kv::help::CommandHelp, String> {
    kv::help::command_help(kv_session(&state, &id)?.as_ref(), db, &name).await
}

/// Cuántas claves coinciden con un patrón y una muestra. No escribe: sirve también en solo lectura.
#[tauri::command]
pub async fn kv_bulk_preview(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    pattern: String,
    kind: Option<String>,
) -> Result<kv::bulk::Preview, String> {
    kv::bulk::preview(kv_session(&state, &id)?.as_ref(), db, &pattern, kind.as_deref()).await
}

/// Borra por patrón (con `UNLINK`), con el número de la vista previa y, en producción, el texto de confirmación.
#[tauri::command]
pub async fn kv_bulk_delete(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    pattern: String,
    kind: Option<String>,
    expected: usize,
    confirm: Option<String>,
) -> Result<kv::bulk::Deleted, String> {
    kv::bulk::delete(kv_session(&state, &id)?.as_ref(), db, &pattern, kind.as_deref(), expected, confirm.as_deref()).await
}

#[tauri::command]
pub async fn kv_command(
    state: State<'_, Sessions>,
    id: String,
    db: i64,
    line: String,
) -> Result<kv::console::ConsoleOutput, String> {
    kv::console::run(kv_session(&state, &id)?.as_ref(), db, &line).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hyrax-migrate-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_credential_target_covers_the_server_the_user_and_every_ssh_hop() {
        let hop = |host: &str| SshSettings { host: host.into(), user: "u".into(), ..Default::default() };
        let target = |host: &str, ssh: &SshSettings| credential_target(host, 5432, "me", ssh);
        assert_ne!(target("db1", &hop("x")), target("db2", &hop("x")));
        // Sin túnel activo, el SSH guardado no cuenta.
        assert_eq!(target("db1", &hop("old")), target("db1", &hop("new")));
        let on = |mut s: SshSettings| {
            s.enabled = true;
            s
        };
        assert_ne!(target("db1", &on(hop("old"))), target("db1", &on(hop("new"))));
        let with_jump = on(SshSettings { jumps: vec![hop("j")], ..hop("old") });
        assert_ne!(target("db1", &on(hop("old"))), target("db1", &with_jump));
    }

    #[test]
    fn a_typed_ssh_secret_or_an_agent_does_not_need_the_saved_one() {
        let mut ssh = SshSettings { enabled: true, ..Default::default() };
        assert!(ssh_secret_would_load(&ssh));
        ssh.secret = "typed".into();
        assert!(!ssh_secret_would_load(&ssh));
        ssh.secret.clear();
        ssh.use_agent = true;
        assert!(!ssh_secret_would_load(&ssh));
        ssh.jumps = vec![SshSettings::default()];
        assert!(ssh_secret_would_load(&ssh), "un salto sin secreto sí cargaría el guardado");
        ssh.enabled = false;
        assert!(!ssh_secret_would_load(&ssh));
    }

    #[test]
    fn jump_secrets_are_stored_apart_cleared_from_the_profile_and_stale_ones_removed() {
        let _vault = secrets::vault_lock();
        let id = format!("hyrax-jump-test-{}", std::process::id());
        let hop = |secret: &str| SshSettings { host: "j".into(), user: "u".into(), secret: secret.into(), ..Default::default() };
        let mut ssh = SshSettings { enabled: true, jumps: vec![hop("S0"), hop("S1")], ..hop("FINAL") };
        store_ssh_secrets(&id, &mut ssh).unwrap();
        assert_eq!(secrets::get(&ssh_secret_key(&id)).unwrap().as_deref(), Some("FINAL"));
        assert_eq!(secrets::get(&ssh_jump_secret_key(&id, 0)).unwrap().as_deref(), Some("S0"));
        assert_eq!(secrets::get(&ssh_jump_secret_key(&id, 1)).unwrap().as_deref(), Some("S1"));
        let json = serde_json::to_string(&ssh).unwrap();
        assert!(!json.contains("S0") && !json.contains("S1") && !json.contains("FINAL"), "{json}");

        // Quitar el último salto borra su secreto; pasar el primero a agente borra el suyo.
        ssh.jumps.truncate(1);
        ssh.jumps[0].use_agent = true;
        store_ssh_secrets(&id, &mut ssh).unwrap();
        assert_eq!(secrets::get(&ssh_jump_secret_key(&id, 1)).unwrap(), None);
        assert_eq!(secrets::get(&ssh_jump_secret_key(&id, 0)).unwrap(), None);
        assert_eq!(secrets::get(&ssh_secret_key(&id)).unwrap().as_deref(), Some("FINAL"), "vacío = conservar");

        // Desactivar el túnel borra todo; y más saltos que el límite se rechazan.
        ssh.enabled = false;
        store_ssh_secrets(&id, &mut ssh).unwrap();
        assert_eq!(secrets::get(&ssh_secret_key(&id)).unwrap(), None);
        ssh.jumps = vec![hop("x"); tunnel::MAX_JUMPS + 1];
        assert!(store_ssh_secrets(&id, &mut ssh).unwrap_err().contains("como máximo"));
        for key in all_ssh_secret_keys(&id) {
            secrets::delete(&key).unwrap();
        }
    }

    #[test]
    fn using_the_agent_drops_any_key_path_and_saved_secret_and_keeps_the_identity_filter() {
        let mut ssh = SshSettings {
            enabled: true,
            use_agent: true,
            key_path: Some("C:/k".into()),
            secret: "FRASE".into(),
            agent_identity: Some("SHA256:abc".into()),
            ..Default::default()
        };
        apply_agent_rules(&mut ssh);
        assert!(ssh.key_path.is_none() && ssh.secret.is_empty());
        assert!(ssh.clear_secret, "pide borrar el secreto guardado");
        assert_eq!(ssh.agent_identity.as_deref(), Some("SHA256:abc"));

        // Sin agente, un filtro de identidad olvidado no se conserva.
        let mut ssh = SshSettings { agent_identity: Some("x".into()), ..Default::default() };
        apply_agent_rules(&mut ssh);
        assert!(ssh.agent_identity.is_none() && !ssh.clear_secret);
    }

    #[test]
    fn legacy_profiles_are_copied_once_and_never_overwrite_new_ones() {
        let root = temp("a");
        let legacy = root.join("dev.osen.pgdesk");
        let current = root.join("dev.osen.hyrax");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("profiles.json"), "[\"viejo\"]").unwrap();

        migrate_legacy_profiles(&current);
        assert_eq!(std::fs::read_to_string(current.join("profiles.json")).unwrap(), "[\"viejo\"]");

        // Si ya hay perfiles nuevos, no se tocan aunque el archivo viejo cambie.
        std::fs::write(current.join("profiles.json"), "[\"nuevo\"]").unwrap();
        std::fs::write(legacy.join("profiles.json"), "[\"otro\"]").unwrap();
        migrate_legacy_profiles(&current);
        assert_eq!(std::fs::read_to_string(current.join("profiles.json")).unwrap(), "[\"nuevo\"]");
        // El original se conserva.
        assert!(legacy.join("profiles.json").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn the_erase_word_is_accepted_in_both_languages_and_nothing_else() {
        assert!(reset_word_ok("BORRAR"));
        assert!(reset_word_ok("ERASE"));
        for bad in ["", "borrar", "erase", "Borrar", " BORRAR", "BORRAR ", "DELETE"] {
            assert!(!reset_word_ok(bad), "{bad:?}");
        }
    }

    #[test]
    fn without_a_legacy_folder_no_profiles_are_created() {
        let root = temp("b");
        let current = root.join("dev.osen.hyrax");
        migrate_legacy_profiles(&current);
        assert!(!current.join("profiles.json").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn deleted_profiles_do_not_come_back_from_the_legacy_folder() {
        let root = temp("c");
        let legacy = root.join("dev.osen.pgdesk");
        let current = root.join("dev.osen.hyrax");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("profiles.json"), "[\"viejo\"]").unwrap();

        migrate_legacy_profiles(&current);
        assert!(current.join("profiles.json").exists());

        // El usuario borra todo: se quita el archivo nuevo, pero la marca impide copiar de nuevo.
        std::fs::remove_file(current.join("profiles.json")).unwrap();
        migrate_legacy_profiles(&current);
        assert!(!current.join("profiles.json").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn reset_removes_files_and_every_stored_secret_and_nothing_comes_back() {
        let _vault = secrets::vault_lock();
        let root = temp("reset");
        let legacy = root.join("dev.osen.pgdesk");
        let current = root.join("dev.osen.hyrax");
        std::fs::create_dir_all(&legacy).unwrap();
        let pid = std::process::id();
        let (a, b) = (format!("reset-a-{pid}"), format!("reset-b-{pid}"));

        // a: perfil actual con contraseña y secreto SSH; b: solo en la copia antigua, con contraseña antigua.
        let mk = |id: &str| profiles::store(
            &current,
            &[serde_json::from_str::<ConnectionProfile>(&format!(
                r#"{{"id":"{id}","name":"n","host":"h","port":1,"database":"d","user":"u"}}"#
            ))
            .unwrap()],
        );
        mk(&a).unwrap();
        profiles::store(
            &legacy,
            &[serde_json::from_str::<ConnectionProfile>(&format!(
                r#"{{"id":"{b}","name":"n","host":"h","port":1,"database":"d","user":"u"}}"#
            ))
            .unwrap()],
        )
        .unwrap();
        secrets::set(&a, "pw-a").unwrap();
        secrets::set(&ssh_secret_key(&a), "ssh-a").unwrap();
        keyring::Entry::new("pgdesk", &b).unwrap().set_password("pw-b-antigua").unwrap();
        mark_legacy_checked(&current);

        assert_eq!(reset_in(&current).unwrap(), 2);

        assert_eq!(secrets::get(&a).unwrap(), None);
        assert_eq!(secrets::get(&ssh_secret_key(&a)).unwrap(), None);
        assert!(matches!(
            keyring::Entry::new("pgdesk", &b).unwrap().get_password(),
            Err(keyring::Error::NoEntry)
        ));
        assert!(profiles::load(&current).unwrap().is_empty());
        assert!(!legacy.join("profiles.json").exists());

        // Y no resucita al volver a abrir la app.
        migrate_legacy_profiles(&current);
        assert!(profiles::load(&current).unwrap().is_empty());
        // Repetirlo no falla.
        assert_eq!(reset_in(&current).unwrap(), 0);
        let _ = std::fs::remove_dir_all(root);
    }
}
