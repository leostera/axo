//! Deterministic network-partition, packet-drop, and crash-recovery simulation tests for
//! Remote MCP (`Client <-> Cloudflare Worker HostDO <-> Relay <-> axod`) using Tokio `turmoil`.
//!
//! Proves under deterministic simulated TCP networks with partitions, mid-flight drops,
//! host crashes (`sim.bounce("axod")`), and stale `host_generation` bumps:
//! 1. Dropped reply after `axod` executed -> Worker returns `internal` (`retry: "unknown"`),
//!    client retries with same `requestId` -> `duplicate: true` and **total executions == 1**.
//! 2. Partition before delivery -> Worker returns `agentUnavailable` (`retry: "safe"`),
//!    client retries with same `requestId` -> executes cleanly once (**total executions == 1**).
//! 3. Host crash mid-turn (`sim.bounce`) + stale `host_generation` -> Worker returns
//!    `agentUnavailable` on stale generation, refreshes generation, `axod` startup reconciliation
//!    settles pre-crash open submissions from durable store, retry never double-executes.
//! 4. Concurrent remote OAuth principals (`client-a` vs `client-b`) remain strictly isolated
//!    under network chaos (`unknownAgent` on unseen agents).
//! 5. `agents_create` idempotency replay & conflict detection survive dropped responses.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axo_managed_agents::{
    Delivery, ErrorCode, Fingerprint, IdempotencyKey, IdempotencyResolution, Principal,
    SubmissionState, check_visible, resolve_idempotency,
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use turmoil::net::{TcpListener, TcpStream};

const AXOD_PORT: u16 = 9101;
const WORKER_PORT: u16 = 9102;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum WireOp {
    Create {
        idempotency_key: String,
        harness: String,
        name: String,
    },
    Get {
        agent_id: String,
    },
    Prompt {
        agent_id: String,
        request_id: String,
        text: String,
        delivery: Delivery,
        hold: bool,
    },
    Submission {
        agent_id: String,
        submission_id: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct RelayRequest {
    host_generation: u64,
    account_id: String,
    client_id: String,
    op: WireOp,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct ClientRequest {
    account_id: String,
    client_id: String,
    op: WireOp,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum WireResponse {
    Created {
        agent_id: String,
        created: bool,
    },
    Agent {
        agent_id: String,
        status: String,
    },
    Submitted {
        submission_id: String,
        state: SubmissionState,
        duplicate: bool,
    },
    Error {
        code: String,
        retry: String,
    },
}

/// Durable SQLite-equivalent host state that survives `sim.bounce("axod")`.
#[derive(Default)]
struct DurableHostStore {
    generation: AtomicU64,
    executions: AtomicUsize,
    inner: Mutex<DurableInner>,
}

#[derive(Default)]
struct DurableInner {
    next_agent: usize,
    next_sub: usize,
    agents: HashMap<String, StoredAgent>,
    create_keys: HashMap<(String, String), (String, Fingerprint)>,
    submissions: HashMap<(String, String, String), StoredSubmission>,
    submission_by_id: HashMap<String, (String, String, String)>,
}

#[derive(Clone)]
struct StoredAgent {
    owner: Principal,
    working: bool,
}

#[derive(Clone)]
struct StoredSubmission {
    id: String,
    fingerprint: Fingerprint,
    state: SubmissionState,
    transcript_has_reply: bool,
}

impl DurableHostStore {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Simulates `axod` booting (or rebooting after a crash): increments `host_generation`
    /// and reconciles any open submissions from the durable transcript.
    fn boot_and_reconcile(&self) -> u64 {
        let next_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let mut inner = self.inner.lock().unwrap();
        for agent in inner.agents.values_mut() {
            agent.working = false;
        }
        for sub in inner.submissions.values_mut() {
            if !sub.state.is_terminal() {
                sub.state = if sub.transcript_has_reply {
                    SubmissionState::Completed
                } else {
                    SubmissionState::Cancelled
                };
            }
        }
        next_gen
    }

    fn handle(&self, req: RelayRequest) -> WireResponse {
        let current_gen = self.generation.load(Ordering::SeqCst);
        if req.host_generation != current_gen {
            return WireResponse::Error {
                code: "staleHost".into(),
                retry: "safe".into(),
            };
        }
        let principal = Principal::Remote {
            account_id: req.account_id,
            client_id: req.client_id,
        };
        let mut inner = self.inner.lock().unwrap();
        match req.op {
            WireOp::Create {
                idempotency_key,
                harness,
                name,
            } => {
                if IdempotencyKey::parse(&idempotency_key).is_err() {
                    return err(ErrorCode::Unsupported);
                }
                let fp = Fingerprint::for_create(&harness, Some(&name), None, None, None);
                let key = (principal.canonical_key(), idempotency_key);
                if let Some((agent_id, existing_fp)) = inner.create_keys.get(&key) {
                    return match resolve_idempotency(existing_fp, &fp) {
                        IdempotencyResolution::Replay => WireResponse::Created {
                            agent_id: agent_id.clone(),
                            created: false,
                        },
                        IdempotencyResolution::Conflict => err(ErrorCode::IdempotencyConflict),
                    };
                }
                inner.next_agent += 1;
                let id = format!("agt_{}", inner.next_agent);
                inner.agents.insert(
                    id.clone(),
                    StoredAgent {
                        owner: principal,
                        working: false,
                    },
                );
                inner.create_keys.insert(key, (id.clone(), fp));
                WireResponse::Created {
                    agent_id: id,
                    created: true,
                }
            }
            WireOp::Get { agent_id } => {
                let owner = inner.agents.get(&agent_id).map(|a| &a.owner);
                if check_visible(&principal, owner).is_err() {
                    return err(ErrorCode::UnknownAgent);
                }
                let working = inner.agents.get(&agent_id).unwrap().working;
                WireResponse::Agent {
                    agent_id,
                    status: if working { "working" } else { "idle" }.into(),
                }
            }
            WireOp::Prompt {
                agent_id,
                request_id,
                text,
                delivery,
                hold,
            } => {
                let owner = inner.agents.get(&agent_id).map(|a| &a.owner);
                if check_visible(&principal, owner).is_err() {
                    return err(ErrorCode::UnknownAgent);
                }
                if IdempotencyKey::parse(&request_id).is_err() {
                    return err(ErrorCode::Unsupported);
                }
                let fp = Fingerprint::for_prompt(&text, delivery);
                let key = (principal.canonical_key(), agent_id.clone(), request_id);
                if let Some(existing) = inner.submissions.get(&key) {
                    return match resolve_idempotency(&existing.fingerprint, &fp) {
                        IdempotencyResolution::Replay => WireResponse::Submitted {
                            submission_id: existing.id.clone(),
                            state: existing.state,
                            duplicate: true,
                        },
                        IdempotencyResolution::Conflict => err(ErrorCode::IdempotencyConflict),
                    };
                }
                let working = inner.agents.get(&agent_id).unwrap().working;
                if delivery == Delivery::Turn && working {
                    return err(ErrorCode::Busy);
                }
                inner.next_sub += 1;
                let sub_id = format!("sub_{}", inner.next_sub);
                let state = if hold {
                    inner.agents.get_mut(&agent_id).unwrap().working = true;
                    SubmissionState::Running
                } else {
                    SubmissionState::Completed
                };
                self.executions.fetch_add(1, Ordering::SeqCst);
                inner.submissions.insert(
                    key.clone(),
                    StoredSubmission {
                        id: sub_id.clone(),
                        fingerprint: fp,
                        state,
                        transcript_has_reply: !hold,
                    },
                );
                inner.submission_by_id.insert(sub_id.clone(), key);
                WireResponse::Submitted {
                    submission_id: sub_id,
                    state,
                    duplicate: false,
                }
            }
            WireOp::Submission {
                agent_id,
                submission_id,
            } => {
                let owner = inner.agents.get(&agent_id).map(|a| &a.owner);
                if check_visible(&principal, owner).is_err() {
                    return err(ErrorCode::UnknownAgent);
                }
                let Some(key) = inner.submission_by_id.get(&submission_id).cloned() else {
                    return err(ErrorCode::UnknownSubmission);
                };
                if key.0 != principal.canonical_key() || key.1 != agent_id {
                    return err(ErrorCode::UnknownSubmission);
                }
                let sub = inner.submissions.get(&key).unwrap();
                WireResponse::Submitted {
                    submission_id: sub.id.clone(),
                    state: sub.state,
                    duplicate: false,
                }
            }
        }
    }
}

fn err(code: ErrorCode) -> WireResponse {
    let code_str = serde_json::to_value(code)
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned();
    let retry_str = serde_json::to_value(code.retry())
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned();
    WireResponse::Error {
        code: code_str,
        retry: retry_str,
    }
}

async fn send_line<T: Serialize>(stream: &mut TcpStream, value: &T) -> std::io::Result<()> {
    let mut line = serde_json::to_string(value).unwrap();
    line.push('\n');
    stream.write_all(line.as_bytes()).await?;
    stream.flush().await
}

async fn recv_line<T: for<'de> Deserialize<'de>>(stream: &mut TcpStream) -> std::io::Result<T> {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let n = reader.read_line(&mut line).await?;
    if n == 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "connection closed",
        ));
    }
    serde_json::from_str(&line).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
}

fn register_axod(
    sim: &mut turmoil::Sim<'_>,
    store: Arc<DurableHostStore>,
    drop_reply_once: Arc<AtomicUsize>,
) {
    sim.host("axod", move || {
        let store = Arc::clone(&store);
        let drop_reply_once = Arc::clone(&drop_reply_once);
        async move {
            let _gen = store.boot_and_reconcile();
            let listener = TcpListener::bind(("0.0.0.0", AXOD_PORT)).await?;
            loop {
                let (mut socket, _) = listener.accept().await?;
                let store = Arc::clone(&store);
                let drop_reply_once = Arc::clone(&drop_reply_once);
                tokio::spawn(async move {
                    let Ok(req) = recv_line::<RelayRequest>(&mut socket).await else {
                        return;
                    };
                    let resp = store.handle(req);
                    if drop_reply_once
                        .try_update(Ordering::SeqCst, Ordering::SeqCst, |v| v.checked_sub(1))
                        .is_ok()
                    {
                        // Simulate reply lost after axod durably recorded & executed!
                        drop(socket);
                        return;
                    }
                    let _ = send_line(&mut socket, &resp).await;
                });
            }
        }
    });
}

fn register_worker(sim: &mut turmoil::Sim<'_>, known_generation: Arc<AtomicU64>) {
    sim.host("worker", move || {
        let known_generation = Arc::clone(&known_generation);
        async move {
            let listener = TcpListener::bind(("0.0.0.0", WORKER_PORT)).await?;
            loop {
                let (mut client_sock, _) = listener.accept().await?;
                let known_generation = Arc::clone(&known_generation);
                tokio::spawn(async move {
                    let Ok(creq) = recv_line::<ClientRequest>(&mut client_sock).await else {
                        return;
                    };
                    let relay_req = RelayRequest {
                        host_generation: known_generation.load(Ordering::SeqCst),
                        account_id: creq.account_id,
                        client_id: creq.client_id,
                        op: creq.op,
                    };
                    // Mirrors `AxoHostDO.mcpCall`: connect once, send once, NEVER auto-retry.
                    let outcome = match tokio::time::timeout(
                        Duration::from_millis(250),
                        TcpStream::connect(("axod", AXOD_PORT)),
                    )
                    .await
                    {
                        Ok(Ok(mut axod_sock)) => {
                            if send_line(&mut axod_sock, &relay_req).await.is_err() {
                                WireResponse::Error {
                                    code: "internal".into(),
                                    retry: "unknown".into(),
                                }
                            } else {
                                match tokio::time::timeout(
                                    Duration::from_millis(250),
                                    recv_line::<WireResponse>(&mut axod_sock),
                                )
                                .await
                                {
                                    Ok(Ok(WireResponse::Error { code, .. }))
                                        if code == "staleHost" =>
                                    {
                                        WireResponse::Error {
                                            code: "agentUnavailable".into(),
                                            retry: "safe".into(),
                                        }
                                    }
                                    Ok(Ok(resp)) => resp,
                                    _ => WireResponse::Error {
                                        code: "internal".into(),
                                        retry: "unknown".into(),
                                    },
                                }
                            }
                        }
                        _ => WireResponse::Error {
                            code: "agentUnavailable".into(),
                            retry: "safe".into(),
                        },
                    };
                    let _ = send_line(&mut client_sock, &outcome).await;
                });
            }
        }
    });
}

async fn rpc(account_id: &str, client_id: &str, op: WireOp) -> WireResponse {
    let mut sock = TcpStream::connect(("worker", WORKER_PORT))
        .await
        .expect("connect to worker");
    send_line(
        &mut sock,
        &ClientRequest {
            account_id: account_id.into(),
            client_id: client_id.into(),
            op,
        },
    )
    .await
    .expect("send to worker");
    recv_line(&mut sock).await.expect("recv from worker")
}

#[test]
fn turmoil_dropped_reply_after_execution_retries_at_most_once() {
    let mut sim = turmoil::Builder::new()
        .simulation_duration(Duration::from_secs(10))
        .build();
    let store = DurableHostStore::new();
    let drop_once = Arc::new(AtomicUsize::new(0));
    let worker_gen = Arc::new(AtomicU64::new(1));

    register_axod(&mut sim, Arc::clone(&store), Arc::clone(&drop_once));
    register_worker(&mut sim, Arc::clone(&worker_gen));

    let store_check = Arc::clone(&store);
    sim.client("client", async move {
        let WireResponse::Created { agent_id, created } = rpc(
            "acct-1",
            "tok-a",
            WireOp::Create {
                idempotency_key: "create-1".into(),
                harness: "pi".into(),
                name: "worker-1".into(),
            },
        )
        .await
        else {
            panic!("expected Created");
        };
        assert!(created);

        // Drop the very next reply AFTER axod executes!
        drop_once.store(1, Ordering::SeqCst);
        let first = rpc(
            "acct-1",
            "tok-a",
            WireOp::Prompt {
                agent_id: agent_id.clone(),
                request_id: "req-dropped-reply-1".into(),
                text: "run deploy check".into(),
                delivery: Delivery::FollowUp,
                hold: false,
            },
        )
        .await;
        match first {
            WireResponse::Error { code, retry } => {
                assert_eq!(code, "internal");
                assert_eq!(retry, "unknown");
            }
            other => panic!("expected unknown-outcome error, got {other:?}"),
        }
        assert_eq!(
            store_check.executions.load(Ordering::SeqCst),
            1,
            "axod executed once before reply dropped"
        );

        // Retry with the EXACT SAME requestId -> MUST replay with duplicate=true and 0 extra executions!
        let retry = rpc(
            "acct-1",
            "tok-a",
            WireOp::Prompt {
                agent_id: agent_id.clone(),
                request_id: "req-dropped-reply-1".into(),
                text: "run deploy check".into(),
                delivery: Delivery::FollowUp,
                hold: false,
            },
        )
        .await;
        match retry {
            WireResponse::Submitted {
                state, duplicate, ..
            } => {
                assert!(duplicate, "retry after dropped reply must report duplicate=true");
                assert_eq!(state, SubmissionState::Completed);
            }
            other => panic!("expected duplicate replay, got {other:?}"),
        }
        assert_eq!(
            store_check.executions.load(Ordering::SeqCst),
            1,
            "at-most-once delivery violated on retry after dropped reply"
        );
        Ok(())
    });

    sim.run().unwrap();
}

#[test]
fn turmoil_partition_before_delivery_returns_agent_unavailable_and_recovers() {
    let mut sim = turmoil::Builder::new()
        .simulation_duration(Duration::from_secs(10))
        .build();
    let store = DurableHostStore::new();
    let drop_once = Arc::new(AtomicUsize::new(0));
    let worker_gen = Arc::new(AtomicU64::new(1));

    register_axod(&mut sim, Arc::clone(&store), Arc::clone(&drop_once));
    register_worker(&mut sim, Arc::clone(&worker_gen));

    let store_check = Arc::clone(&store);
    sim.client("client", async move {
        let WireResponse::Created { agent_id, .. } = rpc(
            "acct-1",
            "tok-a",
            WireOp::Create {
                idempotency_key: "create-part-1".into(),
                harness: "pi".into(),
                name: "part-agent".into(),
            },
        )
        .await
        else {
            panic!("expected Created");
        };

        // Partition Worker <-> axod BEFORE the prompt is sent.
        turmoil::partition("worker", "axod");
        let failed = rpc(
            "acct-1",
            "tok-a",
            WireOp::Prompt {
                agent_id: agent_id.clone(),
                request_id: "req-part-1".into(),
                text: "hello after partition".into(),
                delivery: Delivery::Turn,
                hold: false,
            },
        )
        .await;
        match failed {
            WireResponse::Error { code, retry } => {
                assert_eq!(code, "agentUnavailable");
                assert_eq!(retry, "safe");
            }
            other => panic!("expected agentUnavailable, got {other:?}"),
        }
        assert_eq!(store_check.executions.load(Ordering::SeqCst), 0);

        // Heal partition and retry with the EXACT SAME requestId -> executes cleanly once!
        turmoil::repair("worker", "axod");
        let ok = rpc(
            "acct-1",
            "tok-a",
            WireOp::Prompt {
                agent_id,
                request_id: "req-part-1".into(),
                text: "hello after partition".into(),
                delivery: Delivery::Turn,
                hold: false,
            },
        )
        .await;
        match ok {
            WireResponse::Submitted {
                state, duplicate, ..
            } => {
                assert!(!duplicate, "first real delivery must not be marked duplicate");
                assert_eq!(state, SubmissionState::Completed);
            }
            other => panic!("expected Submitted, got {other:?}"),
        }
        assert_eq!(store_check.executions.load(Ordering::SeqCst), 1);
        Ok(())
    });

    sim.run().unwrap();
}

#[test]
fn turmoil_host_crash_and_generation_bump_reconciles_open_submissions() {
    let mut sim = turmoil::Builder::new()
        .simulation_duration(Duration::from_secs(10))
        .build();
    let store = DurableHostStore::new();
    let drop_once = Arc::new(AtomicUsize::new(0));
    let worker_gen = Arc::new(AtomicU64::new(1));

    register_axod(&mut sim, Arc::clone(&store), Arc::clone(&drop_once));
    register_worker(&mut sim, Arc::clone(&worker_gen));

    let agent_slot: Arc<Mutex<Option<(String, String)>>> = Arc::new(Mutex::new(None));
    let slot_a = Arc::clone(&agent_slot);
    sim.client("phase1", async move {
        let WireResponse::Created { agent_id, .. } = rpc(
            "acct-1",
            "tok-a",
            WireOp::Create {
                idempotency_key: "crash-agent-1".into(),
                harness: "pi".into(),
                name: "crash-worker".into(),
            },
        )
        .await
        else {
            panic!("expected Created");
        };
        // Start a held turn that stays open when axod crashes.
        let WireResponse::Submitted {
            submission_id,
            state,
            ..
        } = rpc(
            "acct-1",
            "tok-a",
            WireOp::Prompt {
                agent_id: agent_id.clone(),
                request_id: "crash-turn-req-1".into(),
                text: "long running build".into(),
                delivery: Delivery::Turn,
                hold: true,
            },
        )
        .await
        else {
            panic!("expected Submitted");
        };
        assert_eq!(state, SubmissionState::Running);
        *slot_a.lock().unwrap() = Some((agent_id, submission_id));
        Ok(())
    });

    // Step until phase1 finishes, then crash & reboot axod (bumping host_generation from 1 -> 2!).
    while agent_slot.lock().unwrap().is_none() {
        let finished = sim.step().unwrap();
        if agent_slot.lock().unwrap().is_some() {
            break;
        }
        assert!(!finished, "simulation finished before phase1 recorded agent_slot");
    }
    sim.bounce("axod");

    let slot_b = Arc::clone(&agent_slot);
    let gen_ref = Arc::clone(&worker_gen);
    let store_check = Arc::clone(&store);
    sim.client("phase2", async move {
        let (agent_id, submission_id) = slot_b.lock().unwrap().clone().unwrap();

        // Worker still holds stale generation 1 -> refused as agentUnavailable (retry: safe).
        let stale = rpc(
            "acct-1",
            "tok-a",
            WireOp::Submission {
                agent_id: agent_id.clone(),
                submission_id: submission_id.clone(),
            },
        )
        .await;
        match stale {
            WireResponse::Error { code, retry } => {
                assert_eq!(code, "agentUnavailable");
                assert_eq!(retry, "safe");
            }
            other => panic!("expected agentUnavailable on stale generation, got {other:?}"),
        }

        // Worker receives host's new registration (generation 2).
        gen_ref.store(2, Ordering::SeqCst);

        // Pre-crash open submission is now durably settled (`cancelled` because no reply was written).
        let settled = rpc(
            "acct-1",
            "tok-a",
            WireOp::Submission {
                agent_id: agent_id.clone(),
                submission_id: submission_id.clone(),
            },
        )
        .await;
        match settled {
            WireResponse::Submitted {
                submission_id: got_id,
                state,
                ..
            } => {
                assert_eq!(got_id, submission_id);
                assert_eq!(state, SubmissionState::Cancelled);
            }
            other => panic!("expected settled submission after reboot, got {other:?}"),
        }

        // Retrying the pre-crash requestId MUST replay the terminal row, NEVER re-execute!
        let replay = rpc(
            "acct-1",
            "tok-a",
            WireOp::Prompt {
                agent_id,
                request_id: "crash-turn-req-1".into(),
                text: "long running build".into(),
                delivery: Delivery::Turn,
                hold: true,
            },
        )
        .await;
        match replay {
            WireResponse::Submitted {
                state, duplicate, ..
            } => {
                assert!(duplicate);
                assert_eq!(state, SubmissionState::Cancelled);
            }
            other => panic!("expected terminal replay, got {other:?}"),
        }
        assert_eq!(store_check.executions.load(Ordering::SeqCst), 1);
        Ok(())
    });

    sim.run().unwrap();
}

#[test]
fn turmoil_concurrent_remote_principals_isolated_and_create_conflicts_enforced() {
    let mut sim = turmoil::Builder::new()
        .simulation_duration(Duration::from_secs(10))
        .build();
    let store = DurableHostStore::new();
    let drop_once = Arc::new(AtomicUsize::new(0));
    let worker_gen = Arc::new(AtomicU64::new(1));

    register_axod(&mut sim, Arc::clone(&store), Arc::clone(&drop_once));
    register_worker(&mut sim, Arc::clone(&worker_gen));

    sim.client("chaos-clients", async move {
        // Drop create reply once -> retry with same key returns created=false, same agentId!
        drop_once.store(1, Ordering::SeqCst);
        let dropped = rpc(
            "acct-1",
            "client-a",
            WireOp::Create {
                idempotency_key: "idem-create-1".into(),
                harness: "pi".into(),
                name: "alpha".into(),
            },
        )
        .await;
        assert!(matches!(dropped, WireResponse::Error { ref code, .. } if code == "internal"));

        let WireResponse::Created { agent_id, created } = rpc(
            "acct-1",
            "client-a",
            WireOp::Create {
                idempotency_key: "idem-create-1".into(),
                harness: "pi".into(),
                name: "alpha".into(),
            },
        )
        .await
        else {
            panic!("expected replayed Created");
        };
        assert!(!created, "retry after dropped create reply must return created=false");

        // Conflicting params with same idempotencyKey -> idempotencyConflict.
        let conflict = rpc(
            "acct-1",
            "client-a",
            WireOp::Create {
                idempotency_key: "idem-create-1".into(),
                harness: "pi".into(),
                name: "different-name".into(),
            },
        )
        .await;
        assert!(matches!(
            conflict,
            WireResponse::Error { ref code, ref retry }
                if code == "idempotencyConflict" && retry == "never"
        ));

        // Same account, different OAuth client (`client-b`) MUST NOT see `client-a`'s agent!
        let hidden = rpc(
            "acct-1",
            "client-b",
            WireOp::Get {
                agent_id: agent_id.clone(),
            },
        )
        .await;
        assert!(matches!(
            hidden,
            WireResponse::Error { ref code, ref retry }
                if code == "unknownAgent" && retry == "never"
        ));

        // `client-a` itself CAN see it.
        let visible = rpc("acct-1", "client-a", WireOp::Get { agent_id }).await;
        assert!(matches!(visible, WireResponse::Agent { .. }));
        Ok(())
    });

    sim.run().unwrap();
}
