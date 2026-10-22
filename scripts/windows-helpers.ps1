Set-StrictMode -Version Latest

function Get-BotProcesses {
    param([Parameter(Mandatory = $true)][string]$ProjectDirectory)
    $entry = [IO.Path]::GetFullPath((Join-Path $ProjectDirectory 'index.js'))
    # Match the entire argument, never another checkout or a similarly named script.
    $escaped = [regex]::Escape($entry)
    $pattern = '^\s*(?:"[^"]*node(?:\.exe)?"|\S*node(?:\.exe)?)\s+(?:"' + $escaped + '"|' + $escaped + ')\s*$'
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.CommandLine -and [regex]::IsMatch($_.CommandLine, $pattern, [Text.RegularExpressions.RegexOptions]::IgnoreCase)
    }
}

function Show-OperationResult {
    param([string]$Message, [bool]$Failed = $false)
    $popup = New-Object -ComObject WScript.Shell
    $icon = if ($Failed) { 16 } else { 64 }
    [void]$popup.Popup($Message, 0, 'Timeout Bot', $icon)
}

function Get-OperationLock {
    param([string]$Path)
    try {
        return [IO.File]::Open($Path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    } catch {
        throw '같은 작업이 이미 실행 중이거나 로그 폴더에 접근할 수 없습니다.'
    }
}
