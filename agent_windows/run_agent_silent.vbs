' Silent Launcher for SIEM Push Agent (Zero Flashing Console Window)
Dim fso, shell, scriptDir, psScript, cfgFile, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = scriptDir & "\siem_push_agent.ps1"
cfgFile = scriptDir & "\agent_config.json"

If fso.FileExists(psScript) And fso.FileExists(cfgFile) Then
    cmd = "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & psScript & """ -ConfigPath """ & cfgFile & """"
    shell.Run cmd, 0, False
End If

