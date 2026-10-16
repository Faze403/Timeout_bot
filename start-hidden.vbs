Option Explicit

Dim shell, fso, projectDir
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
projectDir = fso.GetParentFolderName(WScript.ScriptFullName)

shell.CurrentDirectory = projectDir
shell.Run "node """ & fso.BuildPath(projectDir, "index.js") & """", 0, False
