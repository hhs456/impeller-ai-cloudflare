# Android arm64 原生庫建置（Windows PowerShell）

在專案根目錄執行。需已安裝 Rust 的 aarch64-linux-android 目標、Android NDK、Node.js 和專案前端相依。先將 NDK_HOME 指向 NDK 根目錄，已驗證版本為 29.0.14206865。以下離線命令需本機已有 Cargo.lock 對應的套件快取。

QuickJS 的 Android 綁定由 bindgen 產生。NDK 的 bin 必須加入本次程序的 PATH，才能載入 libclang 及其相依 DLL。sysroot 路徑使用正斜線，避免反斜線被解析為跳脫字元。

```powershell
$env:Path="$HOME\.cargo\bin;$env:Path"
$bin="$env:NDK_HOME\toolchains\llvm\prebuilt\windows-x86_64\bin"
$env:CC_aarch64_linux_android="$bin\aarch64-linux-android24-clang.cmd"
$env:AR_aarch64_linux_android="$bin\llvm-ar.exe"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=$env:CC_aarch64_linux_android
$env:Path="$bin;$env:Path"
$env:LIBCLANG_PATH=$bin
$env:BINDGEN_EXTRA_CLANG_ARGS_aarch64_linux_android="--target=aarch64-linux-android24 --sysroot=`"$($bin.Replace('\','/'))/../sysroot`""
cargo build --locked --offline --manifest-path src-tauri/Cargo.toml --lib --target aarch64-linux-android -q
```

輸出為 `src-tauri/target/aarch64-linux-android/debug/libimpeller_ai_lib.so`。此步驟只驗證原生庫編譯與連結，不含 APK 打包或裝置執行。
