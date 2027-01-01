param([string]$Java, [string]$Jar, [string]$InputApk, [string]$OutputApk)
$ErrorActionPreference = 'Stop'
$base = Join-Path $PSScriptRoot '../../../ImpellerAI-Secrets/android-signing/app-signing'
$secret = ConvertTo-SecureString ([IO.File]::ReadAllText("$base.dpapi"))
try {
    $env:IMPELLER_SIGN_PASS = [Net.NetworkCredential]::new('', $secret).Password
    & $Java -jar $Jar sign --ks "$base.p12" --ks-type PKCS12 --ks-key-alias app-signing --ks-pass env:IMPELLER_SIGN_PASS --key-pass env:IMPELLER_SIGN_PASS --v4-signing-enabled false --out $OutputApk $InputApk
    if ($LASTEXITCODE -ne 0) { throw 'Signing failed' }
} finally {
    $env:IMPELLER_SIGN_PASS = $null
    $secret.Dispose()
}