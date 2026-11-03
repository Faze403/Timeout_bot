[CmdletBinding(SupportsShouldProcess = $true)]
param([switch]$ShowResult)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-helpers.ps1')
$projectDirectory = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$operationLock = $null
$transcribing = $false
$resultCode = 0
try {
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $entry = Join-Path $projectDirectory 'index.js'
    if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'index.js 파일을 찾을 수 없습니다.' }
    if (-not $PSCmdlet.ShouldProcess($projectDirectory, '이 프로젝트의 봇을 종료하고 백업 후 다시 실행')) { return }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    $opsDirectory = Join-Path $projectDirectory 'data\ops'
    [void][IO.Directory]::CreateDirectory($opsDirectory)
    $operationLock = Get-OperationLock (Join-Path $opsDirectory 'restart-bot.lock')
    $log = Join-Path $opsDirectory "restart-$stamp.log"
    [void](Start-Transcript -LiteralPath $log)
    $transcribing = $true

    $processes = @(Get-BotProcesses $projectDirectory)
    foreach ($bot in $processes) {
        Write-Output "Stopping bot PID $($bot.ProcessId)" | Out-Host
        # Windows hidden Node processes have no interactive Ctrl+C console.
        # Atomic JSON saves preserve the last committed data during termination.
        Stop-Process -Id $bot.ProcessId -ErrorAction Stop
        Wait-Process -Id $bot.ProcessId -Timeout 15 -ErrorAction SilentlyContinue
        # A terminated process can briefly retain an observable process handle.
        $remainingProcess = Get-Process -Id $bot.ProcessId -ErrorAction SilentlyContinue
        if ($remainingProcess -and -not $remainingProcess.HasExited) { throw '기존 봇이 종료되지 않아 새 봇을 실행하지 않았습니다.' }
    }
    if (@(Get-BotProcesses $projectDirectory).Count) { throw '봇 프로세스가 남아 있어 중복 실행을 중단했습니다.' }

    $backup = Join-Path $projectDirectory "data\backups\restart-$stamp"
    [void][IO.Directory]::CreateDirectory($backup)
    foreach ($name in @('economy.json', 'timeout-counts.json')) {
        $source = Join-Path $projectDirectory "data\$name"
        if (Test-Path -LiteralPath $source -PathType Leaf) { Copy-Item -LiteralPath $source -Destination (Join-Path $backup $name) }
    }
    $stdout = Join-Path $projectDirectory "data\bot-restart-$stamp.log"
    $stderr = Join-Path $projectDirectory "data\bot-restart-$stamp-error.log"
    $started = Start-Process -FilePath $node -ArgumentList @(('"' + $entry + '"')) -WorkingDirectory $projectDirectory -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
    Start-Sleep -Seconds 5
    $started.Refresh()
    if ($started.HasExited) { throw "봇이 시작 직후 종료되었습니다. 오류 로그: $stderr" }
    $message = "봇을 다시 실행했습니다. (PID $($started.Id))`n디스코드 연결 상태는 실행 로그에서 확인해 주세요.`n`n백업: $backup`n실행 로그: $stdout`n오류 로그: $stderr"
    Write-Output $message | Out-Host
    if ($ShowResult) { Show-OperationResult $message }
} catch {
    $resultCode = 1
    $message = "봇 재시작 실패: $($_.Exception.Message)"
    Write-Output $message | Out-Host
    if ($ShowResult) { Show-OperationResult $message $true }
} finally {
    if ($transcribing) { [void](Stop-Transcript) }
    if ($operationLock) { $operationLock.Dispose() }
}
exit $resultCode
