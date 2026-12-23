# Included by electron-builder's NSIS installer (Windows).
#
# Uninstalling ends the terminals kept in the background (electron/services/
# win-keeper.js) and deletes the copy of Electron they run on. An update runs
# this uninstaller too, always with --updated: there they must live on.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    Push $0
    Push $1
    # Not $LOCALAPPDATA: it is another folder in an all-users uninstall
    ReadEnvStr $0 LOCALAPPDATA
    ${if} $0 != ""
      nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | ? {$$_.Path -and $$_.Path.StartsWith('$0\.termilab-keeper\', 'CurrentCultureIgnoreCase')} | % { Stop-Process -Id $$_.ProcessId -Force }"`
      Pop $1
      Sleep 1000
      RMDir /r "$0\.termilab-keeper"
    ${endif}
    Pop $1
    Pop $0
  ${endif}
!macroend
