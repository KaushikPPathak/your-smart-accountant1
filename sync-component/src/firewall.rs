//! Inbound firewall rule for the sync component's UDP port (design v9). It is
//! opened only on Domain and Private networks, never on Public Wi-Fi. Adding a
//! rule needs administrator rights, so this produces the PowerShell command for
//! the installer to run elevated.

pub const RULE_NAME: &str = "Accounting Sync (QUIC in)";

fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

pub fn rule_command(exe: &str, port: u16) -> String {
    format!(
        "New-NetFirewallRule -DisplayName {name} -Direction Inbound -Protocol UDP -LocalPort {port} -Profile Domain,Private -Action Allow -Program {exe}",
        name = ps_quote(RULE_NAME),
        port = port,
        exe = ps_quote(exe),
    )
}
