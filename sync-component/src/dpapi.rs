//! Windows DPAPI, current-user scope. Only the logged-on user's account can
//! unprotect the data, so the key file cannot be read by another account.
//! This is the only module that uses `unsafe`; it wraps two Win32 calls.

#![allow(unsafe_code)]

use std::ptr::null;
use windows_sys::Win32::Foundation::{LocalFree, HLOCAL};
use windows_sys::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};

fn last_error(what: &str) -> String {
    format!("{what}: {}", std::io::Error::last_os_error())
}

/// Copy the output blob into a Vec and free the system buffer.
unsafe fn take_blob(blob: CRYPT_INTEGER_BLOB) -> Vec<u8> {
    let out = std::slice::from_raw_parts(blob.pbData, blob.cbData as usize).to_vec();
    LocalFree(blob.pbData as HLOCAL);
    out
}

pub fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    if plain.is_empty() {
        return Err("nothing to protect".into());
    }
    let input = CRYPT_INTEGER_BLOB { cbData: plain.len() as u32, pbData: plain.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    // SAFETY: `input` points at `plain`, which lives for the whole call; the
    // optional arguments are null as the API allows; the output is freed below.
    let ok = unsafe {
        CryptProtectData(&input, null(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
    };
    if ok == 0 {
        return Err(last_error("DPAPI protect failed"));
    }
    // SAFETY: on success `output` describes a buffer allocated by the system.
    Ok(unsafe { take_blob(output) })
}

pub fn unprotect(wrapped: &[u8]) -> Result<Vec<u8>, String> {
    if wrapped.is_empty() {
        return Err("nothing to unprotect".into());
    }
    let input = CRYPT_INTEGER_BLOB { cbData: wrapped.len() as u32, pbData: wrapped.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    // SAFETY: as in `protect`. Fails if the data was made by another account.
    let ok = unsafe {
        CryptUnprotectData(&input, std::ptr::null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
    };
    if ok == 0 {
        return Err(last_error("DPAPI unprotect failed"));
    }
    // SAFETY: on success `output` describes a buffer allocated by the system.
    Ok(unsafe { take_blob(output) })
}
