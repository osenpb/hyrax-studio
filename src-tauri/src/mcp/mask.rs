//! Enmascarado de lo que se le devuelve a la IA: columnas (y campos de documentos) cuyo nombre sugiere un secreto
//! salen como «oculto». Es una red de seguridad, no una garantía: se decide por el **nombre de la columna de
//! salida**, así que un alias (`SELECT password AS x`) o una columna con otro nombre que guarde un secreto sale tal cual.

use serde_json::Value;

use crate::models::ResultSet;

pub const HIDDEN: &str = "«oculto»";
/// Texto máximo de una celda; lo que pasa se corta.
pub const MAX_CELL_CHARS: usize = 2000;

const SENSITIVE: [&str; 17] = [
    "password", "passwd", "pwd", "secret", "token", "apikey", "api_key", "private_key", "privatekey", "hash", "salt", "card_number",
    "cardnumber", "cvv", "ssn", "dni", "credential",
];

pub fn is_sensitive(name: &str) -> bool {
    let lower = name.to_lowercase();
    SENSITIVE.iter().any(|s| lower.contains(s))
}

/// Oculta las columnas sensibles de un resultado y corta las celdas largas. Devuelve los nombres ocultados.
pub fn mask_result(set: &mut ResultSet) -> Vec<String> {
    let hidden: Vec<usize> = set.columns.iter().enumerate().filter(|(_, c)| is_sensitive(c)).map(|(i, _)| i).collect();
    for row in &mut set.rows {
        for (i, cell) in row.iter_mut().enumerate() {
            if let Some(text) = cell {
                if hidden.contains(&i) {
                    *text = HIDDEN.to_string();
                } else if let Some(masked) = mask_json_text(text) {
                    *text = masked;
                } else if text.chars().count() > MAX_CELL_CHARS {
                    *text = text.chars().take(MAX_CELL_CHARS).collect::<String>() + "…";
                }
            }
        }
    }
    hidden.into_iter().map(|i| set.columns[i].clone()).collect()
}

/// Para cuando se pidió ver los datos sensibles: solo se cortan las celdas largas. No oculta ninguna columna.
pub fn cut_cells(set: &mut ResultSet) -> Vec<String> {
    for text in set.rows.iter_mut().flatten().flatten() {
        if text.chars().count() > MAX_CELL_CHARS {
            *text = text.chars().take(MAX_CELL_CHARS).collect::<String>() + "…";
        }
    }
    Vec::new()
}

/// Oculta, en cualquier nivel de un documento JSON, los campos cuyo nombre es sensible. Devuelve cuántos ocultó.
pub fn mask_json(value: &mut Value) -> usize {
    match value {
        Value::Object(map) => {
            let mut count = 0;
            for (key, inner) in map.iter_mut() {
                if is_sensitive(key) && !inner.is_null() {
                    *inner = Value::String(HIDDEN.to_string());
                    count += 1;
                } else {
                    count += mask_json(inner);
                }
            }
            count
        }
        Value::Array(items) => items.iter_mut().map(mask_json).sum(),
        _ => 0,
    }
}

/// Si la celda es un JSON (por ejemplo `row_to_json(t)` o una columna `jsonb`), oculta sus campos sensibles.
/// Devuelve el texto nuevo solo si ocultó algo.
fn mask_json_text(text: &str) -> Option<String> {
    let trimmed = text.trim_start();
    if !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
        return None;
    }
    let mut value: Value = serde_json::from_str(text).ok()?;
    (mask_json(&mut value) > 0).then(|| value.to_string())
}

/// La primera palabra sensible que menciona el texto de una consulta (fuera de cadenas y comentarios), si hay.
/// Se rechaza la consulta entera: ocultar la salida no basta, porque `WHERE password LIKE 'a%'` deja deducir el valor.
pub fn mentions_sensitive(sql: &str) -> Option<String> {
    // `"password"` entre comillas es la misma columna: los nombres citados también se miran.
    crate::sqlscan::code_with_names(sql)
        .split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .find(|w| !w.is_empty() && is_sensitive(w))
        .map(str::to_string)
}

/// Lo mismo para un filtro, orden, proyección o pipeline de MongoDB escritos como JSON: se miran todas las palabras
/// del texto, también las de los valores, porque `"$password"` es una referencia a un campo.
pub fn mentions_sensitive_text(text: &str) -> Option<String> {
    json_words(text).into_iter().find(|w| is_sensitive(w))
}

/// Si el texto usa `$objectToArray`: convierte los nombres de campo en valores y el enmascarado, que va por nombre, no
/// los reconocería.
pub fn reshapes_field_names(text: &str) -> bool {
    json_words(text).iter().any(|w| w.eq_ignore_ascii_case("objectToArray"))
}

/// Las palabras de un texto JSON, tal cual y ya decodificado: `"password"` también es `password`.
fn json_words(text: &str) -> Vec<String> {
    fn strings(value: &Value, out: &mut String) {
        let mut add = |s: &str| {
            out.push(' ');
            out.push_str(s);
        };
        match value {
            Value::String(s) => add(s),
            Value::Array(items) => items.iter().for_each(|i| strings(i, out)),
            Value::Object(map) => {
                for (key, inner) in map {
                    out.push(' ');
                    out.push_str(key);
                    strings(inner, out);
                }
            }
            _ => {}
        }
    }
    let mut all = text.to_string();
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        strings(&value, &mut all);
    }
    all.split(|c: char| !(c.is_alphanumeric() || c == '_')).filter(|w| !w.is_empty()).map(str::to_string).collect()
}

/// Oculta los campos sensibles de un documento en JSON extendido y lo devuelve como valor.
pub fn masked_document(text: &str) -> (Value, usize) {
    let mut value: Value = serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.chars().take(MAX_CELL_CHARS).collect()));
    let count = mask_json(&mut value);
    (value, count)
}

/// Un documento tal cual, para cuando se pidió ver los datos sensibles.
pub fn plain_document(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.chars().take(MAX_CELL_CHARS).collect()))
}

/// Quita filas del final hasta que el JSON de las filas cabe en `max_bytes`. Devuelve si quitó alguna.
pub fn fit_rows(rows: &mut Vec<Vec<Option<String>>>, max_bytes: usize) -> bool {
    let mut cut = false;
    while !rows.is_empty() && serde_json::to_string(rows).map(|s| s.len()).unwrap_or(usize::MAX) > max_bytes {
        let keep = rows.len() / 2;
        rows.truncate(keep);
        cut = true;
    }
    cut
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recognises_secret_looking_names_in_any_case_and_style() {
        for name in ["password", "PASSWORD", "user_password_hash", "apiKey", "api_key", "access_token", "client_secret", "ssn", "DNI", "cvv", "salt", "creditCredential"] {
            assert!(is_sensitive(name), "{name}");
        }
        for name in ["id", "email", "name", "created_at", "total", "status", "title"] {
            assert!(!is_sensitive(name), "{name}");
        }
    }

    #[test]
    fn hides_sensitive_columns_and_cuts_long_cells() {
        let mut set = ResultSet {
            columns: vec!["id".into(), "password_hash".into(), "bio".into()],
            rows: vec![vec![Some("1".into()), Some("$2b$12$abc".into()), Some("x".repeat(MAX_CELL_CHARS + 50))], vec![Some("2".into()), None, None]],
            ..ResultSet::default()
        };
        let hidden = mask_result(&mut set);
        assert_eq!(hidden, vec!["password_hash".to_string()]);
        assert_eq!(set.rows[0][1].as_deref(), Some(HIDDEN));
        assert_eq!(set.rows[1][1], None, "un NULL no se disfraza");
        assert_eq!(set.rows[0][0].as_deref(), Some("1"));
        assert_eq!(set.rows[0][2].as_ref().unwrap().chars().count(), MAX_CELL_CHARS + 1);
        assert!(!serde_json::to_string(&set.rows).unwrap().contains("$2b$12$abc"));
    }

    #[test]
    fn hides_nested_document_fields_but_keeps_the_rest() {
        let mut doc = json!({ "name": "Ana", "auth": { "password": "p", "sessions": [{ "token": "t", "kind": "api" }] }, "apiKey": null, "list": [{ "secret": 1 }] });
        let count = mask_json(&mut doc);
        let text = doc.to_string();
        assert_eq!(count, 3, "{text}");
        assert!(text.contains("Ana") && text.contains("\"kind\":\"api\""));
        assert!(!text.contains("\"p\"") && !text.contains("\"t\""));
        assert!(text.contains(HIDDEN));
    }

    #[test]
    fn json_cells_are_masked_inside() {
        let mut set = ResultSet {
            columns: vec!["row_to_json".into()],
            rows: vec![vec![Some(r#"{"id":1,"password_hash":"abc","name":"Ana"}"#.into())], vec![Some("[1,2]".into())], vec![Some("{no json".into())]],
            ..ResultSet::default()
        };
        assert!(mask_result(&mut set).is_empty());
        let first = set.rows[0][0].clone().unwrap();
        assert!(!first.contains("abc") && first.contains("Ana") && first.contains(HIDDEN), "{first}");
        assert_eq!(set.rows[1][0].as_deref(), Some("[1,2]"));
        assert_eq!(set.rows[2][0].as_deref(), Some("{no json"));
    }

    #[test]
    fn queries_that_mention_a_secret_are_refused_but_strings_and_comments_are_not_read() {
        assert_eq!(mentions_sensitive("SELECT id FROM users WHERE password LIKE 'a%'").as_deref(), Some("password"));
        assert_eq!(mentions_sensitive("select api_key from t").as_deref(), Some("api_key"));
        assert!(mentions_sensitive("SELECT id, email FROM users").is_none());
        assert!(mentions_sensitive("SELECT 'password' AS label -- token
").is_none());
        assert!(mentions_sensitive("SELECT * FROM users").is_none(), "SELECT * se permite: sale enmascarado");
        assert_eq!(mentions_sensitive_text(r#"{"auth.token": {"$regex": "^a"}}"#).as_deref(), Some("token"));
        assert_eq!(mentions_sensitive_text(r#"[{"$project": {"x": "$password"}}]"#).as_deref(), Some("password"));
        assert!(mentions_sensitive_text(r#"{"status": "active"}"#).is_none());
    }

    #[test]
    fn a_secret_cannot_be_named_in_another_spelling() {
        assert_eq!(mentions_sensitive(r#"SELECT "password" AS x FROM users"#).as_deref(), Some("password"));
        assert_eq!(mentions_sensitive(r#"SELECT id FROM users WHERE u."Password_Hash" LIKE 'a%'"#).as_deref(), Some("Password_Hash"));
        assert_eq!(mentions_sensitive_text(r#"[{"$project": {"x": "$password"}}]"#).as_deref(), Some("password"));
        assert_eq!(mentions_sensitive_text(r#"{"token": 1}"#).as_deref(), Some("token"));
        assert!(reshapes_field_names(r#"[{"$project": {"x": {"$objectToArray": "$$ROOT"}}}]"#));
        assert!(reshapes_field_names(r#"[{"$project": {"x": {"$objectToArray": "$$ROOT"}}}]"#));
        assert!(!reshapes_field_names(r#"[{"$match": {"status": "active"}}]"#));
    }

    #[test]
    fn fitting_rows_keeps_what_fits() {
        let mut rows: Vec<Vec<Option<String>>> = (0..100).map(|i| vec![Some(format!("{i:0>50}"))]).collect();
        assert!(fit_rows(&mut rows, 1000));
        assert!(serde_json::to_string(&rows).unwrap().len() <= 1000 && !rows.is_empty());
        let mut small = vec![vec![Some("a".to_string())]];
        assert!(!fit_rows(&mut small, 1000));
    }
}
