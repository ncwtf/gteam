; GTeam Desktop Client — Windows NSIS installer
;
; Compatible with upgrading an existing 0.3.8 (Tauri) install:
;  - installs per-user into %LOCALAPPDATA%\gteam (no admin prompt),
;  - stops running gteam.exe / gteam-cpui.exe / gteam-mcp.exe before overwriting,
;  - never removes WebView2 runtime data or system keyring credentials.

Unicode true

!include "MUI2.nsh"
!include "LogicLib.nsh"

Name "GTeam"
OutFile "gteam-setup.exe"
InstallDir "$LOCALAPPDATA\gteam"
InstallDirRegKey HKCU "Software\GTeam" "InstallDir"
RequestExecutionLevel user
ShowInstDetails show
ShowUninstDetails show

VIProductVersion "0.6.0.0"
VIAddVersionKey "ProductName" "GTeam"
VIAddVersionKey "FileDescription" "GTeam Desktop Client Installer"
VIAddVersionKey "FileVersion" "0.6.0-beta.2"
VIAddVersionKey "ProductVersion" "0.6.0-beta.2"
VIAddVersionKey "OriginalFilename" "gteam-setup.exe"

!define UNINSTALL_REG_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\GTeam"
!define APP_REG_KEY "Software\GTeam"

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro StopRunningGTeam
    ; Best-effort: stop any running GTeam processes before replacing binaries.
    nsExec::ExecToLog 'taskkill /F /T /IM gteam.exe'
    Pop $0
    nsExec::ExecToLog 'taskkill /F /T /IM gteam-cpui.exe'
    Pop $0
    nsExec::ExecToLog 'taskkill /F /T /IM gteam-mcp.exe'
    Pop $0
    Sleep 500
!macroend

!macro KillProcessByName Name
    nsExec::ExecToLog 'taskkill /F /T /IM ${Name}'
    Pop $0
!macroend

Section "GTeam" SecMain
    SectionIn RO

    !insertmacro StopRunningGTeam

    SetOutPath "$INSTDIR"
    File "gteam.exe"
    File "LICENSE"
    File "README.md"

    ; Optional Windows MCP sidecar (installed next to gteam.exe so `gteam-mcp` is directly available).
    !if /FileExists "gteam-mcp.exe"
        File "gteam-mcp.exe"
    !else if /FileExists "binaries\gteam-mcp-x86_64-pc-windows-msvc.exe"
        File /oname=gteam-mcp.exe "binaries\gteam-mcp-x86_64-pc-windows-msvc.exe"
    !endif

    ; Optional Linux WSL MCP sidecar shipped alongside the Windows release assets.
    !if /FileExists "binaries\gteam-mcp-x86_64-unknown-linux-gnu"
        SetOutPath "$INSTDIR\binaries"
        File "binaries\gteam-mcp-x86_64-unknown-linux-gnu"
        SetOutPath "$INSTDIR"
    !endif

    ; Start Menu and Desktop shortcuts.
    CreateDirectory "$SMPROGRAMS\GTeam"
    CreateShortCut "$SMPROGRAMS\GTeam\GTeam.lnk" "$INSTDIR\gteam.exe"
    CreateShortCut "$DESKTOP\GTeam.lnk" "$INSTDIR\gteam.exe"

    ; Add/Remove Programs registration.
    WriteRegStr HKCU "${APP_REG_KEY}" "InstallDir" "$INSTDIR"
    WriteRegStr HKCU "${APP_REG_KEY}" "Version" "0.6.0-beta.2"

    WriteUninstaller "$INSTDIR\uninstall.exe"

    WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayName" "GTeam"
    WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayVersion" "0.6.0-beta.2"
    WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "Publisher" "GTeam"
    WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayIcon" "$INSTDIR\gteam.exe"
    WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
    WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${UNINSTALL_REG_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
    !insertmacro KillProcessByName "gteam.exe"
    !insertmacro KillProcessByName "gteam-cpui.exe"
    !insertmacro KillProcessByName "gteam-mcp.exe"
    Sleep 300

    ; Remove shortcuts.
    Delete "$SMPROGRAMS\GTeam\GTeam.lnk"
    RMDir "$SMPROGRAMS\GTeam"
    Delete "$DESKTOP\GTeam.lnk"

    ; Remove installed files only. User settings (%APPDATA%\GTeam), WebView2 runtime data and
    ; system keyring credentials from 0.3.8 are intentionally preserved.
    Delete "$INSTDIR\gteam.exe"
    Delete "$INSTDIR\gteam-mcp.exe"
    Delete "$INSTDIR\LICENSE"
    Delete "$INSTDIR\README.md"
    Delete "$INSTDIR\binaries\gteam-mcp-x86_64-unknown-linux-gnu"
    RMDir "$INSTDIR\binaries"
    Delete "$INSTDIR\uninstall.exe"
    RMDir "$INSTDIR"

    DeleteRegKey HKCU "${UNINSTALL_REG_KEY}"
    DeleteRegKey HKCU "${APP_REG_KEY}"
SectionEnd
