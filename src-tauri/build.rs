use std::{env, path::PathBuf, process::Command};

fn main() {
    for file in [
        "icons/icon.ico",
        "wiki-check.ts",
        "../shared/local-tags.ts",
        "../shared/wiki-impact.ts",
        "../shared/note-markdown.ts",
        "../package-lock.json",
    ] {
        println!("cargo:rerun-if-changed={file}");
    }
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("wiki-check.js");
    let status = Command::new("node")
        .args(["-e", "require('esbuild').buildSync({entryPoints:['wiki-check.ts'], bundle:true, platform:'neutral', mainFields:['module','main'], format:'iife', globalName:'wiki', minify:true, outfile:process.argv[1]})"])
        .arg(output)
        .status()
        .expect("Node is required to bundle Wiki rules");
    assert!(status.success(), "Failed to bundle Wiki rules");
    if env::var("TARGET").unwrap()=="x86_64-pc-windows-msvc" {
        println!("cargo:rerun-if-changed=../scripts/prepare-ort.ps1");
        let status=Command::new("powershell.exe").args(["-NoProfile","-NonInteractive","-File","../scripts/prepare-ort.ps1"]).status().expect("PowerShell is required for ONNX Runtime");
        assert!(status.success(),"Failed to prepare ONNX Runtime");
    }
    tauri_build::build()
}
