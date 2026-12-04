pub fn code_only(sql: &str) -> String {
    blank(sql, false)
}

/// Como `code_only`, pero conserva el contenido de los identificadores entre comillas dobles: `"pg_read_file"(…)` llama
/// a la misma función y `"password"` es la misma columna. Es lo que hay que mirar para decidir **qué se nombra**.
pub fn code_with_names(sql: &str) -> String {
    blank(sql, true)
}

/// Los caracteres con los que PostgreSQL forma un nombre sin comillas: cualquiera fuera de ASCII también cuenta.
fn starts_name(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_' || !c.is_ascii()
}

fn continues_name(c: char) -> bool {
    starts_name(c) || c.is_ascii_digit() || c == '$'
}

fn blank(sql: &str, keep_names: bool) -> String {
    let chars: Vec<char> = sql.chars().collect();
    let mut out = String::with_capacity(sql.len());
    let mut i = 0;
    let n = chars.len();

    while i < n {
        let c = chars[i];
        let next = chars.get(i + 1).copied();

        if c == '-' && next == Some('-') {
            while i < n && chars[i] != '\n' {
                out.push(' ');
                i += 1;
            }
            continue;
        }

        if c == '/' && next == Some('*') {
            let mut depth = 0usize;
            while i < n {
                if chars[i] == '/' && chars.get(i + 1) == Some(&'*') {
                    depth += 1;
                    out.push_str("  ");
                    i += 2;
                } else if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
                    depth -= 1;
                    out.push_str("  ");
                    i += 2;
                    if depth == 0 {
                        break;
                    }
                } else {
                    out.push(if chars[i] == '\n' { '\n' } else { ' ' });
                    i += 1;
                }
            }
            continue;
        }

        if c == '\'' || c == '"' {
            let escapes = c == '\''
                && i > 0
                && matches!(chars[i - 1], 'e' | 'E')
                && (i < 2 || !continues_name(chars[i - 2]));
            out.push(c);
            i += 1;
            while i < n {
                if escapes && chars[i] == '\\' {
                    out.push_str("  ");
                    i += 2;
                    continue;
                }
                if chars[i] == c {
                    if chars.get(i + 1) == Some(&c) {
                        out.push_str("  ");
                        i += 2;
                        continue;
                    }
                    break;
                }
                out.push(if chars[i] == '\n' || (keep_names && c == '"') { chars[i] } else { ' ' });
                i += 1;
            }
            if i < n {
                out.push(c);
                i += 1;
            }
            continue;
        }

        // Un nombre se toma entero: los `$` que lleve dentro (`x$$$`) no abren una cadena.
        if starts_name(c) {
            while i < n && continues_name(chars[i]) {
                out.push(chars[i]);
                i += 1;
            }
            continue;
        }

        if c == '$' {
            let mut j = i + 1;
            while j < n && (chars[j].is_alphanumeric() || chars[j] == '_') {
                j += 1;
            }
            // Una etiqueta no puede empezar por un dígito: `$1$` no abre una cadena.
            let digit_tag = chars.get(i + 1).is_some_and(|c| c.is_ascii_digit());
            if !digit_tag && j < n && chars[j] == '$' {
                let tag: String = chars[i..=j].iter().collect();
                let tag_chars: Vec<char> = tag.chars().collect();
                let mut k = j + 1;
                let mut closed = false;
                while k + tag_chars.len() <= n {
                    if chars[k..k + tag_chars.len()] == tag_chars[..] {
                        closed = true;
                        break;
                    }
                    k += 1;
                }
                let end = if closed { k + tag_chars.len() } else { n };
                for ch in &chars[i..end] {
                    out.push(if *ch == '\n' { '\n' } else { ' ' });
                }
                i = end;
                continue;
            }
        }

        out.push(c);
        i += 1;
    }
    out
}

pub fn statements(sql: &str) -> Vec<String> {
    code_only(sql)
        .split(';')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn first_word(statement: &str) -> String {
    statement
        .split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .find(|w| !w.is_empty())
        .unwrap_or("")
        .to_lowercase()
}

/// Cuántas sentencias hay (ignorando comentarios, cadenas y bloques `$$`).
pub fn statement_count(sql: &str) -> usize {
    statements(sql).len()
}

/// La primera palabra de la primera sentencia, en minúsculas.
pub fn first_keyword(sql: &str) -> String {
    statements(sql).first().map(|s| first_word(s)).unwrap_or_default()
}

/// La primera de `names` que aparece como palabra suelta en el código (no en cadenas ni comentarios), o `None`.
pub fn mentions_any(sql: &str, names: &[&str]) -> Option<String> {
    let code = code_with_names(sql).to_lowercase();
    code.split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty())
        .find_map(|w| names.iter().find(|n| **n == w).map(|n| n.to_string()))
}

pub fn transaction_control(sql: &str) -> Option<String> {
    const CONTROL: [&str; 8] = ["begin", "start", "commit", "end", "rollback", "abort", "savepoint", "release"];
    for statement in statements(sql) {
        let word = first_word(&statement);
        if CONTROL.contains(&word.as_str()) {
            return Some(word.to_uppercase());
        }
        if word == "prepare" && statement.to_lowercase().contains("transaction") {
            return Some("PREPARE TRANSACTION".to_string());
        }
    }
    None
}

/// La primera sentencia destructiva del texto (DROP, TRUNCATE, DELETE, ALTER ... DROP, o un DELETE dentro de un WITH,
/// un MERGE o un EXPLAIN), o `None`. Ignora comentarios, cadenas y bloques `$$`; no ve lo que ocurre dentro de funciones
/// ni de `DO`, así que no es una barrera completa: complementa a los permisos de la base.
pub fn destructive(sql: &str) -> Option<String> {
    for statement in statements(sql) {
        let words: Vec<String> = statement
            .split(|c: char| !(c.is_alphanumeric() || c == '_'))
            .filter(|w| !w.is_empty())
            .map(|w| w.to_lowercase())
            .collect();
        let first = words.first().map(String::as_str).unwrap_or("");
        let has = |w: &str| words.iter().any(|x| x == w);
        match first {
            "drop" => return Some("DROP".to_string()),
            "truncate" => return Some("TRUNCATE".to_string()),
            "delete" => return Some("DELETE".to_string()),
            "alter" if has("drop") => return Some("ALTER ... DROP".to_string()),
            "explain" if has("drop") => return Some("DROP".to_string()),
            "explain" if has("truncate") => return Some("TRUNCATE".to_string()),
            _ => {}
        }
        if words.windows(2).any(|w| (w[0] == "delete" && w[1] == "from") || (w[0] == "then" && w[1] == "delete")) {
            return Some("DELETE".to_string());
        }
    }
    None
}

pub fn switches_to_read_write(sql: &str) -> bool {
    let squash = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    let raw = squash(&sql.to_lowercase());
    if raw.contains("set_config") {
        return true;
    }
    for statement in statements(sql) {
        let word = first_word(&statement);
        let text = squash(&statement.to_lowercase());
        let touches_mode = |t: &str| t.contains("read_only") || t.contains("read write");
        match word.as_str() {
            "reset" => return true,
            "discard" if text.contains("all") => return true,
            "set" | "begin" | "start" | "alter" if touches_mode(&text) => return true,
            "do" if touches_mode(&raw) => return true,
            _ => {}
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_comments_strings_and_dollar_quotes() {
        let sql = "SELECT 'a; COMMIT' -- COMMIT;\n, \"x;y\" /* END; /* nested */ COMMIT */ FROM t $$ ; COMMIT $$";
        let code = code_only(sql);
        assert!(!code.contains("COMMIT"));
        assert!(code.contains("SELECT"));
        assert!(code.contains("FROM t"));
        assert_eq!(code.chars().count(), sql.chars().count());
    }

    #[test]
    fn finds_destructive_statements_and_leaves_the_rest() {
        for sql in [
            "DROP TABLE t",
            "  -- nota
 drop table t",
            "SELECT 1; TRUNCATE t",
            "delete from t where id = 1",
            "ALTER TABLE t DROP COLUMN c",
            "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
            "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE",
            "EXPLAIN ANALYZE DROP TABLE t",
        ] {
            assert!(destructive(sql).is_some(), "{sql}");
        }
        for sql in [
            "SELECT * FROM t",
            "SELECT 'DROP TABLE t; DELETE FROM t'",
            "-- DROP TABLE t
SELECT 1",
            "/* DELETE FROM t */ UPDATE t SET a = 1",
            "INSERT INTO t VALUES (1)",
            "CREATE TABLE c (id int REFERENCES t(id) ON DELETE CASCADE)",
            "CREATE TRIGGER x AFTER DELETE ON t FOR EACH ROW EXECUTE FUNCTION f()",
            "ALTER TABLE t ADD COLUMN c int",
            "SELECT \"drop\", \"delete from\" FROM t",
            "CREATE FUNCTION f() RETURNS void AS $$ DELETE FROM t $$ LANGUAGE sql",
            "EXPLAIN SELECT 1",
        ] {
            assert!(destructive(sql).is_none(), "{sql}");
        }
        assert_eq!(destructive("select 1; delete from t").as_deref(), Some("DELETE"));
    }

    #[test]
    fn a_dollar_inside_an_identifier_does_not_open_a_string() {
        // Para PostgreSQL `x$$$`, `x$a$` y `ñ€$$` son nombres: lo que sigue es código y se tiene que ver.
        for name in ["x$$$", "x$a$", "_$$$", "ñ$$$", "x€$$", "e$$$"] {
            let sql = format!("SELECT 1 AS {name} ; COMMIT ; DELETE FROM t ; SELECT 1 AS {name}");
            assert_eq!(statement_count(&sql), 4, "{sql}");
            assert!(destructive(&sql).is_some(), "{sql}");
            assert_eq!(transaction_control(&sql).as_deref(), Some("COMMIT"), "{sql}");
        }
        // Las cadenas con `$$` de verdad se siguen ocultando, también pegadas entre sí o tras un parámetro.
        for sql in ["SELECT $$;$$", "SELECT $a$;$a$", "SELECT $$;$$$$;$$", "SELECT $1$$;$$", "SELECT 1$$;$$", "SELECT($$;$$)"] {
            assert_eq!(statement_count(sql), 1, "{sql}");
        }
        // `x$e'…'` no es una cadena con escapes: la barra no protege la comilla que la cierra.
        assert_eq!(statement_count(r"SELECT x$e'\'; DELETE FROM t"), 2);
    }

    #[test]
    fn handles_escaped_quotes() {
        assert!(!code_only("SELECT 'it''s COMMIT'").contains("COMMIT"));
        assert!(!code_only("SELECT E'it\\'s COMMIT'").contains("COMMIT"));
        assert!(code_only("SELECT 1; COMMIT").contains("COMMIT"));
    }

    #[test]
    fn detects_attempts_to_leave_read_only_mode() {
        let blocked = [
            "SET default_transaction_read_only = off",
            "set  SESSION default_transaction_read_only TO 'off'",
            "SET transaction_read_only = off",
            "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
            "BEGIN READ WRITE",
            "START TRANSACTION  READ   WRITE",
            "SELECT set_config('default_transaction_read_only', 'off', false)",
            "RESET ALL",
            "RESET default_transaction_read_only",
            "DISCARD ALL",
            "ALTER ROLE app SET default_transaction_read_only = off",
            "DO $$ BEGIN EXECUTE 'SET default_transaction_read_only = off'; END $$",
            "SELECT 1; SET default_transaction_read_only = off",
        ];
        for sql in blocked {
            assert!(switches_to_read_write(sql), "debió bloquearse: {sql}");
        }
        let allowed = [
            "SELECT 'read_only' AS note, read_only FROM settings",
            "SET search_path = public",
            "SET statement_timeout = 5000",
            "BEGIN",
            "BEGIN READ ONLY",
            "SELECT 'RESET ALL'",
            "-- SET default_transaction_read_only = off\nSELECT 1",
            "DO $$ BEGIN PERFORM 1; END $$",
            "SELECT * FROM discarded_items",
        ];
        for sql in allowed {
            assert!(!switches_to_read_write(sql), "no debió bloquearse: {sql}");
        }
    }

    #[test]
    fn detects_transaction_control_only_at_statement_start() {
        assert_eq!(transaction_control("SELECT 1; COMMIT").as_deref(), Some("COMMIT"));
        assert_eq!(transaction_control("  begin;\nupdate t set a=1").as_deref(), Some("BEGIN"));
        assert_eq!(transaction_control("-- x\nROLLBACK").as_deref(), Some("ROLLBACK"));
        assert_eq!(transaction_control("SAVEPOINT s").as_deref(), Some("SAVEPOINT"));
        assert_eq!(transaction_control("PREPARE TRANSACTION 'x'").as_deref(), Some("PREPARE TRANSACTION"));
        assert_eq!(transaction_control("SELECT CASE WHEN a THEN 1 END FROM t"), None);
        assert_eq!(transaction_control("SELECT 'COMMIT'; UPDATE t SET a = 1"), None);
        assert_eq!(transaction_control("SELECT 1 /* ; COMMIT */"), None);
        assert_eq!(transaction_control("UPDATE t SET note = $x$; COMMIT$x$"), None);
    }
}
