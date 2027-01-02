param(
    [Parameter(Mandatory)][ValidateSet('Init','Check','Sign','Verify','Backup')][string]$Action,
    [string]$Package, [string]$Version, [string]$PublicCert, [string]$BackupPath
)
$ErrorActionPreference = 'Stop'
$subject = 'CN=TinkerPump Impeller Pages'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\ImpellerAI-Secrets\windows-signing'))
$cer = Join-Path $root 'publisher.cer'
$pfx = Join-Path $root 'publisher.pfx'
$protected = Join-Path $root 'publisher.dpapi'
if ($Action -eq 'Init') {
    if ((Test-Path -LiteralPath $root) -or (Get-ChildItem Cert:\CurrentUser\My | Where-Object Subject -eq $subject)) {
        throw 'Existing publisher or backup found. Restore it instead of creating a new identity.'
    }
    New-Item -ItemType Directory -Path $root | Out-Null
    $acl = Get-Acl -LiteralPath $root
    $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.WindowsIdentity]::GetCurrent().User,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    Set-Acl -LiteralPath $root -AclObject $acl
    $new = New-SelfSignedCertificate -Type Custom -Subject $subject -FriendlyName 'Impeller Pages MSIX' -KeyUsage DigitalSignature -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3','2.5.29.19={text}') -CertStoreLocation Cert:\CurrentUser\My -KeyExportPolicy Exportable -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -NotAfter (Get-Date).AddYears(5)
    Export-Certificate -Cert $new -FilePath $cer -NoClobber | Out-Null
    $bytes = [byte[]]::new(36)
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $password = ConvertTo-SecureString ([Convert]::ToBase64String($bytes)) -AsPlainText -Force
    ConvertFrom-SecureString $password | Set-Content -LiteralPath $protected -Encoding Ascii
    Export-PfxCertificate -Cert $new -FilePath $pfx -Password $password -CryptoAlgorithmOption AES256_SHA256 -NoClobber | Out-Null
}
$public = [Security.Cryptography.X509Certificates.X509Certificate2]::new($cer)
if ($public.Subject -ne $subject -or $public.HasPrivateKey -or $public.NotAfter -le (Get-Date)) { throw 'Invalid MSIX publisher' }
if ($Action -ne 'Verify') {
    $cert = Get-Item -LiteralPath "Cert:\CurrentUser\My\$($public.Thumbprint)"
    if (!$cert.HasPrivateKey) { throw 'MSIX signing key unavailable' }
    $password = Get-Content -LiteralPath $protected | ConvertTo-SecureString
    $copy = [Security.Cryptography.X509Certificates.X509Certificate2]::new($pfx,$password,[Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet)
    if (!$copy.HasPrivateKey -or $copy.Thumbprint -ne $cert.Thumbprint) { throw 'Invalid MSIX backup' }
    $copy.Dispose()
}
if ($Action -eq 'Backup') {
    if (!$BackupPath -or ![IO.Path]::IsPathRooted($BackupPath) -or (Test-Path -LiteralPath $BackupPath)) { throw 'Choose a new absolute PFX path outside the repository' }
    $dest = [IO.Path]::GetFullPath($BackupPath)
    if ($dest.StartsWith((Split-Path $PSScriptRoot),[StringComparison]::OrdinalIgnoreCase) -or !($dest.EndsWith('.pfx'))) { throw 'Use an external PFX path' }
    $secret = Read-Host 'New portable backup password' -AsSecureString
    if ($secret.Length -lt 16) { throw 'Use at least 16 characters' }
    Export-PfxCertificate -Cert $cert -FilePath $dest -Password $secret -CryptoAlgorithmOption AES256_SHA256 -NoClobber | Out-Null
    return
}
$sdk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
$tools = Get-ChildItem $sdk -Directory | Where-Object { $_.Name -match '^10\.0\.\d+\.\d+$' } |
    Sort-Object { [version]$_.Name } -Descending | ForEach-Object { Join-Path $_.FullName 'x64' } |
    Where-Object { (Test-Path "$_\signtool.exe") -and (Test-Path "$_\makeappx.exe") } | Select-Object -First 1
if (!$tools) { throw 'Missing x64 Windows SDK tools' }
if ($Action -in 'Init','Check') {
    Write-Output "Publisher backup verified. Expires $($public.NotAfter.ToString('yyyy-MM-dd')). CER SHA256 $((Get-FileHash $cer).Hash)"
    return
}
if ($Action -eq 'Sign') {
    & "$tools\signtool.exe" sign /fd SHA256 /sha1 $cert.Thumbprint $Package
    if ($LASTEXITCODE) { throw 'MSIX signing failed' }
    [IO.File]::Copy($cer,[IO.Path]::GetFullPath($PublicCert),$false)
}
if ((Get-FileHash $cer).Hash -ne (Get-FileHash -LiteralPath $PublicCert).Hash) { throw 'Publisher mismatch' }
Add-Type -AssemblyName System.IO.Compression.FileSystem,System.Security
$zip = [IO.Compression.ZipFile]::OpenRead([IO.Path]::GetFullPath($Package))
try {
    $reader = [IO.StreamReader]::new($zip.GetEntry('AppxManifest.xml').Open())
    $manifest = [xml]$reader.ReadToEnd()
    $reader.Dispose()
    $identity = $manifest.Package.Identity
    if ($identity.Name -cne 'TinkerPump.ImpellerPages' -or $identity.Publisher -cne $subject -or $identity.Version -ne $Version -or $identity.ProcessorArchitecture -ne 'x64') { throw 'MSIX identity mismatch' }
    $signature = $zip.GetEntry('AppxSignature.p7x')
    $reader = [IO.BinaryReader]::new($signature.Open())
    if ($reader.ReadUInt32() -ne 0x58434b50) { throw 'Invalid signature header' }
    $cms = [Security.Cryptography.Pkcs.SignedCms]::new()
    $cms.Decode($reader.ReadBytes($signature.Length-4))
    $reader.Dispose()
    $cms.CheckSignature($true)
    if ($cms.SignerInfos.Count -ne 1 -or $cms.SignerInfos[0].Certificate.Thumbprint -ne $public.Thumbprint) { throw 'Wrong MSIX signer' }
} finally { $zip.Dispose() }
