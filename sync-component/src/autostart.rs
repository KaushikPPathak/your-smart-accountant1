//! Start the PC sync component when the user logs on to Windows (design v9).
//! It is a per-user Task Scheduler task, not a boot service, so it runs in the
//! user's session and can read that user's DPAPI-protected key.
//!
//! The task is built as Task Scheduler XML and registered with
//! `schtasks /Create /XML <file> /TN <name>`.

pub const TASK_NAME: &str = "AccountingSyncAtLogon";

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

/// Task definition: runs `exe` at logon of `user` (for example `PCNAME\\Kaushik`),
/// as that user with normal rights, and restarts it if it stops.
pub fn task_xml(exe: &str, user: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Starts the accounting sync component when you log on.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{exe}</Command>
    </Exec>
  </Actions>
</Task>
"#,
        user = xml_escape(user),
        exe = xml_escape(exe),
    )
}

/// Register this user's logon task from `task_xml`. The XML is written as UTF-16 with a byte
/// order mark, which schtasks requires. The task runs at every logon, keeps running until
/// Windows shuts down, starts on battery, has no time limit and restarts if it fails.
#[cfg(windows)]
pub fn register_current_user() -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let exe = std::env::current_exe().map_err(|e| format!("locate helper: {e}"))?;
    let domain = std::env::var("USERDOMAIN").unwrap_or_default();
    let name = std::env::var("USERNAME").map_err(|_| "USERNAME is not set".to_string())?;
    let user = if domain.is_empty() { name } else { format!("{domain}\\{name}") };

    let xml = task_xml(&exe.to_string_lossy(), &user);
    let mut bytes: Vec<u8> = vec![0xFF, 0xFE];
    for unit in xml.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    let path = std::env::temp_dir().join("AccountingSyncTask.xml");
    std::fs::write(&path, &bytes).map_err(|e| format!("write task file: {e}"))?;

    let status = Command::new("schtasks")
        .args(["/Create", "/XML"])
        .arg(&path)
        .args(["/TN", TASK_NAME, "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|e| format!("run schtasks: {e}"))?;
    let _ = std::fs::remove_file(&path);
    if status.success() { Ok(()) } else { Err(format!("schtasks exited with {status}")) }
}
