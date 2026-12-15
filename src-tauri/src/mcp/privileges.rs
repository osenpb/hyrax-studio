//! Cuánto podría escribir la cuenta con la que la IA lee. Ninguna herramienta escribe, pero si la cuenta puede, la
//! base no frenaría un fallo de Hyrax: por eso la conexión de la IA baja los permisos de un superusuario y, en
//! producción, dar acceso a los datos con una cuenta que todavía puede escribir pide una confirmación aparte.

use mongodb::bson::{doc, Document};
use mongodb::Client;
use serde::Serialize;

use super::backends::Backends;
use crate::kv::KvSession;
use crate::db::{err, Session};
use crate::models::Engine;

/// El rol de PostgreSQL (14 o posterior) que lo lee todo y no escribe nada.
const READ_ROLE: &str = "pg_read_all_data";

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WriteAccess {
    pub superuser: bool,
    /// Tablas de usuario donde puede insertar, modificar, borrar o vaciar.
    pub writable_tables: i64,
    /// Schemas de usuario donde puede crear objetos.
    pub creatable_schemas: i64,
    /// La cuenta es superusuario, pero esta sesión corre con el rol de solo lectura.
    pub downgraded: bool,
}

impl WriteAccess {
    pub fn can_write(&self) -> bool {
        self.superuser || self.writable_tables > 0 || self.creatable_schemas > 0
    }
}

const SQL: &str = "SELECT r.rolsuper, \
    (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
      WHERE c.relkind IN ('r','p','v','f') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' \
        AND has_schema_privilege(n.oid, 'USAGE') \
        AND (has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') OR has_any_column_privilege(c.oid, 'INSERT, UPDATE'))), \
    (SELECT count(*) FROM pg_namespace n \
      WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND has_schema_privilege(n.oid, 'CREATE')), \
    current_user = 'pg_read_all_data' AND session_user <> current_user \
    FROM pg_roles r WHERE r.rolname = current_user";

const CAN_DOWNGRADE: &str = "SELECT r.rolsuper AND current_setting('server_version_num')::int >= 140000 \
    FROM pg_roles r WHERE r.rolname = current_user";

/// Si la sesión es de un superusuario, pasa a leer con `pg_read_all_data`. Solo para superusuarios: ya lo leen todo,
/// así que no se amplía lo que ve ninguna cuenta limitada. La IA no puede deshacerlo: `SET`, `RESET` y `set_config`
/// no se admiten. En servidores anteriores a PostgreSQL 14 el rol no existe y la sesión queda como está.
pub async fn drop_superuser(session: &Session) -> Result<bool, String> {
    let row = session.client.query_one(CAN_DOWNGRADE, &[]).await.map_err(err)?;
    if !row.get::<_, bool>(0) {
        return Ok(false);
    }
    session.client.batch_execute(&format!("SET ROLE {READ_ROLE}")).await.map_err(err)?;
    Ok(true)
}

pub async fn write_access(session: &Session) -> Result<WriteAccess, String> {
    let row = session.client.query_one(SQL, &[]).await.map_err(err)?;
    Ok(WriteAccess { superuser: row.get(0), writable_tables: row.get(1), creatable_schemas: row.get(2), downgraded: row.get(3) })
}

/// Acciones de MongoDB que cambian datos, estructura o permisos.
const MONGO_WRITES: [&str; 12] = [
    "anyAction", "insert", "update", "remove", "createCollection", "dropCollection", "dropDatabase", "createIndex", "dropIndex",
    "renameCollectionSameDB", "createUser", "grantRole",
];

/// Lee la respuesta de `connectionStatus`. Sin usuario autenticado el servidor no limita nada, y una respuesta que no
/// se entiende cuenta como que puede escribir.
pub fn mongo_can_write(status: &Document) -> bool {
    let Ok(info) = status.get_document("authInfo") else {
        return true;
    };
    if info.get_array("authenticatedUsers").map_or(true, |users| users.is_empty()) {
        return true;
    }
    let Ok(privileges) = info.get_array("authenticatedUserPrivileges") else {
        return true;
    };
    privileges.iter().any(|p| {
        let actions = p.as_document().and_then(|d| d.get_array("actions").ok());
        actions.is_none_or(|all| all.iter().any(|a| a.as_str().is_some_and(|a| MONGO_WRITES.contains(&a))))
    })
}

async fn mongo_write_access(client: &Client) -> Result<bool, String> {
    let status = client
        .database("admin")
        .run_command(doc! { "connectionStatus": 1, "showPrivileges": true })
        .await
        .map_err(|_| "No se pudieron comprobar los permisos del usuario de la base.".to_string())?;
    Ok(mongo_can_write(&status))
}

/// Órdenes de ejemplo que cambian datos, estructura o la configuración, una por familia. `ACL DRYRUN` dice si el usuario
/// podría ejecutarlas sin ejecutarlas.
const REDIS_WRITES: [&[&str]; 13] = [
    &["SET", "hyrax:probe", "1"],
    &["DEL", "hyrax:probe"],
    &["EXPIRE", "hyrax:probe", "1"],
    &["RENAME", "hyrax:probe", "hyrax:probe2"],
    &["HSET", "hyrax:probe", "f", "1"],
    &["LPUSH", "hyrax:probe", "1"],
    &["SADD", "hyrax:probe", "1"],
    &["ZADD", "hyrax:probe", "1", "m"],
    &["XADD", "hyrax:probe", "*", "f", "1"],
    &["FLUSHALL"],
    &["CONFIG", "SET", "maxmemory", "0"],
    &["EVAL", "return 1", "0"],
    &["PFADD", "hyrax:probe", "1"],
];

/// ¿Podría escribir el usuario de Redis? Se pregunta al servidor con `ACL DRYRUN` (Redis 7 o posterior), que no
/// ejecuta nada. Si el servidor no lo entiende (versión anterior, sin ACL) no hay límites que comprobar: cuenta como
/// que puede escribir, igual que un MongoDB sin autenticación.
pub async fn redis_can_write(session: &KvSession) -> bool {
    let db = session.default_db;
    let Ok(user) = session.run::<String>(db, redis::cmd("ACL").arg("WHOAMI")).await else {
        return true;
    };
    for command in REDIS_WRITES {
        let mut cmd = redis::cmd("ACL");
        cmd.arg("DRYRUN").arg(&user);
        for part in command {
            cmd.arg(*part);
        }
        match session.run::<String>(db, &cmd).await {
            Ok(answer) if answer == "OK" => return true,
            Ok(_) => {}
            // `DRYRUN` desconocido o prohibido: no se puede asegurar nada.
            Err(_) => return true,
        }
    }
    false
}

/// ¿Podría escribir la cuenta tal como la usaría la IA?
pub async fn can_write(backends: &Backends, id: &str, engine: Engine, database: Option<&str>) -> Result<bool, String> {
    match engine {
        Engine::Postgres => {
            let session = backends.pg_in(id, database).await?;
            Ok(write_access(&session).await?.can_write())
        }
        Engine::Mongodb => mongo_write_access(&backends.mongo(id).await?.client).await,
        Engine::Redis => {
            let session = backends.redis(id).await?;
            Ok(redis_can_write(&session).await)
        }
        _ => Ok(true),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_query_only_reads() {
        for sql in [SQL, CAN_DOWNGRADE] {
            assert!(sql.starts_with("SELECT "));
            assert_eq!(crate::sqlscan::statement_count(sql), 1);
        }
    }

    #[test]
    fn any_way_of_writing_counts() {
        let access = |superuser, writable_tables, creatable_schemas| WriteAccess { superuser, writable_tables, creatable_schemas, downgraded: false };
        assert!(!access(false, 0, 0).can_write());
        assert!(access(true, 0, 0).can_write() && access(false, 1, 0).can_write() && access(false, 0, 1).can_write());
    }

    #[test]
    fn a_mongo_user_that_only_reads_is_the_only_one_that_cannot_write() {
        let status = |users: Vec<Document>, actions: Vec<&str>| {
            doc! { "authInfo": { "authenticatedUsers": users, "authenticatedUserPrivileges": [ { "resource": { "db": "a" }, "actions": actions } ] } }
        };
        let user = || vec![doc! { "user": "u", "db": "admin" }];
        assert!(!mongo_can_write(&status(user(), vec!["find", "listCollections", "listIndexes"])));
        for action in ["insert", "update", "remove", "dropDatabase", "anyAction"] {
            assert!(mongo_can_write(&status(user(), vec!["find", action])), "{action}");
        }
        assert!(mongo_can_write(&status(vec![], vec![])), "sin autenticación no hay límites");
        assert!(mongo_can_write(&doc! {}) && mongo_can_write(&doc! { "authInfo": { "authenticatedUsers": user() } }));
    }

    /// Necesita un servidor (`HYRAX_TEST_*`); solo lee.
    #[tokio::test]
    #[ignore]
    async fn reads_the_privileges_from_a_real_server() {
        let env = |name: &str| std::env::var(name).unwrap_or_default();
        let profile: crate::models::ConnectionProfile = serde_json::from_value(serde_json::json!({
            "id": "t", "name": "t", "host": env("HYRAX_TEST_HOST"), "port": env("HYRAX_TEST_PORT").parse::<u16>().unwrap_or(5432),
            "database": env("HYRAX_TEST_DB"), "user": env("HYRAX_TEST_USER"), "password": env("HYRAX_TEST_PASSWORD"),
            "readOnly": true, "production": false
        }))
        .unwrap();
        let session = crate::db::connect(&profile).await.unwrap();
        let found = write_access(&session).await.unwrap();
        println!("{found:?}");
        assert!(found.writable_tables >= 0 && found.creatable_schemas >= 0);
    }
}
