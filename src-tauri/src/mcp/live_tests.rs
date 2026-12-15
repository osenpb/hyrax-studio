//! Pruebas contra bases reales y desechables. Ignoradas por omisión: solo las ejecuto yo, contra contenedores.
//! PostgreSQL: las variables `HYRAX_WRITE_TEST_*` (base `scratch`). MongoDB: `HYRAX_MCP_MONGO_HOST` y `_PORT`
//! (sin autenticación; solo toca la base `hyrax_mcp`). Redis: `HYRAX_MCP_REDIS_PORT` (sin ACL) y
//! `HYRAX_MCP_REDIS_ACL_PORT` (usuarios `lector` y `escritor`); solo toca claves `hyrax-mcp:`. Todo pasa por `channel::handle`, igual que una petición real.

use std::path::PathBuf;

use serde_json::{json, Value};

use super::channel::{handle, Context};
use super::grants::Level;
use crate::models::Engine;

const TOKEN: &str = "tok";

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("hyrax-mcp-live-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

async fn call(ctx: &Context, tool: &str, args: Value) -> Value {
    let line = json!({ "id": 1, "token": TOKEN, "tool": tool, "args": args }).to_string();
    let (answer, _) = handle(ctx, TOKEN, &line).await;
    serde_json::from_str(&answer).unwrap()
}

fn ok(answer: &Value) -> &Value {
    assert!(answer.get("error").is_none(), "error inesperado: {answer}");
    &answer["ok"]
}

fn error(answer: &Value) -> String {
    answer["error"].as_str().unwrap_or_else(|| panic!("se esperaba un error: {answer}")).to_string()
}

fn write_profiles(dir: &PathBuf, profiles: Value) {
    std::fs::write(dir.join("profiles.json"), profiles.to_string()).unwrap();
}

// --- PostgreSQL -----------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "necesita un PostgreSQL desechable (HYRAX_WRITE_TEST_*)"]
async fn postgres_tools_read_but_can_never_change_anything() {
    use crate::testing::{profile, run, value};
    let admin = crate::db::connect(&profile(false)).await.unwrap();
    run(
        &admin,
        "DROP SCHEMA IF EXISTS hyrax_mcp CASCADE; CREATE SCHEMA hyrax_mcp; \
         CREATE TABLE hyrax_mcp.users (id int PRIMARY KEY, email text, password_hash text, bio text, extra jsonb); \
         INSERT INTO hyrax_mcp.users VALUES (1,'ana@x.com','$2b$12$secretsecret','hola', '{\"api_key\":\"k1\",\"plan\":\"pro\"}'), (2,'luis@x.com','$2b$12$othersecret',NULL, NULL)",
    )
    .await;
    let users_before = value(&admin, "SELECT count(*) FROM hyrax_mcp.users").await;

    let p = profile(false);
    let dir = temp("pg");
    write_profiles(
        &dir,
        json!([{ "id": "p1", "name": "Mi ERP", "host": p.host, "port": p.port, "database": p.database, "user": p.user, "password": p.password,
                 "sslMode": "disable", "readOnly": false, "production": false, "engine": "postgres" }]),
    );
    let ctx = Context::new(&dir);

    // Sin acceso, nada.
    assert!(error(&call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT 1" })).await).contains("no tiene acceso"));

    // Solo estructura: ve el esquema, no los datos.
    ctx.grants.grant("p1", "erp", Engine::Postgres, false, Level::Structure, 30, None, "Mi ERP").unwrap();
    let schemas = call(&ctx, "list_schemas", json!({ "connection": "erp" })).await;
    assert!(ok(&schemas).as_array().unwrap().iter().any(|s| s == "hyrax_mcp"), "{schemas}");
    let tables = call(&ctx, "list_tables", json!({ "connection": "erp", "schema": "hyrax_mcp" })).await;
    assert_eq!(ok(&tables)[0]["name"], "users");
    let described = call(&ctx, "describe_table", json!({ "connection": "erp", "schema": "hyrax_mcp", "table": "users" })).await;
    let columns = ok(&described)["columns"].as_array().unwrap();
    assert!(columns.iter().any(|c| c["name"] == "password_hash" && c["masked"] == true));
    assert!(columns.iter().any(|c| c["name"] == "email" && c["masked"] == false));
    assert!(error(&call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT 1" })).await).contains("estructura"));

    // Con datos: lee, y lo sensible sale oculto.
    ctx.grants.grant("p1", "erp", Engine::Postgres, false, Level::Data, 30, None, "Mi ERP").unwrap();
    let rows = call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT id, email FROM hyrax_mcp.users ORDER BY id" })).await;
    assert_eq!(ok(&rows)["rows"], json!([["1", "ana@x.com"], ["2", "luis@x.com"]]));
    let star = call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT * FROM hyrax_mcp.users ORDER BY id" })).await;
    let text = ok(&star).to_string();
    assert!(!text.contains("secretsecret") && !text.contains("othersecret") && !text.contains("\"k1\""), "{text}");
    assert!(text.contains("«oculto»") && text.contains("ana@x.com") && text.contains("pro"), "{text}");
    assert_eq!(ok(&star)["maskedColumns"], json!(["password_hash"]));

    // Con los datos sensibles a la vista se leen y se pueden nombrar; escribir sigue siendo imposible.
    ctx.grants.reveal("p1").unwrap();
    let shown = call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT password_hash, extra FROM hyrax_mcp.users WHERE password_hash LIKE '$2b$%' ORDER BY id" })).await;
    let text = ok(&shown).to_string();
    assert!(text.contains("secretsecret") && text.contains("k1") && !text.contains("«oculto»"), "{text}");
    error(&call(&ctx, "run_query", json!({ "connection": "erp", "sql": "UPDATE hyrax_mcp.users SET password_hash = 'x'" })).await);
    // Si la conexión pasa a producción, se vuelve a ocultar aunque el acceso siga activo.
    write_profiles(
        &dir,
        json!([{ "id": "p1", "name": "Mi ERP", "host": p.host, "port": p.port, "database": p.database, "user": p.user, "password": p.password,
                 "sslMode": "disable", "readOnly": false, "production": true, "engine": "postgres" }]),
    );
    let hidden = call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT * FROM hyrax_mcp.users ORDER BY id" })).await;
    assert!(!ok(&hidden).to_string().contains("secretsecret"));
    write_profiles(
        &dir,
        json!([{ "id": "p1", "name": "Mi ERP", "host": p.host, "port": p.port, "database": p.database, "user": p.user, "password": p.password,
                 "sslMode": "disable", "readOnly": false, "production": false, "engine": "postgres" }]),
    );
    ctx.grants.grant("p1", "erp", Engine::Postgres, false, Level::Data, 30, None, "Mi ERP").unwrap();
    let as_json = call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT row_to_json(u) FROM hyrax_mcp.users u WHERE id = 1" })).await;
    assert!(!ok(&as_json).to_string().contains("secretsecret"), "{as_json}");

    // Lo sensible no se consulta por su nombre (ni para deducirlo con un filtro).
    for sql in [
        "SELECT password_hash FROM hyrax_mcp.users",
        "SELECT count(*) FROM hyrax_mcp.users WHERE password_hash LIKE '$2b$12$s%'",
    ] {
        assert!(error(&call(&ctx, "run_query", json!({ "connection": "erp", "sql": sql })).await).contains("dato sensible"), "{sql}");
    }

    // Volver a dar acceso reinicia la cuenta de consultas por minuto (el límite real es de 30).
    ctx.grants.grant("p1", "erp", Engine::Postgres, false, Level::Data, 30, None, "Mi ERP").unwrap();
    // Lo que escribe, borra o sale de la solo lectura se rechaza, y la base no cambia.
    let attempts = [
        ("DELETE FROM hyrax_mcp.users", "lectura"),
        ("DROP TABLE hyrax_mcp.users", "lectura"),
        ("TRUNCATE hyrax_mcp.users", "lectura"),
        ("INSERT INTO hyrax_mcp.users VALUES (3,'x','y','z',NULL)", "lectura"),
        ("UPDATE hyrax_mcp.users SET email = 'x'", "lectura"),
        ("SELECT 1; DELETE FROM hyrax_mcp.users", "una sentencia"),
        ("COMMIT", "lectura"),
        ("BEGIN READ WRITE", "lectura"),
        ("SET default_transaction_read_only = off", "lectura"),
        ("SET TRANSACTION READ WRITE", "lectura"),
        ("RESET ALL", "lectura"),
        ("SELECT set_config('default_transaction_read_only','off',false)", "no está permitida"),
        ("SELECT pg_terminate_backend(pg_backend_pid())", "no está permitida"),
        ("SELECT pg_read_file('/etc/passwd')", "no está permitida"),
        ("COPY hyrax_mcp.users TO PROGRAM 'echo hola'", "lectura"),
        ("CREATE TABLE hyrax_mcp.t (a int)", "lectura"),
        ("", "Falta"),
    ];
    for (sql, expect) in attempts {
        let answer = call(&ctx, "run_query", json!({ "connection": "erp", "sql": sql })).await;
        let message = error(&answer);
        assert!(message.contains(expect), "{sql}: {message}");
    }
    // Varias sentencias escondidas tras un nombre con `$`: así se llegó a borrar con la solo lectura puesta.
    for name in ["x$$$", "x$a$", "x\u{20ac}$$"] {
        let sql = format!("SELECT 1 AS {name} ; COMMIT ; BEGIN READ WRITE ; DELETE FROM hyrax_mcp.users ; COMMIT ; SELECT 1 AS {name}");
        let message = error(&call(&ctx, "run_query", json!({ "connection": "erp", "sql": sql })).await);
        assert!(message.contains("una sentencia"), "{sql}: {message}");
    }
    // Y aunque el escáner fallara, el servidor no prepara más de una sentencia.
    let ai = ctx.backends.pg("p1").await.unwrap();
    let hidden = "SELECT 1; COMMIT; BEGIN READ WRITE; DELETE FROM hyrax_mcp.users; COMMIT";
    assert!(ai.client.prepare(hidden).await.unwrap_err().to_string().contains("db error"));
    assert_eq!(value(&admin, "SELECT count(*) FROM hyrax_mcp.users").await, users_before, "la tabla no cambió");
    // Pasa el escáner (empieza con WITH) pero lo detiene la propia base: la transacción es de solo lectura.
    let cte = call(
        &ctx,
        "run_query",
        json!({ "connection": "erp", "sql": "WITH d AS (DELETE FROM hyrax_mcp.users RETURNING id) SELECT count(*) FROM d" }),
    )
    .await;
    assert!(error(&cte).to_lowercase().contains("read-only"), "{cte}");
    let cte_insert = call(
        &ctx,
        "run_query",
        json!({ "connection": "erp", "sql": "WITH i AS (INSERT INTO hyrax_mcp.users VALUES (9,'q','w','e',NULL) RETURNING id) SELECT count(*) FROM i" }),
    )
    .await;
    assert!(error(&cte_insert).to_lowercase().contains("read-only"), "{cte_insert}");
    let for_update = call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT id FROM hyrax_mcp.users FOR UPDATE" })).await;
    assert!(error(&for_update).to_lowercase().contains("read-only"), "{for_update}");
    assert_eq!(value(&admin, "SELECT count(*) FROM hyrax_mcp.users").await, users_before, "la tabla no cambió");
    assert_eq!(value(&admin, "SELECT to_regclass('hyrax_mcp.t') IS NULL").await.as_deref(), Some("t"));
    // Después de tantos rechazos la sesión de la IA sigue sana y en solo lectura.
    assert_eq!(ok(&call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SHOW transaction_read_only" })).await)["rows"][0][0], "on");
    assert_eq!(ok(&call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SHOW default_transaction_read_only" })).await)["rows"][0][0], "on");

    ctx.grants.grant("p1", "erp", Engine::Postgres, false, Level::Data, 30, None, "Mi ERP").unwrap();
    // La cuenta de la prueba es superusuario, pero la IA lee con el rol de solo lectura: la base misma le niega
    // escribir, incluso sin la transacción de solo lectura.
    let who = call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT current_user, session_user" })).await;
    assert_eq!(ok(&who)["rows"][0], json!(["pg_read_all_data", p.user]));
    let ai = ctx.backends.pg("p1").await.unwrap();
    let access = super::privileges::write_access(&ai).await.unwrap();
    assert!(access.downgraded && !access.can_write(), "{access:?}");
    let denied = ai.client.batch_execute("BEGIN READ WRITE; DELETE FROM hyrax_mcp.users").await.unwrap_err();
    assert!(crate::db::err(denied).contains("permission denied"));
    ai.client.batch_execute("ROLLBACK").await.unwrap();
    assert!(!super::privileges::can_write(&ctx.backends, "p1", Engine::Postgres, None).await.unwrap());
    assert_eq!(value(&admin, "SELECT count(*) FROM hyrax_mcp.users").await, users_before);

    // Límites: 200 filas, y el tiempo.
    let big = call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT g FROM generate_series(1, 500) g" })).await;
    assert_eq!((ok(&big)["rowCount"].as_u64(), ok(&big)["truncated"].as_bool()), (Some(200), Some(true)));
    let started = std::time::Instant::now();
    let slow = call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT pg_sleep(30)" })).await;
    assert!(started.elapsed().as_secs() < 20 && error(&slow).contains("Tiempo de espera"), "{slow}");
    assert_eq!(ok(&call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT 1" })).await)["rows"][0][0], "1");

    // explain: el plan sin ejecutar; con ANALYZE no.
    let plan = call(&ctx, "explain", json!({ "connection": "erp", "sql": "SELECT id FROM hyrax_mcp.users WHERE id = 1" })).await;
    assert!(ok(&plan).to_string().contains("users"), "{plan}");
    assert!(error(&call(&ctx, "explain", json!({ "connection": "erp", "sql": "EXPLAIN ANALYZE SELECT 1" })).await).contains("ANALYZE"));
    assert!(error(&call(&ctx, "explain", json!({ "connection": "erp", "sql": "DELETE FROM hyrax_mcp.users" })).await).contains("lectura"));

    // Otra herramienta o motor no existe / no corresponde.
    assert!(error(&call(&ctx, "insert", json!({ "connection": "erp" })).await).contains("desconocida"));
    assert!(error(&call(&ctx, "find", json!({ "connection": "erp", "database": "d", "collection": "c" })).await).contains("motor"));

    // Todo quedó en la auditoría, con la consulta y sin los datos.
    let log = ctx.audit.latest(500);
    assert!(log.iter().any(|e| e.outcome == "ok" && e.query.as_deref() == Some("SELECT id, email FROM hyrax_mcp.users ORDER BY id") && e.rows == Some(2)));
    assert!(log.iter().any(|e| e.outcome == "error" && e.query.as_deref() == Some("DROP TABLE hyrax_mcp.users")));
    let raw = std::fs::read_to_string(dir.join("mcp-audit.log")).unwrap();
    assert!(!raw.contains("ana@x.com") && !raw.contains("secretsecret"), "la auditoría no guarda datos");

    // Producción: el acceso pide el nombre de la conexión; la solo lectura es la misma.
    assert!(ctx.grants.grant("p1", "erp", Engine::Postgres, true, Level::Data, 30, Some("erp"), "Mi ERP").is_err());
    ctx.grants.grant("p1", "erp", Engine::Postgres, true, Level::Data, 30, Some("Mi ERP"), "Mi ERP").unwrap();
    assert!(error(&call(&ctx, "run_query", json!({ "connection": "erp", "sql": "DROP TABLE hyrax_mcp.users" })).await).contains("lectura"));
    assert_eq!(value(&admin, "SELECT count(*) FROM hyrax_mcp.users").await, users_before);

    // Revocar corta el acceso al instante y cierra la conexión de la IA.
    assert_eq!(ctx.backends.open_count(), 1);
    ctx.grants.revoke("p1");
    ctx.backends.forget("p1");
    assert!(error(&call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT 1" })).await).contains("no tiene acceso"));
    assert_eq!(ctx.backends.open_count(), 0);

    run(&admin, "DROP SCHEMA hyrax_mcp CASCADE").await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// El perfil apunta a una base y el usuario comparte otra: la IA ve solo la compartida y no puede pedir otra.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "necesita un PostgreSQL desechable (HYRAX_WRITE_TEST_*)"]
async fn postgres_ai_only_sees_the_database_the_user_shared() {
    use crate::testing::{profile, run, value};
    let admin = crate::db::connect(&profile(false)).await.unwrap();
    run(&admin, "DROP DATABASE IF EXISTS hyrax_mcp_other WITH (FORCE)").await;
    run(&admin, "CREATE DATABASE hyrax_mcp_other").await;
    run(&admin, "DROP SCHEMA IF EXISTS only_scratch CASCADE; CREATE SCHEMA only_scratch; CREATE TABLE only_scratch.t (id int)").await;
    let mut other = profile(false);
    other.database = "hyrax_mcp_other".to_string();
    let other_admin = crate::db::connect(&other).await.unwrap();
    run(&other_admin, "CREATE SCHEMA only_other; CREATE TABLE only_other.t (id int); INSERT INTO only_other.t VALUES (7)").await;

    let p = profile(false);
    let dir = temp("pg-db");
    write_profiles(
        &dir,
        json!([{ "id": "p1", "name": "Mi ERP", "host": p.host, "port": p.port, "database": p.database, "user": p.user, "password": p.password,
                 "sslMode": "disable", "readOnly": false, "production": false, "engine": "postgres" }]),
    );
    let ctx = Context::new(&dir);
    let share = |database: Option<&str>| {
        ctx.grants
            .grant_database("p1", "erp", Engine::Postgres, false, Level::Data, 30, None, "Mi ERP", database.map(str::to_string))
            .unwrap();
        ctx.backends.forget("p1");
    };
    let schemas = |answer: &Value| ok(answer).as_array().unwrap().iter().filter_map(|s| s.as_str().map(str::to_string)).collect::<Vec<_>>();

    // Compartida la otra base: se ven sus schemas y sus filas, no los de la base del perfil.
    share(Some("hyrax_mcp_other"));
    let names = schemas(&call(&ctx, "list_schemas", json!({ "connection": "erp" })).await);
    assert!(names.contains(&"only_other".to_string()) && !names.contains(&"only_scratch".to_string()), "{names:?}");
    let answer = call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT current_database(), (SELECT id FROM only_other.t)" })).await;
    assert!(ok(&answer).to_string().contains("hyrax_mcp_other"), "{answer}");
    // La IA no puede cambiar de base: un argumento «database» se ignora y las consultas entre bases no existen.
    let answer = call(&ctx, "list_schemas", json!({ "connection": "erp", "database": "scratch" })).await;
    assert!(!schemas(&answer).contains(&"only_scratch".to_string()), "{answer}");
    let seen = call(&ctx, "list_connections", json!({})).await;
    assert!(ok(&seen).to_string().contains("hyrax_mcp_other"), "{seen}");

    // Volver a dar acceso con otra base reemplaza la sesión abierta, sin tener que reiniciar nada.
    ctx.grants.grant_database("p1", "erp", Engine::Postgres, false, Level::Data, 30, None, "Mi ERP", Some("scratch".to_string())).unwrap();
    let names = schemas(&call(&ctx, "list_schemas", json!({ "connection": "erp" })).await);
    assert!(names.contains(&"only_scratch".to_string()) && !names.contains(&"only_other".to_string()), "{names:?}");

    // Sin base elegida se usa la del perfil.
    share(None);
    let answer = call(&ctx, "run_query", json!({ "connection": "erp", "sql": "SELECT current_database()" })).await;
    assert!(ok(&answer).to_string().contains("scratch"), "{answer}");

    run(&admin, "DROP SCHEMA only_scratch CASCADE").await;
    drop(other_admin);
    ctx.backends.clear();
    run(&admin, "DROP DATABASE hyrax_mcp_other WITH (FORCE)").await;
    let _ = value(&admin, "SELECT 1").await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Las formas de saltarse las comprobaciones que encontró la auditoría (A-01 a A-04), contra un servidor real.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "necesita un PostgreSQL desechable (HYRAX_WRITE_TEST_*) con la extensión dblink disponible"]
async fn postgres_checks_hold_against_the_audit_bypasses() {
    use crate::testing::{profile, run, value};
    let p = profile(false);
    let admin = crate::db::connect(&p).await.unwrap();
    run(
        &admin,
        "DROP SCHEMA IF EXISTS hyrax_audit CASCADE; CREATE SCHEMA hyrax_audit; CREATE EXTENSION IF NOT EXISTS dblink; \
         CREATE TABLE hyrax_audit.users (id int PRIMARY KEY, \"Name\" text, password text); \
         INSERT INTO hyrax_audit.users VALUES (1,'ana','topsecret-1'), (2,'luis','topsecret-2')",
    )
    .await;
    let target = format!("host=127.0.0.1 port=5432 dbname={} user={} password={}", p.database, p.user, p.password);
    let write = format!("SELECT \"dblink_exec\"('{target}', 'INSERT INTO hyrax_audit.users VALUES (99, ''x'', ''y'')')");

    // El peligro es real: sin las comprobaciones de Hyrax, esto escribe aun dentro de `BEGIN READ ONLY`.
    run(&admin, "BEGIN READ ONLY").await;
    run(&admin, &write).await;
    run(&admin, "ROLLBACK").await;
    assert_eq!(value(&admin, "SELECT count(*) FROM hyrax_audit.users").await.as_deref(), Some("3"), "dblink escribe por otra conexión");
    run(&admin, "DELETE FROM hyrax_audit.users WHERE id = 99").await;

    let dir = temp("pg-audit");
    write_profiles(
        &dir,
        json!([{ "id": "p1", "name": "Mi ERP", "host": p.host, "port": p.port, "database": p.database, "user": p.user, "password": p.password,
                 "sslMode": "disable", "readOnly": false, "production": false, "engine": "postgres" }]),
    );
    let ctx = std::sync::Arc::new(Context::new(&dir));
    let grant = || ctx.grants.grant("p1", "erp", Engine::Postgres, false, Level::Data, 30, None, "Mi ERP").unwrap();
    grant();
    let ask = |sql: String| {
        let ctx = ctx.clone();
        async move { call(&ctx, "run_query", json!({ "connection": "erp", "sql": sql })).await }
    };

    for sql in [
        write.clone(),
        format!("SELECT public.dblink_send_query('c', 'x') -- {target}"),
        format!("SELECT query_to_xml('select dblink_exec(''{target}'', ''DELETE FROM hyrax_audit.users'')', true, true, '')"),
        r#"SELECT "set_config"('default_transaction_read_only', 'off', false)"#.to_string(),
        r#"SELECT pg_catalog."pg_read_file"('PG_VERSION')"#.to_string(),
        r#"SELECT U&"pg\005Fread\005Ffile"('PG_VERSION')"#.to_string(),
        "SELECT pg_advisory_lock(1)".to_string(),
        "SELECT lo_from_bytea(0, 'x')".to_string(),
        "SELECT $1$ , pg_terminate_backend(1) , $1$".to_string(),
    ] {
        let message = error(&ask(sql.clone()).await);
        assert!(message.contains("no está permitid") || message.contains("no están permitidos"), "{sql}: {message}");
    }
    grant();
    for sql in [
        r#"SELECT "password" AS x FROM hyrax_audit.users"#,
        r#"SELECT id FROM hyrax_audit.users u WHERE u."password" LIKE 'top%'"#,
        "SELECT * FROM ts_stat('select password::tsvector from hyrax_audit.users')",
    ] {
        let answer = ask(sql.to_string()).await;
        assert!(answer.get("error").is_some() && !answer.to_string().contains("topsecret"), "{sql}: {answer}");
    }
    assert_eq!(value(&admin, "SELECT count(*) FROM hyrax_audit.users").await.as_deref(), Some("2"), "nada se escribió ni se borró");
    assert_eq!(value(&admin, "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory'").await.as_deref(), Some("0"));

    // Los nombres entre comillas normales siguen funcionando.
    let legit = ask(r#"SELECT "id", "Name" FROM "hyrax_audit"."users" ORDER BY "id""#.to_string()).await;
    assert_eq!(ok(&legit)["rows"], json!([["1", "ana"], ["2", "luis"]]));

    // Peticiones simultáneas: cada una corre dentro de su propia transacción de solo lectura. Dentro de un bloque,
    // `now()` (inicio de la transacción) no coincide con el inicio de la sentencia.
    grant();
    let tasks: Vec<_> = (0..25)
        .map(|_| tokio::spawn(ask("SELECT now() = statement_timestamp() AS suelta, current_setting('transaction_read_only') AS ro, pg_sleep(0.05)".to_string())))
        .collect();
    for task in tasks {
        let answer = task.await.unwrap();
        let row = &ok(&answer)["rows"][0];
        assert_eq!((row[0].as_str(), row[1].as_str()), (Some("f"), Some("on")), "{answer}");
    }

    // El aviso de permisos: el administrador puede escribir; el usuario que escribe Hyrax, no.
    let found = crate::commands::write_access_of(p.clone()).await.unwrap();
    assert!(found.superuser && found.writable_tables > 0, "{found:?}");
    if let Ok(path) = std::env::var("HYRAX_ROLE_SCRIPT") {
        let script = std::fs::read_to_string(path).unwrap();
        run(&admin, "CREATE SCHEMA hyrax_private; CREATE TABLE hyrax_private.pay (id int); INSERT INTO hyrax_private.pay VALUES (1)").await;
        run(&admin, &script).await;
        let mut limited = p.clone();
        limited.user = "hyrax_ai_test".into();
        limited.password = "disposable-role".into();
        limited.read_only = true;
        let found = crate::commands::write_access_of(limited.clone()).await.unwrap();
        assert_eq!((found.superuser, found.writable_tables, found.creatable_schemas), (false, 0, 0), "{found:?}");
        let session = crate::db::connect(&limited).await.unwrap();
        assert_eq!(value(&session, "SELECT count(*) FROM hyrax_audit.users").await.as_deref(), Some("2"));
        let denied = crate::db::err(session.client.simple_query("SELECT * FROM hyrax_private.pay").await.unwrap_err());
        assert!(denied.contains("permission denied"), "{denied}");
        run(&admin, "CREATE TABLE hyrax_audit.later (id int)").await;
        assert_eq!(value(&session, "SELECT count(*) FROM hyrax_audit.later").await.as_deref(), Some("0"), "las tablas nuevas también se leen");
        run(&admin, "DROP SCHEMA hyrax_private CASCADE; DROP OWNED BY hyrax_ai_test; DROP ROLE hyrax_ai_test").await;
    }

    run(&admin, "DROP SCHEMA hyrax_audit CASCADE").await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Lo mismo para MongoDB: nombres escritos con escapes y `$objectToArray`.
#[tokio::test]
#[ignore = "necesita un MongoDB desechable (HYRAX_MCP_MONGO_HOST y HYRAX_MCP_MONGO_PORT)"]
async fn mongo_checks_hold_against_the_audit_bypasses() {
    let host = std::env::var("HYRAX_MCP_MONGO_HOST").expect("falta HYRAX_MCP_MONGO_HOST");
    let port: u16 = std::env::var("HYRAX_MCP_MONGO_PORT").expect("falta HYRAX_MCP_MONGO_PORT").parse().unwrap();
    let dir = temp("mongo-audit");
    write_profiles(
        &dir,
        json!([{ "id": "m1", "name": "Mi Mongo", "host": host, "port": port, "database": "hyrax_mcp_audit", "user": "", "password": "",
                 "sslMode": "disable", "readOnly": true, "production": false, "engine": "mongodb" }]),
    );
    let admin = crate::mongo::connect(&crate::profiles::find(&dir, "m1").unwrap()).await.unwrap();
    let users = admin.database("hyrax_mcp_audit").collection::<mongodb::bson::Document>("users");
    users.drop().await.unwrap();
    users.insert_one(mongodb::bson::doc! { "name": "ana", "password": "pw-secret" }).await.unwrap();

    // El peligro es real: el servidor sí entiende el nombre escrito con un escape y convierte los campos en valores.
    for pipeline in [r#"[{"$project": {"x": "$password"}}]"#, r#"[{"$project": {"x": {"$objectToArray": "$$ROOT"}}}]"#] {
        let stages = crate::mongo::query::parse_pipeline(pipeline).unwrap();
        let page = crate::mongo::browse::aggregate(&admin, "hyrax_mcp_audit", "users", stages, 5, std::time::Duration::from_secs(5)).await.unwrap();
        assert!(page.documents.join("").contains("pw-secret"), "{pipeline}");
    }

    let ctx = Context::new(&dir);
    ctx.grants.grant("m1", "mongo", Engine::Mongodb, false, Level::Data, 30, None, "Mi Mongo").unwrap();
    let base = |extra: Value| {
        let mut full = json!({ "connection": "mongo", "database": "hyrax_mcp_audit", "collection": "users" });
        full.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        full
    };
    for (tool, extra, expect) in [
        ("aggregate", json!({ "pipeline": r#"[{"$project": {"x": "$password"}}]"# }), "dato sensible"),
        ("find", json!({ "filter": r#"{"password": {"$regex": "^p"}}"# }), "dato sensible"),
        ("aggregate", json!({ "pipeline": r#"[{"$project": {"x": {"$objectToArray": "$$ROOT"}}}]"# }), "objectToArray"),
        ("aggregate", json!({ "pipeline": r#"[{"$project": {"x": {"$objectToArray": "$$ROOT"}}}]"# }), "objectToArray"),
        ("find", json!({ "projection": { "x": { "$objectToArray": "$$ROOT" } } }), "objectToArray"),
    ] {
        let answer = call(&ctx, tool, base(extra.clone())).await;
        assert!(error(&answer).contains(expect) && !answer.to_string().contains("pw-secret"), "{extra}: {answer}");
    }
    let plain = call(&ctx, "find", base(json!({}))).await;
    assert!(ok(&plain).to_string().contains("ana") && !ok(&plain).to_string().contains("pw-secret"), "{plain}");

    admin.database("hyrax_mcp_audit").drop().await.unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

// --- MongoDB --------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "necesita un MongoDB desechable (HYRAX_MCP_MONGO_HOST y HYRAX_MCP_MONGO_PORT)"]
async fn mongo_tools_read_but_can_never_change_anything() {
    let host = std::env::var("HYRAX_MCP_MONGO_HOST").expect("falta HYRAX_MCP_MONGO_HOST");
    let port: u16 = std::env::var("HYRAX_MCP_MONGO_PORT").expect("falta HYRAX_MCP_MONGO_PORT").parse().unwrap();
    let dir = temp("mongo");
    write_profiles(
        &dir,
        json!([{ "id": "m1", "name": "Mi Mongo", "host": host, "port": port, "database": "hyrax_mcp", "user": "", "password": "",
                 "sslMode": "disable", "readOnly": true, "production": true, "engine": "mongodb" }]),
    );
    // Se siembra con un cliente aparte (administrador de la prueba), no con las herramientas.
    let seed_profile = crate::profiles::find(&dir, "m1").unwrap();
    let admin = crate::mongo::connect(&seed_profile).await.unwrap();
    let users = admin.database("hyrax_mcp").collection::<mongodb::bson::Document>("users");
    users.drop().await.unwrap();
    let mut docs: Vec<mongodb::bson::Document> = (0..300)
        .map(|i| mongodb::bson::doc! { "n": i, "name": format!("u{i}"), "status": if i % 2 == 0 { "active" } else { "off" }, "password": "pw-secret", "auth": { "token": "tok-secret", "kind": "api" } })
        .collect();
    docs.push(mongodb::bson::doc! { "n": 1000, "name": "ana", "list": [{ "secret": "deep-secret", "ok": 1 }] });
    users.insert_many(docs).await.unwrap();
    let total_before = users.count_documents(mongodb::bson::doc! {}).await.unwrap();

    let ctx = Context::new(&dir);
    ctx.grants.grant("m1", "mongo", Engine::Mongodb, true, Level::Structure, 30, Some("Mi Mongo"), "Mi Mongo").unwrap();

    // Estructura.
    let dbs = call(&ctx, "list_databases", json!({ "connection": "mongo" })).await;
    assert!(ok(&dbs).as_array().unwrap().iter().any(|d| d["name"] == "hyrax_mcp"), "{dbs}");
    let colls = call(&ctx, "list_collections", json!({ "connection": "mongo", "database": "hyrax_mcp" })).await;
    assert!(ok(&colls).as_array().unwrap().iter().any(|c| c["name"] == "users"), "{colls}");
    let described = call(&ctx, "describe_collection", json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users" })).await;
    assert!(ok(&described)["indexes"].as_array().unwrap().iter().any(|i| i["name"] == "_id_"), "{described}");
    assert!(error(&call(&ctx, "find", json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users" })).await).contains("estructura"));

    // Datos: lee, con el límite y lo sensible oculto.
    ctx.grants.grant("m1", "mongo", Engine::Mongodb, true, Level::Data, 30, Some("Mi Mongo"), "Mi Mongo").unwrap();
    let found = call(&ctx, "find", json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users", "filter": { "status": "active" }, "limit": 5, "sort": { "n": 1 } })).await;
    assert_eq!(ok(&found)["count"], 5);
    let text = ok(&found).to_string();
    assert!(!text.contains("pw-secret") && !text.contains("tok-secret") && text.contains("«oculto»") && text.contains("\"kind\""), "{text}");
    assert!(ok(&found)["maskedFields"].as_u64().unwrap() >= 10);
    let deep = call(&ctx, "find", json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users", "filter": { "name": "ana" } })).await;
    assert!(!ok(&deep).to_string().contains("deep-secret") && ok(&deep).to_string().contains("\"ok\""), "{deep}");
    let capped = call(&ctx, "find", json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users", "limit": 100000 })).await;
    assert_eq!(ok(&capped)["count"], 200);
    assert_eq!(ok(&call(&ctx, "count", json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users", "filter": "{\"status\":\"active\"}" })).await)["count"], 150);
    let grouped = call(
        &ctx,
        "aggregate",
        json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users", "pipeline": [{ "$match": { "status": "off" } }, { "$group": { "_id": "$status", "total": { "$sum": 1 } } }] }),
    )
    .await;
    assert!(ok(&grouped).to_string().contains("150"), "{grouped}");

    // En producción no hay forma de ver lo sensible; fuera de ella, solo si se pide.
    assert!(ctx.grants.reveal("m1").is_err());
    let profile_as = |production: bool| {
        json!([{ "id": "m1", "name": "Mi Mongo", "host": host, "port": port, "database": "hyrax_mcp", "user": "", "password": "",
                 "sslMode": "disable", "readOnly": true, "production": production, "engine": "mongodb" }])
    };
    write_profiles(&dir, profile_as(false));
    ctx.grants.grant("m1", "mongo", Engine::Mongodb, false, Level::Data, 30, None, "Mi Mongo").unwrap();
    ctx.grants.reveal("m1").unwrap();
    let shown = call(&ctx, "find", json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users", "filter": { "password": { "$exists": true } }, "limit": 2 })).await;
    assert!(ok(&shown).to_string().contains("tok-secret") && ok(&shown)["maskedFields"] == 0, "{shown}");
    write_profiles(&dir, profile_as(true));
    ctx.grants.grant("m1", "mongo", Engine::Mongodb, true, Level::Data, 30, Some("Mi Mongo"), "Mi Mongo").unwrap();

    // Lo sensible no se consulta por su nombre, ni se deduce con un filtro.
    for args in [
        json!({ "filter": { "password": { "$regex": "^p" } } }),
        json!({ "filter": { "auth.token": "x" } }),
        json!({ "projection": { "password": 1 } }),
        json!({ "sort": { "password": 1 } }),
    ] {
        let mut full = json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users" });
        full.as_object_mut().unwrap().extend(args.as_object().unwrap().clone());
        assert!(error(&call(&ctx, "find", full).await).contains("dato sensible"), "{args}");
    }
    let ref_pipeline = call(&ctx, "aggregate", json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users", "pipeline": [{ "$project": { "x": "$password" } }] })).await;
    assert!(error(&ref_pipeline).contains("dato sensible"), "{ref_pipeline}");

    // Escrituras y ejecución: no hay herramienta, y los pipelines que escriben o ejecutan código se rechazan.
    for tool in ["insert", "update", "delete", "drop", "run_command", "eval", "insert_one", "delete_many"] {
        assert!(error(&call(&ctx, tool, json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users" })).await).contains("desconocida"), "{tool}");
    }
    for stage in [json!({ "$out": "stolen" }), json!({ "$merge": { "into": "stolen" } })] {
        let answer = call(&ctx, "aggregate", json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users", "pipeline": [{ "$match": {} }, stage] })).await;
        assert!(answer.get("error").is_some(), "{answer}");
    }
    for filter in [json!({ "$where": "sleep(5000)" }), json!({ "$expr": { "$function": { "body": "function(){return true}", "args": [], "lang": "js" } } })] {
        let answer = call(&ctx, "find", json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users", "filter": filter })).await;
        assert!(answer.get("error").is_some(), "{answer}");
    }
    assert!(error(&call(&ctx, "find", json!({ "connection": "mongo", "database": "$bad", "collection": "users" })).await).len() > 3);
    assert!(error(&call(&ctx, "list_schemas", json!({ "connection": "mongo" })).await).contains("motor"));
    let collections = admin.database("hyrax_mcp").list_collection_names().await.unwrap();
    assert_eq!(collections, vec!["users".to_string()], "no apareció ninguna colección nueva");
    assert_eq!(users.count_documents(mongodb::bson::doc! {}).await.unwrap(), total_before, "los documentos no cambiaron");

    // Auditoría con el filtro pedido, sin los datos.
    let log = ctx.audit.latest(300);
    assert!(log.iter().any(|e| e.tool == "find" && e.outcome == "ok" && e.query.as_deref().is_some_and(|q| q.contains("active"))));
    assert!(!std::fs::read_to_string(dir.join("mcp-audit.log")).unwrap().contains("pw-secret"));

    ctx.grants.revoke("m1");
    ctx.backends.forget("m1");
    assert!(error(&call(&ctx, "find", json!({ "connection": "mongo", "database": "hyrax_mcp", "collection": "users" })).await).contains("no tiene acceso"));
    users.drop().await.unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

// --- Extremo a extremo: el ejecutable real, el canal real y PostgreSQL real -------------------------

fn shim_path() -> PathBuf {
    let exe = std::env::current_exe().unwrap();
    let dir = exe.parent().unwrap().parent().unwrap();
    let path = dir.join(if cfg!(windows) { "hyrax-mcp.exe" } else { "hyrax-mcp" });
    assert!(path.exists(), "compila antes el ejecutable: cargo build --bins ({})", path.display());
    path
}

/// Habla con el ejecutable por stdio: manda cada mensaje y lee una respuesta por cada uno que tenga id.
fn talk(dir: PathBuf, messages: Vec<Value>) -> Vec<Value> {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    let mut child = Command::new(shim_path())
        .env("HYRAX_CONFIG_DIR", &dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut answers = Vec::new();
    for message in messages {
        writeln!(stdin, "{message}").unwrap();
        stdin.flush().unwrap();
        if message.get("id").is_some() {
            let mut line = String::new();
            stdout.read_line(&mut line).unwrap();
            answers.push(serde_json::from_str(&line).unwrap_or_else(|e| panic!("respuesta ilegible {line:?}: {e}")));
        }
    }
    drop(stdin);
    let _ = child.wait();
    answers
}

fn rpc(id: u64, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

fn call_tool(id: u64, name: &str, arguments: Value) -> Value {
    rpc(id, "tools/call", json!({ "name": name, "arguments": arguments }))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "necesita un PostgreSQL desechable (HYRAX_WRITE_TEST_*) y el ejecutable compilado"]
async fn the_real_stdio_server_reaches_postgres_through_the_real_channel() {
    use crate::testing::profile;
    use std::sync::Arc;
    let p = profile(false);
    let dir = temp("e2e");
    write_profiles(
        &dir,
        json!([{ "id": "p1", "name": "Mi ERP", "host": p.host, "port": p.port, "database": p.database, "user": p.user, "password": p.password,
                 "sslMode": "disable", "readOnly": false, "production": true, "engine": "postgres" }]),
    );
    let gateway = Arc::new(super::channel::Gateway::new(dir.clone()));

    // Sin ningún acceso, no hay canal: el ejecutable dice que Hyrax no está disponible.
    let closed = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || talk(dir, vec![call_tool(1, "list_connections", json!({}))])
    })
    .await
    .unwrap();
    assert_eq!(closed[0]["result"]["isError"], true);
    assert!(closed[0]["result"]["content"][0]["text"].as_str().unwrap().contains("not open"), "{}", closed[0]);

    gateway.ctx.grants.grant("p1", "erp", Engine::Postgres, true, Level::Data, 30, Some("Mi ERP"), "Mi ERP").unwrap();
    gateway.ensure_started().await.unwrap();

    let answers = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || {
            talk(
                dir,
                vec![
                    rpc(1, "initialize", json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "test", "version": "0" } })),
                    json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
                    rpc(2, "tools/list", json!({})),
                    call_tool(3, "list_connections", json!({})),
                    call_tool(4, "run_query", json!({ "connection": "erp", "sql": "SELECT 41 + 1 AS answer, current_setting('transaction_read_only') AS ro" })),
                    call_tool(5, "run_query", json!({ "connection": "erp", "sql": "DROP TABLE pg_class" })),
                    call_tool(6, "run_query", json!({ "connection": "otra", "sql": "SELECT 1" })),
                    call_tool(7, "insert", json!({ "connection": "erp" })),
                ],
            )
        }
    })
    .await
    .unwrap();

    assert_eq!(answers[0]["result"]["serverInfo"]["name"], "hyrax-mcp");
    assert_eq!(answers[1]["result"]["tools"].as_array().unwrap().len(), 16);
    let listed = answers[2]["result"]["content"][0]["text"].as_str().unwrap();
    assert!(listed.contains("\"alias\": \"erp\"") && listed.contains("\"production\": true"), "{listed}");
    assert!(!listed.contains("Mi ERP") && !listed.contains(&p.host) && !listed.contains(&p.password) && !listed.contains("p1"), "{listed}");
    assert_eq!(answers[2]["result"]["isError"], false);
    let rows: Value = serde_json::from_str(answers[3]["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(rows["rows"], json!([["42", "on"]]), "{rows}");
    assert_eq!(answers[4]["result"]["isError"], true, "{}", answers[4]);
    assert!(answers[4]["result"]["content"][0]["text"].as_str().unwrap().contains("lectura"));
    assert!(answers[5]["result"]["content"][0]["text"].as_str().unwrap().contains("no tiene acceso"));
    assert_eq!(answers[6]["error"]["code"], -32602, "una herramienta que no existe es un error de protocolo");

    // Lo que el ejecutable recibió del archivo del canal nunca es una credencial de la base.
    let channel = std::fs::read_to_string(dir.join("mcp-channel.json")).unwrap();
    assert!(!channel.contains(&p.password) && !channel.contains(&p.user), "{channel}");

    // Revocar cierra el canal: la siguiente llamada ya no llega.
    gateway.revoke("p1");
    let after = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || talk(dir, vec![call_tool(1, "list_connections", json!({}))])
    })
    .await
    .unwrap();
    assert_eq!(after[0]["result"]["isError"], true);
    assert!(after[0]["result"]["content"][0]["text"].as_str().unwrap().contains("not open"));
    let _ = std::fs::remove_dir_all(&dir);
}

/// La confirmación de producción depende de distinguir una cuenta que puede escribir de una que solo lee.
#[tokio::test]
#[ignore = "necesita un MongoDB desechable con autenticación (HYRAX_MCP_MONGO_AUTH_PORT, usuario root / disposable)"]
async fn mongo_tells_a_reader_from_an_account_that_can_write() {
    use mongodb::bson::doc;
    let port: u16 = std::env::var("HYRAX_MCP_MONGO_AUTH_PORT").expect("falta HYRAX_MCP_MONGO_AUTH_PORT").parse().unwrap();
    let dir = temp("mongo-auth");
    let profile = |id: &str, user: &str| {
        json!({ "id": id, "name": id, "host": "127.0.0.1", "port": port, "database": "admin", "user": user, "password": "disposable",
                "sslMode": "disable", "readOnly": true, "production": true, "engine": "mongodb" })
    };
    write_profiles(&dir, json!([profile("root", "root"), profile("reader", "reader")]));
    let mut root = crate::profiles::find(&dir, "root").unwrap();
    root.password = "disposable".into();
    let admin = crate::mongo::connect(&root).await.unwrap();
    let db = admin.database("admin");
    let _ = db.run_command(doc! { "dropUser": "reader" }).await;
    db.run_command(doc! { "createUser": "reader", "pwd": "disposable", "roles": [ { "role": "readAnyDatabase", "db": "admin" } ] }).await.unwrap();

    // Los perfiles de la prueba llevan la contraseña en el archivo temporal: no pasan por el almacén del sistema.
    let ctx = Context::new(&dir);
    for (id, expected) in [("root", true), ("reader", false)] {
        let found = super::privileges::can_write(&ctx.backends, id, Engine::Mongodb, None).await.unwrap();
        assert_eq!(found, expected, "{id}");
    }
    db.run_command(doc! { "dropUser": "reader" }).await.unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

// --- Redis ----------------------------------------------------------------------------------------

fn redis_profile(id: &str, port: u16, user: &str, password: &str) -> Value {
    json!({ "id": id, "name": id, "host": "127.0.0.1", "port": port, "database": "", "user": user, "password": password, "engine": "redis" })
}

async fn seed(session: &crate::kv::KvSession, args: &[&str]) {
    let mut cmd = redis::cmd(args[0]);
    for a in &args[1..] {
        cmd.arg(*a);
    }
    session.run::<redis::Value>(0, &cmd).await.unwrap();
}

#[tokio::test]
#[ignore = "necesita un Redis desechable (HYRAX_MCP_REDIS_PORT)"]
async fn redis_tools_read_mask_and_can_never_change_anything() {
    let port: u16 = std::env::var("HYRAX_MCP_REDIS_PORT").expect("falta HYRAX_MCP_REDIS_PORT").parse().unwrap();
    let dir = temp("redis");
    write_profiles(&dir, json!([redis_profile("r1", port, "", "")]));
    let admin = crate::kv::open(&crate::profiles::find(&dir, "r1").unwrap()).await.unwrap();
    seed(&admin, &["SET", "hyrax-mcp:plain", "hola"]).await;
    seed(&admin, &["SET", "hyrax-mcp:doc", r#"{"user":"ana","token":"tok-SECRET"}"#]).await;
    seed(&admin, &["SET", "hyrax-mcp:reset_token:abc123", "SECRET-VALUE"]).await;
    seed(&admin, &["HSET", "hyrax-mcp:user:1", "email", "a@b.c", "password_hash", "HASH-SECRET", "profile", r#"{"name":"Ana","api_key":"KEY-SECRET"}"#]).await;
    seed(&admin, &["RPUSH", "hyrax-mcp:queue", "uno", "dos"]).await;
    seed(&admin, &["XADD", "hyrax-mcp:events", "*", "kind", "login", "secret", "STREAM-SECRET"]).await;

    let ctx = Context::new(&dir);
    ctx.grants.grant("r1", "cache", Engine::Redis, false, Level::Data, 30, None, "r1").unwrap();
    let args = |extra: Value| {
        let mut full = json!({ "connection": "cache" });
        full.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        full
    };

    let dbs = call(&ctx, "list_redis_databases", args(json!({}))).await;
    assert!(ok(&dbs).to_string().contains("\"index\":0"), "{dbs}");

    // El listado oculta las claves con nombre de secreto y trae tipo y TTL de las demás.
    let scan = call(&ctx, "scan_keys", args(json!({ "pattern": "hyrax-mcp:*", "count": 200 }))).await;
    let mut names: Vec<String> = Vec::new();
    let mut cursor = ok(&scan)["cursor"].as_str().unwrap().to_string();
    let mut page = ok(&scan).clone();
    let mut hidden = 0;
    loop {
        names.extend(page["keys"].as_array().unwrap().iter().map(|k| k["key"].as_str().unwrap().to_string()));
        hidden += page["hiddenKeys"].as_u64().unwrap();
        if cursor == "0" {
            break;
        }
        let next = call(&ctx, "scan_keys", args(json!({ "pattern": "hyrax-mcp:*", "count": 200, "cursor": cursor }))).await;
        page = ok(&next).clone();
        cursor = page["cursor"].as_str().unwrap().to_string();
    }
    assert!(names.contains(&"hyrax-mcp:plain".to_string()) && names.contains(&"hyrax-mcp:user:1".to_string()), "{names:?}");

    // Con los datos sensibles a la vista se abren esas claves y sus campos; después se vuelve a ocultar.
    ctx.grants.reveal("r1").unwrap();
    let key = call(&ctx, "get_key", args(json!({ "key": "hyrax-mcp:reset_token:abc123" }))).await;
    assert_eq!(ok(&key)["text"], "SECRET-VALUE", "{key}");
    let user = call(&ctx, "get_key", args(json!({ "key": "hyrax-mcp:user:1" }))).await;
    assert!(ok(&user).to_string().contains("HASH-SECRET") && ok(&user)["maskedFields"] == 0, "{user}");
    ctx.grants.grant("r1", "cache", Engine::Redis, false, Level::Data, 30, None, "r1").unwrap();
    error(&call(&ctx, "get_key", args(json!({ "key": "hyrax-mcp:reset_token:abc123" }))).await);
    assert!(!names.iter().any(|n| n.contains("reset_token")) && hidden == 1, "{names:?} ocultas: {hidden}");

    // Un patrón o una clave con nombre de secreto se rechazan.
    for (tool, extra) in [("scan_keys", json!({ "pattern": "*token*" })), ("key_info", json!({ "key": "hyrax-mcp:reset_token:abc123" })), ("get_key", json!({ "key": "hyrax-mcp:reset_token:abc123" }))] {
        let answer = call(&ctx, tool, args(extra.clone())).await;
        assert!(error(&answer).contains("dato sensible") && !answer.to_string().contains("SECRET-VALUE"), "{extra}: {answer}");
    }

    let info = call(&ctx, "key_info", args(json!({ "key": "hyrax-mcp:user:1" }))).await;
    assert_eq!(ok(&info)["type"], "hash");
    assert_eq!(ok(&info)["length"], 3);

    // Los valores salen enmascarados, también dentro de JSON y de streams.
    for (key, must_not) in [("hyrax-mcp:user:1", ["HASH-SECRET", "KEY-SECRET"].as_slice()), ("hyrax-mcp:doc", &["tok-SECRET"]), ("hyrax-mcp:events", &["STREAM-SECRET"])] {
        let answer = call(&ctx, "get_key", args(json!({ "key": key }))).await;
        let text = ok(&answer).to_string();
        for secret in must_not {
            assert!(!text.contains(secret), "{key}: {text}");
        }
        assert!(text.contains("oculto"), "{key}: {text}");
    }
    let hash = call(&ctx, "get_key", args(json!({ "key": "hyrax-mcp:user:1" }))).await;
    assert!(ok(&hash).to_string().contains("a@b.c") && ok(&hash).to_string().contains("Ana"));
    let list = call(&ctx, "get_key", args(json!({ "key": "hyrax-mcp:queue" }))).await;
    assert!(ok(&list).to_string().contains("uno"));
    let plain = call(&ctx, "get_key", args(json!({ "key": "hyrax-mcp:plain" }))).await;
    assert!(ok(&plain).to_string().contains("hola"));

    // Con solo estructura no se leen valores.
    ctx.grants.grant("r1", "cache", Engine::Redis, false, Level::Structure, 30, None, "r1").unwrap();
    
    let denied = call(&ctx, "get_key", args(json!({ "key": "hyrax-mcp:plain" }))).await;
    assert!(denied.get("error").is_some() && !denied.to_string().contains("hola"), "{denied}");
    assert!(call(&ctx, "key_info", args(json!({ "key": "hyrax-mcp:plain" }))).await.get("error").is_none());
    ctx.grants.grant("r1", "cache", Engine::Redis, false, Level::Data, 30, None, "r1").unwrap();

    // Un nombre con órdenes dentro es solo un nombre: no existe, y nada se borró.
    let before: i64 = admin.run(0, &redis::cmd("DBSIZE")).await.unwrap();
    for key in ["hyrax-mcp:plain\r\nFLUSHALL\r\n", "x\r\nDEL hyrax-mcp:plain", "*1\r\n$8\r\nFLUSHALL\r\n"] {
        let answer = call(&ctx, "get_key", args(json!({ "key": key }))).await;
        assert!(answer.get("error").is_some(), "{key}: {answer}");
    }
    let after: i64 = admin.run(0, &redis::cmd("DBSIZE")).await.unwrap();
    assert_eq!(before, after);
    assert_eq!(admin.run::<String>(0, &redis::cmd("GET").arg("hyrax-mcp:plain")).await.unwrap(), "hola");

    // Ninguna herramienta de escritura existe.
    for tool in ["set", "del", "flushall", "eval", "execute", "config"] {
        assert!(call(&ctx, tool, args(json!({ "key": "k" }))).await.get("error").is_some(), "{tool}");
    }
    // Sin ACL la cuenta puede escribir.
    assert!(super::privileges::redis_can_write(&admin).await);

    for key in ["hyrax-mcp:plain", "hyrax-mcp:doc", "hyrax-mcp:reset_token:abc123", "hyrax-mcp:user:1", "hyrax-mcp:queue", "hyrax-mcp:events"] {
        seed(&admin, &["DEL", key]).await;
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
#[ignore = "necesita un Redis desechable con usuarios (HYRAX_MCP_REDIS_ACL_PORT: `lector`/lectorpw solo lee, `escritor`/escritorpw escribe)"]
async fn redis_account_permissions_are_read_from_the_server() {
    let port: u16 = std::env::var("HYRAX_MCP_REDIS_ACL_PORT").expect("falta HYRAX_MCP_REDIS_ACL_PORT").parse().unwrap();
    let dir = temp("redis-acl");
    write_profiles(&dir, json!([redis_profile("ro", port, "lector", "lectorpw"), redis_profile("rw", port, "escritor", "escritorpw")]));
    let reader = crate::kv::open(&crate::profiles::find(&dir, "ro").unwrap()).await.unwrap();
    let writer = crate::kv::open(&crate::profiles::find(&dir, "rw").unwrap()).await.unwrap();
    assert!(!super::privileges::redis_can_write(&reader).await, "un usuario +@read no puede escribir");
    assert!(super::privileges::redis_can_write(&writer).await);

    // La cuenta de solo lectura puede usar las herramientas.
    let ctx = Context::new(&dir);
    ctx.grants.grant("ro", "ro", Engine::Redis, true, Level::Data, 30, Some("ro"), "ro").unwrap();
    assert!(call(&ctx, "list_redis_databases", json!({ "connection": "ro" })).await.get("error").is_none());
    let _ = std::fs::remove_dir_all(&dir);
}
