//! The stock K1 Agent Manager, with explicitly typed calls.
//! The caller must pass the native-verified IP of the currently pinned robot.
use http_body_util::{BodyExt, Full};
use hyper::{
    Request, Response, StatusCode,
    body::{Bytes, Incoming},
    client::conn::http2::SendRequest,
    header::{CONTENT_TYPE, HeaderMap, TE},
};
use hyper_util::rt::{TokioExecutor, TokioIo};
use prost::Message;
use serde::Serialize;
use std::{
    collections::HashSet,
    fmt,
    net::{Ipv4Addr, SocketAddrV4},
    time::Duration,
};
use tokio::{net::TcpStream, task::JoinHandle, time::timeout};
use uuid::Uuid;

const AGENT_PORT: u16 = 16889;
const METHOD: &str = "/booster.agent.manager.AgentMgrGrpc/RpcRequest";
const DEADLINE: Duration = Duration::from_secs(3);
const FRAME_LIMIT: usize = 256 * 1024;
const MAX_AGENTS: usize = 128;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    pub name: String,
    pub version: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInventory {
    pub agents: Vec<AgentInfo>,
    pub active_agent_id: Option<String>,
}

#[derive(Debug)]
pub enum AgentError {
    UnsupportedTarget,
    Timeout,
    Transport,
    Http,
    Grpc,
    InvalidFrame,
    InvalidResponse,
}

impl fmt::Display for AgentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::UnsupportedTarget => "Agent Manager requires the selected robot's private IPv4",
            Self::Timeout => "Agent Manager request timed out",
            Self::Transport => "Agent Manager transport failed",
            Self::Http => "Agent Manager returned an invalid HTTP response",
            Self::Grpc => "Agent Manager RPC did not complete successfully",
            Self::InvalidFrame => "Agent Manager returned an invalid gRPC frame",
            Self::InvalidResponse => "Agent Manager returned invalid or uncorrelated data",
        })
    }
}
impl std::error::Error for AgentError {}

#[derive(Clone, Copy)]
enum Api {
    Installed = 5102,
    Active = 5103,
    SetMode = 5115,
}

#[derive(Clone, PartialEq, Message)]
struct RequestEnvelope {
    #[prost(message, optional, tag = "1")]
    header: Option<RequestHeader>,
    #[prost(bytes, tag = "2")]
    payload: Vec<u8>,
}

#[derive(Clone, PartialEq, Message)]
struct RequestHeader {
    #[prost(int32, tag = "1")]
    api_id: i32,
    #[prost(string, tag = "4")]
    request_id: String,
}

#[derive(Clone, PartialEq, Message)]
struct ResponseEnvelope {
    #[prost(message, optional, tag = "1")]
    header: Option<ResponseHeader>,
    #[prost(bytes = "bytes", tag = "2")]
    payload: Bytes,
}

#[derive(Clone, PartialEq, Message)]
struct ResponseHeader {
    #[prost(int32, tag = "1")]
    api_id: i32,
    #[prost(string, tag = "3")]
    request_id: String,
    #[prost(int32, tag = "4")]
    operation_status: i32,
}

#[derive(Clone, PartialEq, Message)]
struct InstalledPayload {
    #[prost(message, repeated, tag = "1")]
    agents: Vec<AgentWire>,
}

#[derive(Clone, PartialEq, Message)]
struct ActivePayload {
    #[prost(message, optional, tag = "1")]
    agent: Option<AgentWire>,
}

#[derive(Clone, PartialEq, Message)]
struct AgentWire {
    #[prost(string, tag = "1")]
    id: String,
    #[prost(message, optional, tag = "2")]
    locale_name: Option<LocaleName>,
    #[prost(string, tag = "3")]
    version: String,
}

#[derive(Clone, PartialEq, Message)]
struct LocaleName {
    #[prost(string, tag = "1")]
    en: String,
    #[prost(string, tag = "2")]
    zh: String,
}

/// Reads both values from the same pinned IP, with no redirects or proxy and
/// a total three-second deadline.
pub async fn read_agents(ip: Ipv4Addr) -> Result<AgentInventory, AgentError> {
    if !ip.is_private() {
        return Err(AgentError::UnsupportedTarget);
    }
    read_with_deadline(SocketAddrV4::new(ip, AGENT_PORT), DEADLINE).await
}

async fn read_with_deadline(
    addr: SocketAddrV4,
    deadline: Duration,
) -> Result<AgentInventory, AgentError> {
    timeout(deadline, read_at(addr, deadline))
        .await
        .map_err(|_| AgentError::Timeout)?
}

struct ConnectionGuard(JoinHandle<()>);
impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn connect(
    addr: SocketAddrV4,
) -> Result<(SendRequest<Full<Bytes>>, ConnectionGuard), AgentError> {
    let stream = TcpStream::connect(addr)
        .await
        .map_err(|_| AgentError::Transport)?;
    let (client, connection) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .max_header_list_size(16 * 1024)
        .handshake(TokioIo::new(stream))
        .await
        .map_err(|_| AgentError::Transport)?;
    let guard = ConnectionGuard(tokio::spawn(async move {
        let _ = connection.await;
    }));

    Ok((client, guard))
}

#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum RobotMode {
    Damp = 0,
    Prep = 1,
    Walk = 2,
    Custom = 3,
    Soccer = 4,
}

#[derive(Message)]
struct ModePayload {
    #[prost(int32, tag = "1")]
    mode_value: i32,
}

#[derive(Message)]
struct Empty {}

/// The empty reply acknowledges the command; it does not report actual pose or mode.
pub async fn set_mode(
    ip: Ipv4Addr,
    mode: RobotMode,
    still_selected: impl FnOnce() -> bool,
) -> Result<(), AgentError> {
    if !ip.is_private() {
        return Err(AgentError::UnsupportedTarget);
    }
    set_mode_at(SocketAddrV4::new(ip, AGENT_PORT), mode, still_selected).await
}

async fn set_mode_at(
    addr: SocketAddrV4,
    mode: RobotMode,
    still_selected: impl FnOnce() -> bool,
) -> Result<(), AgentError> {
    timeout(DEADLINE, async {
        let (mut client, _guard) = connect(addr).await?;
        if !still_selected() {
            return Err(AgentError::UnsupportedTarget);
        }
        let _: Empty = request(
            &mut client,
            addr,
            DEADLINE,
            Api::SetMode,
            ModePayload {
                mode_value: mode as i32,
            }
            .encode_to_vec(),
        )
        .await?;
        Ok(())
    })
    .await
    .map_err(|_| AgentError::Timeout)?
}

async fn read_at(addr: SocketAddrV4, deadline: Duration) -> Result<AgentInventory, AgentError> {
    let (mut client, _guard) = connect(addr).await?;

    let installed: InstalledPayload =
        request(&mut client, addr, deadline, Api::Installed, vec![]).await?;
    if installed.agents.len() > MAX_AGENTS {
        return Err(AgentError::InvalidResponse);
    }
    let installed = installed
        .agents
        .into_iter()
        .map(AgentInfo::try_from)
        .collect::<Result<Vec<_>, _>>()?;
    let mut ids = HashSet::with_capacity(installed.len());
    if !installed.iter().all(|agent| ids.insert(agent.id.as_str())) {
        return Err(AgentError::InvalidResponse);
    }
    let active: ActivePayload = request(&mut client, addr, deadline, Api::Active, vec![]).await?;
    let active = active.agent.map(AgentInfo::try_from).transpose()?;
    // The catalog can change between the two RPCs. Do not mix results when it does.
    if active
        .as_ref()
        .is_some_and(|agent| !ids.contains(agent.id.as_str()))
    {
        return Err(AgentError::InvalidResponse);
    }
    Ok(AgentInventory {
        agents: installed,
        active_agent_id: active.map(|agent| agent.id),
    })
}

async fn request<T: Message + Default>(
    client: &mut SendRequest<Full<Bytes>>,
    addr: SocketAddrV4,
    deadline: Duration,
    api: Api,
    payload: Vec<u8>,
) -> Result<T, AgentError> {
    let id = Uuid::new_v4().to_string();
    let frame = encode_grpc(&RequestEnvelope {
        header: Some(RequestHeader {
            api_id: api as i32,
            request_id: id.clone(),
        }),
        payload,
    });
    let request = Request::post(format!("http://{addr}{METHOD}"))
        .header(CONTENT_TYPE, "application/grpc")
        .header(TE, "trailers")
        .header("grpc-timeout", format!("{}m", deadline.as_millis()))
        .body(Full::new(frame))
        .map_err(|_| AgentError::Transport)?;
    let response = client
        .send_request(request)
        .await
        .map_err(|_| AgentError::Transport)?;
    let bytes = read_response(response).await?;
    let envelope = decode_grpc::<ResponseEnvelope>(&bytes)?;
    let header = envelope.header.ok_or(AgentError::InvalidResponse)?;
    if header.api_id != api as i32 || header.request_id != id {
        return Err(AgentError::InvalidResponse);
    }
    if header.operation_status != 1 {
        return Err(AgentError::Grpc);
    }
    T::decode(envelope.payload).map_err(|_| AgentError::InvalidResponse)
}

async fn read_response(response: Response<Incoming>) -> Result<Vec<u8>, AgentError> {
    let (parts, mut body) = response.into_parts();
    if parts.status != StatusCode::OK
        || !parts
            .headers
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|content| {
                matches!(
                    content.split(';').next().map(str::trim),
                    Some("application/grpc" | "application/grpc+proto")
                )
            })
    {
        return Err(AgentError::Http);
    }

    fn header_status(headers: &HeaderMap) -> Result<Option<bool>, AgentError> {
        let mut values = headers.get_all("grpc-status").iter();
        let status = values.next().map(|value| value == "0");
        if values.next().is_some() {
            Err(AgentError::Grpc)
        } else {
            Ok(status)
        }
    }

    // Successful reads require a DATA protobuf and a final status, not a
    // trailers-only response or a success indicator in initial headers.
    if header_status(&parts.headers)?.is_some() {
        return Err(AgentError::Grpc);
    }
    let mut status = None;
    let mut data = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| AgentError::Transport)?;
        if let Some(chunk) = frame.data_ref() {
            if chunk.len() > FRAME_LIMIT.saturating_sub(data.len()) {
                return Err(AgentError::InvalidFrame);
            }
            data.extend_from_slice(chunk);
        }
        if let Some(trailers) = frame.trailers_ref() {
            if status.is_some() {
                return Err(AgentError::Grpc);
            }
            status = header_status(trailers)?;
        }
    }
    if status != Some(true) {
        return Err(AgentError::Grpc);
    }
    Ok(data)
}

fn encode_grpc(message: &impl Message) -> Bytes {
    let mut packet = vec![0];
    packet.extend_from_slice(&(message.encoded_len() as u32).to_be_bytes());
    message
        .encode(&mut packet)
        .expect("Vec accepts the encoded request");
    Bytes::from(packet)
}

fn decode_grpc<T: Message + Default>(packet: &[u8]) -> Result<T, AgentError> {
    if packet.len() < 5
        || packet.len() > FRAME_LIMIT
        || packet[0] != 0
        || u32::from_be_bytes(packet[1..5].try_into().unwrap()) as usize != packet.len() - 5
    {
        return Err(AgentError::InvalidFrame);
    }
    T::decode(&packet[5..]).map_err(|_| AgentError::InvalidResponse)
}

impl TryFrom<AgentWire> for AgentInfo {
    type Error = AgentError;

    fn try_from(wire: AgentWire) -> Result<Self, Self::Error> {
        if wire.id.is_empty()
            || wire.id.len() > 160
            || !wire
                .id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
        {
            return Err(AgentError::InvalidResponse);
        }
        let name = wire
            .locale_name
            .and_then(|LocaleName { en, zh }| text(en).or_else(|| text(zh)))
            .unwrap_or_else(|| wire.id.clone());
        Ok(Self {
            id: wire.id,
            name,
            version: text(wire.version),
        })
    }
}

fn text(value: String) -> Option<String> {
    (!value.trim().is_empty() && value.len() <= 256 && !value.chars().any(char::is_control))
        .then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::server::conn::http2::Builder;
    use hyper::service::service_fn;
    use std::{convert::Infallible, net::SocketAddr, sync::Arc, sync::Mutex};
    use tokio::net::TcpListener;

    #[derive(Clone, Copy)]
    enum Fake {
        Success,
        NoActive,
        OtherActive,
        Duplicate,
        RpcError,
        GrpcError,
        WrongId,
        BadLength,
        NoTrailers,
        InitialStatus,
        Oversized,
        Silent,
    }

    fn demo_agent(id: &str) -> AgentWire {
        AgentWire {
            id: id.into(),
            locale_name: Some(LocaleName {
                en: "Booster".into(),
                zh: String::new(),
            }),
            version: "1.0.0".into(),
        }
    }

    async fn run_fake(
        behavior: Fake,
        budget: Duration,
    ) -> (Result<AgentInventory, AgentError>, Vec<i32>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let SocketAddr::V4(addr) = listener.local_addr().unwrap() else {
            unreachable!()
        };
        let observed = Arc::new(Mutex::new(Vec::new()));
        let requests = observed.clone();
        let server = ConnectionGuard(tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let service = service_fn(move |request: Request<Incoming>| {
                let requests = requests.clone();
                async move {
                    assert_eq!(request.method(), hyper::Method::POST);
                    assert_eq!(request.uri().path(), METHOD);
                    assert_eq!(request.headers()[CONTENT_TYPE], "application/grpc");
                    assert_eq!(request.headers()[TE], "trailers");
                    let packet = request.into_body().collect().await.unwrap().to_bytes();
                    let header = decode_grpc::<RequestEnvelope>(&packet)
                        .unwrap()
                        .header
                        .unwrap();
                    assert!(matches!(header.api_id, 5102 | 5103));
                    assert_eq!(
                        Uuid::parse_str(&header.request_id)
                            .unwrap()
                            .get_version_num(),
                        4
                    );
                    requests.lock().unwrap().push(header.api_id);
                    if matches!(behavior, Fake::Silent) {
                        tokio::time::sleep(Duration::from_secs(3)).await;
                    }
                    let agent = demo_agent("com.booster.default");
                    let payload = if header.api_id == 5102 {
                        InstalledPayload {
                            agents: if matches!(behavior, Fake::Duplicate) {
                                vec![agent.clone(), agent]
                            } else {
                                vec![agent]
                            },
                        }
                        .encode_to_vec()
                    } else {
                        ActivePayload {
                            agent: match behavior {
                                Fake::NoActive => None,
                                Fake::OtherActive => Some(demo_agent("com.booster.other")),
                                _ => Some(agent),
                            },
                        }
                        .encode_to_vec()
                    };
                    let bytes = encode_grpc(&ResponseEnvelope {
                        payload: payload.into(),
                        header: Some(ResponseHeader {
                            api_id: header.api_id,
                            request_id: if matches!(behavior, Fake::WrongId) {
                                "unrelated request".into()
                            } else {
                                header.request_id
                            },
                            operation_status: if matches!(behavior, Fake::RpcError) {
                                403
                            } else {
                                1
                            },
                        }),
                    });
                    let bytes = match behavior {
                        Fake::BadLength => bytes.slice(..bytes.len() - 1),
                        Fake::Oversized => Bytes::from(vec![0; FRAME_LIMIT + 1]),
                        _ => bytes,
                    };
                    let mut trailers = HeaderMap::new();
                    if !matches!(behavior, Fake::NoTrailers | Fake::InitialStatus) {
                        trailers.insert(
                            "grpc-status",
                            if matches!(behavior, Fake::GrpcError) {
                                "13"
                            } else {
                                "0"
                            }
                            .parse()
                            .unwrap(),
                        );
                    }
                    let mut response = Response::builder().header(CONTENT_TYPE, "application/grpc");
                    if matches!(behavior, Fake::InitialStatus) {
                        response = response.header("grpc-status", "0");
                    }
                    let response = response
                        .body(Full::new(bytes).with_trailers(async move { Some(Ok(trailers)) }))
                        .unwrap();
                    Ok::<_, Infallible>(response)
                }
            });
            let _ = Builder::new(TokioExecutor::new())
                .serve_connection(TokioIo::new(socket), service)
                .await;
        }));
        let output = read_with_deadline(addr, budget).await;
        drop(server);
        let requests = observed.lock().unwrap().clone();
        (output, requests)
    }

    #[tokio::test]
    async fn sends_one_typed_prep_request_and_requires_acknowledgement() {
        for (selected, status) in [(true, 1), (true, 0), (false, 1)] {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let SocketAddr::V4(addr) = listener.local_addr().unwrap() else {
                unreachable!()
            };
            let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let observed = count.clone();
            let server = ConnectionGuard(tokio::spawn(async move {
                let (socket, _) = listener.accept().await.unwrap();
                let service = service_fn(move |request: Request<Incoming>| {
                    let observed = observed.clone();
                    async move {
                        observed.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        assert_eq!(request.uri().path(), METHOD);
                        let packet = request.into_body().collect().await.unwrap().to_bytes();
                        let request: RequestEnvelope = decode_grpc(&packet).unwrap();
                        let header = request.header.unwrap();
                        assert_eq!(header.api_id, 5115);
                        assert_eq!(&request.payload, &[0x08, 0x01]);
                        let bytes = encode_grpc(&ResponseEnvelope {
                            header: Some(ResponseHeader {
                                api_id: 5115,
                                request_id: header.request_id,
                                operation_status: status,
                            }),
                            payload: Bytes::new(),
                        });
                        let mut trailers = HeaderMap::new();
                        trailers.insert("grpc-status", "0".parse().unwrap());
                        let reply = Response::builder()
                            .header(CONTENT_TYPE, "application/grpc")
                            .body(Full::new(bytes).with_trailers(async move { Some(Ok(trailers)) }))
                            .unwrap();
                        Ok::<_, Infallible>(reply)
                    }
                });
                let _ = Builder::new(TokioExecutor::new())
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            }));
            let result = set_mode_at(addr, RobotMode::Prep, || selected).await;
            assert_eq!(result.is_ok(), selected && status == 1);
            drop(server);
            assert_eq!(
                count.load(std::sync::atomic::Ordering::Relaxed),
                usize::from(selected)
            );
        }
    }

    #[tokio::test]
    async fn reads_only_catalog_and_active_on_one_local_h2c_connection() {
        let (snapshot, requests) = run_fake(Fake::Success, DEADLINE).await;
        let snapshot = snapshot.unwrap();
        assert_eq!(requests, [5102, 5103]);
        assert_eq!(snapshot.agents[0].name, "Booster");
        assert_eq!(
            snapshot.active_agent_id.as_deref(),
            Some("com.booster.default")
        );
        let (snapshot, requests) = run_fake(Fake::NoActive, DEADLINE).await;
        assert_eq!(requests, [5102, 5103]);
        assert_eq!(snapshot.unwrap().active_agent_id, None);
    }

    #[tokio::test]
    async fn prevents_publishing_unmatched_or_duplicate_agents() {
        for behavior in [Fake::WrongId, Fake::OtherActive, Fake::Duplicate] {
            let (snapshot, _) = run_fake(behavior, DEADLINE).await;
            assert!(matches!(snapshot, Err(AgentError::InvalidResponse)));
        }
    }

    #[tokio::test]
    async fn validates_reply_status_and_requires_successful_grpc_trailers() {
        for behavior in [
            Fake::RpcError,
            Fake::GrpcError,
            Fake::NoTrailers,
            Fake::InitialStatus,
        ] {
            let (snapshot, requests) = run_fake(behavior, DEADLINE).await;
            assert!(matches!(snapshot, Err(AgentError::Grpc)));
            assert_eq!(requests, [5102]);
        }
    }

    #[tokio::test]
    async fn rejects_invalid_lengths_and_bounds_response_memory() {
        for behavior in [Fake::BadLength, Fake::Oversized] {
            let (snapshot, requests) = run_fake(behavior, DEADLINE).await;
            assert!(matches!(snapshot, Err(AgentError::InvalidFrame)));
            assert_eq!(requests, [5102]);
        }
    }

    #[tokio::test]
    async fn enforces_total_deadline_and_private_target() {
        let (snapshot, _) = run_fake(Fake::Silent, Duration::from_millis(100)).await;
        assert!(matches!(snapshot, Err(AgentError::Timeout)));
        assert!(matches!(
            read_agents(Ipv4Addr::LOCALHOST).await,
            Err(AgentError::UnsupportedTarget)
        ));
    }
}
