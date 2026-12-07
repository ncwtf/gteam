; Kill running desktop/sidecar so the installer can overwrite files.
; Linux WSL sidecar is packaged via bundle.resources as
; binaries/gteam-mcp-x86_64-unknown-linux-gnu (Tauri keeps the relative path).
!macro NSIS_HOOK_PREINSTALL
  nsExec::ExecToLog 'cmd /c taskkill /F /IM gteam.exe /T >nul 2>&1'
  Pop $0
  nsExec::ExecToLog 'cmd /c taskkill /F /IM gteam-mcp.exe /T >nul 2>&1'
  Pop $0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Fail the install if the WSL Linux sidecar did not land.
  IfFileExists "$INSTDIR\binaries\gteam-mcp-x86_64-unknown-linux-gnu" linux_ok 0
  IfFileExists "$INSTDIR\resources\gteam-mcp-x86_64-unknown-linux-gnu" linux_ok 0
  IfFileExists "$INSTDIR\gteam-mcp-x86_64-unknown-linux-gnu" linux_ok 0
  MessageBox MB_OK|MB_ICONSTOP "安装包缺少 Linux 版 gteam-mcp（WSL MCP）。请换用完整安装包。"
  Abort
  linux_ok:
!macroend
