//! Pruebas contra un Redis real y desechable (ignoradas por omisión).
//!
//! Variables: `HYRAX_REDIS_TEST_HOST`, `HYRAX_REDIS_TEST_PORT`. Las pruebas que escriben exigen además
//! `HYRAX_REDIS_WRITE_TEST=1` y solo tocan claves que empiezan por `hyrax-test:` (las borran al terminar); nunca
//! usan `FLUSHALL` ni `FLUSHDB`. Las de lectura esperan las claves inventadas que siembra quien las lanza.
//! Se ejecutan con `cargo test --lib kv::live_tests -- --ignored --test-threads=1`.

use super::browse::{self, KeyValue};
use super::console;
use super::write::{apply, Mutation};
use super::*;

fn var(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("falta {name}"))
}

fn session_for(user: &str, password: &str) -> KvSession {
    let mut p: ConnectionProfile = serde_json::from_str(
        r#"{"id":"r","name":"r","host":"127.0.0.1","port":6379,"database":"","user":"","engine":"redis"}"#,
    )
    .unwrap();
    p.host = var("HYRAX_REDIS_TEST_HOST");
    p.port = var("HYRAX_REDIS_TEST_PORT").parse().unwrap();
    p.user = user.to_string();
    p.password = password.to_string();
    session(&p).unwrap()
}

fn live() -> KvSession {
    session_for("", "")
}

/// La sesión de las pruebas que escriben: solo si se pidió expresamente.
fn writer() -> KvSession {
    assert_eq!(std::env::var("HYRAX_REDIS_WRITE_TEST").as_deref(), Ok("1"), "las pruebas de escritura exigen HYRAX_REDIS_WRITE_TEST=1");
    let s = live();
    s.set_writable(true);
    s
}

async fn all_keys(s: &KvSession, db: i64, pattern: &str, kind: Option<&str>, count: u32) -> Vec<browse::KeyItem> {
    let mut cursor = "0".to_string();
    let mut found = Vec::new();
    let mut pages = 0;
    loop {
        let page = browse::scan(s, db, &cursor, pattern, count, kind).await.unwrap();
        found.extend(page.keys);
        pages += 1;
        assert!(pages < 1000, "el cursor no termina");
        if page.cursor == "0" {
            return found;
        }
        cursor = page.cursor;
    }
}

#[tokio::test]
#[ignore = "necesita un Redis desechable"]
async fn connects_and_reports_the_version_and_the_databases() {
    let s = live();
    assert!(version(&s).await.unwrap().starts_with("Redis 7"));
    let dbs = browse::databases(&s).await.unwrap();
    assert_eq!(dbs.len(), 16);
    assert!(dbs[0].keys >= 9, "{dbs:?}");
    assert_eq!(dbs[1].keys, 1);
    assert_eq!(dbs[2].keys, 0);

    // Un puerto sin servidor falla con un mensaje claro.
    let mut p: ConnectionProfile = serde_json::from_str(
        r#"{"id":"r","name":"r","host":"127.0.0.1","port":1,"database":"","user":"","engine":"redis"}"#,
    )
    .unwrap();
    p.port = 1;
    let error = test(&p).await.unwrap_err();
    assert!(error.contains("Redis"), "{error}");
}

#[tokio::test]
#[ignore = "necesita un Redis desechable"]
async fn scanning_pages_through_keys_with_their_type_and_expiry() {
    let s = live();
    let users = all_keys(&s, 0, "user:*", None, 10).await;
    let mut names: Vec<&str> = users.iter().map(|k| k.key.as_str()).collect();
    names.sort_unstable();
    assert_eq!(names, ["user:1", "user:1:name"]);
    assert_eq!(users.iter().find(|k| k.key == "user:1").unwrap().kind, "hash");
    assert_eq!(users.iter().find(|k| k.key == "user:1:name").unwrap().kind, "string");

    let token = all_keys(&s, 0, "temp:*", None, 10).await;
    assert_eq!(token.len(), 1);
    assert!(token[0].ttl_ms.is_some_and(|ms| ms > 0 && ms <= 86_400_000), "{:?}", token[0]);
    assert_eq!(all_keys(&s, 0, "greeting", None, 10).await[0].ttl_ms, None, "sin caducidad");

    // Páginas pequeñas dan lo mismo que una grande; el filtro de tipo solo trae ese tipo.
    let small = all_keys(&s, 0, "*", None, 10).await;
    let big = all_keys(&s, 0, "*", None, 1000).await;
    assert_eq!(small.len(), big.len());
    assert!(small.len() >= 9);
    let hashes = all_keys(&s, 0, "*", Some("hash"), 100).await;
    assert!(hashes.iter().all(|k| k.kind == "hash") && hashes.iter().any(|k| k.key == "user:1"));
    assert_eq!(all_keys(&s, 1, "*", None, 100).await.len(), 1, "cada base tiene sus claves");
    assert!(all_keys(&s, 0, "no-existe:*", None, 100).await.is_empty());

    assert!(browse::scan(&s, 0, "abc", "*", 10, None).await.unwrap_err().contains("cursor"));
    assert!(browse::scan(&s, 0, "0", "*", 10, Some("json")).await.unwrap_err().contains("Tipo"));
    assert!(browse::scan(&s, 0, "0", &"x".repeat(600), 10, None).await.unwrap_err().contains("largo"));
}

#[tokio::test]
#[ignore = "necesita un Redis desechable"]
async fn every_type_is_read_with_its_length_and_value() {
    let s = live();
    let info = browse::key_info(&s, 0, "queue:jobs").await.unwrap();
    assert_eq!((info.kind.as_str(), info.length), ("list", Some(4)));
    assert!(info.memory.is_some_and(|m| m > 0) && info.encoding.is_some(), "{info:?}");
    assert_eq!(browse::key_info(&s, 0, "temp:token").await.unwrap().ttl_ms.is_some(), true);
    assert!(browse::key_info(&s, 0, "no-existe").await.unwrap_err().contains("ya no existe"));

    match browse::value(&s, 0, "user:1:name", "0", 100).await.unwrap() {
        KeyValue::String { text, bytes, binary, truncated, hex, hyperloglog: _ } => {
            assert_eq!(text, "Ana María");
            assert_eq!(bytes as usize, "Ana María".len(), "bytes, no caracteres");
            assert!(!binary && !truncated && hex.is_some(), "un texto también trae su vista hexadecimal");
        }
        other => panic!("{other:?}"),
    }
    match browse::value(&s, 0, "user:1", "0", 100).await.unwrap() {
        KeyValue::Hash { fields, cursor, total } => {
            assert_eq!(total, 3);
            assert_eq!(cursor, "0");
            let get = |f: &str| fields.iter().find(|p| p.field == f).map(|p| p.value.clone());
            assert_eq!(get("email").as_deref(), Some("ana@example.com"));
            assert_eq!(get("visits").as_deref(), Some("7"));
        }
        other => panic!("{other:?}"),
    }
    match browse::value(&s, 0, "queue:jobs", "1", 2).await.unwrap() {
        KeyValue::List { items, start, total } => {
            assert_eq!((items.as_slice(), start, total), (["job-b".to_string(), "job-c".to_string()].as_slice(), 1, 4));
        }
        other => panic!("{other:?}"),
    }
    match browse::value(&s, 0, "tags", "0", 100).await.unwrap() {
        KeyValue::Set { mut members, total, .. } => {
            members.sort();
            assert_eq!((members, total), (vec!["docker".to_string(), "redis".into(), "rust".into()], 3));
        }
        other => panic!("{other:?}"),
    }
    match browse::value(&s, 0, "ranking", "0", 2).await.unwrap() {
        KeyValue::Zset { members, total, .. } => {
            assert_eq!(total, 3);
            assert_eq!(members.iter().map(|m| m.member.as_str()).collect::<Vec<_>>(), ["carla", "ana"], "de menor a mayor puntuación");
            assert_eq!(members[0].score, 75.0);
        }
        other => panic!("{other:?}"),
    }
    // Stream: las más recientes primero, y se sigue hacia atrás con el último id visto.
    let first = browse::value(&s, 0, "events:log", "0", 2).await.unwrap();
    let KeyValue::Stream { entries, total, next_before } = first else { panic!("no es un stream") };
    assert_eq!(total, 3);
    assert_eq!(entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["1002-0", "1001-0"]);
    assert_eq!(entries[1].fields.iter().find(|f| f.field == "amount").map(|f| f.value.as_str()), Some("15"));
    let before = next_before.expect("hay más");
    let KeyValue::Stream { entries, next_before, .. } = browse::value(&s, 0, "events:log", &before, 2).await.unwrap() else { panic!() };
    assert_eq!(entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["1000-0"]);
    assert!(next_before.is_none());

    assert!(browse::value(&s, 0, "no-existe", "0", 10).await.unwrap_err().contains("ya no existe"));
    assert!(browse::value(&s, 0, "queue:jobs", "x", 10).await.unwrap_err().contains("posición"));
    assert!(browse::value(&s, 0, "events:log", "1-1; FLUSHALL", 10).await.unwrap_err().contains("id"));
}

#[tokio::test]
#[ignore = "necesita un Redis desechable"]
async fn the_console_reads_formats_and_refuses_what_is_not_a_read() {
    let s = live();
    let out = console::run(&s, 0, "GET greeting").await.unwrap();
    assert_eq!((out.text.as_str(), out.is_error), ("\"hola\"", false));
    let out = console::run(&s, 0, "HGET user:1 email").await.unwrap();
    assert_eq!(out.text, "\"ana@example.com\"");
    let out = console::run(&s, 0, "LRANGE queue:jobs 0 1").await.unwrap();
    assert_eq!(out.text, "1) \"job-a\"\n2) \"job-b\"");
    assert_eq!(console::run(&s, 0, "GET no-existe").await.unwrap().text, "(nil)");
    assert_eq!(console::run(&s, 0, "TYPE ranking").await.unwrap().text, "zset");
    assert!(console::run(&s, 0, "INFO keyspace").await.unwrap().text.contains("db0:keys="));
    assert_eq!(console::run(&s, 1, "DBSIZE").await.unwrap().text, "(integer) 1", "la base de la consola es la elegida");

    // Un error del servidor se muestra como en redis-cli, sin romper la sesión.
    let wrong = console::run(&s, 0, "LRANGE greeting 0 1").await.unwrap();
    assert!(wrong.is_error && wrong.text.starts_with("(error)") && wrong.text.contains("WRONGTYPE"), "{}", wrong.text);
    assert_eq!(console::run(&s, 0, "PING").await.unwrap().text, "PONG");

    for (line, needle) in [("FLUSHALL", "FLUSHALL no se puede"), ("KEYS *", "usa SCAN"), ("CONFIG GET dir", "CONFIG"), ("EVAL \"return 1\" 0", "ejecuta código"), ("SET hyrax-test:x 1", "solo lectura")] {
        let error = console::run(&s, 0, line).await.unwrap_err();
        assert!(error.contains(needle), "{line}: {error}");
    }
    assert_eq!(console::run(&s, 0, "EXISTS hyrax-test:x").await.unwrap().text, "(integer) 0", "lo rechazado no llegó al servidor");
}

#[tokio::test]
#[ignore = "necesita un Redis desechable y HYRAX_REDIS_WRITE_TEST=1"]
async fn every_write_works_and_the_console_obeys_the_write_window() {
    let s = writer();
    let key = |name: &str| format!("hyrax-test:{name}");
    let value = |v: KeyValue| serde_json::to_value(v).unwrap();
    let all = [key("str"), key("hash"), key("list"), key("set"), key("zset"), key("stream")];
    // Limpieza previa por si una ejecución anterior se interrumpió.
    for k in &all {
        let _ = apply(&s, 0, k, &Mutation::Delete).await;
    }

    // Texto: crear, reemplazar y conservar la caducidad.
    apply(&s, 0, &key("str"), &Mutation::SetString { value: "uno".into(), keep_ttl: false }).await.unwrap();
    apply(&s, 0, &key("str"), &Mutation::SetTtl { seconds: Some(120) }).await.unwrap();
    apply(&s, 0, &key("str"), &Mutation::SetString { value: "dos \"con\" comillas\nfinal".into(), keep_ttl: true }).await.unwrap();
    let info = browse::key_info(&s, 0, &key("str")).await.unwrap();
    assert!(info.ttl_ms.is_some_and(|ms| ms > 100_000), "{info:?}");
    assert_eq!(value(browse::value(&s, 0, &key("str"), "0", 10).await.unwrap())["text"], "dos \"con\" comillas\nfinal");
    apply(&s, 0, &key("str"), &Mutation::SetTtl { seconds: None }).await.unwrap();
    assert!(browse::key_info(&s, 0, &key("str")).await.unwrap().ttl_ms.is_none());
    assert!(apply(&s, 0, &key("str"), &Mutation::SetTtl { seconds: None }).await.unwrap_err().contains("no tenía caducidad"));

    // Hash.
    apply(&s, 0, &key("hash"), &Mutation::HashSet { field: "a".into(), value: "1".into() }).await.unwrap();
    apply(&s, 0, &key("hash"), &Mutation::HashSet { field: "b".into(), value: "2".into() }).await.unwrap();
    assert_eq!(apply(&s, 0, &key("hash"), &Mutation::HashDelete { field: "a".into() }).await.unwrap().affected, 1);
    assert_eq!(apply(&s, 0, &key("hash"), &Mutation::HashDelete { field: "a".into() }).await.unwrap().affected, 0);
    assert_eq!(value(browse::value(&s, 0, &key("hash"), "0", 10).await.unwrap())["total"], 1);

    // Lista.
    for (v, front) in [("b", false), ("c", false), ("a", true)] {
        apply(&s, 0, &key("list"), &Mutation::ListPush { value: v.into(), front }).await.unwrap();
    }
    apply(&s, 0, &key("list"), &Mutation::ListSet { index: 1, value: "B".into() }).await.unwrap();
    apply(&s, 0, &key("list"), &Mutation::ListRemove { value: "c".into() }).await.unwrap();
    assert_eq!(value(browse::value(&s, 0, &key("list"), "0", 10).await.unwrap())["items"], serde_json::json!(["a", "B"]));
    assert!(apply(&s, 0, &key("list"), &Mutation::ListSet { index: 99, value: "x".into() }).await.is_err());

    // Conjunto y conjunto ordenado.
    apply(&s, 0, &key("set"), &Mutation::SetAdd { member: "m1".into() }).await.unwrap();
    assert_eq!(apply(&s, 0, &key("set"), &Mutation::SetAdd { member: "m1".into() }).await.unwrap().affected, 0, "ya estaba");
    apply(&s, 0, &key("zset"), &Mutation::ZsetAdd { member: "x".into(), score: 2.5 }).await.unwrap();
    apply(&s, 0, &key("zset"), &Mutation::ZsetAdd { member: "y".into(), score: -1.0 }).await.unwrap();
    assert_eq!(value(browse::value(&s, 0, &key("zset"), "0", 10).await.unwrap())["members"][0]["member"], "y");
    assert_eq!(apply(&s, 0, &key("zset"), &Mutation::ZsetRemove { member: "y".into() }).await.unwrap().affected, 1);

    // Stream.
    let added = apply(&s, 0, &key("stream"), &Mutation::StreamAdd { fields: vec![("k".into(), "v".into())] }).await.unwrap();
    let id = added.id.expect("devuelve el id");
    assert_eq!(value(browse::value(&s, 0, &key("stream"), "0", 10).await.unwrap())["total"], 1);
    assert_eq!(apply(&s, 0, &key("stream"), &Mutation::StreamDelete { id }).await.unwrap().affected, 1);

    // No se pisa una clave de otro tipo al crear un texto.
    let clash = apply(&s, 0, &key("hash"), &Mutation::SetString { value: "x".into(), keep_ttl: false }).await.unwrap_err();
    assert!(clash.contains("tipo hash"), "{clash}");
    assert_eq!(value(browse::value(&s, 0, &key("hash"), "0", 10).await.unwrap())["type"], "hash", "el hash sigue intacto");

    // Consola: con la ventana abierta salen las escrituras; las bloqueadas siguen sin salir.
    assert_eq!(console::run(&s, 0, "SET hyrax-test:str 'desde la consola'").await.unwrap().text, "OK");
    assert_eq!(console::run(&s, 0, "GET hyrax-test:str").await.unwrap().text, "\"desde la consola\"");
    assert!(console::run(&s, 0, "FLUSHDB").await.unwrap_err().contains("no se puede ejecutar"));
    s.set_writable(false);
    assert!(console::run(&s, 0, "DEL hyrax-test:str").await.unwrap_err().contains("solo lectura"));
    assert!(apply(&s, 0, &key("str"), &Mutation::Delete).await.unwrap_err().contains("solo lectura"));
    assert_eq!(console::run(&s, 0, "EXISTS hyrax-test:str").await.unwrap().text, "(integer) 1", "nada se borró en solo lectura");

    // Limpieza.
    s.set_writable(true);
    for k in &all {
        apply(&s, 0, k, &Mutation::Delete).await.unwrap();
    }
    assert!(all_keys(&s, 0, "hyrax-test:*", None, 100).await.is_empty());
}

#[tokio::test]
#[ignore = "necesita un Redis desechable y HYRAX_REDIS_WRITE_TEST=1"]
async fn create_rename_copy_bytes_and_binary_keys_work() {
    let s = writer();
    let key = |name: &str| format!("hyrax-test:{name}");
    let names = ["new-str", "new-hash", "new-list", "new-set", "new-zset", "new-stream", "ren-a", "ren-b", "cp-a", "cp-b", "bytes"];
    let binary_key: Vec<u8> = b"hyrax-test:bin\xff\x00key".iter().map(|&b| b).collect();
    let cleanup = || async {
        for n in names {
            let _ = apply(&s, 0, &key(n), &Mutation::Delete).await;
        }
        let _ = apply(&s, 0, &binary_key, &Mutation::Delete).await;
    };
    cleanup().await;

    let create = |kind: &str, name: Option<&str>, value: &str, seconds: Option<u64>| Mutation::Create {
        kind: kind.into(),
        name: name.map(str::to_string),
        value: value.into(),
        seconds,
    };
    // Cada tipo se crea con su primer elemento; la caducidad sale junto con la creación.
    apply(&s, 0, &key("new-str"), &create("string", None, "hola", Some(300))).await.unwrap();
    apply(&s, 0, &key("new-hash"), &create("hash", Some("f"), "v", None)).await.unwrap();
    apply(&s, 0, &key("new-list"), &create("list", None, "a", None)).await.unwrap();
    apply(&s, 0, &key("new-set"), &create("set", None, "m", None)).await.unwrap();
    apply(&s, 0, &key("new-zset"), &create("zset", Some("m"), "3.5", None)).await.unwrap();
    apply(&s, 0, &key("new-stream"), &create("stream", Some("campo"), "valor", None)).await.unwrap();
    for (name, kind) in [("new-str", "string"), ("new-hash", "hash"), ("new-list", "list"), ("new-set", "set"), ("new-zset", "zset"), ("new-stream", "stream")] {
        assert_eq!(browse::key_info(&s, 0, &key(name)).await.unwrap().kind, kind, "{name}");
    }
    let ttl = browse::key_info(&s, 0, &key("new-str")).await.unwrap().ttl_ms;
    assert!(ttl.is_some_and(|ms| ms > 250_000 && ms <= 300_000), "{ttl:?}");
    assert!(browse::key_info(&s, 0, &key("new-hash")).await.unwrap().ttl_ms.is_none());

    // Crear sobre una clave que existe no la pisa, sea del tipo que sea.
    let clash = apply(&s, 0, &key("new-hash"), &create("string", None, "x", None)).await.unwrap_err();
    assert!(clash.contains("ya existe"), "{clash}");
    assert_eq!(serde_json::to_value(browse::value(&s, 0, &key("new-hash"), "0", 10).await.unwrap()).unwrap()["type"], "hash");

    // Renombrar: el nombre viejo desaparece y la caducidad se conserva; sin `overwrite` no pisa.
    apply(&s, 0, &key("ren-a"), &create("string", None, "A", Some(500))).await.unwrap();
    apply(&s, 0, &key("ren-b"), &create("string", None, "B", None)).await.unwrap();
    let busy = apply(&s, 0, &key("ren-a"), &Mutation::Rename { to: key("ren-b"), overwrite: false }).await.unwrap_err();
    assert!(busy.contains("Ya existe"), "{busy}");
    let done = apply(&s, 0, &key("ren-a"), &Mutation::Rename { to: key("ren-b"), overwrite: true }).await.unwrap();
    assert_eq!(done.id.as_deref(), Some(key("ren-b").as_str()));
    assert!(browse::key_info(&s, 0, &key("ren-a")).await.unwrap_err().contains("ya no existe"));
    assert_eq!(serde_json::to_value(browse::value(&s, 0, &key("ren-b"), "0", 10).await.unwrap()).unwrap()["text"], "A");
    assert!(browse::key_info(&s, 0, &key("ren-b")).await.unwrap().ttl_ms.is_some());
    let missing = apply(&s, 0, &key("no-existe-xyz"), &Mutation::Rename { to: key("otro"), overwrite: false }).await.unwrap_err();
    assert!(missing.contains("Redis"), "{missing}");

    // Duplicar: el original sigue, la copia lleva lo mismo y la caducidad.
    apply(&s, 0, &key("cp-a"), &create("hash", Some("f"), "v", Some(400))).await.unwrap();
    apply(&s, 0, &key("cp-a"), &Mutation::Copy { to: key("cp-b"), overwrite: false }).await.unwrap();
    assert_eq!(serde_json::to_value(browse::value(&s, 0, &key("cp-b"), "0", 10).await.unwrap()).unwrap()["fields"][0]["value"], "v");
    assert!(browse::key_info(&s, 0, &key("cp-b")).await.unwrap().ttl_ms.is_some());
    assert!(browse::key_info(&s, 0, &key("cp-a")).await.is_ok());
    let again = apply(&s, 0, &key("cp-a"), &Mutation::Copy { to: key("cp-b"), overwrite: false }).await.unwrap_err();
    assert!(again.contains("Ya existe"), "{again}");
    apply(&s, 0, &key("cp-a"), &Mutation::Copy { to: key("cp-b"), overwrite: true }).await.unwrap();

    // Bytes que no son texto: se escriben tal cual y se ven como binarios, con su vista hexadecimal.
    apply(&s, 0, &key("bytes"), &Mutation::SetBytes { hex: "DE AD BE EF 00".into(), keep_ttl: false }).await.unwrap();
    let KeyValue::String { binary, bytes, hex, text, .. } = browse::value(&s, 0, &key("bytes"), "0", 10).await.unwrap() else { panic!() };
    assert!(binary && text.is_empty() && bytes == 5);
    assert_eq!(hex.as_deref(), Some("DE AD BE EF 00"));

    // Una clave cuyo nombre no es UTF-8: aparece en el recorrido con su hexadecimal y se puede leer, editar y borrar.
    apply(&s, 0, &binary_key, &Mutation::SetString { value: "secreto binario".into(), keep_ttl: false }).await.unwrap();
    let found = all_keys(&s, 0, "hyrax-test:bin*", None, 100).await;
    assert_eq!(found.len(), 1);
    assert!(found[0].lossy);
    let hex_key = found[0].hex.clone().expect("trae el hexadecimal del nombre");
    assert_eq!(super::hex_decode(&hex_key).unwrap(), binary_key);
    let by_hex = super::hex_decode(&hex_key).unwrap();
    assert_eq!(browse::key_info(&s, 0, &by_hex).await.unwrap().hex.as_deref(), Some(hex_key.as_str()));
    apply(&s, 0, &by_hex, &Mutation::SetString { value: "editado".into(), keep_ttl: false }).await.unwrap();
    assert_eq!(serde_json::to_value(browse::value(&s, 0, &by_hex, "0", 10).await.unwrap()).unwrap()["text"], "editado");
    assert_eq!(apply(&s, 0, &by_hex, &Mutation::Delete).await.unwrap().affected, 1);

    cleanup().await;
    assert!(all_keys(&s, 0, "hyrax-test:*", None, 100).await.is_empty());
}

/// Segundo servidor desechable con contraseña (`HYRAX_REDIS_AUTH_PORT`) y un usuario ACL de solo lectura `lector`.
fn session_on_auth_server(user: &str, password: &str) -> KvSession {
    let mut p: ConnectionProfile = serde_json::from_str(
        r#"{"id":"r","name":"r","host":"127.0.0.1","port":6379,"database":"","user":"","engine":"redis"}"#,
    )
    .unwrap();
    p.host = var("HYRAX_REDIS_TEST_HOST");
    p.port = var("HYRAX_REDIS_AUTH_PORT").parse().unwrap();
    p.user = user.to_string();
    p.password = password.to_string();
    session(&p).unwrap()
}

#[tokio::test]
#[ignore = "necesita el Redis desechable con contraseña (HYRAX_REDIS_AUTH_PORT)"]
async fn credentials_are_enforced_and_a_read_only_acl_user_is_the_real_barrier() {
    let secret = "contrasena-equivocada-XYZ";

    // Sin contraseña y con una equivocada: se rechaza, y el error no repite la contraseña.
    for (user, password) in [("", ""), ("", secret), ("lector", secret), ("nadie", secret)] {
        let error = version(&session_on_auth_server(user, password)).await.unwrap_err();
        assert!(!error.contains(secret), "{error}");
        assert!(error.contains("Redis"), "{error}");
    }
    let rejected = version(&session_on_auth_server("", secret)).await.unwrap_err();
    assert!(rejected.contains("rechazó") || rejected.contains("Error de Redis"), "{rejected}");

    // El usuario de solo lectura entra, ve y consulta.
    let reader = session_on_auth_server("lector", "lector-pw-desechable");
    assert!(version(&reader).await.unwrap().starts_with("Redis 7"));
    let keys = all_keys(&reader, 0, "*", None, 100).await;
    assert!(keys.iter().any(|k| k.key == "visible-para-lector"));
    assert_eq!(console::run(&reader, 0, "GET visible-para-lector").await.unwrap().text, "\"valor\"");
    let dbs = browse::databases(&reader).await.unwrap();
    assert_eq!(dbs.len(), 16, "sin permiso para CONFIG GET se usan las 16 bases de siempre");

    // La aplicación en solo lectura ni lo intenta; con la escritura habilitada el SERVIDOR lo rechaza: esa es la barrera real.
    assert!(apply(&reader, 0, "visible-para-lector", &Mutation::Delete).await.unwrap_err().contains("solo lectura"));
    reader.set_writable(true);
    let denied = apply(&reader, 0, "visible-para-lector", &Mutation::Delete).await.unwrap_err();
    assert!(denied.contains("ACL"), "{denied}");
    let denied = console::run(&reader, 0, "SET visible-para-lector otro").await.unwrap();
    assert!(denied.is_error && denied.text.contains("ACL"), "{}", denied.text);
    assert_eq!(console::run(&reader, 0, "GET visible-para-lector").await.unwrap().text, "\"valor\"", "el valor sigue intacto");

    // El administrador sí puede (y se limpia lo que se creó).
    let admin = session_on_auth_server("", "admin-pw-desechable");
    assert!(version(&admin).await.unwrap().starts_with("Redis 7"));
}

#[tokio::test]
#[ignore = "necesita un Redis desechable y HYRAX_REDIS_WRITE_TEST=1"]
async fn bulk_delete_previews_caps_confirms_and_only_touches_the_pattern() {
    use super::bulk;
    let s = writer();
    let db = 5;
    // 30 claves de texto, 5 hashes y una clave fuera del patrón.
    let mut pipe = redis::pipe();
    for i in 0..30 {
        pipe.cmd("SET").arg(format!("hyrax-test:bulk:s{i}")).arg("x").ignore();
    }
    for i in 0..5 {
        pipe.cmd("HSET").arg(format!("hyrax-test:bulk:h{i}")).arg("f").arg("v").ignore();
    }
    pipe.cmd("SET").arg("hyrax-test:other").arg("x").ignore();
    let _: () = s.run_pipeline(db, &pipe).await.unwrap();

    let preview = bulk::preview(&s, db, "hyrax-test:bulk:*", None).await.unwrap();
    assert_eq!((preview.count, preview.capped, preview.sample.len()), (35, false, 20));
    let only_hashes = bulk::preview(&s, db, "hyrax-test:bulk:*", Some("hash")).await.unwrap();
    assert_eq!(only_hashes.count, 5);
    // La vista previa no necesita escritura; los comodines solos no se aceptan.
    s.set_writable(false);
    assert!(bulk::preview(&s, db, "hyrax-test:bulk:*", None).await.is_ok());
    assert!(bulk::preview(&s, db, "*", None).await.is_err());

    // Sin escritura no se borra; con un número que no coincide tampoco; ni con 0.
    assert!(bulk::delete(&s, db, "hyrax-test:bulk:*", None, 35, None).await.unwrap_err().contains("solo lectura"));
    s.set_writable(true);
    let stale = bulk::delete(&s, db, "hyrax-test:bulk:*", None, 34, None).await.unwrap_err();
    assert!(stale.contains("cambiaron"), "{stale}");
    assert!(bulk::delete(&s, db, "hyrax-test:bulk:*", None, 0, None).await.is_err());
    assert_eq!(bulk::preview(&s, db, "hyrax-test:bulk:*", None).await.unwrap().count, 35, "nada se borró");

    // Borra solo los hashes (filtro por tipo); el resto sigue.
    assert_eq!(bulk::delete(&s, db, "hyrax-test:bulk:*", Some("hash"), 5, None).await.unwrap().deleted, 5);
    assert_eq!(bulk::preview(&s, db, "hyrax-test:bulk:*", None).await.unwrap().count, 30);

    // En producción el borrado en bloque no existe: ni con la confirmación correcta, y no se borra nada.
    let prod = KvSession { production: true, ..live() };
    prod.set_writable(true);
    for confirm in [None, Some("no"), Some("hyrax-test:bulk:* 30")] {
        let denied = bulk::delete(&prod, db, "hyrax-test:bulk:*", None, 30, confirm).await.unwrap_err();
        assert!(denied.contains("producción"), "{denied}");
    }
    assert_eq!(bulk::preview(&s, db, "hyrax-test:bulk:*", None).await.unwrap().count, 30, "nada se borró");
    assert_eq!(bulk::delete(&s, db, "hyrax-test:bulk:*", None, 30, None).await.unwrap().deleted, 30);

    // Lo que no coincidía con el patrón sigue ahí.
    let left: u64 = s.run(db, redis::cmd("EXISTS").arg("hyrax-test:other")).await.unwrap();
    assert_eq!(left, 1);
    let _: u64 = s.run(db, redis::cmd("UNLINK").arg("hyrax-test:other")).await.unwrap();

    // El tope: más de MAX_DELETE coincidencias se marcan y no se borran.
    let mut big = redis::pipe();
    for i in 0..(bulk::MAX_DELETE + 5) {
        big.cmd("SET").arg(format!("hyrax-test:big:{i}")).arg("1").ignore();
    }
    let _: () = s.run_pipeline(db, &big).await.unwrap();
    let capped = bulk::preview(&s, db, "hyrax-test:big:*", None).await.unwrap();
    assert!(capped.capped && capped.count == bulk::MAX_DELETE, "{capped:?}");
    assert!(bulk::delete(&s, db, "hyrax-test:big:*", None, bulk::MAX_DELETE, None).await.unwrap_err().contains("cambiaron"));
    // Se limpia por tandas de 10 000: afinando el patrón por la mitad, como lo haría una persona.
    assert_eq!(bulk::delete(&s, db, "hyrax-test:big:1*", None, bulk::preview(&s, db, "hyrax-test:big:1*", None).await.unwrap().count, None).await.is_ok(), true);
    loop {
        let p = bulk::preview(&s, db, "hyrax-test:big:*", None).await.unwrap();
        if p.count == 0 {
            break;
        }
        bulk::delete(&s, db, "hyrax-test:big:*", None, p.count, None).await.unwrap();
    }
}

#[tokio::test]
#[ignore = "necesita un Redis desechable"]
async fn command_help_reads_the_real_docs() {
    let s = live();
    let set = super::help::command_help(&s, 0, "set").await.unwrap();
    assert!(set.syntax.starts_with("SET key value"), "{}", set.syntax);
    assert!(set.syntax.contains("NX"), "{}", set.syntax);
    assert!(!set.summary.is_empty());
    assert!(super::help::command_help(&s, 0, "nocomando").await.is_err());
    assert!(super::help::command_help(&s, 0, "set; flushall").await.unwrap_err().contains("no es válido"));
}

#[tokio::test]
#[ignore = "necesita un Redis desechable"]
async fn the_server_panel_reads_info_clients_slowlog_and_samples_keys() {
    use super::admin;
    let s = live();
    let summary = admin::server_summary(&s).await.unwrap();
    assert!(summary.version.starts_with("Redis 7"), "{}", summary.version);
    assert!(summary.connected_clients >= 1 && summary.used_memory > 0 && summary.uptime_seconds < 10 * 24 * 3600);
    // Esta aplicación aparece en la lista de clientes y se reconoce (no se podrá cerrar desde el panel).
    let clients = admin::clients(&s).await.unwrap();
    assert!(!clients.is_empty());
    assert!(clients.iter().any(|c| c.is_self), "esta aplicación se anuncia como hyrax-studio y se reconoce");
    let slow = admin::slowlog(&s, 10).await.unwrap();
    assert!(slow.len() <= 10);
    let analysis = admin::analyze(&s, 0, 500).await.unwrap();
    assert!(analysis.sampled > 0 && analysis.total_bytes > 0 && !analysis.biggest.is_empty());
    assert!(analysis.biggest.windows(2).all(|w| w[0].bytes >= w[1].bytes), "ordenadas de mayor a menor");
    assert_eq!(analysis.by_kind.iter().map(|k| k.keys).sum::<u64>(), analysis.sampled);
}

#[tokio::test]
#[ignore = "necesita un Redis desechable y HYRAX_REDIS_WRITE_TEST=1"]
async fn stream_groups_are_created_read_acknowledged_and_removed_and_clients_are_killed_only_with_writing() {
    use super::admin;
    use super::streams;
    let s = writer();
    let db = 6;
    let key = "hyrax-test:stream";
    let _: u64 = s.run(db, redis::cmd("UNLINK").arg(key)).await.unwrap();
    for n in 0..3 {
        apply(&s, db, key, &Mutation::StreamAdd { fields: vec![("n".into(), n.to_string())] }).await.unwrap();
    }
    // Crear un grupo desde el principio y leer dos entradas con un consumidor (queda pendiente).
    apply(&s, db, key, &Mutation::StreamGroupCreate { group: "g1".into(), id: "0".into() }).await.unwrap();
    let _: redis::Value = s
        .run(db, redis::cmd("XREADGROUP").arg("GROUP").arg("g1").arg("c1").arg("COUNT").arg(2).arg("STREAMS").arg(key).arg(">"))
        .await
        .unwrap();
    let groups = streams::groups(&s, db, key.as_bytes()).await.unwrap();
    assert_eq!((groups.len(), groups[0].name.as_str(), groups[0].consumers, groups[0].pending), (1, "g1", 1, 2));
    let consumers = streams::consumers(&s, db, key.as_bytes(), "g1").await.unwrap();
    assert_eq!((consumers[0].name.as_str(), consumers[0].pending), ("c1", 2));
    let pending = streams::pending(&s, db, key.as_bytes(), "g1", 50).await.unwrap();
    assert_eq!(pending.len(), 2);
    assert!(pending.iter().all(|p| p.consumer == "c1" && p.deliveries == 1));
    // Confirmar una; queda una pendiente. Un grupo repetido y un id no válido se rechazan.
    let acked = apply(&s, db, key, &Mutation::StreamAck { group: "g1".into(), ids: vec![pending[0].id.clone()] }).await.unwrap();
    assert_eq!(acked.affected, 1);
    assert_eq!(streams::pending(&s, db, key.as_bytes(), "g1", 50).await.unwrap().len(), 1);
    assert!(apply(&s, db, key, &Mutation::StreamGroupCreate { group: "g1".into(), id: "0".into() }).await.is_err());
    assert!(apply(&s, db, key, &Mutation::StreamAck { group: "g1".into(), ids: vec!["x;y".into()] }).await.is_err());
    apply(&s, db, key, &Mutation::StreamGroupSetId { group: "g1".into(), id: "$".into() }).await.unwrap();
    apply(&s, db, key, &Mutation::StreamConsumerDelete { group: "g1".into(), consumer: "c1".into() }).await.unwrap();
    apply(&s, db, key, &Mutation::StreamGroupDestroy { group: "g1".into() }).await.unwrap();
    assert!(streams::groups(&s, db, key.as_bytes()).await.unwrap().is_empty());
    let _: u64 = s.run(db, redis::cmd("UNLINK").arg(key)).await.unwrap();

    // Cerrar un cliente: nunca esta aplicación y nunca en solo lectura.
    let mut other = redis::Client::open(format!("redis://{}:{}/", var("HYRAX_REDIS_TEST_HOST"), var("HYRAX_REDIS_TEST_PORT")))
        .unwrap()
        .get_multiplexed_async_connection()
        .await
        .unwrap();
    let _: String = redis::cmd("CLIENT").arg("SETNAME").arg("hyrax-test-victim").query_async(&mut other).await.unwrap();
    let list = admin::clients(&s).await.unwrap();
    let victim = list.iter().find(|c| c.name == "hyrax-test-victim").expect("el cliente de prueba aparece").id;
    let mine = list.iter().find(|c| c.is_self).map(|c| c.id).expect("esta aplicación aparece en la lista");
    s.set_writable(false);
    assert!(admin::kill_client(&s, victim).await.unwrap_err().contains("solo lectura"));
    s.set_writable(true);
    assert!(admin::kill_client(&s, mine).await.unwrap_err().contains("Hyrax Studio"));
    admin::kill_client(&s, victim).await.unwrap();
    assert!(admin::kill_client(&s, victim).await.unwrap_err().contains("ya no está"));
}

#[tokio::test]
#[ignore = "necesita un Redis desechable y HYRAX_REDIS_WRITE_TEST=1"]
async fn export_then_import_copies_every_type_including_binary_keys_and_expiry() {
    use super::transfer::{self, Mode};
    let s = writer();
    let (from, to) = (7, 8);
    let p = "hyrax-test:tr:";
    // Siembra una clave de cada tipo en la base 7 (con nombres binarios, valores con comillas y una caducidad).
    let mut seed = redis::pipe();
    seed.cmd("SET").arg(format!("{p}s")).arg("a \"b\"\nSET x y").ignore();
    seed.cmd("SET").arg(format!("{p}ttl")).arg("1").arg("PX").arg(600_000).ignore();
    seed.cmd("SET").arg([p.as_bytes(), &[0xFF, 0x00, b'k']].concat()).arg([0xDEu8, 0xAD].as_slice()).ignore();
    seed.cmd("HSET").arg(format!("{p}h")).arg("a").arg("1").arg("b").arg([0xFFu8].as_slice()).ignore();
    seed.cmd("RPUSH").arg(format!("{p}l")).arg("x").arg("y").arg("x").ignore();
    seed.cmd("SADD").arg(format!("{p}set")).arg("m1").arg("m2").ignore();
    seed.cmd("ZADD").arg(format!("{p}z")).arg(1.5).arg("a").arg("+inf").arg("top").ignore();
    seed.cmd("XADD").arg(format!("{p}x")).arg("1-1").arg("n").arg("1").ignore();
    seed.cmd("XADD").arg(format!("{p}x")).arg("2-1").arg("n").arg("2").arg("m").arg("z").ignore();
    let _: () = s.run_pipeline(from, &seed).await.unwrap();

    let out = transfer::export(&s, from, &format!("{p}*"), None).await.unwrap();
    assert_eq!((out.exported, out.truncated), (8, false), "{:?}", out.skipped);
    assert!(out.skipped.is_empty());

    // Vista previa en la base 8 (vacía): 8 válidas, ninguna existe.
    let preview = transfer::preview(&s, to, &out.json).await.unwrap();
    assert_eq!((preview.keys, preview.valid, preview.existing), (8, 8, 0), "{preview:?}");
    assert_eq!(preview.by_type.iter().map(|(_, n)| n).sum::<usize>(), 8);

    // Sin escritura no se importa nada.
    s.set_writable(false);
    assert!(transfer::import(&s, to, &out.json, Mode::Skip, None).await.unwrap_err().contains("solo lectura"));
    s.set_writable(true);
    let done = transfer::import(&s, to, &out.json, Mode::Skip, None).await.unwrap();
    assert_eq!((done.imported, done.skipped_existing), (8, 0));

    // Lo importado es idéntico: se exporta de nuevo y los valores coinciden (la caducidad cambia solo en milisegundos).
    let again = transfer::export(&s, to, &format!("{p}*"), None).await.unwrap();
    let a: transfer::Document = serde_json::from_str(&out.json).unwrap();
    let b: transfer::Document = serde_json::from_str(&again.json).unwrap();
    assert_eq!(a.keys.len(), b.keys.len());
    for (x, y) in a.keys.iter().zip(&b.keys) {
        assert_eq!((&x.key, &x.value), (&y.key, &y.value));
        assert_eq!(x.ttl_ms.is_some(), y.ttl_ms.is_some());
        if let (Some(t1), Some(t2)) = (x.ttl_ms, y.ttl_ms) {
            assert!(t2 <= t1 && t1 - t2 < 5000, "{t1} {t2}");
        }
    }

    // `skip` no pisa; `overwrite` sí. Cambia un valor en el destino y comprueba cada modo.
    let _: () = s.run(to, redis::cmd("SET").arg(format!("{p}s")).arg("cambiado")).await.unwrap();
    let skipped = transfer::import(&s, to, &out.json, Mode::Skip, None).await.unwrap();
    assert_eq!((skipped.imported, skipped.skipped_existing), (0, 8));
    let kept: String = s.run(to, redis::cmd("GET").arg(format!("{p}s"))).await.unwrap();
    assert_eq!(kept, "cambiado");
    let p2 = transfer::preview(&s, to, &out.json).await.unwrap();
    assert_eq!(p2.existing, 8);
    // Con overwrite una clave de otro tipo se reemplaza entera.
    let _: () = s.run(to, redis::cmd("DEL").arg(format!("{p}l"))).await.unwrap();
    let _: u64 = s.run(to, redis::cmd("SADD").arg(format!("{p}l")).arg("intruso")).await.unwrap();
    let over = transfer::import(&s, to, &out.json, Mode::Overwrite, None).await.unwrap();
    assert_eq!(over.imported, 8);
    let kind: String = s.run(to, redis::cmd("TYPE").arg(format!("{p}l"))).await.unwrap();
    assert_eq!(kind, "list");
    let restored: String = s.run(to, redis::cmd("GET").arg(format!("{p}s"))).await.unwrap();
    assert_eq!(restored, "a \"b\"\nSET x y");

    // En producción hay que escribir «importar N».
    let prod = KvSession { production: true, ..live() };
    prod.set_writable(true);
    assert!(transfer::import(&prod, to, &out.json, Mode::Skip, None).await.unwrap_err().contains("importar 8"));
    assert!(transfer::import(&prod, to, &out.json, Mode::Skip, Some("importar 8")).await.is_ok());

    // Un archivo ajeno se rechaza y no toca nada.
    assert!(transfer::import(&s, to, "{\"a\":1}", Mode::Skip, None).await.is_err());

    // Limpieza: solo las claves de prueba, por patrón.
    for db in [from, to] {
        let found = all_keys(&s, db, &format!("{p}*"), None, 100).await;
        for k in found {
            let raw = if let Some(h) = k.hex { hex_decode(&h).unwrap() } else { k.key.into_bytes() };
            let _: u64 = s.run(db, redis::cmd("UNLINK").arg(raw.as_slice())).await.unwrap();
        }
    }
}

/// Perfil hacia los Redis con TLS desechables: `HYRAX_REDIS_TLS_DIR` trae `ca.crt`, `client.crt` y `client.key`.
fn tls_profile(port_var: &str, mode: SslMode, ca: Option<&str>, client: bool) -> ConnectionProfile {
    let dir = var("HYRAX_REDIS_TLS_DIR");
    let mut p: ConnectionProfile = serde_json::from_str(
        r#"{"id":"r","name":"r","host":"localhost","port":1,"database":"","user":"","engine":"redis"}"#,
    )
    .unwrap();
    p.port = var(port_var).parse().unwrap();
    p.ssl_mode = mode;
    p.ca_cert_path = ca.map(|f| format!("{dir}/{f}"));
    if client {
        p.redis.client_cert_path = Some(format!("{dir}/client.crt"));
        p.redis.client_key_path = Some(format!("{dir}/client.key"));
    }
    p
}

#[tokio::test]
#[ignore = "necesita los Redis con TLS desechables (HYRAX_REDIS_TLS_PORT, HYRAX_REDIS_MTLS_PORT, HYRAX_REDIS_TLS_DIR)"]
async fn tls_is_verified_against_a_real_tls_server_and_refuses_what_it_should() {
    let ok = |p: ConnectionProfile| async move { test(&p).await };
    // Con la CA propia el certificado se verifica (localhost está en el SAN) y la conexión funciona.
    let v = ok(tls_profile("HYRAX_REDIS_TLS_PORT", SslMode::Verify, Some("ca.crt"), false)).await.unwrap();
    assert!(v.starts_with("Redis 7"), "{v}");
    // Sin la CA, las entidades de confianza del sistema no reconocen el certificado: se rechaza.
    let mut p = tls_profile("HYRAX_REDIS_TLS_PORT", SslMode::Verify, None, false);
    p.host = "127.0.0.1".to_string(); // una sola dirección: así el error que se ve es el del certificado, no el de otra dirección
    let untrusted = ok(p).await.unwrap_err();
    assert!(untrusted.contains("CA que lo firmó no es de confianza"), "{untrusted}");
    // Una CA que no firmó el certificado también se rechaza.
    let mut p = tls_profile("HYRAX_REDIS_TLS_PORT", SslMode::Verify, Some("client.crt"), false);
    p.host = "127.0.0.1".to_string();
    let wrong = ok(p).await.unwrap_err();
    assert!(wrong.contains("CA que lo firmó no es de confianza"), "{wrong}");
    // Un nombre que no está en el certificado se rechaza aunque la CA sea la buena (lo que protege de suplantaciones):
    // el tercer servidor tiene un certificado válido solo para «localhost» y aquí se entra por 127.0.0.1.
    let mut name_mismatch = tls_profile("HYRAX_REDIS_NAME_PORT", SslMode::Verify, Some("ca.crt"), false);
    name_mismatch.host = "127.0.0.1".to_string();
    let mismatch = ok(name_mismatch.clone()).await.unwrap_err();
    assert!(mismatch.contains("nombre con el que te conectas"), "{mismatch}");
    name_mismatch.host = "localhost".to_string();
    assert!(ok(name_mismatch).await.is_ok(), "con el nombre del certificado sí conecta");
    // «Cifrado sin verificar» conecta sin comprobar el certificado.
    assert!(ok(tls_profile("HYRAX_REDIS_TLS_PORT", SslMode::Require, None, false)).await.is_ok());
    // Sin cifrado contra un servidor que solo habla TLS falla con un mensaje de Redis, sin colgarse.
    let plain = ok(tls_profile("HYRAX_REDIS_TLS_PORT", SslMode::Disable, None, false)).await.unwrap_err();
    assert!(plain.contains("Redis"), "{plain}");
}

#[tokio::test]
#[ignore = "necesita los Redis con TLS desechables (HYRAX_REDIS_TLS_PORT, HYRAX_REDIS_MTLS_PORT, HYRAX_REDIS_TLS_DIR)"]
async fn mutual_tls_requires_the_client_certificate() {
    let run = |p: ConnectionProfile| async move { test(&p).await };
    // El servidor exige certificado de cliente: sin él se rechaza, con él funciona (verificando y sin verificar).
    let without = run(tls_profile("HYRAX_REDIS_MTLS_PORT", SslMode::Verify, Some("ca.crt"), false)).await.unwrap_err();
    assert!(without.contains("TLS mutuo"), "{without}");
    let with = run(tls_profile("HYRAX_REDIS_MTLS_PORT", SslMode::Verify, Some("ca.crt"), true)).await.unwrap();
    assert!(with.starts_with("Redis 7"), "{with}");
    assert!(run(tls_profile("HYRAX_REDIS_MTLS_PORT", SslMode::Require, None, true)).await.is_ok());
    // Un certificado de cliente de una CA ajena (el del propio servidor firmado por la misma CA no sirve de prueba):
    // se usa el certificado del servidor como «cliente» con la clave equivocada y se rechaza antes de conectar.
    let mut bad = tls_profile("HYRAX_REDIS_MTLS_PORT", SslMode::Verify, Some("ca.crt"), true);
    bad.redis.client_key_path = bad.ca_cert_path.clone();
    assert!(run(bad).await.is_err());
    // Un servidor con TLS simple acepta también a un cliente que presenta certificado.
    assert!(run(tls_profile("HYRAX_REDIS_TLS_PORT", SslMode::Verify, Some("ca.crt"), true)).await.is_ok());
}

#[tokio::test]
#[ignore = "necesita un Redis desechable y HYRAX_REDIS_WRITE_TEST=1"]
async fn pubsub_receives_messages_by_channel_and_pattern_and_stops_when_asked() {
    use super::pubsub;
    let s = writer();
    // Sin canales ni patrones no se suscribe; con un nombre válido sí.
    assert!(pubsub::subscribe(&s, &[], &[], 60).await.unwrap_err().contains("al menos un canal"));
    let one = pubsub::subscribe(&s, &["hyrax-test:chan".to_string()], &[], 60).await.unwrap();
    let pat = pubsub::subscribe(&s, &[], &["hyrax-test:p*".to_string()], 60).await.unwrap();
    assert_ne!(one.id, pat.id);

    // Publicar exige escritura; el recuento dice cuántos lo recibieron (cada suscripción tiene su conexión).
    s.set_writable(false);
    assert!(pubsub::publish(&s, 0, "hyrax-test:chan", "x").await.unwrap_err().contains("solo lectura"));
    s.set_writable(true);
    let receivers = pubsub::publish(&s, 0, "hyrax-test:chan", "hola \"mundo\"\nlínea 2").await.unwrap();
    assert_eq!(receivers, 1, "solo la suscripción por canal lo recibe");
    assert_eq!(pubsub::publish(&s, 0, "hyrax-test:pxyz", "por patrón").await.unwrap(), 1);
    assert_eq!(pubsub::publish(&s, 0, "hyrax-test:nadie", "a nadie").await.unwrap(), 0);

    // Los mensajes llegan por sondeo, con su canal, patrón y contenido.
    let mut got_one = None;
    let mut got_pat = None;
    for _ in 0..50 {
        let a = pubsub::poll(&s, one.id, 0).unwrap();
        let b = pubsub::poll(&s, pat.id, 0).unwrap();
        if !a.messages.is_empty() && !b.messages.is_empty() {
            got_one = Some(a);
            got_pat = Some(b);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let (a, b) = (got_one.expect("llegó el mensaje del canal"), got_pat.expect("llegó el mensaje del patrón"));
    assert_eq!((a.messages.len(), a.messages[0].channel.as_str(), a.messages[0].payload.as_str()), (1, "hyrax-test:chan", "hola \"mundo\"\nlínea 2"));
    assert_eq!(a.messages[0].pattern, None);
    assert_eq!((b.messages[0].channel.as_str(), b.messages[0].pattern.as_deref(), b.messages[0].payload.as_str()), ("hyrax-test:pxyz", Some("hyrax-test:p*"), "por patrón"));
    assert_eq!((a.ended.clone(), a.dropped, a.last_seq), (None, 0, 1));
    // Pedir desde el último visto no repite nada.
    assert!(pubsub::poll(&s, one.id, a.last_seq).unwrap().messages.is_empty());

    // Detener cierra la suscripción y la saca de la lista; ya no se puede consultar.
    pubsub::unsubscribe(&s, one.id).unwrap();
    assert!(pubsub::poll(&s, one.id, 0).unwrap_err().contains("ya no existe"));
    // La conexión se cierra en segundo plano: se da un margen a que el servidor lo note.
    let mut listeners = u64::MAX;
    for _ in 0..50 {
        listeners = pubsub::publish(&s, 0, "hyrax-test:chan", "otra").await.unwrap();
        if listeners == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(listeners, 0, "ya nadie escucha ese canal");
    pubsub::unsubscribe(&s, pat.id).unwrap();

    // Un límite de suscripciones evita dejar conexiones abiertas sin control.
    let mut ids = Vec::new();
    for i in 0..pubsub::MAX_SUBSCRIPTIONS {
        ids.push(pubsub::subscribe(&s, &[format!("hyrax-test:lim{i}")], &[], 60).await.unwrap().id);
    }
    assert!(pubsub::subscribe(&s, &["hyrax-test:extra".to_string()], &[], 60).await.unwrap_err().contains("suscripciones activas"));
    // Soltar la sesión detiene todas las suscripciones (sus conexiones se cierran).
    drop(s);
    let _ = ids;
}

#[tokio::test]
#[ignore = "necesita el Redis desechable con contraseña (HYRAX_REDIS_AUTH_PORT)"]
async fn pubsub_respects_the_channel_permissions_of_the_acl_user() {
    use super::pubsub;
    // El usuario de solo lectura no tiene canales permitidos: el servidor rechaza la suscripción y se dice por qué.
    let reader = session_on_auth_server("lector", "pruebas-lector");
    let denied = pubsub::subscribe(&reader, &["hyrax-test:chan".to_string()], &[], 60).await.unwrap_err();
    assert!(denied.contains("ACL") || denied.to_lowercase().contains("permission") || denied.contains("NOPERM"), "{denied}");
    // El usuario con permisos sobre todos los canales sí puede.
    let writer = session_on_auth_server("escritor", "pruebas-escritor");
    let sub = pubsub::subscribe(&writer, &["hyrax-test:chan".to_string()], &[], 60).await.unwrap();
    pubsub::unsubscribe(&writer, sub.id).unwrap();
}

#[tokio::test]
#[ignore = "necesita un Redis desechable y HYRAX_REDIS_WRITE_TEST=1"]
async fn hyperloglog_and_geo_keys_are_recognised_and_read() {
    let s = writer();
    let db = 9;
    let (hll, geo, plain) = ("hyrax-test:hll", "hyrax-test:geo", "hyrax-test:plain");
    let mut seed = redis::pipe();
    seed.cmd("PFADD").arg(hll).arg("a").arg("b").arg("c").arg("a").ignore();
    seed.cmd("GEOADD").arg(geo).arg(-3.7038).arg(40.4168).arg("madrid").arg(2.3522).arg(48.8566).arg("paris").ignore();
    seed.cmd("SET").arg(plain).arg("HYLL pero soy un texto normal").ignore();
    let _: () = s.run_pipeline(db, &seed).await.unwrap();

    // Un HyperLogLog trae su estimación; un texto cualquiera, aunque empiece por HYLL, no.
    match browse::value(&s, db, hll, "0", 10).await.unwrap() {
        KeyValue::String { hyperloglog, binary, .. } => assert_eq!((hyperloglog, binary), (Some(3), true)),
        other => panic!("{other:?}"),
    }
    match browse::value(&s, db, plain, "0", 10).await.unwrap() {
        KeyValue::String { hyperloglog, binary, .. } => assert_eq!((hyperloglog, binary), (None, false)),
        other => panic!("{other:?}"),
    }
    // Las coordenadas de un conjunto geo salen con GEOPOS; un miembro que no existe da None.
    let pos = browse::geo_positions(&s, db, geo, &["madrid".to_string(), "nadie".to_string(), "paris".to_string()]).await.unwrap();
    assert_eq!(pos.len(), 3);
    let madrid = pos[0].unwrap();
    assert!((madrid.lon + 3.7038).abs() < 0.001 && (madrid.lat - 40.4168).abs() < 0.001, "{madrid:?}");
    assert!(pos[1].is_none() && pos[2].is_some());
    // Un conjunto ordenado que no es geo no da coordenadas válidas (o el servidor lo dice), nunca datos inventados.
    let _: u64 = s.run(db, redis::cmd("ZADD").arg("hyrax-test:z").arg(5).arg("x")).await.unwrap();
    let not_geo = browse::geo_positions(&s, db, "hyrax-test:z", &["x".to_string()]).await;
    if let Ok(points) = not_geo {
        assert_eq!(points.len(), 1);
    }
    assert!(browse::geo_positions(&s, db, geo, &[]).await.is_err());
    for k in [hll, geo, plain, "hyrax-test:z"] {
        let _: u64 = s.run(db, redis::cmd("UNLINK").arg(k)).await.unwrap();
    }
}

/// Perfil de Redis por un túnel SSH hacia el sshd desechable (`HYRAX_SSH_PORT`, `HYRAX_SSH_USER`, `HYRAX_SSH_KEY`).
fn ssh_profile(target_port: u16, fingerprint: Option<&str>, mode: SslMode) -> ConnectionProfile {
    let mut p: ConnectionProfile = serde_json::from_str(
        r#"{"id":"r","name":"r","host":"127.0.0.1","port":6379,"database":"","user":"","engine":"redis"}"#,
    )
    .unwrap();
    p.port = target_port;
    p.ssl_mode = mode;
    p.ssh = serde_json::from_value(serde_json::json!({
        "enabled": true,
        "host": "127.0.0.1",
        "port": var("HYRAX_SSH_PORT").parse::<u16>().unwrap(),
        "user": var("HYRAX_SSH_USER"),
        "keyPath": var("HYRAX_SSH_KEY"),
        "fingerprint": fingerprint,
    }))
    .unwrap();
    p
}

#[tokio::test]
#[ignore = "necesita un sshd desechable (HYRAX_SSH_PORT, HYRAX_SSH_USER, HYRAX_SSH_KEY, HYRAX_SSH_FP) y los Redis de prueba"]
async fn redis_works_through_an_ssh_tunnel_and_pins_the_host_key() {
    let real_fp = var("HYRAX_SSH_FP");
    let plain = var("HYRAX_REDIS_TEST_PORT").parse::<u16>().unwrap();

    // Sin huella fijada, la primera vez se pide confirmarla (y se dice cuál es).
    let unknown = test(&ssh_profile(plain, None, SslMode::Disable)).await.unwrap_err();
    assert!(unknown.contains("HYRAX_SSH_UNKNOWN_KEY") && unknown.contains(&real_fp), "{unknown}");
    // Con otra huella fijada se rechaza como «cambió» (posible suplantación).
    let changed = test(&ssh_profile(plain, Some("SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), SslMode::Disable)).await.unwrap_err();
    assert!(changed.contains("HYRAX_SSH_CHANGED_KEY"), "{changed}");

    // Con la huella buena el túnel abre y Redis responde.
    let version = test(&ssh_profile(plain, Some(&real_fp), SslMode::Disable)).await.unwrap();
    assert!(version.starts_with("Redis 7"), "{version}");

    // La sesión completa funciona por el túnel (lectura y escritura) y al soltarla se cierra el puerto local.
    let profile = ssh_profile(plain, Some(&real_fp), SslMode::Disable);
    let s = open(&profile).await.unwrap();
    assert_eq!(s.label, "127.0.0.1:56379", "la etiqueta de producción es la del servidor real, no la del puerto local");
    let dbs = browse::databases(&s).await.unwrap();
    assert_eq!(dbs.len(), 16);
    s.set_writable(true);
    let key = "hyrax-test:ssh";
    apply(&s, 0, key, &Mutation::SetString { value: "por el túnel".into(), keep_ttl: false }).await.unwrap();
    let got: String = s.run(0, redis::cmd("GET").arg(key)).await.unwrap();
    assert_eq!(got, "por el túnel");
    apply(&s, 0, key, &Mutation::Delete).await.unwrap();
    // Pub/Sub también va por el túnel (su conexión aparte usa el mismo puerto local).
    let sub = super::pubsub::subscribe(&s, &["hyrax-test:sshchan".to_string()], &[], 30).await.unwrap();
    assert_eq!(super::pubsub::publish(&s, 0, "hyrax-test:sshchan", "x").await.unwrap(), 1);
    super::pubsub::unsubscribe(&s, sub.id).unwrap();
    drop(s);

    // Verificar el certificado TLS no se admite con túnel: se explica antes de abrir nada.
    let verify = test(&ssh_profile(plain, Some(&real_fp), SslMode::Verify)).await.unwrap_err();
    assert!(verify.contains("verificar el certificado"), "{verify}");
    // Cifrado sin verificar a través del túnel hacia el Redis con TLS funciona.
    if let Ok(tls_port) = std::env::var("HYRAX_REDIS_TLS_PORT") {
        let v = test(&ssh_profile(tls_port.parse().unwrap(), Some(&real_fp), SslMode::Require)).await.unwrap();
        assert!(v.starts_with("Redis 7"), "{v}");
    }
}

/// Sesión hacia el Redis Stack desechable (con los módulos JSON, TimeSeries, Bloom y Search).
fn stack() -> KvSession {
    let mut p: ConnectionProfile = serde_json::from_str(
        r#"{"id":"r","name":"r","host":"127.0.0.1","port":1,"database":"","user":"","engine":"redis"}"#,
    )
    .unwrap();
    p.port = var("HYRAX_REDIS_STACK_PORT").parse().unwrap();
    session(&p).unwrap()
}

#[tokio::test]
#[ignore = "necesita un Redis Stack desechable (HYRAX_REDIS_STACK_PORT) y HYRAX_REDIS_WRITE_TEST=1"]
async fn module_types_are_read_edited_and_searched_on_redis_stack() {
    use super::modules;
    assert_eq!(std::env::var("HYRAX_REDIS_WRITE_TEST").as_deref(), Ok("1"));
    let s = stack();
    let db = 0;
    let p = "hyrax-test:mod:";
    // Una ejecución anterior que falló a medias no debe impedir esta: se parte siempre de cero.
    s.set_writable(true);
    let _: Result<String, _> = s.run(db, &redis::cmd("FT.DROPINDEX").arg("hyrax-test-idx")).await;
    for k in ["doc", "ts", "bf", "tk", "d1", "d2"] {
        let _: u64 = s.run(db, redis::cmd("UNLINK").arg(format!("{p}{k}"))).await.unwrap();
    }
    s.set_writable(false);
    let mut seed = redis::pipe();
    seed.cmd("JSON.SET").arg(format!("{p}doc")).arg("$").arg(r#"{"name":"Ana","tags":["a","b"],"n":1}"#).ignore();
    seed.cmd("TS.CREATE").arg(format!("{p}ts")).arg("LABELS").arg("room").arg("kitchen").ignore();
    for (t, v) in [(1_700_000_000_000i64, 21.5), (1_700_000_060_000, 22.0), (1_700_000_120_000, 22.4)] {
        seed.cmd("TS.ADD").arg(format!("{p}ts")).arg(t).arg(v).ignore();
    }
    seed.cmd("BF.RESERVE").arg(format!("{p}bf")).arg(0.01).arg(1000).ignore();
    seed.cmd("BF.ADD").arg(format!("{p}bf")).arg("a").ignore();
    seed.cmd("TOPK.RESERVE").arg(format!("{p}tk")).arg(3).ignore();
    seed.cmd("TOPK.ADD").arg(format!("{p}tk")).arg("x").arg("x").arg("y").ignore();
    seed.cmd("HSET").arg(format!("{p}d1")).arg("title").arg("hola mundo").arg("price").arg(10).ignore();
    seed.cmd("HSET").arg(format!("{p}d2")).arg("title").arg("adiós mundo").arg("price").arg(20).ignore();
    let _: () = s.run_pipeline(db, &seed).await.unwrap();
    let _: Result<String, _> = s
        .run(db, &redis::cmd("FT.CREATE").arg("hyrax-test-idx").arg("ON").arg("HASH").arg("PREFIX").arg(1).arg(format!("{p}d")).arg("SCHEMA").arg("title").arg("TEXT").arg("price").arg("NUMERIC"))
        .await;

    // RedisJSON: el documento y el tipo de su raíz.
    match browse::value(&s, db, format!("{p}doc").as_str(), "0", 10).await.unwrap() {
        KeyValue::Json { text, root, truncated, .. } => {
            assert_eq!((root.as_str(), truncated), ("object", false));
            assert_eq!(serde_json::from_str::<serde_json::Value>(&text).unwrap()["tags"][1], "b");
        }
        other => panic!("{other:?}"),
    }
    // TimeSeries: total, etiquetas y las muestras más nuevas primero.
    match browse::value(&s, db, format!("{p}ts").as_str(), "0", 10).await.unwrap() {
        KeyValue::TimeSeries { info, samples, total } => {
            assert_eq!((total, samples.len()), (3, 3));
            assert_eq!((samples[0].ts, samples[0].value), (1_700_000_120_000, 22.4));
            assert_eq!(info.iter().find(|p| p.field == "labels").unwrap().value, "room=kitchen");
        }
        other => panic!("{other:?}"),
    }
    // Probabilísticos: Bloom con su capacidad y Top-K con los más frecuentes.
    match browse::value(&s, db, format!("{p}bf").as_str(), "0", 10).await.unwrap() {
        KeyValue::Probabilistic { name, info, .. } => {
            assert_eq!(name, "Bloom");
            assert_eq!(info.iter().find(|p| p.field == "Capacity").unwrap().value, "1000");
        }
        other => panic!("{other:?}"),
    }
    match browse::value(&s, db, format!("{p}tk").as_str(), "0", 10).await.unwrap() {
        KeyValue::Probabilistic { name, top, .. } => {
            assert_eq!(name, "Top-K");
            assert_eq!((top[0].field.as_str(), top[0].value.as_str()), ("x", "2"));
        }
        other => panic!("{other:?}"),
    }

    // Escribir JSON y series exige la escritura, valida y solo vale sobre claves de ese tipo.
    let doc = format!("{p}doc");
    assert!(apply(&s, db, doc.as_str(), &Mutation::JsonSet { json: "{}".into() }).await.unwrap_err().contains("solo lectura"));
    s.set_writable(true);
    assert!(apply(&s, db, doc.as_str(), &Mutation::JsonSet { json: "{no es json".into() }).await.unwrap_err().contains("JSON no es válido"));
    apply(&s, db, doc.as_str(), &Mutation::JsonSet { json: r#"{"name":"Luis"}"#.into() }).await.unwrap();
    match browse::value(&s, db, doc.as_str(), "0", 10).await.unwrap() {
        KeyValue::Json { text, .. } => assert!(text.contains("Luis") && !text.contains("Ana")),
        other => panic!("{other:?}"),
    }
    let wrong = apply(&s, db, format!("{p}bf").as_str(), &Mutation::JsonSet { json: "{}".into() }).await.unwrap_err();
    assert!(wrong.contains("no es de tipo ReJSON-RL"), "{wrong}");
    let ts_key = format!("{p}ts");
    let added = apply(&s, db, ts_key.as_str(), &Mutation::TsAdd { timestamp: Some(1_700_000_180_000), value: 23.0 }).await.unwrap();
    assert_eq!(added.id.as_deref(), Some("1700000180000"));
    assert!(apply(&s, db, ts_key.as_str(), &Mutation::TsAdd { timestamp: None, value: f64::NAN }).await.is_err());
    assert!(apply(&s, db, doc.as_str(), &Mutation::TsAdd { timestamp: None, value: 1.0 }).await.unwrap_err().contains("TSDB-TYPE"));
    match browse::value(&s, db, ts_key.as_str(), "0", 10).await.unwrap() {
        KeyValue::TimeSeries { total, samples, .. } => assert_eq!((total, samples[0].value), (4, 23.0)),
        other => panic!("{other:?}"),
    }

    // La consola deja leer con JSON.GET en solo lectura y rechaza JSON.SET.
    s.set_writable(false);
    let out = console::run(&s, db, &format!("JSON.GET {doc} $.name")).await.unwrap();
    assert!(!out.is_error && out.text.contains("Luis"), "{}", out.text);
    assert!(console::run(&s, db, &format!("JSON.SET {doc} $ {{}}")).await.unwrap_err().contains("solo lectura"));

    // RediSearch: el índice se lista con sus documentos, prefijos y campos, y se busca sin pegar texto en la orden.
    let indexes = modules::search_indexes(&s).await.unwrap();
    let idx = indexes.iter().find(|i| i.name == "hyrax-test-idx").expect("el índice de prueba");
    assert_eq!((idx.docs, idx.on.as_str()), (2, "HASH"));
    assert_eq!(idx.prefixes, vec![format!("{p}d")]);
    assert!(idx.attributes.iter().any(|a| a.starts_with("title") && a.contains("TEXT")), "{:?}", idx.attributes);
    let found = modules::search(&s, db, "hyrax-test-idx", "mundo", 10).await.unwrap();
    assert!(found.contains("hola mundo") && found.contains("adiós mundo"), "{found}");
    let one = modules::search(&s, db, "hyrax-test-idx", "@price:[15 25]", 10).await.unwrap();
    assert!(one.contains("adiós mundo") && !one.contains("hola mundo"), "{one}");
    assert!(modules::search(&s, db, "no-existe", "x", 10).await.is_err());
    assert!(modules::search(&s, db, "hyrax-test-idx", "  ", 10).await.is_err());

    // Limpieza (solo lo de la prueba).
    s.set_writable(true);
    let _: Result<String, _> = s.run(db, &redis::cmd("FT.DROPINDEX").arg("hyrax-test-idx")).await;
    for k in ["doc", "ts", "bf", "tk", "d1", "d2"] {
        let _: u64 = s.run(db, redis::cmd("UNLINK").arg(format!("{p}{k}"))).await.unwrap();
    }
}
