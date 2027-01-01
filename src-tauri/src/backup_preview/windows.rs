use std::{ffi::OsString, fs::File, io, os::windows::ffi::OsStringExt};
use windows_sys::Win32::UI::Controls::Dialogs::*;

pub(super) fn confirm(owner: usize, message: String) -> Result<bool, &'static str> {
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    let text: Vec<u16> = message.encode_utf16().chain([0]).collect();
    // The UTF-16 buffer lives until the modal call returns. Default to Cancel.
    match unsafe {
        MessageBoxW(
            owner as _,
            text.as_ptr(),
            windows_sys::w!("Impeller Pages — 確認操作"),
            MB_OKCANCEL | MB_ICONWARNING | MB_DEFBUTTON2,
        )
    } {
        IDOK => Ok(true),
        IDCANCEL => Ok(false),
        _ => Err("dialog"),
    }
}

pub(super) fn notify_exit(owner: usize) {
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    // Both strings are static, null-terminated UTF-16 literals.
    unsafe {
        MessageBoxW(
            owner as _,
            windows_sys::w!("已還原全部工作區，並保留還原前的本機回復點。\n按「確定」結束程式，再從開始功能表或捷徑重新開啟 Impeller Pages。重新開啟後會保持離線。"),
            windows_sys::w!("Impeller Pages 還原完成"),
            MB_OK | MB_ICONINFORMATION,
        );
    }
}

pub(super) fn open(owner: usize, model: bool) -> Result<Option<File>, &'static str> {
    let mut name = vec![0u16; 32768];
    let mut dialog = OPENFILENAMEW {
        lStructSize: size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner as _,
        lpstrFilter: if model {
            windows_sys::w!("E5 (*.json;*.onnx)\0*.json;*.onnx\0")
        } else {
            windows_sys::w!("Impeller backup (*.jsonl)\0*.jsonl\0")
        },
        lpstrFile: name.as_mut_ptr(),
        nMaxFile: name.len() as u32,
        Flags: OFN_EXPLORER
            | OFN_FILEMUSTEXIST
            | OFN_PATHMUSTEXIST
            | OFN_NOCHANGEDIR
            | OFN_HIDEREADONLY
            | OFN_DONTADDTORECENT,
        ..Default::default()
    };
    // The modal dialog borrows name until it returns.
    if unsafe { GetOpenFileNameW(&mut dialog) } == 0 {
        return if unsafe { CommDlgExtendedError() } == 0 {
            Ok(None)
        } else {
            Err("picker")
        };
    }
    let end = name.iter().position(|&c| c == 0).ok_or("picker")?;
    let file = File::open(OsString::from_wide(&name[..end])).map_err(|e| match e.kind() {
        io::ErrorKind::PermissionDenied => "permission",
        _ => "read_failed",
    })?;
    if !file.metadata().map_err(|_| "read_failed")?.is_file() {
        return Err("read_failed");
    }
    Ok(Some(file))
}
