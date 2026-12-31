//! Axo Cloud model tokens and per-host provider setup.
//!
//! Account token management talks to the account API with an existing account session
//! (`Authorization: Bearer axo1.…`). Model tokens are `axo_mp_…` bearer tokens for the
//! `/inference/v1` OpenAI-compatible gateway; they are stored in Pi's `auth.json` (mode 0600)
//! and printed only once at creation. No token or session secret is ever printed again.
use crate::transport::Client;
use crate::{Failure, output};
use clap::{Arg, ArgAction, ArgMatches, Command};
use reqwest::Method;
use serde_json::{Map, Value, json};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use url::Url;

pub(crate) const DEFAULT_API_ORIGIN: &str = "https://axo.leostera.dev";
pub(crate) const AXO_CLOUD_PROVIDER: &str = "axo-cloud";
pub(crate) const AXO_CLOUD_MODEL: &str = "axo-auto/automodel";
pub(crate) const AXO_CLOUD_TOKEN_ENV: &str = "AXO_CLOUD_MODEL_TOKEN";
pub(crate) const AXO_CLOUD_BASE_URL_ENV: &str = "AXO_CLOUD_BASE_URL";
const MODEL_TOKEN_PREFIX: &str = "axo_mp_";
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const VERIFY_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_CONTEXT_WINDOW: u64 = 200_000;
const DEFAULT_MAX_TOKENS: u64 = 16_384;

pub(crate) fn attach(root: Command) -> Command {
    let models = Command::new("models")
        .about("Manage Axo Cloud model tokens and models")
        .subcommand_required(true)
        .arg_required_else_help(true)
        .subcommand(
            Command::new("token")
                .about("Create, list, or revoke Axo Cloud model tokens")
                .subcommand_required(true)
                .arg_required_else_help(true)
                .subcommand(
                    Command::new("create")
                        .about("Mint an Axo Cloud model token, store it in Pi auth.json, and show fresh-host setup (token shown once)")
                        .arg(
                            Arg::new("name")
                                .long("name")
                                .value_name("HOST")
                                .required(true)
                                .help("Label for this token, typically the host name"),
                        )
                        .arg(api_url_arg())
                        .arg(session_token_arg())
                        .arg(
                            Arg::new("provider")
                                .long("provider")
                                .value_name("SLUG")
                                .action(ArgAction::Append)
                                .help("Also store the token for provider-pinned `axo-cloud-<slug>` entries"),
                        ),
                )
                .subcommand(
                    Command::new("list")
                        .about("List Axo Cloud model tokens without revealing secrets")
                        .arg(api_url_arg())
                        .arg(session_token_arg()),
                )
                .subcommand(
                    Command::new("revoke")
                        .about("Revoke an Axo Cloud model token by id")
                        .arg(
                            Arg::new("id")
                                .long("id")
                                .value_name("ID")
                                .required(true)
                                .help("Model token id from `axo models token list`"),
                        )
                        .arg(api_url_arg())
                        .arg(session_token_arg()),
                ),
        );
    let provider = Command::new("provider")
        .about("Enable or inspect the host's model provider (Pi and axod)")
        .subcommand_required(true)
        .arg_required_else_help(true)
        .subcommand(
            Command::new("use")
                .about("Flip Pi and axod on this host to axo-cloud, or back to default")
                .arg(
                    Arg::new("provider")
                        .value_name("PROVIDER")
                        .required(true)
                        .value_parser(["axo-cloud", "default"])
                        .help("axo-cloud to enable Axo Cloud, or default to stop selecting it"),
                )
                .arg(api_url_arg())
                .arg(
                    Arg::new("gateway-url")
                        .long("gateway-url")
                        .value_name("URL")
                        .help("Axo Cloud gateway base URL (default: <api-origin>/inference/v1)"),
                )
                .arg(
                    Arg::new("token-file")
                        .long("token-file")
                        .value_name("PATH")
                        .help("Read an axo_mp_ model token from a file (or - for stdin)"),
                )
                .arg(
                    Arg::new("no-daemon")
                        .long("no-daemon")
                        .action(ArgAction::SetTrue)
                        .help("Configure Pi files only; do not update the running axod setting"),
                ),
        )
        .subcommand(
            Command::new("status")
                .about("Show the configured Pi provider, token presence, gateway URL, and axod default")
                .arg(api_url_arg())
                .arg(
                    Arg::new("gateway-url")
                        .long("gateway-url")
                        .value_name("URL")
                        .help("Override gateway base URL to display"),
                ),
        );
    root.subcommand(models).subcommand(provider)
}

fn api_url_arg() -> Arg {
    Arg::new("api-url")
        .long("api-url")
        .value_name("ORIGIN")
        .help("Axo account API origin (default: AXO_RELAY_URL or https://axo.leostera.dev)")
}

fn session_token_arg() -> Arg {
    Arg::new("session-token")
        .long("session-token")
        .value_name("TOKEN")
        .help("Account session token (otherwise AXO_SESSION_TOKEN or macOS Keychain)")
}

pub(crate) fn run(
    runtime: &tokio::runtime::Runtime,
    matches: &ArgMatches,
    path: &[&str],
    leaf: &ArgMatches,
    socket: &Path,
) -> Result<(), Failure> {
    match path {
        ["models", "token", "create"] => runtime.block_on(token_create(matches, leaf)),
        ["models", "token", "list"] => runtime.block_on(token_list(matches, leaf)),
        ["models", "token", "revoke"] => runtime.block_on(token_revoke(matches, leaf)),
        ["provider", "use"] => runtime.block_on(provider_use(matches, leaf, socket)),
        ["provider", "status"] => runtime.block_on(provider_status(matches, leaf, socket)),
        _ => Err(Failure::input("unknown cloud command")),
    }
}

fn agent_dir() -> Result<PathBuf, Failure> {
    if let Some(dir) = std::env::var_os("PI_CODING_AGENT_DIR").filter(|value| !value.is_empty()) {
        let dir = PathBuf::from(dir);
        if dir.is_absolute() {
            return Ok(dir);
        }
        return Err(Failure::input("PI_CODING_AGENT_DIR must be an absolute path"));
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| Failure::input("HOME must be an absolute directory"))?;
    Ok(home.join(".pi").join("agent"))
}

fn parse_api_origin(raw: &str) -> Result<String, Failure> {
    let url = Url::parse(raw.trim()).map_err(|_| Failure::input("Axo API URL is invalid"))?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(url.path(), "" | "/")
    {
        return Err(Failure::input(
            "Axo API URL must be an origin without credentials, path, query, or fragment",
        ));
    }
    let loopback = matches!(
        url.host_str(),
        Some("localhost") | Some("127.0.0.1") | Some("::1") | Some("[::1]")
    );
    match url.scheme() {
        "https" => {}
        "http" if loopback => {}
        _ => {
            return Err(Failure::input(
                "Axo API URL must use https; plain http is allowed only for a loopback host",
            ));
        }
    }
    Ok(url.origin().ascii_serialization())
}

fn api_origin(leaf: &ArgMatches) -> Result<String, Failure> {
    if let Some(raw) = leaf.get_one::<String>("api-url") {
        return parse_api_origin(raw);
    }
    if let Ok(raw) = std::env::var("AXO_RELAY_URL") {
        if !raw.trim().is_empty() {
            return parse_api_origin(raw.trim());
        }
    }
    parse_api_origin(DEFAULT_API_ORIGIN)
}

fn parse_gateway_url(raw: &str) -> Result<String, Failure> {
    let url = Url::parse(raw.trim()).map_err(|_| Failure::input("Axo Cloud gateway URL is invalid"))?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Failure::input(
            "Axo Cloud gateway URL must not include credentials, query, or fragment",
        ));
    }
    let loopback = matches!(
        url.host_str(),
        Some("localhost") | Some("127.0.0.1") | Some("::1") | Some("[::1]")
    );
    match url.scheme() {
        "https" => {}
        "http" if loopback => {}
        _ => {
            return Err(Failure::input(
                "Axo Cloud gateway URL must use https; plain http is allowed only for a loopback host",
            ));
        }
    }
    let path = url.path().trim_end_matches('/');
    if path.is_empty() {
        return Err(Failure::input("Axo Cloud gateway URL must include a path"));
    }
    Ok(format!("{}{}", url.origin().ascii_serialization(), path))
}

fn gateway_url(
    leaf: &ArgMatches,
    origin: &str,
    agent_dir: Option<&Path>,
    prefer_stored: bool,
) -> Result<String, Failure> {
    if let Ok(Some(raw)) = leaf.try_get_one::<String>("gateway-url") {
        return parse_gateway_url(raw);
    }
    if leaf.try_get_one::<String>("api-url").ok().flatten().is_some() {
        return parse_gateway_url(&format!("{origin}/inference/v1"));
    }
    if let Ok(raw) = std::env::var(AXO_CLOUD_BASE_URL_ENV)
        && !raw.trim().is_empty()
    {
        return parse_gateway_url(&raw);
    }
    if let Ok(raw) = std::env::var("AXO_RELAY_URL")
        && !raw.trim().is_empty()
    {
        return parse_gateway_url(&format!("{origin}/inference/v1"));
    }
    if prefer_stored
        && let Some(agent_dir) = agent_dir
        && let Some(stored) = stored_gateway_url(agent_dir)
    {
        return Ok(stored);
    }
    parse_gateway_url(&format!("{origin}/inference/v1"))
}

fn stored_gateway_url(agent_dir: &Path) -> Option<String> {
    let text = fs::read_to_string(models_path(agent_dir)).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let raw = value
        .get("providers")?
        .get(AXO_CLOUD_PROVIDER)?
        .get("baseUrl")?
        .as_str()?;
    parse_gateway_url(raw).ok()
}

fn resolve_session_token(leaf: &ArgMatches) -> Result<String, Failure> {
    let token = if let Some(token) = leaf.get_one::<String>("session-token") {
        Some(token.clone())
    } else if let Ok(token) = std::env::var("AXO_SESSION_TOKEN") {
        Some(token)
    } else {
        keychain_session_token()
    };
    let token = token
        .map(|token| token.trim().to_owned())
        .filter(|token| !token.is_empty())
        .ok_or_else(|| {
            Failure::input(
                "No Axo account session found. Sign in to Axo, or set AXO_SESSION_TOKEN=axo1.<account>.<secret>",
            )
        })?;
    if !token.starts_with("axo1.")
        || token.len() > 512
        || token.chars().any(|c| !c.is_ascii_graphic())
    {
        return Err(Failure::input(
            "Account session token must look like axo1.<account>.<secret>",
        ));
    }
    Ok(token)
}

#[cfg(target_os = "macos")]
fn keychain_session_token() -> Option<String> {
    for service in ["dev.leostera.axo.access", "dev.leostera.axo.phone.access"] {
        let output = std::process::Command::new("/usr/bin/security")
            .args([
                "find-generic-password",
                "-s",
                service,
                "-a",
                "session-token",
                "-w",
            ])
            .output()
            .ok()?;
        if output.status.success() {
            let token = String::from_utf8(output.stdout).ok()?.trim().to_owned();
            if !token.is_empty() {
                return Some(token);
            }
        }
    }
    None
}

#[cfg(not(target_os = "macos"))]
fn keychain_session_token() -> Option<String> {
    None
}

fn redact(text: &str, secrets: &[&str]) -> String {
    let mut text = text.to_owned();
    for secret in secrets {
        if !secret.is_empty() {
            text = text.replace(secret, "[redacted]");
        }
    }
    text
}

fn redacted_token(token: &str) -> String {
    if let Some((prefix, _)) = token.split_once('.') {
        let capped: String = prefix.chars().take(16).collect();
        return if prefix.chars().count() > 16 {
            format!("{capped}…")
        } else {
            capped
        };
    }
    let prefix: String = token.chars().take(12).collect();
    if token.chars().count() > 12 {
        format!("{prefix}…")
    } else {
        prefix
    }
}

fn validate_model_token(token: &str) -> Result<String, Failure> {
    let token = token.trim().to_owned();
    let invalid = || {
        Failure::input(
            "Model token must look like axo_mp_<8 hex>.<32 hex account>.<secret>",
        )
    };
    if token.len() > 256 || token.chars().any(|c| !c.is_ascii_graphic()) {
        return Err(invalid());
    }
    let mut parts = token.split('.');
    let (Some(prefix), Some(account), Some(secret), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(invalid());
    };
    let Some(tag) = prefix.strip_prefix(MODEL_TOKEN_PREFIX) else {
        return Err(invalid());
    };
    let hex = |value: &str| value.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase());
    let secret_ok = secret.len() == 43
        && secret
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if tag.len() != 8 || !hex(tag) || account.len() != 32 || !hex(account) || !secret_ok {
        return Err(invalid());
    }
    Ok(token)
}

fn validate_slug(slug: &str) -> Result<String, Failure> {
    let slug = slug.trim().to_ascii_lowercase();
    if slug.is_empty()
        || slug.len() > 128
        || !slug
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == ':')
        || slug.starts_with('-') || slug.starts_with(':')
    {
        return Err(Failure::input(format!(
            "Invalid provider slug: {slug}; use lowercase letters, digits, hyphens, or colons"
        )));
    }
    Ok(slug)
}

fn validate_token_id(id: &str) -> Result<String, Failure> {
    let id = id.trim();
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(Failure::input(
            "Model token id must contain only letters, digits, hyphens, or underscores",
        ));
    }
    Ok(id.to_owned())
}

fn read_json_object(path: &Path, label: &str) -> Result<Map<String, Value>, Failure> {
    match fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => Ok(Map::new()),
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(map)) => Ok(map),
            Ok(_) => Err(Failure::input(format!(
                "{label} must contain a JSON object; not modified"
            ))),
            Err(_) => Err(Failure::input(format!(
                "{label} is not valid JSON; not modified"
            ))),
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(Failure::input(format!("cannot read {label}: {error}"))),
    }
}

fn write_file_atomic(
    path: &Path,
    bytes: &[u8],
    secret: bool,
    default_mode: u32,
) -> Result<(), Failure> {
    let parent = path
        .parent()
        .ok_or_else(|| Failure::input("file path has no parent directory"))?;
    fs::create_dir_all(parent)
        .map_err(|error| Failure::input(format!("cannot create {}: {error}", parent.display())))?;
    let existing_mode = fs::metadata(path)
        .ok()
        .and_then(|metadata| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                Some(metadata.permissions().mode() & 0o777)
            }
            #[cfg(not(unix))]
            {
                let _ = metadata;
                None
            }
        })
        .unwrap_or(default_mode);
    let mode = if secret { 0o600 } else { existing_mode };
    let base_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("axo");
    let mut tmp = PathBuf::new();
    let mut file = None;
    for attempt in 0..8u32 {
        tmp = parent.join(format!(
            ".{base_name}.tmp.{}.{}",
            std::process::id(),
            attempt
        ));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(mode);
        }
        match options.open(&tmp) {
            Ok(opened) => {
                file = Some(opened);
                break;
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(Failure::input(format!(
                    "cannot write {}: {error}",
                    tmp.display()
                )));
            }
        }
    }
    let Some(mut file) = file else {
        return Err(Failure::input(format!(
            "cannot create a temporary file beside {}",
            path.display()
        )));
    };
    let written = file
        .write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|error| Failure::input(format!("cannot write {}: {error}", tmp.display())));
    drop(file);
    if let Err(error) = written {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    if let Err(error) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(Failure::input(format!(
            "cannot replace {}: {error}",
            path.display()
        )));
    }
    if secret {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
    }
    Ok(())
}

fn write_json(
    path: &Path,
    value: &Value,
    secret: bool,
    default_mode: u32,
) -> Result<(), Failure> {
    let mut bytes = serde_json::to_vec_pretty(value)
        .map_err(|error| Failure::transport(format!("cannot encode JSON: {error}")))?;
    bytes.push(b'\n');
    write_file_atomic(path, &bytes, secret, default_mode)
}

fn auth_path(agent_dir: &Path) -> PathBuf {
    agent_dir.join("auth.json")
}

fn models_path(agent_dir: &Path) -> PathBuf {
    agent_dir.join("models.json")
}

fn settings_path(agent_dir: &Path) -> PathBuf {
    agent_dir.join("settings.json")
}

pub(crate) fn store_model_token(
    agent_dir: &Path,
    provider_ids: &[String],
    token: &str,
) -> Result<PathBuf, Failure> {
    let token = validate_model_token(token)?;
    let path = auth_path(agent_dir);
    let mut auth = read_json_object(&path, "auth.json")?;
    for provider in provider_ids {
        auth.insert(
            provider.clone(),
            json!({ "type": "api_key", "key": token }),
        );
    }
    write_json(&path, &Value::Object(auth), true, 0o600)?;
    Ok(path)
}

pub(crate) fn read_stored_token(agent_dir: &Path, provider_id: &str) -> Option<String> {
    let path = auth_path(agent_dir);
    let text = fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let entry = value.get(provider_id)?;
    if entry.get("type")?.as_str()? != "api_key" {
        return None;
    }
    let key = entry.get("key")?.as_str()?.trim();
    (!key.is_empty()).then(|| key.to_owned())
}

pub(crate) fn write_models_config(agent_dir: &Path, base_url: &str) -> Result<PathBuf, Failure> {
    let base_url = parse_gateway_url(base_url)?;
    let path = models_path(agent_dir);
    let mut root = read_json_object(&path, "models.json")?;
    let providers = root
        .entry("providers")
        .or_insert_with(|| Value::Object(Map::new()));
    let providers = providers
        .as_object_mut()
        .ok_or_else(|| Failure::input("models.json providers must be a JSON object; not modified"))?;
    providers.insert(
        AXO_CLOUD_PROVIDER.to_owned(),
        json!({
            "name": "Axo Cloud",
            "baseUrl": base_url,
            "api": "openai-completions",
            "apiKey": format!("${AXO_CLOUD_TOKEN_ENV}"),
            "models": [{
                "id": AXO_CLOUD_MODEL,
                "name": "Axo Auto (automodel)",
                "reasoning": true,
                "input": ["text", "image"],
                "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
                "contextWindow": DEFAULT_CONTEXT_WINDOW,
                "maxTokens": DEFAULT_MAX_TOKENS,
                "compat": {
                    "supportsStore": false,
                    "supportsDeveloperRole": false,
                    "supportsUsageInStreaming": true,
                    "maxTokensField": "max_tokens"
                }
            }]
        }),
    );
    write_json(&path, &Value::Object(root), false, 0o644)?;
    Ok(path)
}

pub(crate) fn write_pi_default_provider(
    agent_dir: &Path,
    provider: &str,
    model: &str,
) -> Result<PathBuf, Failure> {
    let path = settings_path(agent_dir);
    let mut settings = read_json_object(&path, "settings.json")?;
    settings.insert("defaultProvider".into(), json!(provider));
    settings.insert("defaultModel".into(), json!(model));
    write_json(&path, &Value::Object(settings), false, 0o644)?;
    Ok(path)
}

pub(crate) fn clear_pi_default_provider(agent_dir: &Path) -> Result<PathBuf, Failure> {
    let path = settings_path(agent_dir);
    let mut settings = read_json_object(&path, "settings.json")?;
    if settings.get("defaultProvider").and_then(Value::as_str) == Some(AXO_CLOUD_PROVIDER) {
        settings.remove("defaultProvider");
        settings.remove("defaultModel");
    } else if settings.get("defaultModel").and_then(Value::as_str) == Some(AXO_CLOUD_MODEL) {
        settings.remove("defaultModel");
    }
    write_json(&path, &Value::Object(settings), false, 0o644)?;
    Ok(path)
}

async fn http_json(
    method: Method,
    url: &str,
    bearer: &str,
    body: Option<Value>,
    secrets: &[&str],
    timeout: Duration,
) -> Result<(u16, Value), Failure> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| Failure::transport(format!("HTTP client unavailable: {error}")))?;
    let mut request = client
        .request(method, url)
        .header("Authorization", format!("Bearer {bearer}"))
        .header("Accept", "application/json");
    if let Some(body) = body {
        request = request.json(&body);
    }
    let mut response = request.send().await.map_err(|error| {
        Failure::transport(redact(
            &format!("cannot reach Axo API: {error}"),
            secrets,
        ))
    })?;
    let status = response.status().as_u16();
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
                    return Err(Failure::transport("Axo API response was too large"));
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(error) => {
                return Err(Failure::transport(redact(
                    &format!("cannot read Axo API response: {error}"),
                    secrets,
                )));
            }
        }
    }
    let text = String::from_utf8_lossy(&bytes);
    let value = if text.trim().is_empty() {
        Value::Null
    } else {
        match serde_json::from_str::<Value>(&text) {
            Ok(value) => value,
            Err(_) if (200..300).contains(&status) => {
                return Err(Failure::transport("Axo API returned invalid JSON"));
            }
            Err(_) => Value::Null,
        }
    };
    Ok((status, value))
}

fn api_error_message(status: u16, body: &Value) -> String {
    let detail = body
        .get("error")
        .and_then(|error| {
            error
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| error.as_str())
        })
        .or_else(|| body.get("message").and_then(Value::as_str));
    match detail {
        Some(detail) => format!("Axo API returned HTTP {status}: {detail}"),
        None => format!("Axo API returned HTTP {status}"),
    }
}

fn map_api_status(status: u16, body: &Value, secrets: &[&str]) -> Failure {
    let message = redact(&api_error_message(status, body), secrets);
    match status {
        401 | 403 => Failure {
            code: 4,
            message: format!(
                "{message}. The account session is missing, expired, or lacks access; sign in again or update AXO_SESSION_TOKEN"
            ),
        },
        400 | 404 | 409 | 422 => Failure { code: 4, message },
        _ => Failure::transport(message),
    }
}

fn parse_created_token(body: &Value, _secrets: &[&str]) -> Result<Value, Failure> {
    let id = body.get("id").and_then(Value::as_str).unwrap_or("").trim();
    let token = body.get("token").and_then(Value::as_str).unwrap_or("").trim();
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let prefix = body
        .get("prefix")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let created_at = body
        .get("createdAt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if id.is_empty() || token.is_empty() {
        return Err(Failure::transport(
            "Axo API model token response omitted id or token",
        ));
    }
    let token = validate_model_token(token)?;
    Ok(json!({
        "id": id,
        "name": if name.is_empty() { "Axo Cloud token" } else { name },
        "prefix": if prefix.is_empty() { redacted_token(&token) } else { prefix.to_owned() },
        "createdAt": created_at,
        "token": token,
    }))
}

pub(crate) fn parse_redacted_tokens(body: &Value) -> Result<Vec<Value>, Failure> {
    let items = if let Some(array) = body.as_array() {
        array
    } else if let Some(object) = body.as_object() {
        object
            .get("tokens")
            .or_else(|| object.get("data"))
            .or_else(|| object.get("modelTokens"))
            .or_else(|| object.get("items"))
            .and_then(Value::as_array)
            .ok_or_else(|| Failure::transport("Axo API model token list was not an array"))?
    } else {
        return Err(Failure::transport(
            "Axo API model token list was not an array",
        ));
    };
    let mut redacted = Vec::with_capacity(items.len());
    for item in items {
        let Some(object) = item.as_object() else {
            continue;
        };
        let Some(id) = object.get("id").and_then(Value::as_str) else {
            continue;
        };
        redacted.push(json!({
            "id": id,
            "name": object.get("name").and_then(Value::as_str).unwrap_or(""),
            "prefix": object.get("prefix").and_then(Value::as_str).unwrap_or(""),
            "createdAt": object.get("createdAt").and_then(Value::as_str).unwrap_or(""),
            "lastUsedAt": object.get("lastUsedAt").cloned().unwrap_or(Value::Null),
        }));
    }
    Ok(redacted)
}

fn read_token_file(path: &str) -> Result<String, Failure> {
    let bytes = if path == "-" {
        let mut bytes = Vec::new();
        io::stdin()
            .take(4097)
            .read_to_end(&mut bytes)
            .map_err(|error| Failure::input(format!("cannot read token from stdin: {error}")))?;
        bytes
    } else {
        let metadata = fs::metadata(path)
            .map_err(|error| Failure::input(format!("cannot read token file: {error}")))?;
        if !metadata.is_file() {
            return Err(Failure::input("token file must be a regular file"));
        }
        let file = fs::File::open(path)
            .map_err(|error| Failure::input(format!("cannot read token file: {error}")))?;
        let mut bytes = Vec::new();
        file.take(4097)
            .read_to_end(&mut bytes)
            .map_err(|error| Failure::input(format!("cannot read token file: {error}")))?;
        bytes
    };
    if bytes.len() > 4096 {
        return Err(Failure::input("token file is too large"));
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| Failure::input("token file must be UTF-8"))?;
    validate_model_token(&text)
}

async fn token_create(matches: &ArgMatches, leaf: &ArgMatches) -> Result<(), Failure> {
    let name = leaf
        .get_one::<String>("name")
        .map(|name| name.trim().to_owned())
        .unwrap_or_default();
    if name.is_empty()
        || name.len() > 128
        || name.chars().any(|c| c.is_control())
    {
        return Err(Failure::input(
            "Token name must be 1–128 characters without control characters",
        ));
    }
    let origin = api_origin(leaf)?;
    let session = resolve_session_token(leaf)?;
    let agent_dir = agent_dir()?;
    let base_url = gateway_url(leaf, &origin, Some(&agent_dir), true)?;
    // Validate local configuration before minting a live token, so an invalid path or
    // malformed auth.json/models.json cannot leave an orphaned secret on the account.
    let _ = read_json_object(&auth_path(&agent_dir), "auth.json")?;
    let models_object = read_json_object(&models_path(&agent_dir), "models.json")?;
    if let Some(providers) = models_object.get("providers")
        && !providers.is_object()
    {
        return Err(Failure::input(
            "models.json providers must be a JSON object; not modified",
        ));
    }
    fs::create_dir_all(&agent_dir)
        .map_err(|error| Failure::input(format!("cannot create {}: {error}", agent_dir.display())))?;
    let mut provider_ids = vec![AXO_CLOUD_PROVIDER.to_owned()];
    if let Some(slugs) = leaf.get_many::<String>("provider") {
        for slug in slugs {
            provider_ids.push(format!("{AXO_CLOUD_PROVIDER}-{}", validate_slug(slug)?));
        }
    }
    let url = format!("{origin}/api/v1/account/model-tokens");
    let (status, body) = http_json(
        Method::POST,
        &url,
        &session,
        Some(json!({ "name": name })),
        &[&session],
        HTTP_TIMEOUT,
    )
    .await?;
    if status != 201 && status != 200 {
        return Err(map_api_status(status, &body, &[&session]));
    }
    let created = parse_created_token(&body, &[&session])?;
    let id = created["id"].as_str().unwrap_or("");
    let token = created["token"].as_str().expect("validated token");
    let orphan_hint = |error: Failure| Failure {
        code: error.code,
        message: format!(
            "Model token {id} was created but could not be stored: {}. Revoke it with `axo models token revoke --id {id}`",
            error.message
        ),
    };
    let stored = store_model_token(&agent_dir, &provider_ids, token).map_err(orphan_hint)?;
    let _models = write_models_config(&agent_dir, &base_url).map_err(orphan_hint)?;
    if matches.get_flag("json") {
        let mut object = created.clone();
        object["provider"] = json!(AXO_CLOUD_PROVIDER);
        object["providers"] = json!(provider_ids);
        object["baseUrl"] = json!(base_url);
        object["storedIn"] = json!(stored.display().to_string());
        return output(&object, true);
    }
    let prefix = created["prefix"].as_str().unwrap_or("");
    println!("Created Axo Cloud model token \"{name}\"");
    println!("  id:     {id}");
    println!("  prefix: {prefix}");
    println!("  stored: {} (providers: {})", stored.display(), provider_ids.join(", "));
    println!();
    println!("Enable on this host:");
    println!("  axo provider use axo-cloud");
    println!();
    println!("On a fresh host, set:");
    println!("  export {AXO_CLOUD_BASE_URL_ENV}={base_url}");
    println!("  export {AXO_CLOUD_TOKEN_ENV}={token}");
    println!("  # or pipe the token: printf '%s' \"${AXO_CLOUD_TOKEN_ENV}\" | axo provider use axo-cloud --token-file -");
    println!();
    println!("The token is shown once and is not printed again by `axo models token list`.");
    Ok(())
}

async fn token_list(matches: &ArgMatches, leaf: &ArgMatches) -> Result<(), Failure> {
    let origin = api_origin(leaf)?;
    let session = resolve_session_token(leaf)?;
    let url = format!("{origin}/api/v1/account/model-tokens");
    let (status, body) = http_json(
        Method::GET,
        &url,
        &session,
        None,
        &[&session],
        HTTP_TIMEOUT,
    )
    .await?;
    if status != 200 {
        return Err(map_api_status(status, &body, &[&session]));
    }
    let tokens = parse_redacted_tokens(&body)?;
    if matches.get_flag("json") {
        return output(&Value::Array(tokens), true);
    }
    println!("{:<38}  {:<24}  {:<16}  CREATED", "ID", "NAME", "PREFIX");
    for token in tokens {
        let id = token["id"].as_str().unwrap_or("");
        let name = token["name"].as_str().unwrap_or("");
        let prefix = token["prefix"].as_str().unwrap_or("");
        let created = token["createdAt"].as_str().unwrap_or("");
        println!("{id:<38}  {name:<24}  {prefix:<16}  {created}");
    }
    Ok(())
}

async fn token_revoke(matches: &ArgMatches, leaf: &ArgMatches) -> Result<(), Failure> {
    let id = validate_token_id(
        leaf.get_one::<String>("id")
            .map(String::as_str)
            .unwrap_or(""),
    )?;
    let origin = api_origin(leaf)?;
    let session = resolve_session_token(leaf)?;
    let url = format!("{origin}/api/v1/account/model-tokens/{id}");
    let (status, body) = http_json(
        Method::DELETE,
        &url,
        &session,
        None,
        &[&session],
        HTTP_TIMEOUT,
    )
    .await?;
    if status != 200 && status != 204 {
        return Err(map_api_status(status, &body, &[&session]));
    }
    if matches.get_flag("json") {
        return output(&json!({ "revoked": true, "id": id }), true);
    }
    println!("Revoked Axo Cloud model token {id}.");
    println!("A locally stored token in Pi auth.json was not changed; remove it or run `axo provider use default` if this host used it.");
    Ok(())
}

async fn daemon_set_provider(socket: &Path, provider: &str) -> Result<Value, Failure> {
    let mut client = Client::connect(socket).await?;
    client.negotiate().await?;
    client
        .call(
            "axo.config.set",
            json!({ "key": "model.provider", "value": provider }),
        )
        .await
}

async fn daemon_get_provider(socket: &Path) -> Option<String> {
    let mut client = Client::connect(socket).await.ok()?;
    client.negotiate().await.ok()?;
    let value = client
        .call("axo.config.get", json!({ "key": "model.provider" }))
        .await
        .ok()?;
    value.get("value").and_then(Value::as_str).map(str::to_owned)
}

async fn verify_gateway_token(base_url: &str, token: &str) -> Result<usize, Failure> {
    let url = format!("{base_url}/models");
    let (status, body) = http_json(
        Method::GET,
        &url,
        token,
        None,
        &[token],
        VERIFY_TIMEOUT,
    )
    .await?;
    if status == 401 || status == 403 {
        return Err(Failure {
            code: 4,
            message: format!(
                "Axo Cloud rejected the model token (HTTP {status}); nothing was changed"
            ),
        });
    }
    if status != 200 {
        let message = redact(&api_error_message(status, &body), &[token]);
        return Err(Failure {
            code: if status >= 500 { 3 } else { 4 },
            message,
        });
    }
    let count = body
        .get("data")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    Ok(count)
}

async fn provider_use(matches: &ArgMatches, leaf: &ArgMatches, socket: &Path) -> Result<(), Failure> {
    let choice = leaf
        .get_one::<String>("provider")
        .map(String::as_str)
        .unwrap_or("axo-cloud");
    let agent_dir = agent_dir()?;
    let origin = api_origin(leaf)?;
    if choice == "default" {
        let settings = clear_pi_default_provider(&agent_dir)?;
        let mut daemon = json!(null);
        let mut warning: Option<String> = None;
        let daemon_skipped = leaf.get_flag("no-daemon");
        if !daemon_skipped {
            match daemon_set_provider(socket, "default").await {
                Ok(value) => daemon = value,
                Err(error) => warning = Some(error.message),
            }
        }
        if matches.get_flag("json") {
            return output(
                &json!({
                    "provider": "default",
                    "settings": settings.display().to_string(),
                    "daemon": daemon,
                    "daemonSkipped": daemon_skipped,
                    "warning": warning,
                }),
                true,
            );
        }
        println!("Host model provider restored to default in Pi settings.");
        println!("  settings: {}", settings.display());
        if daemon_skipped {
            println!("  axod:     not contacted (--no-daemon)");
        } else if let Some(warning) = warning {
            println!("  axod:     not updated ({warning})");
        } else {
            println!("  axod:     model.provider=default");
        }
        return Ok(());
    }

    let base_url = gateway_url(leaf, &origin, Some(&agent_dir), true)?;
    let explicit_token = if let Some(path) = leaf.get_one::<String>("token-file") {
        Some(read_token_file(path)?)
    } else {
        match std::env::var(AXO_CLOUD_TOKEN_ENV) {
            Ok(token) if !token.trim().is_empty() => Some(validate_model_token(&token)?),
            _ => None,
        }
    };
    let token = match explicit_token {
        Some(token) => Some(token),
        None => read_stored_token(&agent_dir, AXO_CLOUD_PROVIDER),
    }
    .ok_or_else(|| {
        Failure::input(format!(
            "No Axo Cloud model token found. Set {AXO_CLOUD_TOKEN_ENV}, pass --token-file, or run `axo models token create --name <host>`"
        ))
    })?;
    let token = validate_model_token(&token)?;

    // Validate the token before changing any configuration when the gateway is reachable.
    let _ = read_json_object(&auth_path(&agent_dir), "auth.json")?;
    let _ = read_json_object(&models_path(&agent_dir), "models.json")?;
    let _ = read_json_object(&settings_path(&agent_dir), "settings.json")?;
    let mut verified_models: Option<usize> = None;
    let mut verify_warning: Option<String> = None;
    match verify_gateway_token(&base_url, &token).await {
        Ok(count) => verified_models = Some(count),
        Err(error) if error.code == 3 => verify_warning = Some(error.message),
        Err(error) => return Err(error),
    }

    let stored = store_model_token(&agent_dir, &[AXO_CLOUD_PROVIDER.to_owned()], &token)?;
    let models = write_models_config(&agent_dir, &base_url)?;
    let settings = write_pi_default_provider(&agent_dir, AXO_CLOUD_PROVIDER, AXO_CLOUD_MODEL)?;

    let mut daemon = json!(null);
    let mut daemon_warning: Option<String> = None;
    let daemon_skipped = leaf.get_flag("no-daemon");
    if !daemon_skipped {
        match daemon_set_provider(socket, AXO_CLOUD_PROVIDER).await {
            Ok(value) => daemon = value,
            Err(error) => daemon_warning = Some(error.message),
        }
    }

    if matches.get_flag("json") {
        return output(
            &json!({
                "provider": AXO_CLOUD_PROVIDER,
                "model": AXO_CLOUD_MODEL,
                "baseUrl": base_url,
                "tokenPrefix": redacted_token(&token),
                "storedIn": stored.display().to_string(),
                "models": models.display().to_string(),
                "settings": settings.display().to_string(),
                "verifiedModels": verified_models,
                "verifyWarning": verify_warning,
                "daemon": daemon,
                "daemonSkipped": daemon_skipped,
                "daemonWarning": daemon_warning,
            }),
            true,
        );
    }
    println!("Axo Cloud enabled on this host.");
    println!("  provider: {AXO_CLOUD_PROVIDER}");
    println!("  model:    {AXO_CLOUD_MODEL}");
    println!("  base URL: {base_url}");
    println!("  token:    {} (stored in {})", redacted_token(&token), stored.display());
    println!("  Pi:       {} (defaultProvider/defaultModel)", settings.display());
    println!("  models:   {}", models.display());
    if daemon_skipped {
        println!("  axod:     not contacted (--no-daemon)");
    } else if let Some(warning) = &daemon_warning {
        println!("  axod:     not updated ({warning}); run again after Axo starts");
    } else {
        println!("  axod:     model.provider=axo-cloud");
    }
    if let Some(warning) = verify_warning {
        println!("  verify:   skipped ({warning})");
    } else if let Some(count) = verified_models {
        println!("  verify:   gateway accepted token; {count} model(s) listed");
    }
    println!();
    println!("Verify with a smoke prompt:");
    println!("  pi --provider axo-cloud --model axo-auto/automodel -p \"Reply with OK\"");
    println!("Or from the Axo app, start a new Session; it opens on Axo Cloud / axo-auto/automodel.");
    Ok(())
}

async fn provider_status(matches: &ArgMatches, leaf: &ArgMatches, socket: &Path) -> Result<(), Failure> {
    let agent_dir = agent_dir()?;
    let origin = api_origin(leaf)?;
    let base_url = gateway_url(leaf, &origin, Some(&agent_dir), true)?;
    let settings = read_json_object(&settings_path(&agent_dir), "settings.json")?;
    let default_provider = settings
        .get("defaultProvider")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let default_model = settings
        .get("defaultModel")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let token = read_stored_token(&agent_dir, AXO_CLOUD_PROVIDER);
    let token_display = token.as_deref().map(redacted_token).unwrap_or_default();
    let daemon = daemon_get_provider(socket).await;
    if matches.get_flag("json") {
        return output(
            &json!({
                "defaultProvider": default_provider,
                "defaultModel": default_model,
                "tokenStored": token.is_some(),
                "tokenPrefix": token_display,
                "baseUrl": base_url,
                "authFile": auth_path(&agent_dir).display().to_string(),
                "daemonModelProvider": daemon,
            }),
            true,
        );
    }
    println!("Pi default provider: {}", if default_provider.is_empty() { "(unset)" } else { &default_provider });
    println!("Pi default model:    {}", if default_model.is_empty() { "(unset)" } else { &default_model });
    println!("Axo Cloud token:     {}", if token.is_some() { format!("stored ({token_display})") } else { "not stored".into() });
    println!("Gateway base URL:    {base_url}");
    println!("axod model.provider: {}", daemon.as_deref().unwrap_or("(unreachable or unset)"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    const SAMPLE_TOKEN: &str =
        "axo_mp_deadbeef.0123456789abcdef0123456789abcdef.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    fn temp_dir(name: &str) -> PathBuf {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "axo-cloud-test-{name}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn command_tree_parses_token_and_provider_commands() {
        let root = crate::command();
        root.clone().debug_assert();
        assert!(root.clone().try_get_matches_from(["axo", "models", "token", "create", "--name", "mac"]).is_ok());
        assert!(root.clone().try_get_matches_from(["axo", "models", "token", "list"]).is_ok());
        assert!(root.clone().try_get_matches_from(["axo", "models", "token", "revoke", "--id", "tok_1"]).is_ok());
        assert!(root.clone().try_get_matches_from(["axo", "provider", "use", "axo-cloud"]).is_ok());
        assert!(root.clone().try_get_matches_from(["axo", "provider", "use", "default"]).is_ok());
        assert!(root.try_get_matches_from(["axo", "provider", "use", "bogus"]).is_err());
    }

    #[test]
    fn stores_auth_token_preserving_other_providers_and_redacts() {
        let dir = temp_dir("auth");
        let path = auth_path(&dir);
        fs::write(
            &path,
            r#"{"openai":{"type":"api_key","key":"sk-other"},"anthropic":{"type":"oauth","refresh":"r","access":"a","expires":1}}"#,
        )
        .unwrap();
        let token = SAMPLE_TOKEN;
        let stored = store_model_token(&dir, &["axo-cloud".into(), "axo-cloud-anthropic".into()], token).unwrap();
        assert_eq!(stored, path);
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed["openai"]["key"], "sk-other");
        assert_eq!(parsed["anthropic"]["type"], "oauth");
        assert_eq!(parsed["axo-cloud"]["type"], "api_key");
        assert_eq!(parsed["axo-cloud"]["key"], token);
        assert_eq!(parsed["axo-cloud-anthropic"]["key"], token);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert_eq!(read_stored_token(&dir, "axo-cloud").as_deref(), Some(token));
        assert_eq!(redacted_token(token), "axo_mp_deadbeef");
        assert!(!redacted_token(token).contains("secret_value"));
        assert_eq!(redact(&format!("oops {token} leaked"), &[token]), "oops [redacted] leaked");
        assert!(store_model_token(&dir, &["axo-cloud".into()], "not-a-token").is_err());
        assert!(store_model_token(&dir, &["axo-cloud".into()], "axo_mp_bad\nvalue").is_err());
        assert!(store_model_token(&dir, &["axo-cloud".into()], "axo_mp_").is_err());
        assert!(store_model_token(&dir, &["axo-cloud".into()], "axo_mp_deadbeef.short.AAAA").is_err());
    }

    #[test]
    fn list_parser_drops_any_token_field_and_accepts_wrappers() {
        let body = json!({
            "tokens": [
                { "id": "t1", "name": "mac", "prefix": "axo_mp_abc", "createdAt": "2026-01-01T00:00:00Z", "token": "axo_mp_should_never_print" }
            ]
        });
        let parsed = parse_redacted_tokens(&body).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["id"], "t1");
        assert!(parsed[0].get("token").is_none());
        assert!(!serde_json::to_string(&parsed).unwrap().contains("should_never_print"));
        assert_eq!(parse_redacted_tokens(&json!([{"id":"t2","name":"linux","prefix":"axo_mp_x"}])).unwrap().len(), 1);
        assert!(parse_redacted_tokens(&json!({"unexpected": true})).is_err());
    }

    #[test]
    fn models_and_settings_config_are_written_and_default_cleared() {
        let dir = temp_dir("config");
        let models = write_models_config(&dir, "http://127.0.0.1:8787/inference/v1/").unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&models).unwrap()).unwrap();
        assert_eq!(parsed["providers"]["axo-cloud"]["baseUrl"], "http://127.0.0.1:8787/inference/v1");
        assert_eq!(parsed["providers"]["axo-cloud"]["apiKey"], "$AXO_CLOUD_MODEL_TOKEN");
        assert_eq!(parsed["providers"]["axo-cloud"]["models"][0]["id"], "axo-auto/automodel");
        // Preserves existing providers and other settings.
        fs::write(&models, r#"{"providers":{"other":{"baseUrl":"http://x"}}}"#).unwrap();
        write_models_config(&dir, "https://axo.leostera.dev/inference/v1").unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&models).unwrap()).unwrap();
        assert_eq!(parsed["providers"]["other"]["baseUrl"], "http://x");
        assert_eq!(parsed["providers"]["axo-cloud"]["baseUrl"], "https://axo.leostera.dev/inference/v1");

        let settings = write_pi_default_provider(&dir, AXO_CLOUD_PROVIDER, AXO_CLOUD_MODEL).unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&settings).unwrap()).unwrap();
        assert_eq!(parsed["defaultProvider"], "axo-cloud");
        assert_eq!(parsed["defaultModel"], "axo-auto/automodel");
        // A non-automodel model selected while on axo-cloud is cleared with the provider.
        write_pi_default_provider(&dir, AXO_CLOUD_PROVIDER, "anthropic/claude-sonnet-4-6").unwrap();
        clear_pi_default_provider(&dir).unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&settings).unwrap()).unwrap();
        assert!(parsed.get("defaultProvider").is_none());
        assert!(parsed.get("defaultModel").is_none());
    }

    #[test]
    fn rejects_unsafe_urls_tokens_slugs_and_ids() {
        assert_eq!(parse_api_origin("https://axo.leostera.dev").unwrap(), "https://axo.leostera.dev");
        assert_eq!(parse_api_origin("http://127.0.0.1:8787/").unwrap(), "http://127.0.0.1:8787");
        for bad in ["http://axo.leostera.dev", "https://user:pass@axo.leostera.dev", "https://axo.leostera.dev/api", "https://axo.leostera.dev?x=1", "not a url"] {
            assert!(parse_api_origin(bad).is_err(), "{bad}");
        }
        assert_eq!(parse_gateway_url("https://axo.leostera.dev/inference/v1/").unwrap(), "https://axo.leostera.dev/inference/v1");
        assert_eq!(parse_gateway_url("https://axo.leostera.dev/inference/providers/anthropic/v1").unwrap(), "https://axo.leostera.dev/inference/providers/anthropic/v1");
        assert!(parse_gateway_url("https://axo.leostera.dev/").is_err());
        assert_eq!(validate_slug("Anthropic").unwrap(), "anthropic");
        for bad in ["", "../x", "-x", "a b", "a/b"] {
            assert!(validate_slug(bad).is_err(), "{bad}");
        }
        for bad in ["", "../x", "a/b", "a b", "a\nb"] {
            assert!(validate_token_id(bad).is_err(), "{bad}");
        }
    }

    /// Tiny one-shot HTTP server for CLI behavior tests.
    fn mock_server(responses: Vec<(u16, Value)>) -> (String, Arc<Mutex<Vec<(String, String, Value)>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let recorded_clone = recorded.clone();
        std::thread::spawn(move || {
            for (status, body) in responses {
                let Ok((mut stream, _)) = listener.accept() else { return; };
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let header_end = loop {
                    let read = stream.read(&mut chunk).unwrap_or(0);
                    if read == 0 {
                        break raw.len();
                    }
                    raw.extend_from_slice(&chunk[..read]);
                    if let Some(position) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
                        break position + 4;
                    }
                };
                let header_text = String::from_utf8_lossy(&raw[..header_end]).to_ascii_lowercase();
                let content_length = header_text
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:").map(str::trim))
                    .and_then(|value| value.parse::<usize>().ok())
                    .unwrap_or(0);
                while raw.len().saturating_sub(header_end) < content_length {
                    let read = stream.read(&mut chunk).unwrap_or(0);
                    if read == 0 {
                        break;
                    }
                    raw.extend_from_slice(&chunk[..read]);
                }
                let text = String::from_utf8_lossy(&raw);
                let request_line = text.lines().next().unwrap_or("");
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or("").to_owned();
                let path = parts.next().unwrap_or("").to_owned();
                let auth = text
                    .lines()
                    .find_map(|line| line.to_ascii_lowercase().strip_prefix("authorization: bearer ").map(|_| line.split_once(':').map(|(_, value)| value.trim().to_owned()).unwrap_or_default()))
                    .unwrap_or_default();
                let body_text = text.split("\r\n\r\n").nth(1).unwrap_or("");
                let parsed_body = serde_json::from_str(body_text).unwrap_or(Value::Null);
                recorded_clone.lock().unwrap().push((method, path, json!({"auth": auth, "body": parsed_body})));
                let body_text = body.to_string();
                let response = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_text}",
                    body_text.len()
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        (format!("http://{address}"), recorded)
    }

    #[test]
    fn token_create_stores_token_and_list_redacts_against_mock_api() {
        let dir = temp_dir("mock");
        let token = SAMPLE_TOKEN;
        let session = "axo1.11111111-2222-4333-8444-555555555555.sessionsecret";
        let (origin, recorded) = mock_server(vec![
            (201, json!({
                "id": "tok_123",
                "name": "mac",
                "token": token,
                "prefix": "axo_mp_deadbeef",
                "createdAt": "2026-01-01T00:00:00Z"
            })),
            (200, json!([
                { "id": "tok_123", "name": "mac", "prefix": "axo_mp_deadbeef", "createdAt": "2026-01-01T00:00:00Z", "token": token }
            ])),
            (200, json!({ "revoked": true })),
        ]);
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let root = crate::command();
        let matches = root.try_get_matches_from([
            "axo",
            "--json",
            "models",
            "token",
            "create",
            "--name",
            "mac",
            "--api-url",
            &origin,
            "--session-token",
            session,
        ]).unwrap();
        let (path, leaf) = crate::selection(&matches);
        // Run through the CLI implementation, writing to an explicit agent dir via env is avoided
        // by calling the helpers directly with the mock API.
        let url = format!("{origin}/api/v1/account/model-tokens");
        let (status, body) = runtime.block_on(http_json(
            Method::POST,
            &url,
            session,
            Some(json!({"name": "mac"})),
            &[session],
            HTTP_TIMEOUT,
        )).unwrap();
        assert_eq!(status, 201);
        let created = parse_created_token(&body, &[session]).unwrap();
        assert_eq!(created["token"], token);
        let stored = store_model_token(&dir, &["axo-cloud".into()], token).unwrap();
        assert!(stored.exists());
        assert_eq!(read_stored_token(&dir, "axo-cloud").as_deref(), Some(token));
        let _ = (path, leaf);

        let (status, body) = runtime.block_on(http_json(
            Method::GET,
            &url,
            session,
            None,
            &[session],
            HTTP_TIMEOUT,
        )).unwrap();
        assert_eq!(status, 200);
        let listed = parse_redacted_tokens(&body).unwrap();
        let list_text = serde_json::to_string(&listed).unwrap();
        assert!(!list_text.contains(token), "list must never expose token");
        assert!(list_text.contains("axo_mp_deadbeef"));
        assert!(listed[0].get("token").is_none());

        let revoke_url = format!("{origin}/api/v1/account/model-tokens/tok_123");
        let (status, _) = runtime.block_on(http_json(
            Method::DELETE,
            &revoke_url,
            session,
            None,
            &[session],
            HTTP_TIMEOUT,
        )).unwrap();
        assert_eq!(status, 200);
        let requests = recorded.lock().unwrap();
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[0].0, "POST");
        assert_eq!(requests[0].1, "/api/v1/account/model-tokens");
        assert_eq!(requests[0].2["auth"], format!("Bearer {session}"));
        assert_eq!(requests[0].2["body"]["name"], "mac");
        assert_eq!(requests[1].0, "GET");
        assert_eq!(requests[2].0, "DELETE");
        assert_eq!(requests[2].1, "/api/v1/account/model-tokens/tok_123");
    }

    #[test]
    fn verify_gateway_token_redacts_echoed_token_on_errors() {
        let (origin, _recorded) = mock_server(vec![(
            500,
            json!({"error": {"message": format!("upstream echoed {SAMPLE_TOKEN}")}}),
        )]);
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let failure = runtime
            .block_on(verify_gateway_token(&format!("{origin}/inference/v1"), SAMPLE_TOKEN))
            .unwrap_err();
        assert_eq!(failure.code, 3);
        assert!(!failure.message.contains(SAMPLE_TOKEN), "{}", failure.message);
        assert!(failure.message.contains("[redacted]"));
    }

    #[test]
    fn token_create_validates_local_config_before_minting() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let dir = temp_dir("prevalidate");
        fs::write(models_path(&dir), "{not valid json").unwrap();
        let (origin, recorded) = mock_server(vec![(
            201,
            json!({"id":"tok_1","name":"mac","token":SAMPLE_TOKEN,"prefix":"axo_mp_deadbeef","createdAt":"2026-01-01T00:00:00Z"}),
        )]);
        let saved: Vec<(&str, Option<String>)> = [
            "PI_CODING_AGENT_DIR",
            "AXO_SESSION_TOKEN",
            "AXO_RELAY_URL",
            "AXO_CLOUD_BASE_URL",
        ]
        .into_iter()
        .map(|name| (name, std::env::var(name).ok()))
        .collect();
        unsafe {
            std::env::set_var("PI_CODING_AGENT_DIR", &dir);
            std::env::set_var("AXO_SESSION_TOKEN", "axo1.11111111-2222-4333-8444-555555555555.sessionsecret");
            std::env::set_var("AXO_RELAY_URL", &origin);
            std::env::remove_var("AXO_CLOUD_BASE_URL");
        }
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let matches = crate::command()
            .try_get_matches_from(["axo", "models", "token", "create", "--name", "mac", "--json"])
            .unwrap();
        let (path, leaf) = crate::selection(&matches);
        let socket = dir.join("axod.sock");
        let failure = run(&runtime, &matches, &path, leaf, &socket).unwrap_err();
        assert!(failure.message.contains("models.json"), "{}", failure.message);
        assert!(
            recorded.lock().unwrap().is_empty(),
            "no token may be minted when local config validation fails"
        );
        for (name, value) in saved {
            unsafe {
                match value {
                    Some(value) => std::env::set_var(name, value),
                    None => std::env::remove_var(name),
                }
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn gateway_url_prefers_explicit_api_url_and_status_reads_models_json() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let dir = temp_dir("gateway-precedence");
        write_models_config(&dir, "https://staging.example/inference/v1").unwrap();
        let saved: Vec<(&str, Option<String>)> = ["AXO_CLOUD_BASE_URL", "AXO_RELAY_URL"]
            .into_iter()
            .map(|name| (name, std::env::var(name).ok()))
            .collect();
        unsafe {
            std::env::set_var("AXO_CLOUD_BASE_URL", "http://127.0.0.1:9/inference/v1");
            std::env::remove_var("AXO_RELAY_URL");
        }
        let matches = crate::command()
            .try_get_matches_from(["axo", "provider", "status", "--api-url", "http://127.0.0.1:8787"])
            .unwrap();
        let (_, leaf) = crate::selection(&matches);
        assert_eq!(
            gateway_url(leaf, "http://127.0.0.1:8787", Some(&dir), true).unwrap(),
            "http://127.0.0.1:8787/inference/v1",
            "explicit --api-url must beat AXO_CLOUD_BASE_URL"
        );
        unsafe { std::env::remove_var("AXO_CLOUD_BASE_URL"); }
        let matches = crate::command()
            .try_get_matches_from(["axo", "provider", "status"])
            .unwrap();
        let (_, leaf) = crate::selection(&matches);
        assert_eq!(
            gateway_url(leaf, "https://axo.leostera.dev", Some(&dir), true).unwrap(),
            "https://staging.example/inference/v1",
            "status should reflect the stored models.json gateway URL"
        );
        unsafe { std::env::set_var("AXO_RELAY_URL", "http://127.0.0.1:8787"); }
        assert_eq!(
            gateway_url(leaf, "http://127.0.0.1:8787", Some(&dir), true).unwrap(),
            "http://127.0.0.1:8787/inference/v1",
            "AXO_RELAY_URL must beat a stored models.json URL, matching pi-axo precedence"
        );
        for (name, value) in saved {
            unsafe {
                match value {
                    Some(value) => std::env::set_var(name, value),
                    None => std::env::remove_var(name),
                }
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn api_errors_never_echo_the_session_token() {
        let session = "axo1.11111111-2222-4333-8444-555555555555.sessionsecret";
        let failure = map_api_status(401, &json!({"error": {"message": format!("bad token {session}")}}), &[session]);
        assert_eq!(failure.code, 4);
        assert!(!failure.message.contains("sessionsecret"));
        assert!(failure.message.contains("[redacted]"));
    }

    #[test]
    fn cli_commands_create_list_revoke_and_enable_provider_against_mock() {
        // Serialize env mutation with the other tests in this module.
        let _guard = ENV_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let dir = temp_dir("cli-behavior");
        let token = SAMPLE_TOKEN;
        let session = "axo1.11111111-2222-4333-8444-555555555555.sessionsecret";
        let (origin, recorded) = mock_server(vec![
            (201, json!({"id":"tok_1","name":"mac","token":token,"prefix":"axo_mp_deadbeef","createdAt":"2026-01-01T00:00:00Z"})),
            (200, json!([{"id":"tok_1","name":"mac","prefix":"axo_mp_deadbeef","createdAt":"2026-01-01T00:00:00Z","token":token}])),
            (200, json!({"ok":true})),
            (200, json!({"data":[{"id":"axo-auto/automodel"},{"id":"anthropic/claude-sonnet-4-6"}]})),
        ]);
        let gateway = format!("{origin}/inference/v1");
        let socket = dir.join("axod.sock");
        let saved: Vec<(&str, Option<String>)> = [
            "PI_CODING_AGENT_DIR",
            "AXO_CLOUD_MODEL_TOKEN",
            "AXO_CLOUD_BASE_URL",
            "AXO_SESSION_TOKEN",
            "AXO_RELAY_URL",
        ]
        .into_iter()
        .map(|name| (name, std::env::var(name).ok()))
        .collect();
        unsafe {
            std::env::set_var("PI_CODING_AGENT_DIR", &dir);
            std::env::remove_var("AXO_CLOUD_MODEL_TOKEN");
            std::env::remove_var("AXO_CLOUD_BASE_URL");
            std::env::set_var("AXO_SESSION_TOKEN", session);
            std::env::set_var("AXO_RELAY_URL", &origin);
        }
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();

        // `axo models token create --name mac` (human output contains the token once).
        let matches = crate::command()
            .try_get_matches_from(["axo", "models", "token", "create", "--name", "mac"])
            .unwrap();
        let (path, leaf) = crate::selection(&matches);
        run(&runtime, &matches, &path, leaf, &socket).unwrap();
        assert_eq!(read_stored_token(&dir, "axo-cloud").as_deref(), Some(token));
        let models: Value = serde_json::from_str(&fs::read_to_string(models_path(&dir)).unwrap()).unwrap();
        assert_eq!(models["providers"]["axo-cloud"]["baseUrl"], gateway);

        // `axo models token list --json` succeeds and does not leak the token.
        let matches = crate::command()
            .try_get_matches_from(["axo", "models", "token", "list", "--json"])
            .unwrap();
        let (path, leaf) = crate::selection(&matches);
        run(&runtime, &matches, &path, leaf, &socket).unwrap();

        // `axo models token revoke --id tok_1 --json`
        let matches = crate::command()
            .try_get_matches_from(["axo", "models", "token", "revoke", "--id", "tok_1", "--json"])
            .unwrap();
        let (path, leaf) = crate::selection(&matches);
        run(&runtime, &matches, &path, leaf, &socket).unwrap();

        // `axo provider use axo-cloud --no-daemon --json` flips Pi files and verifies token.
        let matches = crate::command()
            .try_get_matches_from(["axo", "provider", "use", "axo-cloud", "--no-daemon", "--json"])
            .unwrap();
        let (path, leaf) = crate::selection(&matches);
        run(&runtime, &matches, &path, leaf, &socket).unwrap();
        let settings: Value = serde_json::from_str(&fs::read_to_string(settings_path(&dir)).unwrap()).unwrap();
        assert_eq!(settings["defaultProvider"], "axo-cloud");
        assert_eq!(settings["defaultModel"], "axo-auto/automodel");
        let models: Value = serde_json::from_str(&fs::read_to_string(models_path(&dir)).unwrap()).unwrap();
        assert_eq!(models["providers"]["axo-cloud"]["baseUrl"], gateway);

        // `axo provider use default --no-daemon --json` clears only our defaults.
        let matches = crate::command()
            .try_get_matches_from(["axo", "provider", "use", "default", "--no-daemon", "--json"])
            .unwrap();
        let (path, leaf) = crate::selection(&matches);
        run(&runtime, &matches, &path, leaf, &socket).unwrap();
        let settings: Value = serde_json::from_str(&fs::read_to_string(settings_path(&dir)).unwrap()).unwrap();
        assert!(settings.get("defaultProvider").is_none());

        // `axo provider status --json` succeeds.
        let matches = crate::command()
            .try_get_matches_from(["axo", "provider", "status", "--json"])
            .unwrap();
        let (path, leaf) = crate::selection(&matches);
        run(&runtime, &matches, &path, leaf, &socket).unwrap();

        let requests = recorded.lock().unwrap();
        assert_eq!(requests.len(), 4);
        assert_eq!(requests[0].0, "POST");
        assert_eq!(requests[1].0, "GET");
        assert_eq!(requests[2].0, "DELETE");
        assert_eq!(requests[3].0, "GET");
        assert_eq!(requests[3].1, "/inference/v1/models");
        assert_eq!(requests[3].2["auth"], format!("Bearer {token}"));
        drop(requests);
        for (name, value) in saved {
            unsafe {
                match value {
                    Some(value) => std::env::set_var(name, value),
                    None => std::env::remove_var(name),
                }
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
