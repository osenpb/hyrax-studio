//! Permisos de acceso para IA, por conexión. Viven **solo en memoria**: cerrar Hyrax los revoca todos.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::models::Engine;

/// Duraciones permitidas, en minutos. No se acepta ninguna otra.
pub const DURATIONS_MIN: [u64; 3] = [30, 60, 240];
/// Consultas por minuto y por conexión.
pub const MAX_PER_MINUTE: usize = 30;
const MAX_ALIAS: usize = 40;
pub const NO_REVEAL_IN_PRODUCTION: &str = "En producción no se pueden mostrar datos sensibles a la IA.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    /// Solo tablas, columnas e índices.
    Structure,
    /// Estructura y lectura de datos.
    Data,
}

#[derive(Clone, Debug)]
pub struct Grant {
    pub level: Level,
    pub alias: String,
    pub engine: Engine,
    pub production: bool,
    /// PostgreSQL: la base que el usuario compartió. La IA no la elige ni la cambia; sin ella se usa la del perfil.
    pub database: Option<String>,
    /// Los datos con nombre sensible salen sin ocultar. Apagado al dar acceso y nunca en producción.
    pub reveal: bool,
    pub expires: Instant,
    hits: VecDeque<Instant>,
}

/// Lo que ve la interfaz de Hyrax (con el id interno).
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GrantInfo {
    pub id: String,
    pub alias: String,
    pub engine: Engine,
    pub production: bool,
    pub level: Level,
    pub sensitive: bool,
    pub seconds_left: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
}

/// Lo que ve la IA: nunca el id interno, el nombre de la conexión ni nada de su configuración.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VisibleConnection {
    pub alias: String,
    pub engine: Engine,
    pub production: bool,
    pub level: Level,
    pub seconds_left: u64,
    /// La base de PostgreSQL que se ve: es un nombre que el usuario ya eligió, no un dato de la configuración.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
}

/// Admite una petición más en la ventana de un minuto, o la rechaza sin contarla.
pub fn allow(hits: &mut VecDeque<Instant>, now: Instant, limit: usize) -> bool {
    let window = Duration::from_secs(60);
    while hits.front().is_some_and(|t| now.duration_since(*t) >= window) {
        hits.pop_front();
    }
    if hits.len() >= limit {
        return false;
    }
    hits.push_back(now);
    true
}

fn clean_alias(alias: &str) -> Result<String, String> {
    let alias = alias.trim();
    if alias.is_empty() || alias.chars().count() > MAX_ALIAS || alias.chars().any(|c| c.is_control()) {
        return Err(format!("El alias debe tener entre 1 y {MAX_ALIAS} caracteres y ningún carácter de control."));
    }
    Ok(alias.to_string())
}

#[derive(Default)]
pub struct Grants {
    map: Mutex<HashMap<String, Grant>>,
}

impl Grants {
    fn purge(map: &mut HashMap<String, Grant>, now: Instant) {
        map.retain(|_, g| g.expires > now);
    }

    /// Da acceso a la conexión `id`. En producción exige escribir `expected` (el nombre de la conexión).
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub fn grant_at(
        &self,
        now: Instant,
        id: &str,
        alias: &str,
        engine: Engine,
        production: bool,
        level: Level,
        minutes: u64,
        confirm: Option<&str>,
        expected: &str,
    ) -> Result<GrantInfo, String> {
        self.grant_database_at(now, id, alias, engine, production, level, minutes, confirm, expected, None)
    }

    /// Como `grant_at`, pero fijando la base de PostgreSQL que se comparte.
    #[allow(clippy::too_many_arguments)]
    pub fn grant_database_at(
        &self,
        now: Instant,
        id: &str,
        alias: &str,
        engine: Engine,
        production: bool,
        level: Level,
        minutes: u64,
        confirm: Option<&str>,
        expected: &str,
        database: Option<String>,
    ) -> Result<GrantInfo, String> {
        if !DURATIONS_MIN.contains(&minutes) {
            return Err("La duración del acceso debe ser de 30 minutos, 1 hora o 4 horas.".to_string());
        }
        if production && confirm != Some(expected) {
            return Err(format!(
                "Esta es una conexión de producción: para dar acceso a la IA hay que escribir el nombre de la conexión ({expected})."
            ));
        }
        let alias = clean_alias(alias)?;
        let mut map = self.map.lock().unwrap();
        Self::purge(&mut map, now);
        if map.iter().any(|(other, g)| other != id && g.alias == alias) {
            return Err("Ya hay otra conexión con acceso que usa ese alias. Elige otro.".to_string());
        }
        // Volver a dar acceso reemplaza el anterior y reinicia la cuenta de consultas.
        let database = database.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
        let grant = Grant { level, alias, engine, production, database, reveal: false, expires: now + Duration::from_secs(minutes * 60), hits: VecDeque::new() };
        let info = Self::info(id, &grant, now);
        map.insert(id.to_string(), grant);
        Ok(info)
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub fn grant(
        &self,
        id: &str,
        alias: &str,
        engine: Engine,
        production: bool,
        level: Level,
        minutes: u64,
        confirm: Option<&str>,
        expected: &str,
    ) -> Result<GrantInfo, String> {
        self.grant_at(Instant::now(), id, alias, engine, production, level, minutes, confirm, expected)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn grant_database(
        &self,
        id: &str,
        alias: &str,
        engine: Engine,
        production: bool,
        level: Level,
        minutes: u64,
        confirm: Option<&str>,
        expected: &str,
        database: Option<String>,
    ) -> Result<GrantInfo, String> {
        self.grant_database_at(Instant::now(), id, alias, engine, production, level, minutes, confirm, expected, database)
    }

    /// Deja ver los datos sensibles en un acceso ya dado. Solo con acceso a los datos y fuera de producción.
    pub fn reveal(&self, id: &str) -> Result<GrantInfo, String> {
        let now = Instant::now();
        let mut map = self.map.lock().unwrap();
        Self::purge(&mut map, now);
        let grant = map.get_mut(id).ok_or("Esa conexión no tiene acceso para la IA activo.")?;
        if grant.production {
            return Err(NO_REVEAL_IN_PRODUCTION.to_string());
        }
        if grant.level != Level::Data {
            return Err("Para mostrar datos sensibles hace falta acceso a los datos.".to_string());
        }
        grant.reveal = true;
        Ok(Self::info(id, grant, now))
    }

    pub fn revoke(&self, id: &str) -> bool {
        self.map.lock().unwrap().remove(id).is_some()
    }

    fn info(id: &str, g: &Grant, now: Instant) -> GrantInfo {
        GrantInfo {
            id: id.to_string(),
            alias: g.alias.clone(),
            engine: g.engine,
            production: g.production,
            level: g.level,
            sensitive: g.reveal,
            seconds_left: g.expires.saturating_duration_since(now).as_secs(),
            database: g.database.clone(),
        }
    }

    pub fn list_at(&self, now: Instant) -> Vec<GrantInfo> {
        let mut map = self.map.lock().unwrap();
        Self::purge(&mut map, now);
        let mut all: Vec<GrantInfo> = map.iter().map(|(id, g)| Self::info(id, g, now)).collect();
        all.sort_by(|a, b| a.alias.cmp(&b.alias));
        all
    }

    pub fn list(&self) -> Vec<GrantInfo> {
        self.list_at(Instant::now())
    }

    /// Lo que se le enseña a la IA.
    pub fn visible_at(&self, now: Instant) -> Vec<VisibleConnection> {
        self.list_at(now)
            .into_iter()
            .map(|g| VisibleConnection { alias: g.alias, engine: g.engine, production: g.production, level: g.level, seconds_left: g.seconds_left, database: g.database })
            .collect()
    }

    pub fn is_empty(&self) -> bool {
        let mut map = self.map.lock().unwrap();
        Self::purge(&mut map, Instant::now());
        map.is_empty()
    }

    /// Resuelve un alias a su conexión y comprueba, en el momento de la petición, que el acceso sigue activo y que
    /// no se pasó del límite por minuto. Devuelve el id interno y una copia del permiso.
    pub fn admit_at(&self, now: Instant, alias: &str, needs: Level) -> Result<(String, Grant), String> {
        let mut map = self.map.lock().unwrap();
        Self::purge(&mut map, now);
        let Some((id, grant)) = map.iter_mut().find(|(_, g)| g.alias == alias) else {
            return Err("Esa conexión no tiene acceso para la IA activo.".to_string());
        };
        if needs == Level::Data && grant.level != Level::Data {
            return Err("Esa conexión solo permite ver la estructura, no los datos.".to_string());
        }
        if !allow(&mut grant.hits, now, MAX_PER_MINUTE) {
            return Err("Demasiadas consultas por minuto en esa conexión. Espera un momento.".to_string());
        }
        Ok((id.clone(), grant.clone()))
    }

    pub fn admit(&self, alias: &str, needs: Level) -> Result<(String, Grant), String> {
        self.admit_at(Instant::now(), alias, needs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn give(g: &Grants, now: Instant, id: &str, alias: &str, production: bool, level: Level, minutes: u64, confirm: Option<&str>) -> Result<GrantInfo, String> {
        g.grant_at(now, id, alias, Engine::Postgres, production, level, minutes, confirm, "erp prod")
    }

    #[test]
    fn nothing_is_granted_by_default() {
        let g = Grants::default();
        assert!(g.list().is_empty() && g.is_empty());
        assert!(g.admit("erp", Level::Structure).unwrap_err().contains("no tiene acceso"));
    }

    #[test]
    fn only_the_listed_durations_are_accepted() {
        let g = Grants::default();
        let now = Instant::now();
        for bad in [0, 1, 29, 61, 1000] {
            assert!(give(&g, now, "a", "erp", false, Level::Data, bad, None).is_err(), "{bad}");
        }
        for ok in DURATIONS_MIN {
            assert!(give(&g, now, "a", "erp", false, Level::Data, ok, None).is_ok(), "{ok}");
        }
    }

    #[test]
    fn production_needs_the_exact_connection_name() {
        let g = Grants::default();
        let now = Instant::now();
        for confirm in [None, Some(""), Some("erp"), Some("ERP PROD"), Some("erp prod ")] {
            assert!(give(&g, now, "p", "prod", true, Level::Data, 30, confirm).is_err(), "{confirm:?}");
        }
        assert!(g.list_at(now).is_empty());
        assert!(give(&g, now, "p", "prod", true, Level::Data, 30, Some("erp prod")).is_ok());
    }

    #[test]
    fn a_grant_expires_by_itself_and_can_be_revoked() {
        let g = Grants::default();
        let now = Instant::now();
        give(&g, now, "a", "erp", false, Level::Data, 30, None).unwrap();
        assert_eq!(g.list_at(now)[0].seconds_left, 1800);
        assert!(g.admit_at(now + Duration::from_secs(1799), "erp", Level::Data).is_ok());
        assert!(g.admit_at(now + Duration::from_secs(1800), "erp", Level::Data).is_err());
        assert!(g.list_at(now + Duration::from_secs(1800)).is_empty());

        give(&g, now, "a", "erp", false, Level::Data, 30, None).unwrap();
        assert!(g.revoke("a"));
        assert!(!g.revoke("a"));
        assert!(g.admit_at(now, "erp", Level::Data).is_err());
    }

    #[test]
    fn sensitive_data_is_hidden_unless_asked_and_never_in_production() {
        let (g, now) = (Grants::default(), Instant::now());
        assert!(!give(&g, now, "a", "dev", false, Level::Data, 30, None).unwrap().sensitive);
        assert!(g.reveal("a").unwrap().sensitive);
        assert!(!give(&g, now, "a", "dev", false, Level::Data, 30, None).unwrap().sensitive, "volver a dar acceso lo apaga");
        give(&g, now, "s", "solo", false, Level::Structure, 30, None).unwrap();
        assert!(g.reveal("s").is_err());
        give(&g, now, "p", "prod", true, Level::Data, 30, Some("erp prod")).unwrap();
        assert_eq!(g.reveal("p").unwrap_err(), NO_REVEAL_IN_PRODUCTION);
        assert!(g.list().iter().all(|i| !i.sensitive));
        assert!(g.reveal("nadie").is_err());
    }

    #[test]
    fn structure_level_never_reads_data() {
        let g = Grants::default();
        let now = Instant::now();
        give(&g, now, "a", "erp", false, Level::Structure, 30, None).unwrap();
        assert!(g.admit_at(now, "erp", Level::Structure).is_ok());
        assert!(g.admit_at(now, "erp", Level::Data).unwrap_err().contains("estructura"));
    }

    #[test]
    fn aliases_are_clean_and_unique() {
        let g = Grants::default();
        let now = Instant::now();
        assert!(give(&g, now, "a", "  ", false, Level::Data, 30, None).is_err());
        assert!(give(&g, now, "a", "x\ny", false, Level::Data, 30, None).is_err());
        assert!(give(&g, now, "a", &"x".repeat(41), false, Level::Data, 30, None).is_err());
        give(&g, now, "a", "erp", false, Level::Data, 30, None).unwrap();
        assert!(give(&g, now, "b", "erp", false, Level::Data, 30, None).unwrap_err().contains("alias"));
        // La misma conexión puede renovar su acceso con el mismo alias.
        assert!(give(&g, now, "a", "erp", false, Level::Structure, 60, None).is_ok());
        assert_eq!(g.list_at(now).len(), 1);
    }

    #[test]
    fn the_ai_view_never_carries_the_internal_id() {
        let g = Grants::default();
        let now = Instant::now();
        give(&g, now, "secret-profile-id", "erp", true, Level::Data, 30, Some("erp prod")).unwrap();
        let json = serde_json::to_string(&g.visible_at(now)).unwrap();
        assert!(!json.contains("secret-profile-id"), "{json}");
        assert!(json.contains("\"alias\":\"erp\"") && json.contains("\"production\":true"));
    }

    #[test]
    fn a_grant_carries_the_database_the_user_shared() {
        let g = Grants::default();
        let now = Instant::now();
        let share = |database: Option<&str>| {
            g.grant_database_at(now, "p1", "erp", Engine::Postgres, false, Level::Data, 30, None, "erp", database.map(str::to_string)).unwrap()
        };
        assert_eq!(share(Some(" shop_db ")).database.as_deref(), Some("shop_db"));
        assert_eq!(g.admit_at(now, "erp", Level::Data).unwrap().1.database.as_deref(), Some("shop_db"));
        let seen = serde_json::to_string(&g.visible_at(now)).unwrap();
        assert!(seen.contains("\"database\":\"shop_db\""), "{seen}");
        // Sin base (o vacía) se usa la del perfil y la IA no ve ningún campo.
        assert_eq!(share(Some("  ")).database, None);
        assert!(!serde_json::to_string(&g.visible_at(now)).unwrap().contains("database"));
        // Volver a dar acceso con otra base reemplaza la anterior.
        share(Some("postgres"));
        assert_eq!(g.admit_at(now, "erp", Level::Data).unwrap().1.database.as_deref(), Some("postgres"));
    }

    #[test]
    fn requests_per_minute_are_limited_per_connection() {
        let g = Grants::default();
        let now = Instant::now();
        give(&g, now, "a", "erp", false, Level::Data, 30, None).unwrap();
        give(&g, now, "b", "otra", false, Level::Data, 30, None).unwrap();
        for _ in 0..MAX_PER_MINUTE {
            assert!(g.admit_at(now, "erp", Level::Data).is_ok());
        }
        assert!(g.admit_at(now, "erp", Level::Data).unwrap_err().contains("Demasiadas"));
        assert!(g.admit_at(now, "otra", Level::Data).is_ok(), "el límite es por conexión");
        assert!(g.admit_at(now + Duration::from_secs(61), "erp", Level::Data).is_ok());
    }
}
