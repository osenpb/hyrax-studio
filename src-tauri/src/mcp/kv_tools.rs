//! Las herramientas de Redis para la IA. Solo leen, y no hay forma de pedir una orden: cada herramienta arma sus
//! propias órdenes fijas (`SCAN`, `TYPE`, `PTTL`, `GET`…), así que lo que escriba la IA nunca llega al servidor como
//! orden. Lo único que viene de ella son nombres de clave, patrones y números.
//!
//! Enmascarado (red de seguridad, como en las otras bases): una clave cuyo **nombre** parece de un secreto sale como
//! «oculto» en los listados y no se puede abrir; un patrón que nombre un secreto se rechaza (si no, `token:a*` permitiría
//! deducir el valor); los campos de un hash o de un stream con nombre sensible y los campos sensibles dentro de un JSON
//! salen ocultos. Un secreto guardado en una clave con un nombre inocente no se detecta.

use serde_json::{json, Value};

use super::mask::{self, HIDDEN, MAX_CELL_CHARS};
use crate::kv::browse::{self, KeyValue};
use crate::kv::KvSession;

pub const TOOLS: [&str; 4] = ["list_redis_databases", "scan_keys", "key_info", "get_key"];

/// Claves por página y elementos por lectura, como mucho.
const MAX_PAGE: u32 = 200;
const DEFAULT_PAGE: u32 = 50;
/// Una clave de este largo ya no es un nombre: se corta.
const MAX_KEY_SHOWN: usize = 512;
/// Texto máximo de un valor de tipo texto o JSON.
const MAX_TEXT_CHARS: usize = 20_000;
/// Bases numeradas que se aceptan (Redis trae 16; hay servidores configurados con más).
const MAX_DB: i64 = 1023;

pub fn is_tool(tool: &str) -> bool {
    TOOLS.contains(&tool)
}

/// Lo que va a la auditoría: el patrón o la clave pedidos.
pub fn audit_text(tool: &str, args: &Value) -> Option<String> {
    let name = match tool {
        "scan_keys" => "pattern",
        "key_info" | "get_key" => "key",
        _ => return None,
    };
    args.get(name).and_then(Value::as_str).map(|s| s.chars().take(MAX_KEY_SHOWN).collect()).filter(|s: &String| !s.is_empty())
}

fn database(args: &Value, default: i64) -> Result<i64, String> {
    match args.get("database") {
        None | Some(Value::Null) => Ok(default),
        Some(v) => v.as_i64().filter(|n| (0..=MAX_DB).contains(n)).ok_or_else(|| format!("El número de base debe estar entre 0 y {MAX_DB}.")),
    }
}

fn page_size(args: &Value) -> u32 {
    args.get("count").and_then(Value::as_u64).map_or(DEFAULT_PAGE, |n| n.clamp(1, u64::from(MAX_PAGE)) as u32)
}

fn sensitive_error(word: &str) -> String {
    format!("La consulta menciona «{word}», que parece un dato sensible: la IA no puede consultarlo.")
}

fn key_arg(args: &Value, reveal: bool) -> Result<&str, String> {
    let key = args.get("key").and_then(Value::as_str).filter(|k| !k.is_empty()).ok_or("Falta el argumento «key».")?;
    if key.len() > 4096 {
        return Err("El nombre de la clave es demasiado largo.".to_string());
    }
    if let Some(word) = mask::mentions_sensitive_text(key).filter(|_| !reveal) {
        return Err(sensitive_error(&word));
    }
    Ok(key)
}

fn cut(text: &str, max: usize) -> (String, bool) {
    if text.chars().count() > max {
        (text.chars().take(max).collect::<String>() + "…", true)
    } else {
        (text.to_string(), false)
    }
}

/// Un texto que puede ser JSON: se ocultan sus campos sensibles (y se cuentan); si no lo es, se corta.
fn clean_counted(text: &str) -> (String, usize) {
    let trimmed = text.trim_start();
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        if let Ok(mut value) = serde_json::from_str::<Value>(text) {
            let count = mask::mask_json(&mut value);
            return (cut(&value.to_string(), MAX_TEXT_CHARS).0, count);
        }
    }
    (cut(text, MAX_TEXT_CHARS).0, 0)
}

fn clean_text(text: &str) -> String {
    clean_counted(text).0
}

fn clean_pairs(pairs: &mut Value) -> usize {
    let mut hidden = 0;
    for pair in pairs.as_array_mut().into_iter().flatten() {
        let sensitive = pair.get("field").and_then(Value::as_str).is_some_and(mask::is_sensitive);
        if let Some(value) = pair.get_mut("value") {
            if sensitive {
                *value = Value::String(HIDDEN.to_string());
                hidden += 1;
            } else if let Some(text) = value.as_str() {
                *value = Value::String(clean_text(text));
            }
        }
    }
    hidden
}

fn clean_texts(items: &mut Value) {
    for item in items.as_array_mut().into_iter().flatten() {
        if let Some(text) = item.as_str() {
            *item = Value::String(clean_text(text));
        }
    }
}

/// Pasa el valor de una clave por el enmascarado. Devuelve el valor para la IA y cuántos campos se ocultaron.
pub fn masked_value(value: KeyValue) -> Result<(Value, usize), String> {
    let mut v = serde_json::to_value(value).map_err(|e| e.to_string())?;
    let mut hidden = 0;
    let kind = v.get("type").and_then(Value::as_str).unwrap_or("").to_string();
    match kind.as_str() {
        "string" => {
            // La vista hexadecimal enseñaría los mismos bytes que el enmascarado acaba de ocultar.
            if let Some(obj) = v.as_object_mut() {
                obj.remove("hex");
            }
            if let Some(text) = v.get("text").and_then(Value::as_str).map(str::to_string) {
                let (shown, count) = clean_counted(&text);
                hidden += count;
                v["text"] = Value::String(shown);
            }
        }
        "json" => {
            if let Some(text) = v.get("text").and_then(Value::as_str).map(str::to_string) {
                let (shown, count) = clean_counted(&text);
                hidden += count;
                v["text"] = Value::String(shown);
            }
        }
        "hash" => hidden += clean_pairs(&mut v["fields"]),
        "stream" => {
            for entry in v["entries"].as_array_mut().into_iter().flatten() {
                hidden += clean_pairs(&mut entry["fields"]);
            }
        }
        "list" => clean_texts(&mut v["items"]),
        "set" => clean_texts(&mut v["members"]),
        "zset" => {
            for member in v["members"].as_array_mut().into_iter().flatten() {
                if let Some(text) = member.get("member").and_then(Value::as_str).map(str::to_string) {
                    member["member"] = Value::String(clean_text(&text));
                }
            }
        }
        _ => {}
    }
    Ok((v, hidden))
}

/// El valor tal cual, para cuando se pidió ver los datos sensibles: solo se cortan los textos largos.
fn plain_value(value: KeyValue) -> Result<(Value, usize), String> {
    let mut v = serde_json::to_value(value).map_err(|e| e.to_string())?;
    if let Some(obj) = v.as_object_mut() {
        obj.remove("hex");
    }
    cut_strings(&mut v);
    Ok((v, 0))
}

fn cut_strings(value: &mut Value) {
    match value {
        Value::String(text) => *text = cut(text, MAX_TEXT_CHARS).0,
        Value::Array(items) => items.iter_mut().for_each(cut_strings),
        Value::Object(map) => map.values_mut().for_each(cut_strings),
        _ => {}
    }
}

/// El nombre de una clave tal como se le muestra a la IA, o `None` si hay que ocultarlo.
fn shown_key(key: &str, reveal: bool) -> Option<String> {
    if mask::is_sensitive(key) && !reveal {
        None
    } else {
        Some(cut(key, MAX_KEY_SHOWN).0)
    }
}

pub async fn run(session: &KvSession, tool: &str, args: &Value, reveal: bool) -> Result<(Value, Option<u64>), String> {
    let db = database(args, session.default_db)?;
    match tool {
        "list_redis_databases" => {
            // Un usuario de solo lectura suele no tener `INFO`: entonces solo se puede contar la base por omisión.
            let (used, note) = match browse::databases(session).await {
                Ok(all) => (all.into_iter().filter(|d| d.keys > 0).collect::<Vec<_>>(), None),
                Err(_) => {
                    let keys: u64 = session.run(session.default_db, &redis::cmd("DBSIZE")).await?;
                    let only = vec![browse::DbInfo { index: session.default_db as u32, keys }];
                    (only, Some("La cuenta no puede leer INFO: solo se cuenta la base por omisión. Pide una base con el argumento database."))
                }
            };
            let n = used.len() as u64;
            Ok((json!({ "databases": used, "default": session.default_db, "note": note }), Some(n)))
        }
        "scan_keys" => {
            let pattern = args.get("pattern").and_then(Value::as_str).unwrap_or("").trim();
            if let Some(word) = mask::mentions_sensitive_text(pattern).filter(|_| !reveal) {
                return Err(sensitive_error(&word));
            }
            let cursor = match args.get("cursor") {
                None | Some(Value::Null) => "0".to_string(),
                Some(Value::String(s)) => s.clone(),
                Some(other) => other.to_string(),
            };
            let kind = args.get("type").and_then(Value::as_str).filter(|t| !t.is_empty());
            let page = browse::scan(session, db, &cursor, pattern, page_size(args), kind).await?;
            let (mut hidden, mut skipped) = (0u64, 0u64);
            let mut keys = Vec::new();
            for item in page.keys {
                if item.lossy {
                    skipped += 1;
                    continue;
                }
                match shown_key(&item.key, reveal) {
                    Some(name) => keys.push(json!({ "key": name, "type": item.kind, "ttlMs": item.ttl_ms })),
                    None => hidden += 1,
                }
            }
            let n = keys.len() as u64;
            // Un cursor «0» es el final. La página puede traer pocas claves (o ninguna) y aun así quedar más.
            Ok((json!({ "cursor": page.cursor, "done": page.cursor == "0", "keys": keys, "hiddenKeys": hidden, "skippedNonText": skipped }), Some(n)))
        }
        "key_info" => {
            let key = key_arg(args, reveal)?;
            let info = browse::key_info(session, db, key).await?;
            Ok((json!({ "key": info.key, "type": info.kind, "ttlMs": info.ttl_ms, "length": info.length, "memoryBytes": info.memory, "encoding": info.encoding }), Some(1)))
        }
        "get_key" => {
            let key = key_arg(args, reveal)?;
            let position = match args.get("position") {
                None | Some(Value::Null) => "0".to_string(),
                Some(Value::String(s)) => s.clone(),
                Some(other) => other.to_string(),
            };
            let value = browse::value(session, db, key, &position, page_size(args)).await?;
            let (mut shown, hidden) = if reveal { plain_value(value)? } else { masked_value(value)? };
            if let Some(obj) = shown.as_object_mut() {
                obj.insert("maskedFields".to_string(), json!(hidden));
            }
            Ok((shown, Some(1)))
        }
        _ => Err("Herramienta desconocida.".to_string()),
    }
}

/// Lo que se muestra de una celda larga: reutiliza el tope de las demás bases como mínimo.
const _: () = assert!(MAX_TEXT_CHARS >= MAX_CELL_CHARS);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kv::browse::{Pair, Scored, StreamEntry};

    fn pair(field: &str, value: &str) -> Pair {
        Pair { field: field.into(), value: value.into() }
    }

    #[test]
    fn knows_exactly_its_tools() {
        for tool in ["list_redis_databases", "scan_keys", "key_info", "get_key"] {
            assert!(is_tool(tool), "{tool}");
        }
        for tool in ["set", "del", "flushall", "eval", "execute", "run_command", "keys", "config", "get", ""] {
            assert!(!is_tool(tool), "{tool}");
        }
    }

    #[test]
    fn hash_fields_with_a_secret_name_are_hidden_and_json_values_are_masked_inside() {
        let value = KeyValue::Hash {
            fields: vec![pair("email", "a@b.c"), pair("password_hash", "$2b$abc"), pair("profile", r#"{"name":"Ana","api_key":"k1"}"#)],
            cursor: "0".into(),
            total: 3,
        };
        let (v, hidden) = masked_value(value).unwrap();
        let text = v.to_string();
        assert_eq!(hidden, 1);
        assert!(text.contains("a@b.c") && text.contains("Ana"));
        assert!(!text.contains("$2b$abc") && !text.contains("k1"), "{text}");
    }

    #[test]
    fn a_string_that_is_json_is_masked_and_its_hex_view_is_dropped() {
        let raw = r#"{"user":"ana","token":"zzz"}"#;
        let value = KeyValue::String { text: raw.into(), bytes: raw.len() as u64, binary: false, truncated: false, hex: Some("7B 22".into()), hyperloglog: None };
        let (v, _) = masked_value(value).unwrap();
        let text = v.to_string();
        assert!(!text.contains("zzz") && text.contains("ana") && text.contains(HIDDEN), "{text}");
        assert!(v.get("hex").is_none(), "el hexadecimal enseñaría los bytes ocultados");
    }

    #[test]
    fn json_module_values_stream_entries_and_lists_are_masked() {
        let json_value = KeyValue::Json { text: r#"{"a":{"password":"p1"},"b":1}"#.into(), bytes: 30, truncated: false, root: "object".into() };
        let (v, hidden) = masked_value(json_value).unwrap();
        assert_eq!(hidden, 1);
        assert!(!v.to_string().contains("p1"));

        let stream = KeyValue::Stream { entries: vec![StreamEntry { id: "1-1".into(), fields: vec![pair("secret", "s1"), pair("kind", "login")] }], total: 1, next_before: None };
        let (v, hidden) = masked_value(stream).unwrap();
        assert_eq!(hidden, 1);
        assert!(!v.to_string().contains("s1") && v.to_string().contains("login"));

        let list = KeyValue::List { items: vec![r#"{"token":"t9"}"#.into(), "plain".into()], start: 0, total: 2 };
        let (v, _) = masked_value(list).unwrap();
        assert!(!v.to_string().contains("t9") && v.to_string().contains("plain"));

        let zset = KeyValue::Zset { members: vec![Scored { member: r#"{"password":"z"}"#.into(), score: 1.0 }], start: 0, total: 1 };
        assert!(!masked_value(zset).unwrap().0.to_string().contains("\"z\""));
    }

    #[test]
    fn long_texts_are_cut() {
        let value = KeyValue::String { text: "x".repeat(MAX_TEXT_CHARS * 2), bytes: 1, binary: false, truncated: false, hex: None, hyperloglog: None };
        let (v, _) = masked_value(value).unwrap();
        assert_eq!(v["text"].as_str().unwrap().chars().count(), MAX_TEXT_CHARS + 1);
    }

    #[test]
    fn keys_named_like_secrets_are_hidden_and_cannot_be_asked_for() {
        assert_eq!(shown_key("user:1", false).as_deref(), Some("user:1"));
        assert_eq!(shown_key("reset_token:abc123", false), None);
        assert_eq!(shown_key(&"k".repeat(900), false).unwrap().chars().count(), MAX_KEY_SHOWN + 1);
        assert!(key_arg(&json!({ "key": "session:token:9" }), false).is_err());
        assert!(key_arg(&json!({ "key": "user:1" }), false).is_ok());
        assert!(key_arg(&json!({ "key": "" }), false).is_err() && key_arg(&json!({}), false).is_err());
    }

    #[test]
    fn databases_pages_and_numbers_are_bounded() {
        assert_eq!(database(&json!({}), 3).unwrap(), 3);
        assert_eq!(database(&json!({ "database": 5 }), 0).unwrap(), 5);
        assert!(database(&json!({ "database": -1 }), 0).is_err() && database(&json!({ "database": 5000 }), 0).is_err() && database(&json!({ "database": "x" }), 0).is_err());
        assert_eq!(page_size(&json!({})), DEFAULT_PAGE);
        assert_eq!(page_size(&json!({ "count": 99999 })), MAX_PAGE);
        assert_eq!(page_size(&json!({ "count": 0 })), 1);
    }

    #[test]
    fn the_audit_records_the_pattern_or_the_key() {
        assert_eq!(audit_text("scan_keys", &json!({ "pattern": "user:*" })).as_deref(), Some("user:*"));
        assert_eq!(audit_text("get_key", &json!({ "key": "user:1" })).as_deref(), Some("user:1"));
        assert_eq!(audit_text("list_redis_databases", &json!({})), None);
        assert_eq!(audit_text("scan_keys", &json!({ "pattern": "" })), None);
    }
}
