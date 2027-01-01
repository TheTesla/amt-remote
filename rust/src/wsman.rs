//! WS-Management client: SOAP over HTTP with digest login.

use crate::{
    digest::{Challenge, random_hex},
    error::{Code, Error, Result},
    transport::Target,
};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{
    Request, StatusCode,
    client::conn::http1::{self, SendRequest},
    header,
};
use hyper_util::rt::TokioIo;
use std::{fmt::Write, time::Duration};
use tokio::{sync::Mutex, time::timeout};

const TIMEOUT: Duration = Duration::from_secs(20);
const TRANSFER: &str = "http://schemas.xmlsoap.org/ws/2004/09/transfer";
const ENUMERATION: &str = "http://schemas.xmlsoap.org/ws/2004/09/enumeration";
const ADDRESSING: &str = "http://schemas.xmlsoap.org/ws/2004/08/addressing";
const WSMAN: &str = "http://schemas.dmtf.org/wbem/wsman/1/wsman.xsd";

/// XML element without namespaces, which is all the device's answers need.
#[derive(Debug, Clone, Default)]
pub struct Element {
    pub name: String,
    pub text: String,
    pub children: Vec<Element>,
}

impl Element {
    pub fn parse(xml: &str) -> Option<Self> {
        fn convert(n: roxmltree::Node) -> Element {
            Element {
                name: n.tag_name().name().to_owned(),
                text: n.children().filter(|c| c.is_text()).filter_map(|c| c.text()).collect::<String>().trim().to_owned(),
                children: n.children().filter(|c| c.is_element()).map(convert).collect(),
            }
        }
        Some(convert(roxmltree::Document::parse(xml).ok()?.root_element()))
    }

    pub fn child(&self, name: &str) -> Option<&Element> {
        self.children.iter().find(|c| c.name == name)
    }
    /// Text of a direct child, `None` when missing.
    pub fn get(&self, name: &str) -> Option<&str> {
        self.child(name).map(|c| c.text.as_str())
    }
    pub fn owned(&self, name: &str) -> Option<String> {
        self.get(name).map(str::to_owned)
    }
    pub fn number(&self, name: &str) -> Option<u64> {
        self.get(name)?.parse().ok()
    }
    /// Replaces the value of an existing child; unknown fields are left out on purpose.
    pub fn set(&mut self, name: &str, value: impl ToString) {
        if let Some(c) = self.children.iter_mut().find(|c| c.name == name) {
            c.text = value.to_string();
        }
    }
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

pub fn resource_uri(class: &str) -> String {
    let base = match &class[..3] {
        "AMT" => "http://intel.com/wbem/wscim/1/amt-schema/1/",
        "IPS" => "http://intel.com/wbem/wscim/1/ips-schema/1/",
        _ => "http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/",
    };
    format!("{base}{class}")
}

/// Method argument: plain text or a pointer to another object.
pub enum Arg<'a> {
    Text(String),
    Object(&'a str, &'a [(&'a str, &'a str)]),
}

impl Arg<'_> {
    fn xml(&self) -> String {
        match self {
            Self::Text(t) => escape(t),
            Self::Object(class, selectors) => {
                let selectors = selectors.iter().fold(String::new(), |mut s, (k, v)| {
                    let _ = write!(s, r#"<Selector Name="{k}">{}</Selector>"#, escape(v));
                    s
                });
                format!(
                    r#"<Address xmlns="{ADDRESSING}">{ADDRESSING}</Address><ReferenceParameters xmlns="{ADDRESSING}"><ResourceURI xmlns="{WSMAN}">{}</ResourceURI><SelectorSet xmlns="{WSMAN}">{selectors}</SelectorSet></ReferenceParameters>"#,
                    resource_uri(class)
                )
            }
        }
    }
}

#[derive(Default)]
struct Connection {
    http: Option<SendRequest<Full<Bytes>>>,
    challenge: Option<Challenge>,
    count: u32,
    message: u32,
}

/// Requests run strictly one after another; AMT has few connection slots.
pub struct Wsman {
    target: Target,
    connection: Mutex<Connection>,
}

impl Wsman {
    pub fn new(target: Target) -> Self {
        Self { target, connection: Mutex::default() }
    }

    pub async fn get(&self, class: &str) -> Result<Element> {
        self.call(class, &format!("{TRANSFER}/Get"), "", true).await?.children.into_iter().next().ok_or_else(|| unexpected(class))
    }

    /// Like `get`, but `None` when the device does not know the class.
    pub async fn find(&self, class: &str) -> Result<Option<Element>> {
        known(self.get(class).await)
    }

    pub async fn put(&self, class: &str, object: &Element) -> Result<()> {
        let fields = object.children.iter().fold(String::new(), |mut s, c| {
            let _ = write!(s, "<r:{0}>{1}</r:{0}>", c.name, escape(&c.text));
            s
        });
        self.call(
            class,
            &format!("{TRANSFER}/Put"),
            &format!(r#"<r:{class} xmlns:r="{}">{fields}</r:{class}>"#, resource_uri(class)),
            false,
        )
        .await?;
        Ok(())
    }

    /// All instances of a class; empty when the device does not know it. AMT 9 spreads lists over several pulls.
    pub async fn list(&self, class: &str) -> Result<Vec<Element>> {
        let start = self.call(class, &format!("{ENUMERATION}/Enumerate"), &format!(r#"<Enumerate xmlns="{ENUMERATION}"/>"#), true).await;
        let Some(start) = known(start)? else { return Ok(Vec::new()) };
        let mut context = start.child("EnumerateResponse").and_then(|r| r.owned("EnumerationContext"));
        let mut items = Vec::new();
        for _ in 0..1000 {
            let Some(c) = context.filter(|c| !c.is_empty()) else { break };
            let body = format!(
                r#"<Pull xmlns="{ENUMERATION}"><EnumerationContext>{}</EnumerationContext><MaxElements>999</MaxElements><MaxCharacters>99999</MaxCharacters></Pull>"#,
                escape(&c)
            );
            let response = self.call(class, &format!("{ENUMERATION}/Pull"), &body, false).await?;
            let Some(mut response) = response.children.into_iter().next() else { break };
            context = if response.child("EndOfSequence").is_some() { None } else { response.owned("EnumerationContext") };
            if let Some(i) = response.children.iter().position(|c| c.name == "Items") {
                items.append(&mut response.children[i].children);
            }
        }
        Ok(items)
    }

    pub async fn invoke(&self, class: &str, method: &str, args: &[(&str, Arg<'_>)]) -> Result<Element> {
        let uri = resource_uri(class);
        let args = args.iter().fold(String::new(), |mut s, (k, v)| {
            let _ = write!(s, "<r:{k}>{}</r:{k}>", v.xml());
            s
        });
        let body = self
            .call(class, &format!("{uri}/{method}"), &format!(r#"<r:{method}_INPUT xmlns:r="{uri}">{args}</r:{method}_INPUT>"#), false)
            .await?;
        let output = body.children.into_iter().next().ok_or_else(|| unexpected(class))?;
        match output.number("ReturnValue").unwrap_or(0) {
            0 => Ok(output),
            2081 => Err(Error::new(Code::ConsentRequired, "Der PC verlangt zuerst einen Zustimmungscode.")),
            rv => {
                let reason = match rv {
                    1 => "interner Fehler oder nicht unterstützt",
                    2 => "Gerät noch nicht bereit",
                    16 => "nicht erlaubt",
                    36 => "ungültiger Parameter",
                    1024 => "durch Richtlinie gesperrt",
                    2050 => "diese Startoption wird nicht unterstützt",
                    2066 => "nicht unterstützt oder ungültig",
                    _ => "abgelehnt",
                };
                Err(Error::new(Code::ReturnValue, format!("{method}: {reason} (Code {rv})")))
            }
        }
    }

    /// Sends one request and returns the SOAP body. `repeatable` marks reads that may be sent twice.
    async fn call(&self, class: &str, action: &str, body: &str, repeatable: bool) -> Result<Element> {
        let mut c = self.connection.lock().await;
        c.message += 1;
        let xml = Bytes::from(format!(
            r#"<?xml version="1.0" encoding="utf-8"?><Envelope xmlns="http://www.w3.org/2003/05/soap-envelope" xmlns:a="{ADDRESSING}" xmlns:w="{WSMAN}"><Header><a:Action>{action}</a:Action><a:To>/wsman</a:To><w:ResourceURI>{}</w:ResourceURI><a:MessageID>{}</a:MessageID><a:ReplyTo><a:Address>{ADDRESSING}/role/anonymous</a:Address></a:ReplyTo><w:OperationTimeout>PT60S</w:OperationTimeout></Header><Body>{body}</Body></Envelope>"#,
            resource_uri(class),
            c.message
        ));
        let mut fresh_nonce = false;
        for _ in 0..3 {
            let login = c.login(&self.target);
            let (status, challenge, text) = self.post(&mut c, &xml, login.as_deref(), repeatable).await?;
            if status == StatusCode::UNAUTHORIZED {
                // A login with a fresh nonce that fails means wrong credentials. Never repeat it: AMT delays or locks.
                if fresh_nonce {
                    c.challenge = None;
                    return Err(Error::new(Code::Auth, "Benutzername oder Passwort ist falsch."));
                }
                c.challenge = challenge.as_deref().and_then(Challenge::parse);
                c.count = 0;
                fresh_nonce = true;
                if c.challenge.is_none() {
                    return Err(Error::new(Code::Auth, "Das Gerät bietet keine unterstützte Anmeldung an."));
                }
                continue;
            }
            let payload = Element::parse(text.trim()).and_then(|e| e.children.into_iter().find(|c| c.name == "Body"));
            let fault = payload.as_ref().and_then(|p| p.child("Fault"));
            return match payload {
                Some(ref p) if status == StatusCode::OK && fault.is_none() => Ok(p.clone()),
                _ => {
                    let reason =
                        fault.and_then(|f| f.child("Reason")?.owned("Text")).unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
                    Err(Error::new(Code::Fault, format!("Gerät meldet Fehler bei {class}: {reason}")))
                }
            };
        }
        Err(Error::new(Code::Auth, "Anmeldung am Gerät nicht möglich."))
    }

    async fn post(
        &self,
        c: &mut Connection,
        xml: &Bytes,
        login: Option<&str>,
        repeatable: bool,
    ) -> Result<(StatusCode, Option<String>, String)> {
        let reused = c.http.as_ref().is_some_and(|h| !h.is_closed());
        match self.send(c, xml, login).await {
            // The device may close an idle connection just as it is reused.
            Err(e) if reused && repeatable && e.code == Code::Connection => self.send(c, xml, login).await,
            r => r,
        }
    }

    async fn send(&self, c: &mut Connection, xml: &Bytes, login: Option<&str>) -> Result<(StatusCode, Option<String>, String)> {
        // Taken out of the slot, so an error or timeout never leaves a half-used connection behind.
        let mut http = match c.http.take().filter(|h| !h.is_closed()) {
            Some(h) => h,
            None => {
                let stream = self.target.connect(self.target.web_port).await?;
                let (sender, connection) = http1::handshake(TokioIo::new(stream)).await.map_err(broken)?;
                tokio::spawn(connection);
                sender
            }
        };
        let mut request = Request::post("/wsman")
            .header(header::HOST, format!("{}:{}", self.target.host, self.target.web_port))
            .header(header::CONTENT_TYPE, "application/soap+xml;charset=UTF-8");
        if let Some(l) = login {
            request = request.header(header::AUTHORIZATION, l);
        }
        let request = request.body(Full::new(xml.clone())).map_err(|e| Error::new(Code::Input, e.to_string()))?;
        let exchange = async {
            http.ready().await?;
            let response = http.send_request(request).await?;
            let status = response.status();
            let challenge = response.headers().get(header::WWW_AUTHENTICATE).and_then(|h| h.to_str().ok()).map(str::to_owned);
            let body = response.into_body().collect().await?.to_bytes();
            Ok::<_, hyper::Error>((status, challenge, String::from_utf8_lossy(&body).into_owned()))
        };
        let answer =
            timeout(TIMEOUT, exchange).await.map_err(|_| Error::new(Code::Timeout, "Das Gerät antwortet nicht."))?.map_err(broken)?;
        c.http = Some(http);
        Ok(answer)
    }
}

impl Connection {
    fn login(&mut self, t: &Target) -> Option<String> {
        let challenge = self.challenge.as_ref()?;
        self.count += 1;
        Some(challenge.answer(&t.user, &t.password, "POST", "/wsman", self.count, &random_hex(16)))
    }
}

fn known<T>(r: Result<T>) -> Result<Option<T>> {
    match r {
        Err(e) if e.code == Code::Fault => Ok(None),
        r => r.map(Some),
    }
}
fn unexpected(class: &str) -> Error {
    Error::new(Code::Protocol, format!("Unerwartete Antwort bei {class}."))
}
fn broken(e: hyper::Error) -> Error {
    Error::new(Code::Connection, format!("Verbindung zum Gerät abgebrochen ({e})."))
}
