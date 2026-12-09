use matrix_sdk::{ruma::api::client::error::ErrorKind, Error, HttpError};
use serde::Serialize;

/// Legacy commands can keep their existing string errors. Secret-bearing
/// commands and lifecycle failures return only structured, allowlisted data.
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum CommandError {
    Structured(ApiFailure),
    Message(String),
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

impl From<ApiFailure> for CommandError {
    fn from(error: ApiFailure) -> Self {
        Self::Structured(error)
    }
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Structured(error) => error.fmt(out),
            Self::Message(message) => out.write_str(message),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiFailure {
    code: &'static str,
    message: &'static str,
    retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) errcode: Option<&'static str>,
    /// `M_MAX_DELAY_EXCEEDED` (MSC4140): the longest delay the server accepts, in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) max_delay_ms: Option<u64>,
}

impl ApiFailure {
    pub(crate) fn message(&self) -> &'static str {
        self.message
    }

    pub(crate) fn new(code: &'static str, message: &'static str, retryable: bool) -> Self {
        Self {
            code,
            message,
            retryable,
            status: None,
            errcode: None,
            max_delay_ms: None,
        }
    }

    pub(crate) fn sdk(code: &'static str, message: &'static str, retryable: bool, error: &Error) -> Self {
        let mut failure = Self::new(code, message, retryable);
        if let Error::Http(http) = error {
            let (status, errcode) = http_details(http);
            failure.status = status;
            failure.errcode = errcode;
        }
        failure
    }

    pub(crate) fn login(error: &Error) -> Self {
        let mut failure = Self::sdk("unknown", "Could not log in", false, error);
        if matches!(failure.status, Some(401 | 403)) || is_auth_error(error) {
            failure.code = "auth_failed";
            failure.message = "The homeserver rejected the login";
        } else if matches!(error, Error::Http(http) if matches!(http.as_ref(), HttpError::Reqwest(_))) {
            failure.code = "network";
            failure.retryable = true;
        }
        failure
    }
}

impl std::fmt::Display for ApiFailure {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Use the same data in diagnostics as on the wire.
        write!(out, "{}", serde_json::json!(self))
    }
}

fn http_details(error: &HttpError) -> (Option<u16>, Option<&'static str>) {
    if let Some(api) = error.as_client_api_error() {
        return (
            Some(api.status_code.as_u16()),
            api.error_kind().and_then(error_kind_label),
        );
    }
    if let Some(uia) = error.as_uiaa_response() {
        return (
            Some(401),
            uia.auth_error.as_ref().and_then(|error| error_kind_label(&error.kind)),
        );
    }
    let status = match error {
        HttpError::Reqwest(error) => error.status().map(|status| status.as_u16()),
        HttpError::RefreshToken(matrix_sdk::RefreshTokenError::MatrixAuth(error)) => return http_details(error),
        _ => None,
    };
    (status, None)
}

pub(crate) fn is_auth_error(error: &Error) -> bool {
    if let Error::Http(http) = error {
        let (status, errcode) = http_details(http);
        return status == Some(401) || matches!(errcode, Some("M_UNKNOWN_TOKEN" | "M_MISSING_TOKEN"));
    }
    matches!(error, Error::AuthenticationRequired)
}

pub(crate) fn error_kind_label(kind: &ErrorKind) -> Option<&'static str> {
    Some(match kind {
        ErrorKind::UnknownToken { .. } => "M_UNKNOWN_TOKEN",
        ErrorKind::MissingToken => "M_MISSING_TOKEN",
        ErrorKind::Forbidden { .. } => "M_FORBIDDEN",
        ErrorKind::NotFound => "M_NOT_FOUND",
        ErrorKind::LimitExceeded { .. } => "M_LIMIT_EXCEEDED",
        ErrorKind::Unauthorized => "M_UNAUTHORIZED",
        ErrorKind::BadJson => "M_BAD_JSON",
        ErrorKind::NotJson => "M_NOT_JSON",
        ErrorKind::Unrecognized => "M_UNRECOGNIZED",
        ErrorKind::UserDeactivated => "M_USER_DEACTIVATED",
        ErrorKind::GuestAccessForbidden => "M_GUEST_ACCESS_FORBIDDEN",
        ErrorKind::ResourceLimitExceeded { .. } => "M_RESOURCE_LIMIT_EXCEEDED",
        ErrorKind::Unknown => "M_UNKNOWN",
        _ => return None,
    })
}
