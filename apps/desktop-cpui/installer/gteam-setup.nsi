; GTeam Desktop Client — Windows NSIS installer
;
; Compatible with upgrading an existing 0.3.8 (Tauri) install:
;  - installs per-user into %LOCALAPPDATA%\gteam (no admin prompt),
;  - stops running gteam.exe / gteam-cpui.exe / gteam-mcp.exe before overwriting,
;  - runs the previous uninstaller (when detected) before copying new files,
;  - never removes %APPDATA%\com.gteam.desktop, %APPDATA%\GTeam or system keyring
;    credentials, and never touches WebView2 runtime data.

Unicode true

!include "MUI2.nsh"
!include "LogicLib.nsh"

Name "GTeam"
OutFile "gteam-setup.exe"
InstallDir "$LOCALAPPDATA\gteam"
InstallDirRegKey HKCU "Software\gteam\gteam" ""
RequestExecutionLevel user
ShowInstDetails show
ShowUninstDetails show

VIProductVersion "0.6.8.0"
VIAddVersionKey "ProductName" "GTeam"
VIAddVersionKey "FileDescription" "GTeam Desktop Client Installer"
VIAddVersionKey "FileVersion" "0.6.8"
VIAddVersionKey "ProductVersion" "0.6.8"
VIAddVersionKey "LegalCopyright" "Copyright (C) GTeam"
VIAddVersionKey "OriginalFilename" "gteam-setup.exe"

!define UNINSTALL_REG_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\GTeam"
!define UNINSTALL_REG_KEY_LEGACY "Software\Microsoft\Windows\CurrentVersion\Uninstall\gteam"
!define APP_REG_KEY "Software\GTeam"
!define LEGACY_APP_REG_KEY "Software\gteam\gteam"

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

; Strips surrounding double quotes from ${StrVar} (uses $2/$3 as scratch registers).
!macro NormalizeRegPath StrVar
    StrLen $2 ${StrVar}
    ${If} $2 >= 2
        StrCpy $3 ${StrVar} 1 0
        ${If} $3 == $\"
            IntOp $2 $2 - 1
            StrCpy $3 ${StrVar} 1 $2
            ${If} $3 == $\"
                IntOp $2 $2 - 1
            ${EndIf}
            StrCpy ${StrVar} ${StrVar} $2 1
        ${EndIf}
    ${EndIf}
!macroend

; Reads UninstallString from the legacy uninstall key and derives its parent directory.
!macro TryOldInstallDirUninstallString RegRoot
    ${If} $R4 == ""
        ReadRegStr $0 ${RegRoot} "${UNINSTALL_REG_KEY_LEGACY}" "UninstallString"
        ${If} $0 != ""
            !insertmacro NormalizeRegPath $0
            StrLen $2 $0
            ${If} $2 > 14
                IntOp $2 $2 - 14
                StrCpy $3 $0 14 $2
                ${If} $3 == "\uninstall.exe"
                    StrCpy $R4 $0 $2 0
                ${EndIf}
            ${EndIf}
        ${EndIf}
    ${EndIf}
!macroend

; Reads an install location registry value and uses it directly.
!macro TryOldInstallDirLocation RegRoot Key ValueName
    ${If} $R4 == ""
        ReadRegStr $0 ${RegRoot} "${Key}" "${ValueName}"
        ${If} $0 != ""
            !insertmacro NormalizeRegPath $0
            ${If} $0 != ""
                StrCpy $R4 $0
            ${EndIf}
        ${EndIf}
    ${EndIf}
!macroend

Section "GTeam" SecMain
    SectionIn RO

    !insertmacro StopRunningGTeam

    ; Clean up a previous installation (including 0.3.8 Tauri NSIS) before copying files.
    ; User settings, WebView2 data and OS keyring credentials are intentionally preserved.
    StrCpy $R4 ""
    !insertmacro TryOldInstallDirUninstallString HKCU
    !insertmacro TryOldInstallDirUninstallString HKLM
    !insertmacro TryOldInstallDirLocation HKCU "${UNINSTALL_REG_KEY_LEGACY}" "InstallLocation"
    !insertmacro TryOldInstallDirLocation HKLM "${UNINSTALL_REG_KEY_LEGACY}" "InstallLocation"
    !insertmacro TryOldInstallDirLocation HKCU "${LEGACY_APP_REG_KEY}" ""
    !insertmacro TryOldInstallDirLocation HKCU "${APP_REG_KEY}" "InstallDir"
    StrCmp $R4 "" old_uninstall_done
    IfFileExists "$R4\uninstall.exe" 0 old_uninstall_done
        ExecWait '"$R4\uninstall.exe" /S _?=$R4' $0
        Delete "$R4\uninstall.exe"
        RMDir "$R4"
        Delete "$SMPROGRAMS\gteam.lnk"
old_uninstall_done:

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

    ; Credential helper: gteam-mcp reads the OS credential store token through gteam-cred.exe.
    SetOutPath "$INSTDIR"
    File "gteam-cred.exe"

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
    WriteRegStr HKCU "${LEGACY_APP_REG_KEY}" "" "$INSTDIR"
    WriteRegStr HKCU "${APP_REG_KEY}" "InstallDir" "$INSTDIR"
    WriteRegStr HKCU "${APP_REG_KEY}" "Version" "0.6.8"

    WriteUninstaller "$INSTDIR\uninstall.exe"

    WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayName" "GTeam"
    WriteRegStr HKCU "${UNINSTALL_REG_KEY}" "DisplayVersion" "0.6.8"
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
    Delete "$SMPROGRAMS\gteam.lnk"
    Delete "$DESKTOP\GTeam.lnk"

    ; Remove installed files only. User settings (%APPDATA%\GTeam), WebView2 runtime data and
    ; system keyring credentials from 0.3.8 are intentionally preserved.
    Delete "$INSTDIR\gteam.exe"
    Delete "$INSTDIR\gteam-mcp.exe"
    Delete "$INSTDIR\gteam-cred.exe"
    Delete "$INSTDIR\LICENSE"
    Delete "$INSTDIR\README.md"
    Delete "$INSTDIR\binaries\gteam-mcp-x86_64-unknown-linux-gnu"
    RMDir "$INSTDIR\binaries"
    Delete "$INSTDIR\uninstall.exe"
    RMDir "$INSTDIR"

    DeleteRegKey HKCU "${UNINSTALL_REG_KEY}"
    DeleteRegKey HKCU "${APP_REG_KEY}"
    DeleteRegKey HKCU "${LEGACY_APP_REG_KEY}"
SectionEnd
