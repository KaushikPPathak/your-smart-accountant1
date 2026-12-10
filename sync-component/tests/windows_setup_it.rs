use sync_component::autostart::{self, task_xml};
use sync_component::firewall::{rule_command, rule_commands};
use sync_component::service::{PAIR_PORT, SYNC_PORT};

#[test]
fn task_starts_at_user_logon_not_at_boot() {
    let x = task_xml(r"C:\Program Files\Accounting\sync.exe", r"PC01\Kaushik");
    assert!(x.contains("<LogonTrigger>"));
    assert!(!x.contains("BootTrigger"));
    assert!(x.contains("<LogonType>InteractiveToken</LogonType>"));
    assert!(x.contains("<RunLevel>LeastPrivilege</RunLevel>"));
    assert!(x.contains(r"<Command>C:\Program Files\Accounting\sync.exe</Command>"));
    assert!(x.contains(r"<UserId>PC01\Kaushik</UserId>"));
    assert_eq!(autostart::TASK_NAME, "AccountingSyncAtLogon");
}

#[test]
fn task_xml_escapes_user_and_path() {
    let x = task_xml(r"C:\a&b\sync.exe", "x<y>");
    assert!(x.contains("C:\\a&amp;b\\sync.exe"));
    assert!(x.contains("x&lt;y&gt;"));
}

#[test]
fn firewall_rules_are_private_and_domain_only_for_both_ports() {
    let exe = r"C:\Program Files\Accounting\sync.exe";
    let cmds = rule_commands(exe);
    assert_eq!(cmds.len(), 2);
    for c in &cmds {
        assert!(c.contains("-Profile Domain,Private"));
        assert!(!c.contains("Public"));
        assert!(c.contains("-Protocol UDP"));
        assert!(c.contains("-Direction Inbound"));
    }
    assert!(cmds[0].contains(&format!("-LocalPort {SYNC_PORT}")));
    assert!(cmds[1].contains(&format!("-LocalPort {PAIR_PORT}")));
    assert_ne!(SYNC_PORT, PAIR_PORT);
}

#[test]
fn firewall_rule_quotes_apostrophes_in_path() {
    let c = rule_command("C:\\Kaushik's Apps\\sync.exe", 4747, "sync");
    assert!(c.contains("'C:\\Kaushik''s Apps\\sync.exe'"));
}
