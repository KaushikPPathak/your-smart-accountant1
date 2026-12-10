//! Inbound firewall rules for the sync component's UDP ports (design v9). Rules
//! open only on Domain and Private networks, never on Public Wi-Fi. Adding a rule
//! needs administrator rights, so this produces the PowerShell commands for the
//! installer to run elevated: one for the sync port and one for the pairing port.

use crate::service::{PAIR_PORT, SYNC_PORT};

fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Rule for one UDP port of the component at `exe`.
pub fn rule_command(exe: &str, port: u16, purpose: &str) -> String {
    format!(
        "New-NetFirewallRule -DisplayName {name} -Direction Inbound -Protocol UDP -LocalPort {port} -Profile Domain,Private -Action Allow -Program {exe}",
        name = ps_quote(&format!("Accounting Sync ({purpose} {port})")),
        port = port,
        exe = ps_quote(exe),
    )
}

/// The two commands the installer runs: sync traffic and pairing.
pub fn rule_commands(exe: &str) -> [String; 2] {
    [rule_command(exe, SYNC_PORT, "sync"), rule_command(exe, PAIR_PORT, "pairing")]
}
