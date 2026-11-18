use futures_util::StreamExt;
use reqwest::{Client, Method, Response, StatusCode};
use serde_json::{json, Value};
use std::{env, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::Mutex,
    task::JoinHandle,
};

type Error = Box<dyn std::error::Error + Send + Sync>;
type Result<T> = std::result::Result<T, Error>;

#[derive(Clone)]
struct Session {
    url: String,
    id: Option<String>,
    protocol: Option<String>,
    instance: Option<String>,
    generation: u64,
}

struct Adapter {
    client: Client,
    session: Mutex<Session>,
    reconnecting: Mutex<()>,
    initialize: Mutex<Option<Value>>,
    initialized: Mutex<Option<Value>>,
    output: Mutex<tokio::io::Stdout>,
    events: Mutex<Option<JoinHandle<()>>>,
    name: String,
    established_remote: bool,
}

#[derive(Debug)]
struct HttpError(StatusCode);
impl std::fmt::Display for HttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Core HTTP status {}", self.0)
    }
}
impl std::error::Error for HttpError {}

fn milliseconds(name: &str, fallback: u64) -> Duration {
    Duration::from_millis(
        env::var(name)
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(fallback),
    )
}

fn valid_message(message: &Value) -> bool {
    let Some(object) = message.as_object() else {
        return false;
    };
    if message["jsonrpc"] != "2.0" {
        return false;
    }
    if let Some(id) = message.get("id") {
        if !id.is_string() && !id.is_i64() && !id.is_u64() {
            return false;
        }
    }
    if let Some(method) = message.get("method") {
        return method.is_string()
            && message.get("params").is_none_or(Value::is_object)
            && object
                .keys()
                .all(|key| matches!(key.as_str(), "jsonrpc" | "id" | "method" | "params"));
    }
    if let Some(result) = message.get("result") {
        return result.is_object()
            && message.get("id").is_some()
            && object
                .keys()
                .all(|key| matches!(key.as_str(), "jsonrpc" | "id" | "result"));
    }
    message.get("error").is_some_and(|error| {
        error.is_object()
            && (error["code"].is_i64() || error["code"].is_u64())
            && error["message"].is_string()
    }) && object
        .keys()
        .all(|key| matches!(key.as_str(), "jsonrpc" | "id" | "error"))
}

fn adapter_args() -> Result<Vec<String>> {
    match env::var("ROBLOX_MCP_ADAPTER_ARGS") {
        Ok(args) => Ok(serde_json::from_str(&args)?),
        Err(_) => Ok(env::args().skip(1).collect()),
    }
}

async fn ensure_core(url: Option<&str>, established: bool) -> Result<Value> {
    let binary = env::current_exe()?;
    let dist = binary.parent().ok_or("Missing adapter directory")?;
    let node = env::var("ROBLOX_MCP_ADAPTER_NODE").unwrap_or_else(|_| "node".into());
    let entry = env::var("ROBLOX_MCP_ADAPTER_ENTRY")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| dist.join("adapter.js"));
    let mut command = tokio::process::Command::new(node);
    command
        .arg(entry)
        .args(adapter_args()?)
        .env("ROBLOX_MCP_ADAPTER_ENSURE", "1")
        .env(
            "ROBLOX_MCP_ADAPTER_ESTABLISHED",
            if established { "1" } else { "0" },
        )
        .env(
            "ROBLOX_MCP_SERVER_ROOT",
            env::var_os("ROBLOX_MCP_SERVER_ROOT")
                .unwrap_or_else(|| dist.parent().unwrap_or(dist).as_os_str().to_owned()),
        )
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::inherit())
        .kill_on_drop(true);
    if let Some(url) = url {
        command.env("ROBLOX_MCP_ADAPTER_ACTIVE_URL", url);
    }
    let output = command.output().await?;
    if !output.status.success() {
        return Err("Could not start the background core".into());
    }
    Ok(serde_json::from_slice(&output.stdout)?)
}

impl Adapter {
    async fn emit(&self, value: &Value) -> Result<()> {
        if !valid_message(value) {
            return Err("Invalid JSON-RPC response from core".into());
        }
        let mut data = serde_json::to_vec(value)?;
        data.push(b'\n');
        let mut output = self.output.lock().await;
        output.write_all(&data).await?;
        output.flush().await?;
        Ok(())
    }

    fn request(&self, session: &Session, method: Method) -> Result<reqwest::RequestBuilder> {
        let url = reqwest::Url::parse(&session.url)?.join("/mcp")?;
        let mut request = self
            .client
            .request(method, url)
            .header("Accept", "application/json, text/event-stream")
            .header("X-Roblox-MCP-Server-Name", &self.name);
        if let Some(id) = &session.id {
            request = request.header("Mcp-Session-Id", id);
        }
        if let Some(protocol) = &session.protocol {
            request = request.header("MCP-Protocol-Version", protocol);
        }
        Ok(request)
    }

    async fn post(&self, session: &Session, message: &Value) -> Result<Response> {
        let response = self
            .request(session, Method::POST)?
            .json(message)
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(Box::new(HttpError(response.status())));
        }
        Ok(response)
    }

    async fn consume(&self, response: Response, internal: bool) -> Result<Option<Value>> {
        if response.status() == StatusCode::ACCEPTED || response.status() == StatusCode::NO_CONTENT
        {
            return Ok(None);
        }
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if content_type.starts_with("text/event-stream") {
            let mut stream = response.bytes_stream();
            let mut buffer = Vec::new();
            let mut data = String::new();
            let mut event = String::new();
            while let Some(chunk) = stream.next().await {
                buffer.extend_from_slice(&chunk?);
                while let Some(end) = buffer.iter().position(|b| *b == b'\n') {
                    let line: Vec<_> = buffer.drain(..=end).collect();
                    let line = std::str::from_utf8(&line)?.trim_end_matches(['\r', '\n']);
                    if line.is_empty() {
                        if !data.is_empty() && (event.is_empty() || event == "message") {
                            let message: Value = serde_json::from_str(&data)?;
                            if internal {
                                return Ok(Some(message));
                            }
                            self.emit(&message).await?;
                        }
                        data.clear();
                        event.clear();
                    } else if let Some(value) = line.strip_prefix("data:") {
                        if !data.is_empty() {
                            data.push('\n');
                        }
                        data.push_str(value.strip_prefix(' ').unwrap_or(value));
                    } else if let Some(value) = line.strip_prefix("event:") {
                        event = value.trim_start().to_owned();
                    }
                }
            }
            return Ok(None);
        }
        let message: Value = response.json().await?;
        if internal {
            Ok(Some(message))
        } else {
            self.emit(&message).await?;
            Ok(None)
        }
    }

    async fn initialize_session(
        &self,
        session: &mut Session,
        message: &Value,
        internal: bool,
    ) -> Result<()> {
        let response = self.post(session, message).await?;
        session.id = response
            .headers()
            .get("Mcp-Session-Id")
            .map(|s| s.to_str().map(str::to_owned))
            .transpose()?;
        let reply = self
            .consume(response, true)
            .await?
            .ok_or("Missing initialize response")?;
        if internal && reply.get("error").is_some() {
            return Err(format!("Session initialization failed: {reply}").into());
        }
        session.protocol = reply
            .pointer("/result/protocolVersion")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if !internal {
            self.emit(&reply).await?;
        }
        Ok(())
    }

    async fn info(&self, url: &str) -> Option<Value> {
        let url = reqwest::Url::parse(url)
            .ok()?
            .join("/api/server-info")
            .ok()?;
        self.client
            .get(url)
            .timeout(Duration::from_secs(2))
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?
            .json()
            .await
            .ok()
    }

    async fn start_events(self: &Arc<Self>, session: Session) {
        let mut events = self.events.lock().await;
        if let Some(task) = events.take() {
            task.abort();
        }
        if session.id.is_none() {
            return;
        }
        let adapter = Arc::clone(self);
        *events = Some(tokio::spawn(async move {
            loop {
                let result = async {
                    let response = adapter
                        .request(&session, Method::GET)?
                        .header("Accept", "text/event-stream")
                        .send()
                        .await?;
                    if response.status() == StatusCode::METHOD_NOT_ALLOWED
                        || response.status() == StatusCode::NOT_FOUND
                    {
                        return Ok(false);
                    }
                    if !response.status().is_success() {
                        return Err(Box::new(HttpError(response.status())) as Error);
                    }
                    adapter.consume(response, false).await?;
                    Ok::<bool, Error>(true)
                }
                .await;
                if matches!(result, Ok(false)) {
                    break;
                }
                if let Err(error) = result {
                    eprintln!("[Adapter] Event stream: {error}");
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }));
    }

    async fn terminate(&self, session: &Session) {
        if session.id.is_some() {
            if let Ok(request) = self.request(session, Method::DELETE) {
                let _ = request.timeout(Duration::from_secs(2)).send().await;
            }
        }
    }

    async fn reconnect(self: &Arc<Self>, failed: &Session) -> Result<()> {
        let _guard = self.reconnecting.lock().await;
        if self.session.lock().await.generation != failed.generation {
            return Ok(());
        }
        self.terminate(failed).await;
        let ready = ensure_core(Some(&failed.url), self.established_remote).await?;
        let mut replacement = Session {
            url: ready["url"].as_str().ok_or("Missing core URL")?.to_owned(),
            id: None,
            protocol: None,
            instance: ready
                .pointer("/info/instanceId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            generation: failed.generation + 1,
        };
        let initialize = self.initialize.lock().await.clone();
        let initialized = self.initialized.lock().await.clone();
        if let (Some(mut initialize), Some(initialized)) = (initialize, initialized) {
            initialize["id"] = json!("__roblox_mcp_adapter_initialize__");
            tokio::time::timeout(
                Duration::from_secs(5),
                self.initialize_session(&mut replacement, &initialize, true),
            )
            .await??;
            let response = self.post(&replacement, &initialized).await?;
            self.consume(response, true).await?;
        }
        *self.session.lock().await = replacement.clone();
        self.start_events(replacement).await;
        eprintln!("[Adapter] Reconnected to the background MCP core.");
        Ok(())
    }

    async fn forward(self: &Arc<Self>, message: Value) -> Result<()> {
        let session = {
            let _guard = self.reconnecting.lock().await;
            self.session.lock().await.clone()
        };
        let result = async {
            let response = self.post(&session, &message).await?;
            self.consume(response, false).await?;
            Ok::<(), Error>(())
        }
        .await;
        if let Err(error) = result {
            let expired = error
                .downcast_ref::<HttpError>()
                .is_some_and(|e| e.0 == StatusCode::NOT_FOUND);
            match self.reconnect(&session).await {
                Ok(()) if expired && self.session.lock().await.instance == session.instance => {
                    let replacement = self.session.lock().await.clone();
                    let response = self.post(&replacement, &message).await?;
                    self.consume(response, false).await?;
                    return Ok(());
                }
                Err(reconnect_error) => {
                    eprintln!("[Adapter] Could not reconnect: {reconnect_error}")
                }
                _ => {}
            }
            if let Some(id) = message.get("id") {
                self.emit(&json!({"jsonrpc":"2.0", "id":id, "error":{
                    "code":-32001,
                    "message":"The core connection changed while this request was in flight. Its outcome is unknown, so the adapter did not retry it automatically.",
                    "data":{"cause":error.to_string()}
                }})).await?;
            } else {
                eprintln!(
                    "[Adapter] A notification was dropped while the core connection was changing."
                );
            }
        }
        Ok(())
    }
}

async fn run() -> Result<()> {
    let args = adapter_args()?;
    let argument = |flag: &str| {
        args.iter()
            .position(|arg| arg == flag)
            .and_then(|index| args.get(index + 1))
            .cloned()
    };
    let url = match env::var("ROBLOX_MCP_ADAPTER_ACTIVE_URL") {
        Ok(url) => url,
        Err(_) => ensure_core(None, false).await?["url"]
            .as_str()
            .ok_or("Missing core URL")?
            .to_owned(),
    };
    let established_remote = env::var("ROBLOX_MCP_ADAPTER_ESTABLISHED").as_deref() == Ok("1")
        || argument("--baseurl").as_deref() == Some(url.as_str());
    let adapter = Arc::new(Adapter {
        client: Client::builder()
            .connect_timeout(Duration::from_secs(2))
            .build()?,
        session: Mutex::new(Session {
            url: url.clone(),
            id: None,
            protocol: None,
            instance: None,
            generation: 0,
        }),
        reconnecting: Mutex::new(()),
        initialize: Mutex::new(None),
        initialized: Mutex::new(None),
        output: Mutex::new(tokio::io::stdout()),
        events: Mutex::new(None),
        name: argument("--server-name")
            .or_else(|| env::var("ROBLOX_MCP_SERVER_NAME").ok())
            .unwrap_or_else(|| "roblox-mcp".into()),
        established_remote,
    });
    adapter.session.lock().await.instance = adapter
        .info(&url)
        .await
        .and_then(|v| v["instanceId"].as_str().map(str::to_owned));
    let monitor_adapter = Arc::clone(&adapter);
    let monitor = tokio::spawn(async move {
        let interval = milliseconds("ROBLOX_MCP_CORE_MONITOR_INTERVAL_MS", 2000)
            .max(Duration::from_millis(250));
        loop {
            tokio::time::sleep(interval).await;
            let session = monitor_adapter.session.lock().await.clone();
            if let Some(info) = monitor_adapter.info(&session.url).await {
                let changed = info["architecture"] == "background-core"
                    && session
                        .instance
                        .as_deref()
                        .zip(info["instanceId"].as_str())
                        .is_some_and(|(old, new)| old != new);
                if changed {
                    if let Err(error) = monitor_adapter.reconnect(&session).await {
                        eprintln!("[Adapter] Could not monitor core: {error}");
                    }
                }
            }
        }
    });
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut tasks = tokio::task::JoinSet::new();
    let shutdown = shutdown_signal();
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            line = lines.next_line() => {
                let Some(line) = line? else { break; };
                let message: Value = match serde_json::from_str(&line) {
                    Ok(value) => value,
                    Err(error) => { eprintln!("[Adapter] Invalid JSON: {error}"); continue; }
                };
                if !valid_message(&message) {
                    eprintln!("[Adapter] Invalid JSON-RPC message"); continue;
                }
                if message["method"] == "initialize" {
                    *adapter.initialize.lock().await = Some(message.clone());
                    let _guard = adapter.reconnecting.lock().await;
                    let mut session = adapter.session.lock().await.clone();
                    adapter.initialize_session(&mut session, &message, false).await?;
                    *adapter.session.lock().await = session.clone();
                    adapter.start_events(session).await;
                } else {
                    if message["method"] == "notifications/initialized" { *adapter.initialized.lock().await = Some(message.clone()); }
                    let current = Arc::clone(&adapter);
                    tasks.spawn(async move {
                        if let Err(error) = current.forward(message).await { eprintln!("[Adapter] Could not forward MCP traffic: {error}"); }
                    });
                }
            }
            Some(_) = tasks.join_next(), if !tasks.is_empty() => {}
            _ = &mut shutdown => break,
        }
    }
    monitor.abort();
    tasks.abort_all();
    if let Some(task) = adapter.events.lock().await.take() {
        task.abort();
    }
    let session = adapter.session.lock().await.clone();
    adapter.terminate(&session).await;
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut terminate = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! { _ = terminate.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

fn redirect_release() -> Result<()> {
    let binary = env::current_exe()?;
    let dist = binary.parent().ok_or("Missing adapter directory")?;
    let root = env::var_os("ROBLOX_MCP_SERVER_ROOT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| dist.parent().unwrap_or(dist).to_owned());
    let pointer = match std::fs::read(root.join(".roblox-mcp-current.json")) {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).ok(),
        Err(_) => None,
    };
    let Some(release) = pointer.as_ref().and_then(|p| p["releaseRoot"].as_str()) else {
        return Ok(());
    };
    let release = std::path::Path::new(release);
    if !release.is_absolute()
        || release
            .components()
            .any(|c| c == std::path::Component::ParentDir)
        || !release.starts_with(root.join(".roblox-mcp-releases"))
    {
        return Ok(());
    }
    let target = release
        .join("dist")
        .join(binary.file_name().ok_or("Missing binary name")?);
    if std::fs::canonicalize(&target).ok() == std::fs::canonicalize(&binary).ok()
        || !target.is_file()
        || !release.join("dist/adapter.js").is_file()
        || !release.join("dist/core.js").is_file()
        || !release.join("node_modules").is_dir()
    {
        return Ok(());
    }
    let mut command = std::process::Command::new(target);
    command
        .args(env::args_os().skip(1))
        .env("ROBLOX_MCP_SERVER_ROOT", root);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(command.exec().into())
    }
    #[cfg(not(unix))]
    {
        std::process::exit(command.status()?.code().unwrap_or(1));
    }
}

#[tokio::main]
async fn main() {
    if let Err(error) = redirect_release() {
        eprintln!("[Adapter] {error}");
        std::process::exit(1);
    }
    let code = match run().await {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("[Adapter] {error}");
            1
        }
    };
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_jsonrpc_messages() {
        assert!(valid_message(
            &json!({"jsonrpc":"2.0", "id":"request", "method":"tools/list", "params":{}})
        ));
        assert!(valid_message(
            &json!({"jsonrpc":"2.0", "method":"notifications/initialized"})
        ));
        assert!(valid_message(
            &json!({"jsonrpc":"2.0", "id":1, "result":{}})
        ));
        assert!(valid_message(
            &json!({"jsonrpc":"2.0", "error":{"code":-32700,"message":"Parse error"}})
        ));
        for invalid in [
            json!({"jsonrpc":"2.0", "id":null, "method":"tools/list"}),
            json!({"jsonrpc":"2.0", "id":1.5, "method":"tools/list"}),
            json!({"jsonrpc":"2.0", "method":12}),
            json!({"jsonrpc":"2.0", "method":"tools/list", "params":[]}),
            json!({"jsonrpc":"2.0", "method":"tools/list", "extra":true}),
            json!({"jsonrpc":"2.0", "id":1, "result":{}, "error":{}}),
            json!([]),
        ] {
            assert!(!valid_message(&invalid), "accepted {invalid}");
        }
    }
}
