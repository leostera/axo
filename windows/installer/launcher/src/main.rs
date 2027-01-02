#![windows_subsystem = "windows"]

use std::ffi::c_void;
use std::fs;
use std::io::Write;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

type Hkey = *mut c_void;
const HKEY_CURRENT_USER: Hkey = 0x80000001isize as Hkey;
const KEY_READ: u32 = 0x20019;
const REG_SZ: u32 = 1;
const UNINSTALL_KEY: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\dev.leostera.axo.windows.host_is1";

#[link(name = "advapi32")]
extern "system" {
    fn RegOpenKeyExW(
        hkey: Hkey,
        subkey: *const u16,
        options: u32,
        sam: u32,
        result: *mut Hkey,
    ) -> i32;
    fn RegQueryValueExW(
        hkey: Hkey,
        name: *const u16,
        reserved: *mut u32,
        typ: *mut u32,
        data: *mut u8,
        len: *mut u32,
    ) -> i32;
    fn RegCloseKey(hkey: Hkey) -> i32;
}

#[link(name = "user32")]
extern "system" {
    fn MessageBoxW(hwnd: *mut c_void, text: *const u16, caption: *const u16, utype: u32) -> i32;
}

fn wide(value: &str) -> Vec<u16> {
    std::ffi::OsStr::new(value)
        .encode_wide()
        .chain(Some(0))
        .collect()
}

fn reg_string(subkey: &str, name: &str) -> Option<String> {
    unsafe {
        let mut key: Hkey = std::ptr::null_mut();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            wide(subkey).as_ptr(),
            0,
            KEY_READ,
            &mut key,
        ) != 0
        {
            return None;
        }
        let mut size = 0u32;
        let mut typ = 0u32;
        let status = RegQueryValueExW(
            key,
            wide(name).as_ptr(),
            std::ptr::null_mut(),
            &mut typ,
            std::ptr::null_mut(),
            &mut size,
        );
        if status != 0 || typ != REG_SZ || size == 0 {
            RegCloseKey(key);
            return None;
        }
        let mut data = vec![0u8; size as usize];
        let status = RegQueryValueExW(
            key,
            wide(name).as_ptr(),
            std::ptr::null_mut(),
            &mut typ,
            data.as_mut_ptr(),
            &mut size,
        );
        RegCloseKey(key);
        if status != 0 || typ != REG_SZ {
            return None;
        }
        let units: Vec<u16> = data
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .take_while(|unit| *unit != 0)
            .collect();
        Some(String::from_utf16_lossy(&units))
    }
}

fn strip_quotes(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        trimmed[1..trimmed.len() - 1].trim().to_string()
    } else {
        trimmed.to_string()
    }
}

fn flag_name(arg: &str) -> String {
    let trimmed = arg.trim_start_matches('/').trim_start_matches('-');
    trimmed.to_ascii_lowercase()
}

fn is_flag(arg: &str, name: &str) -> bool {
    flag_name(arg) == name
}

fn has_flag(args: &[String], name: &str) -> bool {
    args.iter().any(|arg| is_flag(arg, name))
}

fn has_quiet_alias(args: &[String]) -> bool {
    has_flag(args, "quiet")
}

fn is_silent(args: &[String]) -> bool {
    has_quiet_alias(args) || has_flag(args, "silent") || has_flag(args, "verysilent")
}

fn dir_argument(args: &[String]) -> Option<String> {
    for arg in args {
        let lower = arg.to_ascii_lowercase();
        if lower.starts_with("/dir=") || lower.starts_with("--dir=") {
            let value = strip_quotes(&arg[arg.find('=').map(|i| i + 1).unwrap_or(0)..]);
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

fn pair_code_argument(args: &[String]) -> Option<String> {
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        let lower = arg.to_ascii_lowercase();
        if lower == "--pair-code" || lower == "-pair-code" || lower == "/pair-code" {
            if let Some(value) = args.get(index + 1) {
                let value = strip_quotes(value);
                if !value.is_empty() {
                    return Some(value);
                }
            }
        } else if let Some(rest) = lower
            .strip_prefix("--pair-code=")
            .or_else(|| lower.strip_prefix("/pair-code="))
        {
            let value = strip_quotes(&arg[arg.len() - rest.len()..]);
            if !value.is_empty() {
                return Some(value);
            }
        } else if lower.starts_with("--pair=") {
            let value = strip_quotes(&arg[arg.find('=').map(|i| i + 1).unwrap_or(0)..]);
            if !value.is_empty() {
                return Some(value);
            }
        }
        index += 1;
    }
    None
}

fn has_pair_prompt(args: &[String]) -> bool {
    args.iter().any(|arg| {
        let lower = arg.to_ascii_lowercase();
        lower == "--pair" || lower == "-pair" || lower == "/pair"
    })
}

fn find_uninstaller(args: &[String]) -> Option<PathBuf> {
    if let Some(dir) = dir_argument(args) {
        let candidate = Path::new(&dir).join("unins000.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if let Some(location) = reg_string(UNINSTALL_KEY, "InstallLocation") {
        let location = strip_quotes(&location);
        if !location.is_empty() {
            let candidate = Path::new(&location).join("unins000.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    if let Some(uninstall) = reg_string(UNINSTALL_KEY, "UninstallString") {
        let value = uninstall.trim();
        let exe = if value.starts_with('"') {
            value[1..].split('"').next().unwrap_or("").to_string()
        } else {
            value.split_whitespace().next().unwrap_or("").to_string()
        };
        let candidate = PathBuf::from(exe);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let candidate = PathBuf::from(local)
            .join("Programs")
            .join("Axo")
            .join("unins000.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn message(text: &str, silent: bool) {
    if silent {
        let _ = writeln!(std::io::stderr(), "{text}");
        return;
    }
    let text = wide(text);
    let caption = wide("Axo Host Setup");
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text.as_ptr(), caption.as_ptr(), 0x10);
    }
}

fn fatal(text: &str, silent: bool, code: i32) -> ! {
    message(text, silent);
    std::process::exit(code);
}

fn ensure_flag(args: &mut Vec<String>, name: &str) {
    if !has_flag(args, &name.to_ascii_lowercase()) {
        args.push(format!("/{name}"));
    }
}

fn uninstall(args: &[String], silent: bool) -> ! {
    let Some(uninstaller) = find_uninstaller(args) else {
        fatal(
            "Axo Host is not installed, or its uninstaller could not be found.",
            silent,
            1,
        );
    };
    let quiet = has_quiet_alias(args);
    let mut uninstall_args: Vec<String> = Vec::new();
    for arg in args {
        let lower = arg.to_ascii_lowercase();
        if is_flag(arg, "uninstall")
            || is_flag(arg, "quiet")
            || lower.starts_with("/dir=")
            || lower.starts_with("--dir=")
        {
            continue;
        }
        if lower.starts_with("--pair") || lower == "-pair" || lower == "/pair" {
            continue;
        }
        if lower == "/silent" && quiet {
            continue;
        }
        if lower == "/verysilent"
            || lower == "/silent"
            || lower == "/suppressmsgboxes"
            || lower == "/norestart"
            || lower == "/log"
            || lower.starts_with("/log=")
            || lower == "/nocancel"
        {
            uninstall_args.push(arg.clone());
        }
    }
    if quiet {
        ensure_flag(&mut uninstall_args, "VERYSILENT");
        ensure_flag(&mut uninstall_args, "SUPPRESSMSGBOXES");
        ensure_flag(&mut uninstall_args, "NORESTART");
    }
    match Command::new(&uninstaller).args(&uninstall_args).status() {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => fatal(
            &format!("Could not start the Axo Host uninstaller: {error}"),
            silent,
            1,
        ),
    }
}

fn is_pe(data: &[u8]) -> bool {
    if data.len() < 0x40 || &data[..2] != b"MZ" {
        return false;
    }
    let offset = u32::from_le_bytes([data[0x3c], data[0x3d], data[0x3e], data[0x3f]]) as usize;
    offset
        .checked_add(4)
        .map(|end| end <= data.len() && &data[offset..offset + 4] == b"PE\0\0")
        .unwrap_or(false)
}

fn read_embedded_setup() -> Result<Vec<u8>, String> {
    let exe = std::env::current_exe()
        .map_err(|error| format!("could not locate the installer executable: {error}"))?;
    let file = fs::read(&exe)
        .map_err(|error| format!("could not read the installer executable: {error}"))?;
    if file.len() < 16 {
        return Err("the installer payload is missing".to_string());
    }
    // Scan backwards so an Authenticode signature appended after the footer still works.
    let magic = b"AXOSETU1";
    let mut pos = file.len() - magic.len();
    loop {
        if &file[pos..pos + magic.len()] == magic && pos >= 16 {
            let length_at = pos - 8;
            let mut length_bytes = [0u8; 8];
            length_bytes.copy_from_slice(&file[length_at..pos]);
            let payload_len = u64::from_le_bytes(length_bytes) as usize;
            if payload_len > 0 && payload_len < length_at {
                let start = length_at - payload_len;
                if start > 0 && is_pe(&file[start..length_at]) {
                    return Ok(file[start..length_at].to_vec());
                }
            }
        }
        if pos == 0 {
            break;
        }
        pos -= 1;
    }
    Err("the installer payload is missing or damaged".to_string())
}

fn install(args: &[String], silent: bool) -> ! {
    if has_pair_prompt(args) && pair_code_argument(args).is_none() && is_silent(args) {
        fatal(
            "--pair needs a pairing code in quiet/silent mode. Use --pair-code XXXX-YYYY.",
            true,
            2,
        );
    }
    let quiet = has_quiet_alias(args);
    let mut inner_args: Vec<String> = Vec::new();
    for arg in args {
        let lower = arg.to_ascii_lowercase();
        if is_flag(arg, "quiet") {
            continue;
        }
        if quiet && lower == "/silent" {
            continue;
        }
        inner_args.push(arg.clone());
    }
    if quiet {
        ensure_flag(&mut inner_args, "VERYSILENT");
        ensure_flag(&mut inner_args, "SUPPRESSMSGBOXES");
        ensure_flag(&mut inner_args, "NORESTART");
    }

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("axo-setup-{}-{}", std::process::id(), nonce));
    if let Err(error) = fs::create_dir_all(&dir) {
        fatal(
            &format!("Could not create a temporary setup directory: {error}"),
            silent,
            1,
        );
    }
    let inner_path = dir.join("AxoHost-Setup.exe");
    let setup = match read_embedded_setup() {
        Ok(setup) => setup,
        Err(error) => {
            let _ = fs::remove_dir_all(&dir);
            fatal(&error, silent, 1);
        }
    };
    if let Err(error) = fs::write(&inner_path, setup) {
        let _ = fs::remove_dir_all(&dir);
        fatal(
            &format!("Could not unpack the Axo Host installer: {error}"),
            silent,
            1,
        );
    }
    let status = Command::new(&inner_path)
        .args(&inner_args)
        .current_dir(&dir)
        .status();
    let _ = fs::remove_dir_all(&dir);
    match status {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => fatal(
            &format!("Could not start the Axo Host installer: {error}"),
            silent,
            1,
        ),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let silent = is_silent(&args);
    if has_flag(&args, "uninstall") {
        uninstall(&args, silent);
    }
    install(&args, silent);
}
