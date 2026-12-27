; Installer hooks for the PC sync service (accounting-sync.exe).
; The installer runs per user, so the logon task is per user (no admin needed).
; Firewall rules need administrator rights: Windows shows one UAC prompt for them.
; If the prompt is declined, the app still installs; pairing then needs the rules added later.

!macro NSIS_HOOK_PREINSTALL
  ; Stop an older sync service so its file can be replaced.
  nsExec::Exec "taskkill /IM accounting-sync.exe /F"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Start the service at each logon of this user.
  ; The helper registers its own logon task (keeps running until Windows shuts down,
  ; starts on battery, restarts on failure). It runs without a console window.
  nsExec::Exec "$\"$INSTDIR\accounting-sync.exe$\" --register-task"
  ; Open the sync (47470) and pairing (47471) UDP ports on Domain and Private networks only.
  ExecShellWait "runas" "powershell.exe" "-NoProfile -WindowStyle Hidden -Command $\"Remove-NetFirewallRule -DisplayName 'Accounting Sync*' -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName 'Accounting Sync (sync 47470)' -Direction Inbound -Protocol UDP -LocalPort 47470 -Profile Domain,Private -Action Allow -Program '$INSTDIR\accounting-sync.exe'; New-NetFirewallRule -DisplayName 'Accounting Sync (pairing 47471)' -Direction Inbound -Protocol UDP -LocalPort 47471 -Profile Domain,Private -Action Allow -Program '$INSTDIR\accounting-sync.exe'$\"" SW_HIDE
  ; Start it now, without waiting for the next logon.
  Exec $\"$INSTDIR\accounting-sync.exe$\"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::Exec "taskkill /IM accounting-sync.exe /F"
  nsExec::Exec "$SYSDIR\schtasks.exe /Delete /TN AccountingSyncAtLogon /F"
  ExecShellWait "runas" "powershell.exe" "-NoProfile -WindowStyle Hidden -Command $\"Remove-NetFirewallRule -DisplayName 'Accounting Sync*' -ErrorAction SilentlyContinue$\"" SW_HIDE
!macroend
