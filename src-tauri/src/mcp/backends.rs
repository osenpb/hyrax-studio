//! Las conexiones propias de la IA a las bases. Se abren con las credenciales guardadas (que solo Hyrax lee), son
//! distintas de las sesiones del editor —así no heredan la escritura que se habilite allí— y se cierran al revocar.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use mongodb::Client;

use crate::db::Session;
use crate::kv::KvSession;
use crate::models::Engine;
use crate::profiles;

pub struct MongoHandle {
    pub client: Client,
    /// La base indicada en la conexión: se usa para listar bases a un usuario que no puede listarlas todas.
    pub database: String,
}

pub struct Backends {
    dir: PathBuf,
    /// Por conexión: la base con la que se abrió (`None` = la del perfil) y la sesión.
    pg: Mutex<HashMap<String, (Option<String>, Arc<Session>)>>,
    mongo: Mutex<HashMap<String, Arc<MongoHandle>>>,
    redis: Mutex<HashMap<String, Arc<KvSession>>>,
}

/// El error al abrir no cuenta nada de la conexión (host, usuario, ruta): el detalle se queda en Hyrax.
const OPEN_FAILED: &str = "No se pudo abrir la conexión de la IA con esa base de datos.";

impl Backends {
    pub fn new(dir: PathBuf) -> Backends {
        Backends { dir, pg: Mutex::new(HashMap::new()), mongo: Mutex::new(HashMap::new()), redis: Mutex::new(HashMap::new()) }
    }

    /// ¿Está marcada ahora como producción? Si no se puede saber, cuenta como que sí.
    pub fn is_production(&self, id: &str) -> bool {
        profiles::find(&self.dir, id).map_or(true, |p| p.production)
    }

    fn profile(&self, id: &str, engine: Engine) -> Result<crate::models::ConnectionProfile, String> {
        let mut profile = profiles::find(&self.dir, id).map_err(|_| OPEN_FAILED.to_string())?;
        if profile.engine != engine {
            return Err(OPEN_FAILED.to_string());
        }
        crate::commands::load_secrets(&mut profile).map_err(|_| OPEN_FAILED.to_string())?;
        Ok(profile)
    }

    /// La sesión de PostgreSQL de la IA para `id` con la base del perfil, siempre abierta en solo lectura.
    #[cfg(test)]
    pub async fn pg(&self, id: &str) -> Result<Arc<Session>, String> {
        self.pg_in(id, None).await
    }

    /// Igual, pero en la base `database` (la que el usuario compartió). Si la sesión abierta es de otra base, se cierra y
    /// se abre la pedida: la IA nunca llega a una base que el usuario no eligió.
    pub async fn pg_in(&self, id: &str, database: Option<&str>) -> Result<Arc<Session>, String> {
        if let Some((open_db, open)) = self.pg.lock().unwrap().get(id) {
            if open_db.as_deref() == database {
                return Ok(open.clone());
            }
        }
        let mut profile = self.profile(id, Engine::Postgres)?;
        profile.read_only = true;
        if let Some(database) = database {
            profile.database = database.to_string();
        }
        let session = crate::db::connect(&profile).await.map_err(|_| OPEN_FAILED.to_string())?;
        // Un superusuario lee con un rol que no escribe. Si no se puede bajar, la conexión no se usa.
        super::privileges::drop_superuser(&session).await.map_err(|_| OPEN_FAILED.to_string())?;
        let session = Arc::new(session);
        let mut map = self.pg.lock().unwrap();
        let entry = map.entry(id.to_string()).or_insert_with(|| (database.map(str::to_string), session.clone()));
        if entry.0.as_deref() != database {
            *entry = (database.map(str::to_string), session.clone());
        }
        Ok(entry.1.clone())
    }

    pub async fn mongo(&self, id: &str) -> Result<Arc<MongoHandle>, String> {
        if let Some(open) = self.mongo.lock().unwrap().get(id).cloned() {
            return Ok(open);
        }
        let profile = self.profile(id, Engine::Mongodb)?;
        let client = crate::mongo::connect(&profile).await.map_err(|_| OPEN_FAILED.to_string())?;
        let handle = Arc::new(MongoHandle { client, database: profile.database.trim().to_string() });
        let mut map = self.mongo.lock().unwrap();
        Ok(map.entry(id.to_string()).or_insert(handle).clone())
    }

    /// La sesión de Redis de la IA para `id`. Es solo lectura por construcción: las herramientas arman sus propias
    /// órdenes (`mcp/kv_tools.rs`) y la sesión nunca habilita la escritura.
    pub async fn redis(&self, id: &str) -> Result<Arc<KvSession>, String> {
        if let Some(open) = self.redis.lock().unwrap().get(id).cloned() {
            return Ok(open);
        }
        let profile = self.profile(id, Engine::Redis)?;
        let session = crate::kv::open(&profile).await.map_err(|_| OPEN_FAILED.to_string())?;
        let session = Arc::new(session);
        let mut map = self.redis.lock().unwrap();
        Ok(map.entry(id.to_string()).or_insert(session).clone())
    }

    /// Cierra las conexiones de `id`.
    pub fn forget(&self, id: &str) {
        let a = self.pg.lock().unwrap().remove(id);
        let b = self.mongo.lock().unwrap().remove(id);
        let c = self.redis.lock().unwrap().remove(id);
        drop((a, b, c));
    }

    /// Cierra todas las que no estén en `keep` (accesos que ya caducaron).
    pub fn retain(&self, keep: &HashSet<String>) {
        self.pg.lock().unwrap().retain(|id, _| keep.contains(id));
        self.mongo.lock().unwrap().retain(|id, _| keep.contains(id));
        self.redis.lock().unwrap().retain(|id, _| keep.contains(id));
    }

    pub fn clear(&self) {
        self.retain(&HashSet::new());
    }

    #[cfg(test)]
    pub fn open_count(&self) -> usize {
        self.pg.lock().unwrap().len() + self.mongo.lock().unwrap().len() + self.redis.lock().unwrap().len()
    }
}
