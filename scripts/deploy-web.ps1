[CmdletBinding()]
param([switch]$ShowResult, [switch]$DryRun)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-helpers.ps1')
$projectDirectory = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$operationLock = $null
$transcribing = $false
$resultCode = 0
try {
    Set-Location -LiteralPath $projectDirectory
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $npx = (Get-Command npx.cmd -ErrorAction Stop).Source
    $versionText = & $node -p 'process.versions.node'
    if ($LASTEXITCODE -ne 0 -or ([version]$versionText).Major -lt 22) { throw '웹 배포에는 Node.js 22 이상이 필요합니다.' }
    $config = Join-Path $projectDirectory 'cloudflare\wrangler.toml'
    if (-not (Test-Path -LiteralPath $config -PathType Leaf)) { throw 'cloudflare\wrangler.toml 설정 파일이 없습니다. docs\coin-market-web.md를 확인해 주세요.' }
    $opsDirectory = Join-Path $projectDirectory 'data\ops'
    [void][IO.Directory]::CreateDirectory($opsDirectory)
    $operationLock = Get-OperationLock (Join-Path $opsDirectory 'deploy-web.lock')
    $log = Join-Path $opsDirectory ("web-deploy-" + (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '.log')
    [void](Start-Transcript -LiteralPath $log)
    $transcribing = $true
    Write-Output '웹 테스트를 실행합니다. 봇은 재시작하지 않습니다.' | Out-Host
    & $node --test test/market-web.test.js test/market-page.test.js | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "웹 테스트가 실패하여 배포하지 않았습니다. 로그: $log" }
    $env:WRANGLER_SEND_METRICS = 'false'
    # Fail with instructions if authentication expired instead of waiting for hidden input.
    $env:CI = 'true'
    $deployArguments = @('--yes', 'wrangler@4.151.1', 'deploy', '--config', $config, '--keep-vars')
    if ($DryRun) { $deployArguments += '--dry-run' }
    & $npx @deployArguments | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "웹 배포에 실패했습니다. Cloudflare 로그인 상태와 로그를 확인해 주세요: $log`n로그인이 필요하면 터미널에서 npx wrangler@4.151.1 login 을 실행해 주세요." }
    $message = if ($DryRun) { "웹 배포 사전 검사가 완료되었습니다. 실제 업로드는 하지 않았습니다.`n로그: $log" }
        else { "웹 배포가 완료되었습니다. 봇은 재시작하지 않았습니다.`nhttps://timeout-coin-market.timeout-bot.workers.dev`n로그: $log" }
    Write-Output $message | Out-Host
    if ($ShowResult) { Show-OperationResult $message }
} catch {
    $resultCode = 1
    $message = "웹 배포 실패: $($_.Exception.Message)"
    Write-Output $message | Out-Host
    if ($ShowResult) { Show-OperationResult $message $true }
} finally {
    if ($transcribing) { [void](Stop-Transcript) }
    if ($operationLock) { $operationLock.Dispose() }
}
exit $resultCode
