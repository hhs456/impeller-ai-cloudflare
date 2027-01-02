param([ValidateSet('Baseline','MsixFirst','NsisFirst','DualGuard','Legacy')][string]$Order='Baseline', [switch]$BackupRoundTrip, [switch]$Credentials, [switch]$PreviousPages, [string]$PersonalRelease)
$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '..\src-tauri\target\msix'
$sdk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin\10.0.26100.0\x64'
$run = New-Item -ItemType Directory -Path (Join-Path $root ('sandbox-' + [guid]::NewGuid().ToString('N')))
$source = New-Item -ItemType Directory -Path (Join-Path $run.FullName 'Input')
$result = New-Item -ItemType Directory -Path (Join-Path $run.FullName 'Results')
if ($PersonalRelease) {
    if ($Order -ne 'Baseline' -or $PreviousPages -or $Credentials -or $BackupRoundTrip) { throw 'Use PersonalRelease alone' }
    & node (Join-Path $PSScriptRoot 'release.mjs') check $PersonalRelease --windows | Out-Host
    if ($LASTEXITCODE) { throw 'Windows asset check failed' }
    $Order = 'NsisFirst'
}
if ($PreviousPages -and $Order -notin 'MsixFirst','NsisFirst') { throw 'PreviousPages requires MsixFirst or NsisFirst' }
$packages = $root
$versions = '0.5.0.0','0.5.0.1'
$guest = 'msix-sandbox-guest.ps1'
if ($Order -ne 'Baseline') {
    $packages = Join-Path $root 'shared'
    $versions = '0.5.0.5'
    if ($Order -eq 'DualGuard') { $versions = '0.5.0.0','0.5.0.5' }
    $guest = 'msix-shared-guest.ps1'
    $setup = Join-Path $root '..\release\bundle\nsis\Impeller Pages_0.5.0_x64-setup.exe'
    if ($PersonalRelease) {
        $versions = @()
        $version = (Get-Content (Join-Path $PSScriptRoot '..\package.json') -Raw | ConvertFrom-Json).version
        $prefix = Join-Path $root "..\releases\$PersonalRelease\ImpellerPages_$version"
        Copy-Item -LiteralPath ($prefix+'_x64.msix') -Destination (Join-Path $source.FullName 'pages.msix')
        Copy-Item -LiteralPath ($prefix+'_publisher.cer') -Destination (Join-Path $source.FullName 'publisher.cer')
    }
    if ($Order -eq 'Legacy') {
        $setup = Join-Path $root '..\release\bundle\nsis\Impeller AI_0.4.6_x64-setup.exe'
        if ((Get-FileHash $setup).Hash -ne '4B9F2C3BD5C3FD0B120B3FAB93D26CAB8602A9193CF2B7A84F9A34BFBD0AD3CE') {
            throw 'Unexpected legacy installer'
        }
    }
    if ($PreviousPages) {
        $setup = Join-Path $root '..\release\bundle\nsis\Impeller Pages_0.4.6_x64-setup.exe'
        if ((Get-FileHash $setup).Hash -ne 'C3A69BEFBEBD6A93C8C0DF0CB88AB3A0E8D5AAA51A790B5FE9729C230A141140') {
            throw 'Unexpected local historical Pages installer'
        }
    }
    Copy-Item $setup (Join-Path $source.FullName 'setup.exe')
    $scenario = if ($PersonalRelease) { 'Personal' } else { $Order }
    Set-Content (Join-Path $source.FullName 'order.txt') $scenario -Encoding ASCII
}
if ($BackupRoundTrip -or $Credentials) {
    if ($Credentials -and $Order -notin 'MsixFirst','NsisFirst') { throw 'Credentials requires MsixFirst or NsisFirst' }
    $testName = if ($Credentials) { 'credential-tests.exe' } else { 'backup-tests.exe' }
    if ($BackupRoundTrip -and $Order -ne 'DualGuard') { throw 'BackupRoundTrip requires DualGuard' }
    $manifest = Join-Path $PSScriptRoot '..\src-tauri\Cargo.toml'
    $executables = @(& cargo test --offline --locked --manifest-path $manifest --lib --no-run --message-format=json --quiet |
        Select-String '"executable":"[^"]+exe"' | ForEach-Object { ($_.Line | ConvertFrom-Json).executable })
    if ($LASTEXITCODE -or $executables.Count -ne 1) { throw 'Cannot locate native test executable' }
    Copy-Item -LiteralPath $executables[0] -Destination (Join-Path $source.FullName $testName)
}
foreach ($v in $versions) {
    $location = if ($v -eq '0.5.0.0') { $root } else { $packages }
    $record = Get-ChildItem "$location\$v-*\verification.json" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (!$record) { throw "Missing verified package $v" }
    $meta = Get-Content $record.FullName -Raw | ConvertFrom-Json
    $name = "ImpellerPages-Probe_$($v)_x64-unsigned.msix"
    $file = Copy-Item (Join-Path $record.DirectoryName $name) $source.FullName -PassThru
    if ($meta.packageVersion -ne $v -or (Get-FileHash $file.FullName).Hash -ne $meta.unsignedSha256) {
        throw "Package mismatch $v"
    }
}
foreach ($f in 'signtool.exe','signtool.exe.manifest','mssign32.dll','wintrust.dll','appxsip.dll','appxpackaging.dll','opcservices.dll',
    'Microsoft.Windows.Build.Signing.mssign32.dll.manifest','Microsoft.Windows.Build.Signing.wintrust.dll.manifest',
    'Microsoft.Windows.Build.Appx.AppxSip.dll.manifest','Microsoft.Windows.Build.Appx.AppxPackaging.dll.manifest',
    'Microsoft.Windows.Build.Appx.OpcServices.dll.manifest') {
    Copy-Item (Join-Path $sdk $f) $source.FullName
}
Copy-Item "$PSScriptRoot\$guest" $source.FullName
$config = Join-Path $run.FullName 'Verify.wsb'
@"
<Configuration>
  <Networking>Disable</Networking>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <AudioInput>Disable</AudioInput>
  <VideoInput>Disable</VideoInput>
  <MappedFolders>
    <MappedFolder>
      <HostFolder>$([Security.SecurityElement]::Escape($source.FullName))</HostFolder>
      <SandboxFolder>C:\ProbeInput</SandboxFolder>
      <ReadOnly>true</ReadOnly>
    </MappedFolder>
    <MappedFolder>
      <HostFolder>$([Security.SecurityElement]::Escape($result.FullName))</HostFolder>
      <SandboxFolder>C:\ProbeResults</SandboxFolder>
      <ReadOnly>false</ReadOnly>
    </MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\ProbeInput\$guest</Command></LogonCommand>
</Configuration>
"@ | Set-Content $config -Encoding UTF8
[void]([xml](Get-Content $config -Raw))
Write-Output $config
