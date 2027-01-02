$ErrorActionPreference='Stop'
if ($env:USERNAME -ne 'WDAGUtilityAccount' -or !(Test-Path C:\ProbeResults)) {throw 'Sandbox only'}
function Report($line) { Add-Content C:\ProbeResults\status.txt "$line" }
try {
 Report 'Sandbox started'
 $name='TinkerPump.ImpellerPages.Probe'
 if(Get-AppxPackage $name){throw 'Expected clean sandbox'}
 $cert=New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=TinkerPump Impeller Pages Probe' -CertStoreLocation Cert:\CurrentUser\My -KeyExportPolicy NonExportable -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256
 Export-Certificate -Cert $cert -FilePath "$env:TEMP\probe.cer" | Out-Null
 Import-Certificate -FilePath "$env:TEMP\probe.cer" -CertStoreLocation Cert:\LocalMachine\TrustedPeople | Out-Null
 Report 'Guest certificate ready'
 foreach($v in '0.5.0.0','0.5.0.1'){
  $pkg="$env:TEMP\$v.msix"
  Copy-Item "C:\ProbeInput\ImpellerPages-Probe_$($v)_x64-unsigned.msix" $pkg
  foreach($op in 'sign','verify'){
   $arguments=if($op -eq 'sign'){'sign','/fd','SHA256','/sha1',$cert.Thumbprint,$pkg}else{'verify','/pa',$pkg}
   & C:\ProbeInput\signtool.exe @arguments *> "$env:TEMP\tool.txt"
   if($LASTEXITCODE){throw "$op failed $LASTEXITCODE $(Get-Content "$env:TEMP\tool.txt" -Raw)"}
   Report "$op $v OK"
  }
  Add-AppxPackage -Path $pkg
  $app=Get-AppxPackage $name
  if("$($app.Version)" -ne $v -or $app.Status -ne 'Ok'){throw 'Version or status mismatch'}
  Report "Installed $v $($app.PackageFamilyName)"
  if($v -eq '0.5.0.0'){$family=$app.PackageFamilyName}
  if($app.PackageFamilyName -ne $family){throw 'Family changed'}
  Start-Process explorer.exe "shell:AppsFolder\$family!ImpellerPages"
  Start-Sleep 12
  $proc=Get-Process ImpellerPages -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq "$($app.InstallLocation)\ImpellerPages.exe"}
  Report "Window=$($proc.MainWindowTitle) responding=$($proc.Responding)"
  if(!$proc -or !$proc.Responding -or !$proc.MainWindowTitle){throw 'Window unavailable'}
  if($v -eq '0.5.0.0'){
   if($proc){
    if(!$proc.CloseMainWindow() -or !$proc.WaitForExit(15000)){throw 'Close pending'}
   }
   $local="$env:LOCALAPPDATA\Packages\$family\LocalState"
   New-Item -ItemType Directory -Force $local | Out-Null
   Set-Content "$local\probe.txt" 'synthetic-051'
  }elseif((Get-Content "$local\probe.txt") -ne 'synthetic-051'){throw 'Marker missing'}
 }
 Report 'Upgrade marker OK'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class CheckDb {
[DllImport("winsqlite3.dll")] static extern int sqlite3_open_v2(string path,out IntPtr db,int flags,IntPtr v);
[DllImport("winsqlite3.dll")] static extern int sqlite3_prepare_v2(IntPtr db,string sql,int n,out IntPtr stmt,IntPtr tail);
[DllImport("winsqlite3.dll")] static extern int sqlite3_step(IntPtr stmt);
[DllImport("winsqlite3.dll")] static extern IntPtr sqlite3_column_text(IntPtr stmt,int n);
[DllImport("winsqlite3.dll")] static extern int sqlite3_finalize(IntPtr stmt);
[DllImport("winsqlite3.dll")] static extern int sqlite3_close(IntPtr db);
public static string Query(string path,string sql){
IntPtr d,s;
if(sqlite3_open_v2(path,out d,1,IntPtr.Zero)!=0) return "open failed";
try{
if(sqlite3_prepare_v2(d,sql,-1,out s,IntPtr.Zero)!=0)return "prepare failed";
try{return sqlite3_step(s)==100?Marshal.PtrToStringAnsi(sqlite3_column_text(s,0)):"step failed";}
finally{sqlite3_finalize(s);}
}finally{sqlite3_close(d);}
}
}
"@
$root="$env:LOCALAPPDATA\Packages\$family\LocalCache"
foreach($db in "$root\Roaming\com.tinkerpump.impellerpages\impeller.sqlite","$root\Local\com.tinkerpump.impellerpages\ai-services.sqlite"){
Report (Split-Path $db -Leaf)
if([CheckDb]::Query($db,'pragma integrity_check') -ne 'ok'){throw 'Integrity check failed'}
Report 'Integrity OK'

}
} catch {Report "$($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)"; exit 1}
