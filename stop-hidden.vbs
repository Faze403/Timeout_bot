Option Explicit

Dim fso, projectDir, targetArgument, service, processes, process
Dim stopped, failed, result
Set fso = CreateObject("Scripting.FileSystemObject")
projectDir = fso.GetParentFolderName(WScript.ScriptFullName)
targetArgument = " """ & fso.BuildPath(projectDir, "index.js") & """"

Set service = GetObject("winmgmts:\\.\root\cimv2")
Set processes = service.ExecQuery("SELECT * FROM Win32_Process WHERE Name = 'node.exe'")
stopped = 0
failed = 0

For Each process In processes
    If Not IsNull(process.CommandLine) Then
        If LCase(Right(Trim(process.CommandLine), Len(targetArgument))) = LCase(targetArgument) Then
            result = process.Terminate()
            If result = 0 Then
                stopped = stopped + 1
            Else
                failed = failed + 1
            End If
        End If
    End If
Next

If failed > 0 Then
    MsgBox "Failed to stop " & failed & " bot process(es). Check Task Manager.", vbExclamation, "Timeout Bot"
ElseIf stopped > 0 Then
    MsgBox "Bot stopped.", vbInformation, "Timeout Bot"
Else
    MsgBox "No bot started with start-hidden.vbs is running.", vbInformation, "Timeout Bot"
End If
