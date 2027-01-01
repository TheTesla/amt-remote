//! Errors with a stable code for the user interface and a German message for the person.

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::fmt;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code {
    Auth,
    CertChanged,
    CertUnknown,
    Channel,
    ChannelBusy,
    ChannelDisabled,
    Connection,
    ConsentBusy,
    ConsentLocked,
    ConsentRequired,
    ConsentWrong,
    Fault,
    Gone,
    Image,
    Input,
    Internal,
    Key,
    NotFound,
    Origin,
    Plugin,
    PowerBusy,
    Protocol,
    Refused,
    ReturnValue,
    Route,
    Timeout,
    Tls,
    Unreachable,
}

impl Code {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auth => "AUTH",
            Self::CertChanged => "CERT_CHANGED",
            Self::CertUnknown => "CERT_UNKNOWN",
            Self::Channel => "CHANNEL",
            Self::ChannelBusy => "CHANNEL_BUSY",
            Self::ChannelDisabled => "CHANNEL_DISABLED",
            Self::Connection => "CONNECTION",
            Self::ConsentBusy => "CONSENT_BUSY",
            Self::ConsentLocked => "CONSENT_LOCKED",
            Self::ConsentRequired => "CONSENT_REQUIRED",
            Self::ConsentWrong => "CONSENT_WRONG",
            Self::Fault => "FAULT",
            Self::Gone => "GONE",
            Self::Image => "IMAGE",
            Self::Input => "INPUT",
            Self::Internal => "INTERNAL",
            Self::Key => "KEY",
            Self::NotFound => "NOT_FOUND",
            Self::Origin => "ORIGIN",
            Self::Plugin => "PLUGIN",
            Self::PowerBusy => "POWER_BUSY",
            Self::Protocol => "PROTOCOL",
            Self::Refused => "REFUSED",
            Self::ReturnValue => "RETURN_VALUE",
            Self::Route => "ROUTE",
            Self::Timeout => "TIMEOUT",
            Self::Tls => "TLS",
            Self::Unreachable => "UNREACHABLE",
        }
    }

    fn status(self) -> StatusCode {
        match self {
            Self::Input | Self::Image => StatusCode::BAD_REQUEST,
            Self::Key => StatusCode::UNAUTHORIZED,
            Self::Origin => StatusCode::FORBIDDEN,
            Self::Gone | Self::Route => StatusCode::NOT_FOUND,
            Self::CertUnknown | Self::CertChanged => StatusCode::CONFLICT,
            Self::Internal => StatusCode::INTERNAL_SERVER_ERROR,
            _ => StatusCode::BAD_GATEWAY,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Error {
    pub code: Code,
    pub message: String,
    /// Set for certificate questions.
    pub fingerprint: Option<String>,
}

impl Error {
    pub fn new(code: Code, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), fingerprint: None }
    }

    pub fn json(&self) -> serde_json::Value {
        let mut e = json!({ "code": self.code.as_str(), "message": self.message });
        if let Some(f) = &self.fingerprint {
            e["fingerprint"] = json!(f);
        }
        json!({ "error": e })
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for Error {}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.code.status(), Json(self.json())).into_response()
    }
}
