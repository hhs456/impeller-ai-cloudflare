$ErrorActionPreference='Stop'
if ($PSScriptRoot -ne 'C:\ProbeInput' -or $env:USERNAME -ne 'WDAGUtilityAccount' -or !(Test-Path C:\ProbeResults)) {throw 'Sandbox only'}
function Report($line) { Add-Content C:\ProbeResults\status.txt "$line" }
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
[DllImport("winsqlite3.dll")] static extern int sqlite3_exec(IntPtr d,string sql,IntPtr cb,IntPtr arg,out IntPtr error);
public static void Seed(string path,string sql){
IntPtr d,e;
if(sqlite3_open_v2(path,out d,2,IntPtr.Zero)!=0) throw new Exception("open failed");
try{if(sqlite3_exec(d,sql,IntPtr.Zero,IntPtr.Zero,out e)!=0)throw new Exception(Marshal.PtrToStringAnsi(e));}finally{sqlite3_close(d);}
}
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

$base="$env:APPDATA\com.tinkerpump.impellerpages"
$db="$base\impeller.sqlite"
$wid='e43c5230-6d55-4b29-89e9-6448257e9eba'
$fid='312ab7c5-30b6-49f5-9957-b2d102cd220b'
$dir=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($wid))).Replace('-','').ToLower()
$attachment="$base\files\$dir\$fid"

$name='TinkerPump.ImpellerPages.SharedProbe'
$ns="$env:LOCALAPPDATA\ImpellerPages\ImpellerPages.exe"
function Install-Probe([string]$v='0.5.0.5') {
 $cert=New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=TinkerPump Impeller Pages Probe' -CertStoreLocation Cert:\CurrentUser\My -KeyExportPolicy NonExportable -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256
 Export-Certificate -Cert $cert -FilePath "$env:TEMP\probe.cer" | Out-Null
 Import-Certificate -FilePath "$env:TEMP\probe.cer" -CertStoreLocation Cert:\LocalMachine\TrustedPeople | Out-Null
 Report 'Guest certificate ready'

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

}
function Install-Nsis {
 $installer=Start-Process C:\ProbeInput\setup.exe -ArgumentList '/S' -Wait -PassThru
 if($installer.ExitCode -or !(Test-Path $ns)){throw 'NSIS install failed'}
}
function Seed-Fixture {
 New-Item -ItemType Directory "$base\files\$dir" | Out-Null
 [IO.File]::WriteAllText($attachment,'sandbox-fixture')
 $hash=(Get-FileHash $attachment).Hash.ToLower()
 [CheckDb]::Seed($db,@"
PRAGMA foreign_keys=ON;
BEGIN;
INSERT INTO workspaces(id,name,revision_id) VALUES('$wid','Synthetic','rev1');
INSERT INTO notes(id,workspace_id,path,title,body,version,revision_id) VALUES('n1','$wid','probe.md','probe',char(31558,35352)||'-NSIS',1,'rev2');
INSERT INTO conversations(id,workspace_id,note_id,title,model,revision_id) VALUES('c1','$wid','n1','chat','offline','rev3');
INSERT INTO messages(id,conversation_id,role,revision_id,content) VALUES('m1','c1','user','rev5','synthetic chat');
INSERT INTO workspace_files(id,workspace_id,display_name,mime_type,size_bytes,sha256,revision_id) VALUES('$fid','$wid','probe.txt','text/plain',15,'$hash','rev4');
INSERT INTO local_file_state VALUES('$fid','local');
COMMIT;
"@)
}
function Check-Data {
 if(!(Test-Path $db)){throw 'Shared DB missing'}
 if([CheckDb]::Query($db,'pragma integrity_check') -ne 'ok'){throw 'Integrity failure'}
 if([CheckDb]::Query($db,"select count(*) from pragma_foreign_key_check") -ne '0'){throw 'Foreign key failure'}
 $expectedHash=(Get-FileHash $attachment).Hash.ToLower()
 $query="select count(*) from notes n join workspaces w on w.id=n.workspace_id join conversations c on c.note_id=n.id join messages m on m.conversation_id=c.id join workspace_files f on f.workspace_id=w.id where w.id='$wid' and w.name='Synthetic' and hex(n.body)='E7AD86E8A8982D4E534953' and c.title='chat' and m.content='synthetic chat' and f.sha256='$expectedHash'"
 if([CheckDb]::Query($db,$query) -ne '1'){throw 'Fixture mismatch'}
}
function Launch($kind){
 if($kind -eq 'Nsis'){Start-Process $ns}
 else{Start-Process explorer.exe "shell:AppsFolder\$((Get-AppxPackage $name).PackageFamilyName)!ImpellerPages"}
}
function Check-Owner($kind){
 Start-Sleep 9
 $p=Get-Process ImpellerPages
 $expected=if($kind -eq 'Nsis'){$ns}else{"$((Get-AppxPackage $name).InstallLocation)\ImpellerPages.exe"}
 if(@($p).Count -ne 1 -or $p.Path -ne $expected -or !$p.MainWindowTitle -or !$p.Responding){throw "Unexpected owner $kind"}
 foreach($f in $db,"$db.lock","$db-wal"){
  try{$h=[IO.File]::Open($f,'Open','Read','None');$h.Close();throw "Shared file not held: $f"}
  catch{if($_.Exception.GetBaseException().HResult -ne -2147024864){throw}}
 }
 $version=(Get-Item $p.Path).VersionInfo.ProductVersion
 $schema=[CheckDb]::Query($db,'pragma user_version')
 Report "$kind $version schema=$schema holds expected DB, lock and WAL"
 return $p
}
function Close-Owner($p){
 if(!$p.CloseMainWindow() -or !$p.WaitForExit(15000)){throw 'Close failed'}
}
function Test-CredentialPhase([string]$phase){
 if(!(Test-Path C:\ProbeInput\credential-tests.exe)){return}
 $root='C:\ImpellerCredentialProbe'
 if($phase.EndsWith('-write')){New-Item -ItemType Directory $root | Out-Null}
 Set-Content "$root\phase" $phase -Encoding ASCII
 $exe='C:\ProbeInput\credential-tests.exe'
 $test='native_ai::services::sandbox::sandbox_credentials'
 if($phase.StartsWith('package-')){
  $family=(Get-AppxPackage $name).PackageFamilyName
  Invoke-CommandInDesktopPackage -PackageFamilyName $family -AppId ImpellerPages -Command $exe -Args "--exact $test --ignored"
 }else{
  $out=& $exe --exact $test --ignored 2>&1
  if($LASTEXITCODE){throw "$phase failed, exit code $LASTEXITCODE"}
 }
 for($i=0;$i -lt 30 -and !(Test-Path "$root\$phase.ok");$i++){Start-Sleep -Milliseconds 500}
 if(!(Test-Path "$root\$phase.ok")){throw "$phase failed to finish"}
 $summary=(Get-Content "$root\$phase.ok") -join ' '
 Report $summary
 if($summary -match '(api|drive|r2|chatgpt)=false'){throw "$phase credential lookup changed"}
 if($summary -match '(account|host)=false'){throw "$phase AI account or host not visible"}
}
function Test-LegacyMigration {
 $old="$env:APPDATA\com.impellerai.localfirst"
 if(Test-Path $old){throw 'Old profile already exists'}
 $installer=Start-Process C:\ProbeInput\setup.exe -ArgumentList '/S' -Wait -PassThru
 if($installer.ExitCode){throw 'Legacy install failed'}
 $exe=@(Get-ChildItem $env:LOCALAPPDATA -Filter 'impeller-ai.exe' -File -Recurse -ErrorAction SilentlyContinue)
 if($exe.Count -ne 1 -or $exe[0].VersionInfo.ProductVersion -notlike '0.4.6*'){throw 'Unexpected legacy binary'}
 $p=Start-Process $exe[0].FullName -PassThru
 Start-Sleep 10
 $p.Refresh()
 if(!$p.MainWindowTitle -or !$p.Responding){throw 'Legacy window missing'}
 Close-Owner $p
 function Initialize-Legacy {
  $base=$old
  $db="$old\impeller.sqlite"
  $attachment="$old\files\$dir\$fid"
  if(!(Test-Path $db)){throw 'Missing legacy DB'}
  Seed-Fixture
  Check-Data
  Report "Impeller AI 0.4.6 schema=$([CheckDb]::Query($db,'pragma user_version')) seeded"
 }
 Initialize-Legacy
 function Legacy-Hashes {
  Get-ChildItem $old -Recurse -File | Where-Object Name -NotLike '*-shm' |
   Sort-Object FullName | ForEach-Object {"$($_.FullName) $((Get-FileHash $_.FullName).Hash)"}
 }
 $before=@(Legacy-Hashes)
 Install-Probe
 Launch Msix
 Close-Owner (Check-Owner Msix)
 Check-Data
 if(Compare-Object $before @(Legacy-Hashes)){throw 'Legacy files changed'}
 Report 'PASS: migrated data and attachment, original preserved'
}
function Test-PrivateDataGuard {
 $privateName='TinkerPump.ImpellerPages.Probe'
 $sharedName=$name
 function Initialize-PrivateFixture {
  $name=$privateName
  Install-Probe '0.5.0.0'
  $family=(Get-AppxPackage $name).PackageFamilyName
  $base="$env:LOCALAPPDATA\Packages\$family\LocalCache\Roaming\com.tinkerpump.impellerpages"
  $db="$base\impeller.sqlite"
  $attachment="$base\files\$dir\$fid"
  Launch Msix
  Close-Owner (Check-Owner Msix)
  Seed-Fixture
  Check-Data
  [CheckDb]::Seed($db,"UPDATE workspaces SET name='Private' WHERE id='$wid'")
 }
 Initialize-PrivateFixture
 if(Test-Path $db){throw 'Expected private data only'}
 $private="$env:LOCALAPPDATA\Packages\$((Get-AppxPackage $privateName).PackageFamilyName)\LocalCache\Roaming\com.tinkerpump.impellerpages"
 function Fingerprint {
  foreach($root in $private,$base){
   if(Test-Path $root){
    Get-ChildItem $root -Recurse -File | Where-Object Name -NotLike '*-shm' |
     Sort-Object FullName | ForEach-Object {"$($_.FullName) $((Get-FileHash $_.FullName).Hash)"}
   }
  }
 }
 Install-Probe
 Add-Type -AssemblyName UIAutomationClient
 Add-Type -AssemblyName UIAutomationTypes
 Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ProbeDialog {
    [DllImport("user32.dll")]
    public static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
}
"@
 foreach($case in 'private-only','dual'){
  if($case -eq 'dual'){
   Install-Nsis
   Launch Nsis
   Close-Owner (Check-Owner Nsis)
   Seed-Fixture
   Check-Data
  }
  $before=@(Fingerprint)
  Launch Msix
  $dialog=$null
  for($i=0;$i -lt 40 -and !$dialog;$i++){
   Start-Sleep -Milliseconds 500
   $p=Get-Process ImpellerPages -ErrorAction SilentlyContinue
   if(!$p -or $p.Path -ne "$((Get-AppxPackage $sharedName).InstallLocation)\ImpellerPages.exe"){continue}
   $a=[Windows.Automation.AutomationElement]
   $filter=New-Object Windows.Automation.PropertyCondition($a::ProcessIdProperty,$p.Id)
   $dialog=$a::RootElement.FindAll([Windows.Automation.TreeScope]::Children,$filter) |
    Where-Object {$_.Current.ClassName -eq '#32770' -and $_.Current.Name -like 'Impeller Pages *'} | Select-Object -First 1
  }
  if(!$dialog){throw "$case missing warning"}
  $controls=$dialog.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)
  if(!($controls | Where-Object {$_.Current.Name -like '*MSIX*'})){throw 'Unexpected warning'}
  $ok=$controls | Where-Object {$_.Current.ClassName -eq 'Button' -and $_.Current.AutomationId -in '1','2'} | Select-Object -First 1
  if(!$ok){throw 'No confirmation button'}
  # Native MessageBox buttons may not expose UI Automation InvokePattern.
  $button=[IntPtr]$ok.Current.NativeWindowHandle
  if(!$button -or ![ProbeDialog]::PostMessageW($button,0x00F5,[IntPtr]::Zero,[IntPtr]::Zero)){throw 'Confirmation failed'}
  if(!$p.WaitForExit(12000)){throw 'Probe still running'}
  if(Compare-Object $before @(Fingerprint)){throw "$case data changed"}
  if($case -eq 'private-only' -and (Test-Path $db)){throw 'Unexpected shared DB'}
  if([CheckDb]::Query("$private\impeller.sqlite","SELECT name FROM workspaces WHERE id='$wid'") -ne 'Private'){throw 'Private data lost'}
  if($case -eq 'dual'){Check-Data}
  Report "$case warning and exit OK, files unchanged"
 }
 if(Test-Path C:\ProbeInput\backup-tests.exe){
  $before=@(Fingerprint)
  $copies='C:\ProbeBackupCopies'
  New-Item -ItemType Directory -Path $copies | Out-Null
  foreach($label in 'Private','Synthetic'){
   $from=if($label -eq 'Private'){$private}else{$base}
   $to=New-Item -ItemType Directory -Path "$copies\$label"
   foreach($item in 'impeller.sqlite','impeller.sqlite-wal','impeller.sqlite-journal','files'){
    if(Test-Path -LiteralPath "$from\$item"){
     Copy-Item -LiteralPath "$from\$item" -Destination $to.FullName -Recurse
    }
   }
  }
  New-Item -ItemType File -Path "$copies\fixture.ready" | Out-Null
  $test='local_db::backup::archive::preflight::tests::dual::sandbox_dual_backup'
  $result=& C:\ProbeInput\backup-tests.exe --exact $test --ignored 2>&1
  if($LASTEXITCODE -or !($result -match '1 passed; 0 failed')){throw "Backup test failed: $result"}
  if(Compare-Object $before @(Fingerprint)){throw 'Source data changed during backup test'}
  Report 'Both choices restored and reopened offline, conflicting attachments rejected, sources unchanged'
 }
 Report 'PASS: private and shared data preserved'
}

try {
 $order=Get-Content C:\ProbeInput\order.txt
 if($order -notin 'NsisFirst','MsixFirst','DualGuard','Legacy','Personal' -or (Test-Path $base) -or (Test-Path $ns) -or (Get-AppxPackage *Impeller*) -or (Get-Process ImpellerPages -ErrorAction SilentlyContinue)){throw 'Fresh Sandbox required'}
 Report $order
 if($order -eq 'Personal'){
  $name='TinkerPump.ImpellerPages'
  Install-Nsis
  Launch Nsis
  Close-Owner (Check-Owner Nsis)
  Seed-Fixture
  Check-Data
  if($env:USERNAME -ne 'WDAGUtilityAccount' -or $PSScriptRoot -ne 'C:\ProbeInput'){throw 'Sandbox only'}
  if((Get-FileHash C:\ProbeInput\publisher.cer).Hash -ne '0153327BDC8AE98686A85C6840F35B690A66450CB22AF70B7DC4EEAE8F9897B2'){throw 'Unexpected publisher'}
  Import-Certificate -FilePath C:\ProbeInput\publisher.cer -CertStoreLocation Cert:\LocalMachine\TrustedPeople | Out-Null
  $pkg="$env:TEMP\pages.msix"
  Copy-Item C:\ProbeInput\pages.msix $pkg
  & C:\ProbeInput\signtool.exe verify /pa $pkg *> "$env:TEMP\verify.txt"
  if($LASTEXITCODE){throw "Signature failed $(Get-Content "$env:TEMP\verify.txt" -Raw)"}
  Report 'MSIX signature OK'
  Add-AppxPackage -Path $pkg
  $app=Get-AppxPackage $name
  if($app.PackageFamilyName -ne 'TinkerPump.ImpellerPages_1rc1yv2gqyg3j' -or $app.Status -ne 'Ok'){throw 'Unexpected package identity'}
  Launch Msix
  Close-Owner (Check-Owner Msix)
  Check-Data
  foreach($file in 'Roaming\com.tinkerpump.impellerpages\impeller.sqlite','Local\com.tinkerpump.impellerpages\ai-services.sqlite'){
   if(Test-Path "$env:LOCALAPPDATA\Packages\$($app.PackageFamilyName)\LocalCache\$file"){throw 'Unexpected private database'}
  }
  Report 'PASS: personal MSIX opened NSIS data, fixture and integrity OK'
  return
 }
 if($order -eq 'Legacy'){Test-LegacyMigration; return}
 if($order -eq 'DualGuard'){Test-PrivateDataGuard; return}
 $first,$second=if($order -eq 'MsixFirst'){'Msix','Nsis'}else{'Nsis','Msix'}
 if($first -eq 'Msix'){Install-Probe}else{Install-Nsis}
 Launch $first
 Close-Owner (Check-Owner $first)
 Seed-Fixture
 Check-Data
 Report 'Seeded shared fixture'
 if($first -eq 'Msix'){Test-CredentialPhase package-write}else{Test-CredentialPhase desktop-write}
 if($second -eq 'Msix'){Install-Probe}else{Install-Nsis}
 foreach($kind in $second,$first){
  Launch $kind
  $owner=Check-Owner $kind
  $other=if($kind -eq $first){$second}else{$first}
  Launch $other
  Start-Sleep 6
  $alive=@(Get-Process ImpellerPages)
  if($alive.Count -ne 1 -or $alive[0].Id -ne $owner.Id -or !$alive[0].Responding){throw 'Owner changed'}
  Close-Owner $owner
  Check-Data
  Report "$kind sole survivor, fixture OK"
  if($kind -eq 'Msix'){Test-CredentialPhase package-read}else{Test-CredentialPhase desktop-read}
 }
 $app=Get-AppxPackage $name
 $private="$env:LOCALAPPDATA\Packages\$($app.PackageFamilyName)\LocalCache\Roaming\com.tinkerpump.impellerpages\impeller.sqlite"
 if(Test-Path $private){throw 'Private DB found'}
 $privateAI="$env:LOCALAPPDATA\Packages\$($app.PackageFamilyName)\LocalCache\Local\com.tinkerpump.impellerpages\ai-services.sqlite"
 if(Test-Path $privateAI){throw 'Private AI metadata found'}
 $before=(Get-FileHash $db).Hash
 Remove-AppxPackage -Package $app.PackageFullName
 if((Get-AppxPackage $name) -or (Get-FileHash $db).Hash -ne $before){throw 'MSIX uninstall failed or DB changed'}
 Check-Data
 Report 'MSIX removed, shared fixture OK'
 Test-CredentialPhase after-msix
 $u=Start-Process "$env:LOCALAPPDATA\ImpellerPages\uninstall.exe" -ArgumentList '/S' -Wait -PassThru
 if($u.ExitCode -or (Test-Path $ns) -or (Get-FileHash $db).Hash -ne $before){throw 'NSIS uninstall failed or DB changed'}
 Check-Data
 Test-CredentialPhase after-nsis
 Report 'PASS: both removed, shared fixture OK'
} catch {Report "FAIL line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)"; exit 1}
