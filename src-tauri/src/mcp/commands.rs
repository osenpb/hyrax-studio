//! Comandos de la interfaz para el acceso de IA: dar, revocar y ver accesos, y ver la auditoría.

use std::path::Path;
use std::sync::Arc;

use tauri::{AppHandle, Manager, State};

use super::audit::Entry;
use super::channel::Gateway;
use super::consent;
use super::grants::{GrantInfo, Level, NO_REVEAL_IN_PRODUCTION};
use super::privileges::{self, WriteAccess};
use crate::models::{ConnectionProfile, Engine};
use crate::profiles;

#[tauri::command]
pub async fn mcp_grant(
    app: AppHandle,
    gateway: State<'_, Arc<Gateway>>,
    id: String,
    level: Level,
    minutes: u64,
    alias: Option<String>,
    confirm: Option<String>,
    accept_writes: Option<bool>,
    show_sensitive: Option<bool>,
    database: Option<String>,
) -> Result<GrantInfo, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let mut profile = profiles::find(&dir, &id)?;
    if !matches!(profile.engine, Engine::Postgres | Engine::Mongodb | Engine::Redis) {
        return Err("Esta conexión es de un motor que todavía no admite acceso para la IA (por ahora PostgreSQL, MongoDB y Redis).".to_string());
    }
    // PostgreSQL: se comparte la base que el usuario eligió (la que tiene abierta), no la que figure en el perfil. Para
    // el resto de motores no hay nada que elegir aquí.
    let database = database.map(|d| d.trim().to_string()).filter(|d| !d.is_empty() && profile.engine == Engine::Postgres);
    if let Some(database) = &database {
        // La confirmación de «esta cuenta puede escribir» se recuerda por cuenta y base: otra base vuelve a preguntar.
        profile.database = database.clone();
    }
    let alias = alias.filter(|a| !a.trim().is_empty()).unwrap_or_else(|| profile.name.clone());
    // Se comprueba antes de dar el acceso, para que no exista ni un instante sin la confirmación. Con el nombre mal
    // escrito no se abre nada: el permiso lo rechaza más abajo.
    let named = confirm.as_deref() == Some(profile.name.as_str());
    if accept_writes != Some(true) && named && needs_write_consent(&gateway, &dir, &profile, level, database.as_deref()).await? {
        return Err("Esta cuenta puede escribir en producción: para dar acceso a los datos a la IA hay que confirmarlo.".to_string());
    }
    let reveal = show_sensitive == Some(true) && level == Level::Data;
    // Se rechaza antes de dar el acceso: no queda uno a medias.
    if reveal && profile.production {
        return Err(NO_REVEAL_IN_PRODUCTION.to_string());
    }
    // En producción se escribe el nombre de la conexión, igual para todos los motores.
    let mut info = gateway.ctx.grants.grant_database(
        &id,
        &alias,
        profile.engine,
        profile.production,
        level,
        minutes,
        confirm.as_deref(),
        &profile.name,
        database.clone(),
    )?;
    // Si ya había una sesión de la IA abierta en otra base, no se reutiliza.
    gateway.ctx.backends.forget(&id);
    if reveal {
        info = gateway.ctx.grants.reveal(&id)?;
    }
    let gateway: Arc<Gateway> = gateway.inner().clone();
    if let Err(e) = gateway.ensure_started().await {
        gateway.revoke(&id);
        return Err(e);
    }
    // Se recuerda solo con el acceso ya dado. Si no se puede guardar, la próxima vez se vuelve a preguntar.
    if accept_writes == Some(true) && profile.production && level == Level::Data {
        let _ = consent::remember(&dir, &profile);
    }
    Ok(info)
}

/// Solo en producción y al dar acceso a los datos: ¿la cuenta, tal como la usaría la IA, podría escribir y todavía
/// no se aceptó para ella?
async fn needs_write_consent(gateway: &Gateway, dir: &Path, profile: &ConnectionProfile, level: Level, database: Option<&str>) -> Result<bool, String> {
    if !(profile.production && level == Level::Data) || consent::accepted(dir, profile) {
        return Ok(false);
    }
    let found = privileges::can_write(&gateway.ctx.backends, &profile.id, profile.engine, database).await;
    // La conexión abierta para comprobarlo no se queda: la siguiente petición abre la suya.
    gateway.ctx.backends.forget(&profile.id);
    found
}

/// Para que la interfaz pida la confirmación antes de dar el acceso.
#[tauri::command]
pub async fn mcp_needs_consent(app: AppHandle, gateway: State<'_, Arc<Gateway>>, id: String, level: Level, database: Option<String>) -> Result<bool, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let mut profile = profiles::find(&dir, &id)?;
    let database = database.map(|d| d.trim().to_string()).filter(|d| !d.is_empty() && profile.engine == Engine::Postgres);
    if let Some(database) = &database {
        profile.database = database.clone();
    }
    needs_write_consent(&gateway, &dir, &profile, level, database.as_deref()).await
}

/// Dónde está el servidor MCP (`hyrax-mcp`, junto a la app) para mostrar el comando que lo registra en el cliente de IA.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpInfo {
    pub path: String,
    pub exists: bool,
}

#[tauri::command]
pub fn mcp_info() -> McpInfo {
    let name = if cfg!(windows) { "hyrax-mcp.exe" } else { "hyrax-mcp" };
    let path = std::env::current_exe().map(|exe| exe.with_file_name(name)).unwrap_or_else(|_| name.into());
    McpInfo { exists: path.is_file(), path: path.to_string_lossy().into_owned() }
}

/// Qué podría escribir el usuario de una conexión PostgreSQL con acceso activo. Solo lee el catálogo, con la
/// conexión de solo lectura de la IA.
#[tauri::command]
pub async fn mcp_write_access(gateway: State<'_, Arc<Gateway>>, id: String) -> Result<WriteAccess, String> {
    let Some(grant) = gateway.ctx.grants.list().into_iter().find(|g| g.id == id && g.engine == Engine::Postgres) else {
        return Err("Esa conexión no tiene acceso para la IA activo.".to_string());
    };
    let session = gateway.ctx.backends.pg_in(&id, grant.database.as_deref()).await?;
    privileges::write_access(&session).await
}

#[tauri::command]
pub fn mcp_revoke(gateway: State<'_, Arc<Gateway>>, id: String) -> bool {
    gateway.revoke(&id)
}

#[tauri::command]
pub fn mcp_status(gateway: State<'_, Arc<Gateway>>) -> Vec<GrantInfo> {
    gateway.ctx.grants.list()
}

#[tauri::command]
pub fn mcp_audit(gateway: State<'_, Arc<Gateway>>, limit: usize) -> Vec<Entry> {
    gateway.ctx.audit.latest(limit.clamp(1, 500))
}
