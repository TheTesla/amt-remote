//! Local web server for the user interface. Only reachable from this computer and only with the key.

use crate::{
    atapi::{Bus, Drive},
    device::{Action, Boot, Device, Event, Hardware, Status},
    digest::random_hex,
    drives::{DriveState, Drives, Images, Start},
    error::{Code, Error, Result},
    files,
    plugins::{self, Plugins},
    redirection::{self, Channel},
    serial,
    store::{NewHost, Store},
    transport::Target,
    wsman::Wsman,
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        DefaultBodyLimit, Path, Query, Request, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, split},
    net::TcpListener,
    sync::mpsc,
};
use tokio_util::sync::CancellationToken;

const ASSETS: &[(&str, &str, &[u8])] = &[
    ("/", "text/html; charset=utf-8", include_bytes!("../../public/index.html")),
    ("/app.js", "text/javascript; charset=utf-8", include_bytes!("../../public/app.js")),
    ("/screen.js", "text/javascript; charset=utf-8", include_bytes!("../../public/screen.js")),
    ("/layouts.js", "text/javascript; charset=utf-8", include_bytes!("../../public/layouts.js")),
    ("/rfb.js", "text/javascript; charset=utf-8", include_bytes!("../../public/rfb.js")),
    ("/style.css", "text/css; charset=utf-8", include_bytes!("../../public/style.css")),
    ("/icon.svg", "image/svg+xml", include_bytes!("../../public/icon.svg")),
    ("/vendor/xterm.mjs", "text/javascript; charset=utf-8", include_bytes!("../assets/xterm.mjs")),
    ("/vendor/xterm.css", "text/css; charset=utf-8", include_bytes!("../assets/xterm.css")),
];

struct App {
    store: Mutex<Store>,
    plugins: Plugins,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    key: String,
    /// Key of the link given to the browser; valid once, because other users can see it in the process list.
    ticket: Mutex<Option<String>>,
    stop: CancellationToken,
    cookie: String,
    hosts: [String; 2],
    policy: HeaderValue,
    device_ports: Option<(u16, u16)>,
}
type Shared = State<Arc<App>>;

/// One connected PC. The password lives here, in memory, until the connection ends.
struct Session {
    target: Target,
    device: Device,
    bus: Bus,
    drives: tokio::sync::Mutex<Option<Drives>>,
    stop: CancellationToken,
}

impl App {
    fn session(&self, id: &str) -> Result<Arc<Session>> {
        self.sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| Error::new(Code::Gone, "Die Verbindung besteht nicht mehr. Bitte neu verbinden."))
    }

    fn logged_in(&self, headers: &HeaderMap) -> bool {
        let cookies = headers.get(header::COOKIE).and_then(|c| c.to_str().ok()).unwrap_or("");
        cookies.split(';').filter_map(|c| c.trim().split_once('=')).any(|(k, v)| k == self.cookie && same(v, &self.key))
    }
}

/// Compares without revealing by its duration how much was right.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && openssl::memcmp::eq(a.as_bytes(), b.as_bytes())
}

/// Serves until `stop` is triggered. `started` gets the lasting link and one that works only once.
pub async fn run(
    listener: TcpListener,
    store: Store,
    plugins: Plugins,
    device_ports: Option<(u16, u16)>,
    stop: CancellationToken,
    started: impl FnOnce(&str, &str),
) -> std::io::Result<()> {
    let port = listener.local_addr()?.port();
    let hosts = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
    let policy = format!(
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://{} ws://{}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        hosts[0], hosts[1]
    );
    let ticket = random_hex(24);
    let app = Arc::new(App {
        store: Mutex::new(store),
        plugins,
        sessions: Mutex::default(),
        key: random_hex(24),
        ticket: Mutex::new(Some(ticket.clone())),
        stop: stop.clone(),
        cookie: format!("intlremote_{port}"),
        hosts,
        policy: HeaderValue::try_from(policy).map_err(std::io::Error::other)?,
        device_ports,
    });
    let router = Router::new()
        .route("/api/hosts", get(list_hosts).post(add_host))
        .route("/api/hosts/{id}", delete(remove_host))
        .route("/api/quit", post(quit))
        .route("/api/plugins", get(list_plugins))
        .route("/api/plugins/{id}", post(install_plugin).delete(uninstall_plugin))
        .route("/api/files", get(list_files))
        .route("/api/sessions", post(connect))
        .route("/api/sessions/{id}", get(status).delete(disconnect))
        .route("/api/sessions/{id}/power", post(power))
        .route("/api/sessions/{id}/features", post(features))
        .route("/api/sessions/{id}/consent", post(consent))
        .route("/api/sessions/{id}/hardware", get(hardware))
        .route("/api/sessions/{id}/log", get(event_log))
        .route("/api/sessions/{id}/drives", get(drives).post(attach).delete(detach))
        .route("/ws/screen", get(screen))
        .route("/ws/serial", get(console))
        .fallback(asset)
        .layer(DefaultBodyLimit::max(65536))
        .layer(middleware::from_fn_with_state(app.clone(), guard))
        .with_state(app.clone());
    let link = |key: &str| format!("http://127.0.0.1:{port}/?key={key}");
    started(&link(&app.key), &link(&ticket));
    let serving = axum::serve(listener, router).with_graceful_shutdown(stop.clone().cancelled_owned());
    tokio::select! {
        r = serving => r?,
        () = async { stop.cancelled().await; tokio::time::sleep(std::time::Duration::from_millis(300)).await } => {}
    }
    let sessions: Vec<_> = app.sessions.lock().unwrap().drain().map(|(_, s)| s).collect();
    for s in sessions {
        s.end().await;
    }
    Ok(())
}

/// Keeps out other websites in the same browser (including DNS rebinding) and anyone without the key.
fn check(app: &App, headers: &HeaderMap, path: &str) -> Result<()> {
    let text = |name| headers.get(name).and_then(|v: &HeaderValue| v.to_str().ok());
    let local = |host: &str| app.hosts.iter().any(|a| a == host);
    let socket = path.starts_with("/ws/");
    // Browsers always name the origin of a WebSocket, so a missing one is refused there.
    let origin = match headers.get(header::ORIGIN) {
        None => !socket,
        Some(_) => text(header::ORIGIN).and_then(|o| o.strip_prefix("http://")).is_some_and(local),
    };
    if !origin || !text(header::HOST).is_some_and(local) {
        return Err(Error::new(Code::Origin, "Zugriff nur über die lokale Adresse."));
    }
    if (socket || path.starts_with("/api/")) && !app.logged_in(headers) {
        return Err(Error::new(Code::Key, "Bitte den Link aus dem Terminal öffnen."));
    }
    Ok(())
}

async fn guard(State(app): Shared, request: Request, next: Next) -> Response {
    let mut response = match check(&app, request.headers(), request.uri().path()) {
        Ok(()) => next.run(request).await,
        Err(e) => e.into_response(),
    };
    let h = response.headers_mut();
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn quit(State(app): Shared) -> Json<Value> {
    app.stop.cancel(); // requests under way are still answered
    Json(json!({}))
}

/// The page and its files, and the start link that turns the key into a cookie.
async fn asset(State(app): Shared, method: Method, uri: Uri) -> Response {
    if let Some(key) = uri.query().and_then(|q| q.split('&').find_map(|p| p.strip_prefix("key="))) {
        if !same(key, &app.key) && app.ticket.lock().unwrap().take_if(|t| same(key, t)).is_none() {
            return Error::new(Code::Key, "Der Link ist abgelaufen. Bitte den aktuellen Link aus dem Terminal öffnen.").into_response();
        }
        let cookie = format!("{}={}; HttpOnly; SameSite=Strict; Path=/", app.cookie, app.key);
        return (StatusCode::SEE_OTHER, [(header::LOCATION, "/".to_owned()), (header::SET_COOKIE, cookie)]).into_response();
    }
    match ASSETS.iter().find(|(path, ..)| *path == uri.path()) {
        Some((_, mime, content)) if method == Method::GET => {
            ([(header::CONTENT_TYPE, HeaderValue::from_static(mime)), (header::CONTENT_SECURITY_POLICY, app.policy.clone())], *content)
                .into_response()
        }
        _ => Error::new(Code::Route, "Nicht gefunden.").into_response(),
    }
}

/// Reads a JSON body; a missing one counts as empty.
fn parse<T: DeserializeOwned>(body: &Bytes) -> Result<T> {
    let body = if body.is_empty() { b"{}" } else { &body[..] };
    serde_json::from_slice(body).map_err(|_| Error::new(Code::Input, "Ungültige Anfrage."))
}

fn public(h: &crate::store::Host) -> Value {
    json!({ "id": h.id, "name": h.name, "address": h.address, "user": h.user, "tls": h.tls })
}

async fn list_hosts(State(app): Shared) -> Json<Value> {
    Json(app.store.lock().unwrap().hosts().iter().map(public).collect())
}
async fn add_host(State(app): Shared, body: Bytes) -> Result<Json<Value>> {
    let host = app.store.lock().unwrap().add(parse::<NewHost>(&body)?)?;
    Ok(Json(public(&host)))
}
async fn remove_host(State(app): Shared, Path(id): Path<String>) -> Result<Json<Value>> {
    app.store.lock().unwrap().remove(&id)?;
    Ok(Json(json!({})))
}

async fn list_plugins(State(app): Shared) -> Result<Json<Vec<plugins::State>>> {
    app.plugins.list().await.map(Json)
}
async fn install_plugin(State(app): Shared, Path(id): Path<String>) -> Result<Json<plugins::State>> {
    app.plugins.install(&id).await.map(Json)
}
async fn uninstall_plugin(State(app): Shared, Path(id): Path<String>) -> Result<Json<plugins::State>> {
    app.plugins.uninstall(&id).await.map(Json)
}

#[derive(Deserialize)]
struct Directory {
    dir: Option<PathBuf>,
}
async fn list_files(Query(q): Query<Directory>) -> Result<Json<files::Listing>> {
    files::list(q.dir).await.map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connect {
    host_id: String,
    #[serde(default)]
    password: String,
    trust: Option<String>,
}
#[derive(Serialize)]
struct Connected {
    id: String,
    status: Status,
}

async fn connect(State(app): Shared, body: Bytes) -> Result<Json<Connected>> {
    let c: Connect = parse(&body)?;
    if c.password.is_empty() {
        return Err(Error::new(Code::Input, "Bitte das Passwort eingeben."));
    }
    let host = app
        .store
        .lock()
        .unwrap()
        .get(&c.host_id)
        .cloned()
        .ok_or_else(|| Error::new(Code::Gone, "Diesen PC gibt es in der Liste nicht."))?;
    let (web_port, redirection_port) = app.device_ports.unwrap_or(if host.tls { (16993, 16995) } else { (16992, 16994) });
    let target = Target {
        host: host.address,
        user: host.user,
        password: c.password,
        tls: host.tls,
        web_port,
        redirection_port,
        pinned: host.fingerprint.clone(),
        accepted: c.trust.clone(),
    };
    let device = Device::new(Wsman::new(target.clone()));
    let status = device.status().await?;
    // The connection only succeeds with the pinned or the newly accepted certificate.
    if let Some(f) = c.trust.filter(|f| host.tls && host.fingerprint.as_ref() != Some(f)) {
        app.store.lock().unwrap().trust(&host.id, f)?;
    }
    let id = random_hex(16);
    let session = Session { target, device, bus: status.bus(), drives: tokio::sync::Mutex::default(), stop: CancellationToken::new() };
    app.sessions.lock().unwrap().insert(id.clone(), Arc::new(session));
    Ok(Json(Connected { id, status }))
}

impl Session {
    /// The PC refuses to switch off while images are attached, so they are detached meanwhile.
    async fn switch_off(&self) -> Result<()> {
        let mut slot = self.drives.lock().await;
        let images = slot.as_ref().filter(|d| d.state().attached).map(Drives::images);
        if images.is_some()
            && let Some(d) = slot.take()
        {
            d.close().await;
        }
        let result = self.device.power(Action::Off, Boot::Normal, false).await;
        if let Some(images) = images
            && !self.stop.is_cancelled()
        {
            *slot = Drives::open(&self.target, images, self.bus).await.ok();
        }
        result
    }

    async fn end(&self) {
        self.stop.cancel();
        if let Some(d) = self.drives.lock().await.take() {
            d.close().await;
        }
    }
}

async fn status(State(app): Shared, Path(id): Path<String>) -> Result<Json<Connected>> {
    let status = app.session(&id)?.device.status().await?;
    Ok(Json(Connected { id, status }))
}
async fn disconnect(State(app): Shared, Path(id): Path<String>) -> Result<Json<Value>> {
    let session = app.session(&id)?;
    app.sessions.lock().unwrap().remove(&id);
    session.end().await;
    Ok(Json(json!({})))
}

#[derive(Deserialize)]
struct PowerRequest {
    action: Action,
    #[serde(default)]
    boot: Boot,
    #[serde(default)]
    serial: bool,
}
async fn power(State(app): Shared, Path(id): Path<String>, body: Bytes) -> Result<Json<Status>> {
    let s = app.session(&id)?;
    let p: PowerRequest = parse(&body)?;
    let needed = match p.boot {
        Boot::Cd => Some(Drive::Cd),
        Boot::Floppy => Some(Drive::Floppy),
        _ => None,
    };
    if let Some(drive) = needed
        && !s.drives.lock().await.as_ref().is_some_and(|d| d.has(drive))
    {
        return Err(Error::new(Code::Input, "Zum Starten vom Image muss es zuerst eingebunden sein."));
    }
    if p.action == Action::Off {
        s.switch_off().await?;
    } else {
        s.device.power(p.action, p.boot, p.serial).await?;
    }
    s.device.status().await.map(Json)
}
async fn features(State(app): Shared, Path(id): Path<String>) -> Result<Json<Status>> {
    let s = app.session(&id)?;
    s.device.enable_features().await?;
    s.device.status().await.map(Json)
}

#[derive(Deserialize)]
#[serde(tag = "step", rename_all = "lowercase")]
enum ConsentStep {
    Request,
    Submit {
        #[serde(default)]
        code: String,
    },
    Cancel,
    Policy {
        required: bool,
    },
}
async fn consent(State(app): Shared, Path(id): Path<String>, body: Bytes) -> Result<Json<Status>> {
    let s = app.session(&id)?;
    match parse(&body)? {
        ConsentStep::Request => s.device.request_consent().await?,
        ConsentStep::Submit { code } => s.device.submit_consent(&code).await?,
        ConsentStep::Cancel => s.device.cancel_consent().await?,
        ConsentStep::Policy { required } => s.device.set_consent_required(required).await?,
    }
    s.device.status().await.map(Json)
}
async fn hardware(State(app): Shared, Path(id): Path<String>) -> Result<Json<Hardware>> {
    app.session(&id)?.device.hardware().await.map(Json)
}
async fn event_log(State(app): Shared, Path(id): Path<String>) -> Result<Json<Vec<Event>>> {
    app.session(&id)?.device.event_log().await.map(Json)
}

const DETACHED: DriveState = DriveState { attached: false, error: None, cd: None, floppy: None };

async fn drives(State(app): Shared, Path(id): Path<String>) -> Result<Json<DriveState>> {
    Ok(Json(app.session(&id)?.drives.lock().await.as_ref().map_or(DETACHED, Drives::state)))
}

#[derive(Deserialize)]
struct Attach {
    cd: Option<PathBuf>,
    floppy: Option<PathBuf>,
    start: Option<String>,
}
async fn attach(State(app): Shared, Path(id): Path<String>, body: Bytes) -> Result<Json<DriveState>> {
    let s = app.session(&id)?;
    let a: Attach = parse(&body)?;
    let start = match a.start.as_deref() {
        None | Some("now") => Start::Now,
        Some("reboot") => Start::NextBoot,
        Some(_) => return Err(Error::new(Code::Input, "Ungültige Angaben.")),
    };
    let mut slot = s.drives.lock().await;
    if let Some(old) = slot.take() {
        old.close().await;
    }
    let new = Drives::open(&s.target, Images { cd: a.cd, floppy: a.floppy, start }, s.bus).await?;
    if s.stop.is_cancelled() {
        new.close().await;
        return Err(Error::new(Code::Gone, "Die Verbindung besteht nicht mehr. Bitte neu verbinden."));
    }
    Ok(Json(slot.insert(new).state()))
}
async fn detach(State(app): Shared, Path(id): Path<String>) -> Result<Json<DriveState>> {
    if let Some(d) = app.session(&id)?.drives.lock().await.take() {
        d.close().await;
    }
    Ok(Json(DETACHED))
}

#[derive(Deserialize)]
struct SocketQuery {
    session: String,
}

async fn screen(State(app): Shared, Query(q): Query<SocketQuery>, ws: WebSocketUpgrade) -> Result<Response> {
    let s = app.session(&q.session)?;
    Ok(ws.max_message_size(65536).on_upgrade(move |ws| channel(ws, s, show_screen)))
}
async fn console(State(app): Shared, Query(q): Query<SocketQuery>, ws: WebSocketUpgrade) -> Result<Response> {
    let s = app.session(&q.session)?;
    Ok(ws.max_message_size(65536).on_upgrade(move |ws| channel(ws, s, show_console)))
}

/// Connects a browser socket to a device channel. `work` gets what the browser sends and sends what it shows.
async fn channel<F>(ws: WebSocket, s: Arc<Session>, work: impl FnOnce(Arc<Session>, mpsc::Receiver<Bytes>, mpsc::Sender<Bytes>) -> F)
where
    F: Future<Output = Result<()>>,
{
    let (mut out, mut from_browser) = ws.split();
    let (input, typed) = mpsc::channel(64);
    let (output, mut shown) = mpsc::channel::<Bytes>(64);
    let receiving = async {
        while let Some(Ok(m)) = from_browser.next().await {
            if let Message::Binary(b) = m
                && input.send(b).await.is_err()
            {
                break;
            }
        }
    };
    let result = {
        let work = work(s.clone(), typed, output);
        tokio::pin!(receiving, work);
        loop {
            tokio::select! {
                () = s.stop.cancelled() => break Ok(()),
                () = &mut receiving => break Ok(()),
                // Output already queued goes out before the reason for an end.
                Some(b) = shown.recv() => if out.send(Message::Binary(b)).await.is_err() { break Ok(()) },
                r = &mut work => break r,
            }
        }
    };
    while let Ok(b) = shown.try_recv() {
        if out.send(Message::Binary(b)).await.is_err() {
            return;
        }
    }
    if let Err(e) = result {
        out.send(Message::Text(e.json().to_string().into())).await.ok();
    }
    out.close().await.ok();
}

async fn show_console(s: Arc<Session>, typed: mpsc::Receiver<Bytes>, output: mpsc::Sender<Bytes>) -> Result<()> {
    serial::run(redirection::open(&s.target, Channel::Serial).await?, typed, output).await
}

/// The browser speaks the screen protocol itself; here the bytes only pass through.
async fn show_screen(s: Arc<Session>, mut input: mpsc::Receiver<Bytes>, output: mpsc::Sender<Bytes>) -> Result<()> {
    let (mut reader, mut writer) = split(redirection::open(&s.target, Channel::Screen).await?);
    let lost = |e| Channel::Screen.lost(e);
    let show = async {
        loop {
            let mut buffer = Vec::with_capacity(32768);
            if reader.read_buf(&mut buffer).await.map_err(lost)? == 0 {
                return Err(Error::new(Code::Connection, "Der PC hat die Bildübertragung beendet."));
            }
            if output.send(buffer.into()).await.is_err() {
                return Ok(());
            }
        }
    };
    let control = async {
        while let Some(b) = input.recv().await {
            writer.write_all(&b).await.map_err(lost)?;
        }
        Ok(())
    };
    tokio::select! { r = show => r, r = control => r }
}
