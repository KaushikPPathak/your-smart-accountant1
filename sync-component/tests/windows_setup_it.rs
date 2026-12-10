use sync_component::autostart::{self, task_xml};
use sync_component::firewall::{rule_command, RULE_NAME};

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
fn firewall_rule_is_private_and_domain_only() {
    let c = rule_command(r"C:\Program Files\Accounting\sync.exe", 47 * 1000 + 47);
    assert!(c.contains("-Profile Domain,Private"));
    assert!(!c.contains("Public"));
    assert!(c.contains("-Protocol UDP"));
    assert!(c.contains("-Direction Inbound"));
    assert!(c.contains(RULE_NAME));
}

#[test]
fn firewall_rule_quotes_apostrophes_in_path() {
    let c = rule_command("C:\\Kaushik's Apps\\sync.exe", 4747);
    assert!(c.contains("'C:\\Kaushik''s Apps\\sync.exe'"));
}
