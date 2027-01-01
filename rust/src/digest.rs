//! HTTP digest login with MD5, the only method AMT 9 offers.

use md5::{Digest, Md5};
use std::fmt::Write;

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

pub fn md5_hex(text: &str) -> String {
    hex(&Md5::digest(text.as_bytes()))
}

pub fn random_hex(bytes: usize) -> String {
    let mut b = vec![0; bytes];
    getrandom::fill(&mut b).expect("Zufallszahlen des Betriebssystems");
    hex(&b)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Challenge {
    pub realm: String,
    pub nonce: String,
    pub qop: bool,
    pub opaque: Option<String>,
}

impl Challenge {
    /// Parses a WWW-Authenticate header; `None` unless it is a usable digest challenge.
    pub fn parse(header: &str) -> Option<Self> {
        let (scheme, mut rest) = header.split_once(' ')?;
        if !scheme.eq_ignore_ascii_case("digest") {
            return None;
        }
        let (mut realm, mut nonce, mut qop, mut opaque) = (None, None, false, None);
        while let Some((key, tail)) = rest.split_once('=') {
            let tail = tail.trim_start();
            let (value, after) = match tail.strip_prefix('"') {
                Some(quoted) => quoted.split_once('"')?,
                None => tail.split_at(tail.find(',').unwrap_or(tail.len())),
            };
            match key.trim_matches([',', ' ']).to_ascii_lowercase().as_str() {
                "realm" => realm = Some(value.to_owned()),
                "nonce" => nonce = Some(value.to_owned()),
                "opaque" => opaque = Some(value.to_owned()),
                "qop" => qop = value.split(',').any(|q| q.trim() == "auth"),
                _ => {}
            }
            rest = after;
        }
        Some(Self { realm: realm?, nonce: nonce?, qop, opaque })
    }

    /// Builds the Authorization header value.
    pub fn answer(&self, user: &str, password: &str, method: &str, uri: &str, count: u32, cnonce: &str) -> String {
        let quote = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        let ha1 = md5_hex(&format!("{user}:{}:{password}", self.realm));
        let ha2 = md5_hex(&format!("{method}:{uri}"));
        let mut h =
            format!(r#"Digest username="{}", realm="{}", nonce="{}", uri="{uri}""#, quote(user), quote(&self.realm), quote(&self.nonce));
        if self.qop {
            let response = md5_hex(&format!("{ha1}:{}:{count:08x}:{cnonce}:auth:{ha2}", self.nonce));
            let _ = write!(h, r#", response="{response}", qop=auth, nc={count:08x}, cnonce="{cnonce}""#);
        } else {
            let _ = write!(h, r#", response="{}""#, md5_hex(&format!("{ha1}:{}:{ha2}", self.nonce)));
        }
        if let Some(o) = &self.opaque {
            let _ = write!(h, r#", opaque="{}""#, quote(o));
        }
        h
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_what_amt_sends() {
        let c = Challenge::parse(r#"Digest realm="Digest:E0A0", nonce="ab==",stale="false",qop="auth-int, auth""#).unwrap();
        assert_eq!((c.realm.as_str(), c.nonce.as_str(), c.qop), ("Digest:E0A0", "ab==", true));
        assert_eq!(Challenge::parse(r#"Basic realm="x""#), None);
        assert_eq!(Challenge::parse("Digest"), None);
    }

    #[test]
    fn matches_the_example_in_rfc_2617() {
        let c = Challenge::parse(
            r#"Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc""#,
        )
        .unwrap();
        let h = c.answer("Mufasa", "Circle Of Life", "GET", "/dir/index.html", 1, "0a4f113b");
        assert!(h.contains(r#"response="6629fae49393a05397450978507c4ef1""#), "{h}");
        assert!(h.ends_with(r#"opaque="5ccc""#));
    }
}
