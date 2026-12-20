Option Explicit

Dim fso, shell
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

' 1. Resolve project directory automatically
Dim scriptDir
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)

' Ensure logs folder exists
Dim logsDir
logsDir = fso.BuildPath(scriptDir, "logs")
If Not fso.FolderExists(logsDir) Then
    fso.CreateFolder(logsDir)
End If

' Generate timestamp YYYY-MM-DD_HHMMSS
Dim dt, timestamp
dt = Now()
timestamp = Year(dt) & "-" & Right("0" & Month(dt), 2) & "-" & Right("0" & Day(dt), 2) & "_" & _
            Right("0" & Hour(dt), 2) & Right("0" & Minute(dt), 2) & Right("0" & Second(dt), 2)

Dim logFile
logFile = fso.BuildPath(logsDir, timestamp & ".log")

shell.CurrentDirectory = scriptDir

' 2. Command to run npm monitor from the project directory. Use < NUL to prevent stdin hang in hidden window.
Dim cmd
cmd = "cmd.exe /c ""set HEADLESS=true&& set CONCURRENCY=3&& call npm.cmd run monitor < NUL > """ & logFile & """ 2>&1"""

' 3 & 4. Run completely hidden (0) and return immediately (False)
shell.Run cmd, 0, False
