//! A branch selects a prefix of a confirmed account snapshot. Local histories are
//! opened through the catalog, never from a path supplied by the caller.
use super::{Point, Request, disconnected, host, snapshot_error, unavailable, unique};
use crate::{core::Core, relay_host, sessions};
use axo_agent::PiForkHistory;
use axo_protocol::{SessionStatus, rpc::MethodError, rpc::error_code::REFUSED};
use axo_relay::peers::{CopyState, Place, SnapshotLines};
use std::fs::{File, Metadata};
use std::io::{BufRead, BufReader, Seek};
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::PathBuf;
use std::sync::Arc;

fn changed() -> MethodError {
    MethodError::new(
        REFUSED,
        "The source session changed or is busy. Refresh and try again.",
    )
    .with_data(serde_json::json!({"kind":"branchSourceChanged","created":false}))
}

enum Source {
    Remote(SnapshotLines),
    Local,
}

/// Ask the authenticated follower for its own published index when branching locally.
/// A peer snapshot pins its inode in the same inspection that verifies its epoch.
async fn confirmed(
    core: &Core,
    account: &str,
    request: &Request,
    point: &Point,
) -> Result<Source, MethodError> {
    let live = &core.peers.access().map_err(|_| disconnected())?.live;
    let place = Place::of(&request.source_host_id, &request.session_id.to_string())
        .ok_or_else(unavailable)?;
    let local = place.host_id == core.host_id;
    let account = account.to_owned();
    let point = point.clone();
    let (epoch, head) = (request.epoch, request.head);
    crate::branch::wait_for_listing(live).await;
    live.inspect(local, move |connected, index, mirror| {
        if connected != account {
            return Err(disconnected());
        }
        if !local {
            host(index, &place.host_id).ok_or_else(unavailable)?;
        }
        let entry =
            unique(index.sessions.iter().filter(|row| {
                row["hostId"] == place.host_id && row["sessionId"] == place.session_id
            }))
            .ok_or_else(unavailable)?;
        // The cloud hides earlier versions as archived even if Pi is still open.
        // Confirm the real lifecycle and agent locally from SQLite and the catalog.
        let hidden = local && entry["metadata"]["archived"] == true;
        if entry["metadata"]["agent"] != "pi" && !(hidden && entry["metadata"]["agent"].is_null()) {
            return Err(super::harness_unavailable());
        }
        let actual = entry["head"].as_u64().ok_or_else(unavailable)?;
        if entry["epoch"].as_u64() != Some(epoch)
            || !point.current(head, actual, hidden || entry["status"] == "ready")
        {
            return Err(changed());
        }
        if local {
            return Ok(Source::Local);
        }
        let at = CopyState {
            epoch,
            cursor: point.cursor,
        };
        mirror
            .snapshot(&place, at)
            .map(Source::Remote)
            .map_err(|_| unavailable())
    })
    .await
    .ok_or_else(disconnected)?
}

pub(super) struct Local {
    pub folder: PathBuf,
    path: PathBuf,
    stamp: Metadata,
    archived: bool,
}

fn check_runtime(core: &Core, request: &Request, archived: bool) -> Result<(), MethodError> {
    match core.catalog.record(request.session_id) {
        None if archived => Ok(()),
        Some(record)
            if !archived && record.agent.is_pi() && record.status == SessionStatus::Ready =>
        {
            Ok(())
        }
        _ => Err(changed()),
    }
}

async fn local_snapshot(
    core: &Arc<Core>,
    request: &Request,
    point: &Point,
) -> Result<(SnapshotLines, Local), MethodError> {
    let id = request.session_id;
    let strict = point.requires_idle();
    let archived = !core.registry.contains(id);
    if strict {
        check_runtime(core, request, archived)?;
    }
    // Keep eviction out of the way while fetching an archived transcript. This never
    // opens the parent session or starts its harness.
    let _guard = archived
        .then(|| sessions::Reopening::begin(core, id))
        .transpose()
        .map_err(|_| changed())?;
    let stored = core
        .store
        .read(move |db| axo_store::load_transcript(db, axo_store::TranscriptOf::Session(id)))
        .await
        .map_err(|_| unavailable())?
        .ok_or_else(unavailable)?;
    if !stored.native_pi || stored.archived != archived {
        return Err(unavailable());
    }
    if stored.in_cloud {
        relay_host::restore_transcript(core, relay_host::TranscriptRequest::Session(id))
            .await
            .map_err(|_| unavailable())?;
    }
    let path = PathBuf::from(stored.pi_session_file.ok_or_else(unavailable)?);
    let (head, cursor) = (request.head, point.cursor);
    tokio::task::spawn_blocking(move || {
        let mut file = File::open(&path).map_err(|_| unavailable())?;
        let stamp = file.metadata().map_err(|_| unavailable())?;
        // The native file can be ahead of the last cloud acknowledgement, even
        // though the runtime now looks idle. Reject a newer or partial tail.
        if strict {
            let mut tail = [0];
            file.read_exact_at(&mut tail, stamp.len().saturating_sub(1))
                .map_err(|_| changed())?;
            if tail != [b'\n'] {
                return Err(changed());
            }
            let mut reader = BufReader::new(&mut file);
            for _ in 0..=head {
                if reader.skip_until(b'\n').map_err(|_| unavailable())? == 0 {
                    return Err(changed());
                }
            }
            if !reader.fill_buf().map_err(|_| unavailable())?.is_empty() {
                return Err(changed());
            }
            file.rewind().map_err(|_| unavailable())?;
        }
        let lines = SnapshotLines::pinned(file, cursor).map_err(|_| unavailable())?;
        Ok((
            lines,
            Local {
                folder: stored.folder,
                path,
                stamp,
                archived,
            },
        ))
    })
    .await
    .map_err(|_| unavailable())?
}

pub(super) async fn prepare(
    core: &Arc<Core>,
    account: &str,
    request: &Request,
    point: &Point,
) -> Result<(PiForkHistory, Option<Local>), MethodError> {
    let (lines, local) = match confirmed(core, account, request, point).await? {
        Source::Remote(lines) => (lines, None),
        Source::Local => {
            let (lines, local) = local_snapshot(core, request, point).await?;
            (lines, Some(local))
        }
    };
    let point = point.clone();
    let history = tokio::task::spawn_blocking(move || {
        PiForkHistory::branch(lines, point.cursor, point.hash, point.before, point.whole)
    })
    .await
    .map_err(|_| unavailable())?
    .map_err(snapshot_error)?;
    Ok((history, local))
}

/// Large prefixes can take time to prepare. Recheck the source before the durable claim.
pub(super) async fn recheck(
    core: &Core,
    account: &str,
    request: &Request,
    point: &Point,
    local: Option<Local>,
) -> Result<(), MethodError> {
    if !point.requires_idle() {
        return Ok(());
    }
    if let Source::Local = confirmed(core, account, request, point).await? {
        let local = local.ok_or_else(changed)?;
        check_runtime(core, request, local.archived)?;
        let now = local.path.metadata().map_err(|_| changed())?;
        if now.dev() != local.stamp.dev()
            || now.ino() != local.stamp.ino()
            || now.len() != local.stamp.len()
            || now.modified().ok() != local.stamp.modified().ok()
        {
            return Err(changed());
        }
    }
    Ok(())
}
