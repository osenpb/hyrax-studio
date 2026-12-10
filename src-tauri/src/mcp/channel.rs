//! Canal local entre `hyrax-mcp` y la app: líneas JSON por un socket en `127.0.0.1`, con un token nuevo en cada
//! arranque. El socket solo existe mientras haya algún acceso activo para IA.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Semaphore};

use super::audit::{Audit, Entry};
use super::backends::Backends;
use super::grants::{allow, Grants};
use super::tools::{self, Done};

pub const MAX_LINE: usize = 64 * 1024;
pub const MAX_ANSWER: usize = 256 * 1024;
const MAX_SOCKETS: usize = 8;
const MAX_PER_MINUTE_ALL: usize = 120;
const IDLE: Duration = Duration::from_secs(300);
const WATCH_EVERY: Duration = Duration::from_secs(10);
pub const CHANNEL_FILE: &str = "mcp-channel.json";
pub const AUDIT_FILE: &str = "mcp-audit.log";

/// Todo lo que las peticiones necesitan.
pub struct Context {
    pub grants: Grants,
    pub audit: Audit,
    pub backends: Backends,
    global: Mutex<VecDeque<Instant>>,
}

impl Context {
    pub fn new(dir: &Path) -> Context {
        Context { grants: Grants::default(), audit: Audit::new(dir.join(AUDIT_FILE)), backends: Backends::new(dir.to_path_buf()), global: Mutex::new(VecDeque::new()) }
    }
}

#[derive(Deserialize)]
struct Request {
    #[serde(default)]
    id: Value,
    #[serde(default)]
    token: String,
    #[serde(default)]
    tool: String,
    #[serde(default)]
    args: Value,
}

fn reply(id: &Value, result: Result<Value, String>) -> String {
    match result {
        Ok(value) => json!({ "id": id, "ok": value }).to_string(),
        Err(message) => json!({ "id": id, "error": message }).to_string(),
    }
}

async fn dispatch(ctx: &Context, tool: &str, args: &Value) -> Done {
    match tool {
        "ping" => Done::plain(Ok((json!({ "pong": true }), None))),
        "list_connections" => {
            let visible = ctx.grants.visible_at(Instant::now());
            let rows = visible.len() as u64;
            Done::plain(serde_json::to_value(visible).map(|v| (v, Some(rows))).map_err(|e| e.to_string()))
        }
        t if tools::is_tool(t) => tools::run(ctx, t, args).await,
        _ => Done::plain(Err("Herramienta desconocida.".to_string())),
    }
}

/// Atiende una línea. Devuelve la respuesta y si hay que cerrar el socket (token equivocado).
pub async fn handle(ctx: &Context, token: &str, line: &str) -> (String, bool) {
    let Ok(request) = serde_json::from_str::<Request>(line) else {
        return (reply(&Value::Null, Err("Petición no válida.".to_string())), false);
    };
    let known: bool = request.token.as_bytes().ct_eq(token.as_bytes()).into();
    if !known {
        let _ = ctx.audit.record(&Entry::new("-", &request.tool, None, "denied", None));
        return (reply(&request.id, Err("Token no válido.".to_string())), true);
    }
    if !allow(&mut ctx.global.lock().unwrap(), Instant::now(), MAX_PER_MINUTE_ALL) {
        let _ = ctx.audit.record(&Entry::new("-", &request.tool, None, "denied", None));
        return (reply(&request.id, Err("Demasiadas peticiones por minuto. Espera un momento.".to_string())), false);
    }
    let done = dispatch(ctx, &request.tool, &request.args).await;
    let (outcome, rows) = match &done.result {
        Ok((_, rows)) => ("ok", *rows),
        Err(_) => ("error", None),
    };
    let audited = ctx.audit.record(&Entry::new(&done.connection, &request.tool, done.query.as_deref(), outcome, rows));
    // Sin registro no hay acceso: si no se pudo anotar, no sale ningún dato.
    let result = match (done.result, audited) {
        (Ok(_), Err(e)) => Err(e),
        (Ok((value, _)), Ok(())) => {
            let size = value.to_string().len();
            if size > MAX_ANSWER {
                Err("La respuesta supera el límite de tamaño. Pide menos filas o menos columnas.".to_string())
            } else {
                Ok(value)
            }
        }
        (Err(e), _) => Err(e),
    };
    (reply(&request.id, result), false)
}

async fn serve_socket(ctx: Arc<Context>, token: Arc<String>, stream: TcpStream, mut stop: watch::Receiver<bool>) {
    let (read, mut write) = stream.into_split();
    let mut read = BufReader::new(read);
    loop {
        let mut line = String::new();
        let got = {
            let mut limited = (&mut read).take(MAX_LINE as u64 + 1);
            tokio::select! {
                n = limited.read_line(&mut line) => n,
                _ = stop.changed() => break,
                _ = tokio::time::sleep(IDLE) => break,
            }
        };
        match got {
            Ok(0) | Err(_) => break,
            Ok(_) if line.len() > MAX_LINE => {
                let _ = write.write_all(format!("{}\n", reply(&Value::Null, Err("La petición es demasiado grande.".to_string()))).as_bytes()).await;
                break;
            }
            Ok(_) => {}
        }
        let (answer, close) = handle(&ctx, &token, line.trim()).await;
        if write.write_all(format!("{answer}\n").as_bytes()).await.is_err() || close {
            break;
        }
    }
}

/// Escribe un archivo que solo puede leer su dueño. En Unix se crea con modo 0600 (y se corrige si ya existía con
/// otro); en Windows basta la carpeta del usuario.
fn write_private(path: &Path, content: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    file.write_all(content.as_bytes())
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("No se pudo crear el token: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

struct Running {
    stop: watch::Sender<bool>,
    port: u16,
}

/// Abre y cierra el canal según haya accesos. Lo gestiona Tauri como estado.
pub struct Gateway {
    pub ctx: Arc<Context>,
    dir: PathBuf,
    running: Mutex<Option<Running>>,
    starting: tokio::sync::Mutex<()>,
}

impl Gateway {
    pub fn new(dir: PathBuf) -> Gateway {
        // Un archivo de una ejecución anterior que no se cerró bien apunta a un puerto muerto.
        let _ = std::fs::remove_file(dir.join(CHANNEL_FILE));
        Gateway { ctx: Arc::new(Context::new(&dir)), dir, running: Mutex::new(None), starting: tokio::sync::Mutex::new(()) }
    }

    pub fn port(&self) -> Option<u16> {
        self.running.lock().unwrap().as_ref().map(|r| r.port)
    }

    /// Abre el canal si no estaba abierto. Devuelve el puerto.
    pub async fn ensure_started(self: &Arc<Self>) -> Result<u16, String> {
        let _guard = self.starting.lock().await;
        if let Some(port) = self.port() {
            return Ok(port);
        }
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|e| format!("No se pudo abrir el canal local: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let token = Arc::new(random_token()?);
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        write_private(&self.dir.join(CHANNEL_FILE), &json!({ "port": port, "token": *token, "pid": std::process::id() }).to_string())
            .map_err(|e| format!("No se pudo escribir el archivo del canal: {e}"))?;
        let (stop, rx) = watch::channel(false);
        *self.running.lock().unwrap() = Some(Running { stop, port });

        let ctx = self.ctx.clone();
        let mut accept_stop = rx.clone();
        let slots = Arc::new(Semaphore::new(MAX_SOCKETS));
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { continue };
                        let Ok(permit) = slots.clone().try_acquire_owned() else { continue };
                        let (ctx, token, rx) = (ctx.clone(), token.clone(), accept_stop.clone());
                        tokio::spawn(async move {
                            serve_socket(ctx, token, stream, rx).await;
                            drop(permit);
                        });
                    }
                    _ = accept_stop.changed() => break,
                }
            }
        });

        // Sin accesos activos el canal se cierra solo.
        let this = self.clone();
        let mut watch_stop = rx;
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(WATCH_EVERY) => {
                        if this.ctx.grants.is_empty() {
                            this.stop();
                            break;
                        }
                        // Los accesos que caducaron cierran sus conexiones aunque otros sigan activos.
                        let active = this.ctx.grants.list().into_iter().map(|g| g.id).collect();
                        this.ctx.backends.retain(&active);
                    }
                    _ = watch_stop.changed() => break,
                }
            }
        });
        Ok(port)
    }

    pub fn stop(&self) {
        if let Some(running) = self.running.lock().unwrap().take() {
            let _ = running.stop.send(true);
        }
        let _ = std::fs::remove_file(self.dir.join(CHANNEL_FILE));
        self.ctx.backends.clear();
    }

    /// Revoca un acceso y cierra el canal si ya no queda ninguno.
    pub fn revoke(&self, id: &str) -> bool {
        let had = self.ctx.grants.revoke(id);
        self.ctx.backends.forget(id);
        if self.ctx.grants.is_empty() {
            self.stop();
        }
        had
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::Engine;
    use super::super::grants::Level;
    use tokio::io::AsyncBufReadExt;

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hyrax-channel-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn the_channel_file_is_rewritten_whole_and_private() {
        let d = dir("private");
        std::fs::create_dir_all(&d).unwrap();
        let path = d.join("channel.json");
        write_private(&path, "a long first content").unwrap();
        write_private(&path, "short").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "short");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    fn line(token: &str, tool: &str) -> String {
        json!({ "id": 7, "token": token, "tool": tool, "args": {} }).to_string()
    }

    #[tokio::test]
    async fn answers_ping_and_lists_only_granted_connections_without_internals() {
        let d = dir("handle");
        let ctx = Context::new(&d);
        let (ok, close) = handle(&ctx, "tok", &line("tok", "ping")).await;
        assert!(!close && ok.contains("\"pong\":true") && ok.contains("\"id\":7"), "{ok}");

        let (empty, _) = handle(&ctx, "tok", &line("tok", "list_connections")).await;
        assert!(empty.contains("\"ok\":[]"), "{empty}");

        ctx.grants.grant("profile-id-123", "erp", Engine::Postgres, true, Level::Data, 30, Some("Mi ERP"), "Mi ERP").unwrap();
        let (listed, _) = handle(&ctx, "tok", &line("tok", "list_connections")).await;
        assert!(listed.contains("\"alias\":\"erp\"") && listed.contains("\"production\":true"), "{listed}");
        assert!(!listed.contains("profile-id-123") && !listed.contains("Mi ERP"), "{listed}");

        let (unknown, _) = handle(&ctx, "tok", &line("tok", "drop_everything")).await;
        assert!(unknown.contains("desconocida"));
        let (bad, _) = handle(&ctx, "tok", "no es json").await;
        assert!(bad.contains("no válida"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn a_wrong_or_missing_token_is_refused_audited_and_closes_the_socket() {
        let d = dir("token");
        let ctx = Context::new(&d);
        for token in ["", "TOK", "tok ", "to"] {
            let (answer, close) = handle(&ctx, "tok", &line(token, "list_connections")).await;
            assert!(close && answer.contains("Token no válido") && !answer.contains("\"ok\""), "{token:?}: {answer}");
        }
        let log = ctx.audit.latest(10);
        assert_eq!(log.len(), 4);
        assert!(log.iter().all(|e| e.outcome == "denied"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn every_request_is_audited_and_an_unwritable_audit_blocks_the_answer() {
        let d = dir("audit");
        let ctx = Context::new(&d);
        handle(&ctx, "tok", &line("tok", "ping")).await;
        assert_eq!(ctx.audit.latest(5)[0].tool, "ping");
        let _ = std::fs::remove_dir_all(&d);

        // Con el registro roto no sale ni siquiera un ping.
        let d2 = dir("audit-broken");
        std::fs::create_dir_all(&d2).unwrap();
        let blocker = d2.join("blocker");
        std::fs::write(&blocker, b"x").unwrap();
        let broken = Context::new(&blocker);
        let (answer, _) = handle(&broken, "tok", &line("tok", "ping")).await;
        assert!(answer.contains("auditoría") && !answer.contains("pong"), "{answer}");
        let _ = std::fs::remove_dir_all(&d2);
    }

    async fn ask(stream: &mut BufReader<TcpStream>, text: &str) -> String {
        stream.get_mut().write_all(format!("{text}\n").as_bytes()).await.unwrap();
        let mut got = String::new();
        stream.read_line(&mut got).await.unwrap();
        got
    }

    #[tokio::test]
    async fn the_channel_only_exists_while_there_is_access_and_needs_the_token() {
        let d = dir("socket");
        let gateway = Arc::new(Gateway::new(d.clone()));
        assert!(gateway.port().is_none() && !d.join(CHANNEL_FILE).exists());

        gateway.ctx.grants.grant("a", "erp", Engine::Postgres, false, Level::Data, 30, None, "").unwrap();
        let port = gateway.ensure_started().await.unwrap();
        assert_eq!(gateway.ensure_started().await.unwrap(), port, "no abre un segundo canal");
        let info: Value = serde_json::from_str(&std::fs::read_to_string(d.join(CHANNEL_FILE)).unwrap()).unwrap();
        assert_eq!(info["port"], port);
        let token = info["token"].as_str().unwrap().to_string();
        assert_eq!(token.len(), 64);

        let mut conn = BufReader::new(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
        assert!(ask(&mut conn, &line(&token, "ping")).await.contains("pong"));
        assert!(ask(&mut conn, &line(&token, "list_connections")).await.contains("erp"));
        // Una línea gigante se rechaza y se cierra.
        let mut big = BufReader::new(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
        assert!(ask(&mut big, &"x".repeat(MAX_LINE + 10)).await.contains("demasiado grande"));
        // El token equivocado cierra el socket.
        let mut bad = BufReader::new(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
        assert!(ask(&mut bad, &line("nope", "ping")).await.contains("Token no válido"));
        let mut rest = String::new();
        assert_eq!(bad.read_line(&mut rest).await.unwrap(), 0, "el socket se cerró");

        // Revocar el último acceso cierra el canal y borra el archivo.
        assert!(gateway.revoke("a"));
        assert!(gateway.port().is_none() && !d.join(CHANNEL_FILE).exists());
        tokio::time::sleep(Duration::from_millis(200)).await;
        let mut after = String::new();
        let closed = conn.read_line(&mut after).await;
        assert!(matches!(closed, Ok(0) | Err(_)), "el socket abierto también se cerró");
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn each_start_uses_a_new_token() {
        let d = dir("tokens");
        let gateway = Arc::new(Gateway::new(d.clone()));
        gateway.ctx.grants.grant("a", "erp", Engine::Postgres, false, Level::Data, 30, None, "").unwrap();
        gateway.ensure_started().await.unwrap();
        let first = std::fs::read_to_string(d.join(CHANNEL_FILE)).unwrap();
        gateway.stop();
        gateway.ensure_started().await.unwrap();
        let second = std::fs::read_to_string(d.join(CHANNEL_FILE)).unwrap();
        assert_ne!(first, second);
        gateway.stop();
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_global_limit_stops_a_flood() {
        let mut hits = VecDeque::new();
        let now = Instant::now();
        for _ in 0..MAX_PER_MINUTE_ALL {
            assert!(allow(&mut hits, now, MAX_PER_MINUTE_ALL));
        }
        assert!(!allow(&mut hits, now, MAX_PER_MINUTE_ALL));
    }
}
