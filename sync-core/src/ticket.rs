//! A short text code that tells the phone where the PC is: the PC's iroh id (its
//! public key) and, when known, its LAN address and port. The owner reads it off
//! the PC and types or pastes it on the phone.
//!
//! Layout (before base32): 32-byte id, then one byte for the address family
//! (0 = none, 4 = IPv4, 6 = IPv6), then the address and a two-byte port.

use iroh::{EndpointAddr, EndpointId, TransportAddr};
use std::net::{IpAddr, SocketAddr};

const PREFIX: &str = "sa1";

#[derive(Debug, PartialEq, Eq)]
pub enum TicketError {
    Format,
    Length,
}

/// Encode the PC's pairing address as a ticket string.
pub fn encode(id: &[u8; 32], direct: Option<SocketAddr>) -> String {
    let mut raw = id.to_vec();
    match direct {
        None => raw.push(0),
        Some(SocketAddr::V4(a)) => {
            raw.push(4);
            raw.extend_from_slice(&a.ip().octets());
            raw.extend_from_slice(&a.port().to_be_bytes());
        }
        Some(SocketAddr::V6(a)) => {
            raw.push(6);
            raw.extend_from_slice(&a.ip().octets());
            raw.extend_from_slice(&a.port().to_be_bytes());
        }
    }
    format!("{PREFIX}{}", data_encoding::BASE32_NOPAD.encode(&raw).to_lowercase())
}

/// Read a ticket back. Spaces, dashes and case are ignored, so a code copied in groups still works.
pub fn decode(text: &str) -> Result<EndpointAddr, TicketError> {
    let cleaned: String = text.chars().filter(|c| !c.is_whitespace() && *c != '-').collect::<String>().to_lowercase();
    let body = cleaned.strip_prefix(PREFIX).ok_or(TicketError::Format)?;
    let raw = data_encoding::BASE32_NOPAD.decode(body.to_uppercase().as_bytes()).map_err(|_| TicketError::Format)?;
    if raw.len() < 33 {
        return Err(TicketError::Length);
    }
    let id_bytes: [u8; 32] = raw[..32].try_into().map_err(|_| TicketError::Length)?;
    let id = EndpointId::from_bytes(&id_bytes).map_err(|_| TicketError::Format)?;
    let addr = match raw[32] {
        0 if raw.len() == 33 => EndpointAddr::new(id),
        4 if raw.len() == 39 => {
            let ip: [u8; 4] = raw[33..37].try_into().map_err(|_| TicketError::Length)?;
            let port = u16::from_be_bytes([raw[37], raw[38]]);
            EndpointAddr::from_parts(id, [TransportAddr::Ip(SocketAddr::new(IpAddr::from(ip), port))])
        }
        6 if raw.len() == 51 => {
            let ip: [u8; 16] = raw[33..49].try_into().map_err(|_| TicketError::Length)?;
            let port = u16::from_be_bytes([raw[49], raw[50]]);
            EndpointAddr::from_parts(id, [TransportAddr::Ip(SocketAddr::new(IpAddr::from(ip), port))])
        }
        _ => return Err(TicketError::Format),
    };
    Ok(addr)
}

/// The LAN IPv4 or IPv6 address in a ticket, if it has one.
pub fn direct_addr(addr: &EndpointAddr) -> Option<SocketAddr> {
    addr.addrs.iter().find_map(|a| match a {
        TransportAddr::Ip(s) => Some(*s),
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_with_address() {
        let id = *iroh::SecretKey::generate().public().as_bytes();
        let addr: SocketAddr = "192.168.31.121:47471".parse().unwrap();
        let text = encode(&id, Some(addr));
        let back = decode(&text).unwrap();
        assert_eq!(back.id.as_bytes(), &id);
        assert_eq!(direct_addr(&back), Some(addr));
    }

    #[test]
    fn grouped_and_uppercase_still_decodes() {
        let id = *iroh::SecretKey::generate().public().as_bytes();
        let text = encode(&id, None);
        let grouped: String = text.to_uppercase().chars().enumerate().flat_map(|(i, c)| if i > 0 && i % 4 == 0 { vec!['-', c] } else { vec![c] }).collect();
        assert_eq!(decode(&grouped).unwrap().id.as_bytes(), &id);
    }

    #[test]
    fn wrong_text_is_refused() {
        assert_eq!(decode("hello").unwrap_err(), TicketError::Format);
        assert!(decode("sa1-abc").is_err());
    }
}
