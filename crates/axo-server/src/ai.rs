//! Host-side AI boundary. This Axo ships no local inference: every `ai.*` request is refused
//! before anything is fetched or run, so scripts learn at once that this host cannot serve it.
use axo_protocol::rpc::MethodError;
use axo_protocol::rpc::error_code::REFUSED;
use serde_json::Value;

use crate::core::Core;

pub(crate) const UNAVAILABLE: &str = "this Axo does not run local models; use a cloud model instead";

pub(crate) async fn execute(
    _core: &Core,
    _request: axo_relay::ai::AiParams,
    _cancel: axo_ipc::Stop,
) -> Result<Value, MethodError> {
    Err(MethodError::new(REFUSED, UNAVAILABLE))
}
