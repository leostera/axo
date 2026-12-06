//! `axo.session.webview.store`: this Session's agent stores one HTML page in the account's assets.
//!
//! The caller must belong to the Session. A path must stay inside that Session's folder after
//! symlinks are resolved. The HTML is not logged.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use axo_ipc::{ErrorCode, RpcError, TypedMethods};
use axo_protocol::asset::{AssetName, AssetType};
use axo_protocol::rpc::{self, method};
use axo_protocol::SessionId;
use jsonrpc_core::IoHandler;
use serde::Deserialize;

use crate::core::Core;

const INLINE_BYTES: usize = 1024 * 1024;
const FILE_BYTES: u64 = 8 * 1024 * 1024;

pub(crate) fn register(methods: &mut IoHandler, core: Arc<Core>) {
    methods.add_typed(
        method::SESSION_WEBVIEW_STORE,
        "expected {sessionId, name, html|path}",
        move |request: StoreWebview| {
            let core = Arc::clone(&core);
            async move { store(&core, request).await }
        },
    );
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoreWebview {
    session_id: SessionId,
    name: String,
    #[serde(default)]
    public: bool,
    html: Option<String>,
    path: Option<String>,
}

async fn store(core: &Core, request: StoreWebview) -> Result<axo_protocol::asset::Attachment, RpcError> {
    crate::callers::act_as(core, &axo_ipc::peer::current(), request.session_id)?;
    let name = AssetName::parse(request.name).map_err(|_| refused("the page needs a file name"))?;
    let mime = AssetType::parse("text/html").expect("text/html is an asset type");
    let handle = core
        .registry
        .get(request.session_id)
        .ok_or_else(|| refused("that Session is not open"))?;
    let folder = handle
        .with(|session| session.folder())
        .await
        .map_err(|_| refused("that Session is not open"))?;
    let bytes = match (request.html, request.path) {
        (Some(html), None) => {
            if html.is_empty() || html.len() > INLINE_BYTES {
                return Err(refused("html must be 1 to 1 MiB of UTF-8"));
            }
            html.into_bytes()
        }
        (None, Some(path)) => read_session_file(&folder, Path::new(&path))
            .await
            .map_err(|error| refused(&error))?,
        _ => return Err(refused("provide html or path, not both")),
    };
    let source = core.assets.get().ok_or_else(|| RpcError {
        code: ErrorCode::ServerError(rpc::error_code::NOT_CONNECTED),
        message: "the page could not be stored: this Mac is not connected to Axo".into(),
        data: None,
    })?;
    let stored = axo_relay::assets::upload(&source, &bytes, name, mime)
        .await
        .map_err(|_| refused("the page could not be stored"))?;
    if request.public {
        axo_relay::assets::publish_widget(&source, &stored.asset)
            .await
            .map_err(|_| refused("the page was stored but publication was not confirmed"))?;
    }
    log::info!(
        "event=assets.save type=text/html bytes={} outcome=stored",
        stored.size
    );
    Ok(stored)
}

async fn read_session_file(folder: &Path, requested: &Path) -> Result<Vec<u8>, String> {
    let file = contained(folder, requested)?;
    let metadata = tokio::fs::metadata(&file)
        .await
        .map_err(|_| "the page file could not be read".to_string())?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > FILE_BYTES {
        return Err("the page file must be a regular file of at most 8 MiB".into());
    }
    tokio::fs::read(&file)
        .await
        .map_err(|_| "the page file could not be read".into())
}

/// The canonical file, only when every path component stays inside the Session folder.
fn contained(folder: &Path, requested: &Path) -> Result<PathBuf, String> {
    if !requested.is_absolute() {
        return Err("path must be absolute".into());
    }
    let folder = folder
        .canonicalize()
        .map_err(|_| "this Session's folder is unavailable".to_string())?;
    let file = requested
        .canonicalize()
        .map_err(|_| "the page file could not be read".to_string())?;
    let relative = file.strip_prefix(&folder).map_err(|_| {
        "the page must be inside this Session's folder".to_string()
    })?;
    if relative.components().any(|component| component == Component::ParentDir) {
        return Err("the page must be inside this Session's folder".into());
    }
    Ok(file)
}

fn refused(message: &str) -> RpcError {
    RpcError {
        code: ErrorCode::InvalidParams,
        message: message.into(),
        data: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_store_requests_remain_private() {
        let mut params = serde_json::json!({
            "sessionId": "2bb63e1a-d10e-4c92-82d9-66be47d4e24e",
            "name": "page.html",
            "html": "<p>widget</p>"
        });
        assert!(!serde_json::from_value::<StoreWebview>(params.clone()).unwrap().public);
        params["public"] = true.into();
        assert!(serde_json::from_value::<StoreWebview>(params).unwrap().public);
    }

    #[test]
    fn a_symlink_outside_the_session_folder_is_not_a_page() {
        let root = std::env::temp_dir().join(format!("axo-webview-{}", std::process::id()));
        let folder = root.join("session");
        let outside = root.join("secret.html");
        let link = folder.join("page.html");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(&outside, b"<p>secret</p>").unwrap();
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert!(contained(&folder, &link).is_err());
        std::fs::write(&folder.join("inside.html"), b"<p>ok</p>").unwrap();
        assert!(contained(&folder, &folder.join("inside.html")).is_ok());
        let _ = std::fs::remove_dir_all(&root);
    }
}
