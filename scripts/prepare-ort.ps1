$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '../src-tauri/target/ort-win-x64'
$null = New-Item -ItemType Directory -Force -Path $root
$archive = Join-Path $root 'microsoft.ml.onnxruntime.1.22.0.nupkg'
$sha = 'd571e63a2329baacb713f441e65ad75284de354db6e1ac435fe4bebbb417986a'
if (!(Test-Path -LiteralPath $archive) -or (Get-FileHash -LiteralPath $archive).Hash -ne $sha) {
    curl.exe -fsSL --retry 2 --proto '=https' --output $archive 'https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/1.22.0/microsoft.ml.onnxruntime.1.22.0.nupkg'
    if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $archive).Hash -ne $sha) { throw 'ONNX Runtime package verification failed' }
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($archive)
try {
    foreach ($name in @('runtimes/win-x64/native/onnxruntime.dll','runtimes/win-x64/native/onnxruntime_providers_shared.dll','LICENSE','ThirdPartyNotices.txt')) {
        $path = Join-Path $root ([IO.Path]::GetFileName($name))
        [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry($name), $path, $true)
    }
} finally { $zip.Dispose() }
