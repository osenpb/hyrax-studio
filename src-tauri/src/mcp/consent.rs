//! La confirmación de producción («esta cuenta puede escribir») se pide una vez por cuenta. Aquí se recuerda a qué
//! cuenta se dio: si cambia el usuario, el servidor o la base, se vuelve a preguntar. El archivo no lleva secretos.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::json;

use crate::models::ConnectionProfile;

const FILE: &str = "ai-consents.json";

/// Lo que identifica la cuenta y adónde se conecta.
fn account(p: &ConnectionProfile) -> String {
    json!([p.engine, p.host, p.port, p.database, p.user, p.mongo, p.ssh.enabled, p.ssh.host]).to_string()
}

/// Un archivo que falta o no se entiende cuenta como que no se aceptó nada.
fn load(dir: &Path) -> BTreeMap<String, String> {
    std::fs::read_to_string(dir.join(FILE)).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}

pub fn accepted(dir: &Path, profile: &ConnectionProfile) -> bool {
    load(dir).get(&profile.id) == Some(&account(profile))
}

pub fn remember(dir: &Path, profile: &ConnectionProfile) -> Result<(), String> {
    let mut all = load(dir);
    all.insert(profile.id.clone(), account(profile));
    let text = serde_json::to_string_pretty(&all).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(FILE), text).map_err(|e| e.to_string())
}

pub fn clear(dir: &Path) -> Result<(), String> {
    match std::fs::remove_file(dir.join(FILE)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(changes: serde_json::Value) -> ConnectionProfile {
        let mut base = json!({ "id": "p1", "name": "erp", "host": "db", "port": 27017, "database": "erp", "user": "app", "engine": "mongodb" });
        base.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    }

    #[test]
    fn the_consent_is_only_for_the_account_that_was_accepted() {
        let dir = std::env::temp_dir().join(format!("hyrax-consent-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        clear(&dir).unwrap();
        let original = profile(json!({}));
        assert!(!accepted(&dir, &original));
        remember(&dir, &original).unwrap();
        assert!(accepted(&dir, &original));
        // Cambiar el nombre o la contraseña no cambia la cuenta.
        assert!(accepted(&dir, &profile(json!({ "name": "otro", "password": "nueva" }))));
        for changes in [json!({ "user": "root" }), json!({ "host": "otro" }), json!({ "port": 1 }), json!({ "database": "x" }), json!({ "id": "p2" })] {
            assert!(!accepted(&dir, &profile(changes.clone())), "{changes}");
        }
        assert!(!std::fs::read_to_string(dir.join(FILE)).unwrap().contains("nueva"));
        std::fs::write(dir.join(FILE), "roto").unwrap();
        assert!(!accepted(&dir, &original));
        clear(&dir).unwrap();
        assert!(!dir.join(FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
