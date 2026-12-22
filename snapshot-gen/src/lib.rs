//! Publishing and reading one company's phone snapshot as a committed generation.
//!
//! Layout inside the snapshot folder, for company `<id>`:
//!
//! - `fy-snapshot-<id>.<version>.json`: one immutable file per generation. `<version>` is the
//!   SHA-256 (lower-case hex) of the file's bytes, so the name vouches for the content.
//! - `fy-snapshot-<id>.current`: a small pointer holding the current generation's version.
//!
//! Publishing writes the generation file first, then replaces the pointer with an atomic rename.
//! The pointer rename is the commit. A reader that reads the pointer and then the file it names
//! always gets a matching pair, because a generation file is never changed after it is written.
//! A crash before the pointer rename leaves the old generation current; a crash after it leaves
//! the new one current. Either way the pair is consistent.

use sha2::{Digest, Sha256};
use std::io;
use std::path::Path;

/// Only letters, digits, '-' and '_' may appear in a company id used for file names.
pub fn safe_company_id(company: &str) -> bool {
    !company.is_empty() && company.len() <= 64 && company.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Version of some bytes: SHA-256, lower-case hex. Same value the phone computes.
pub fn version_of(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    data_encoding::HEXLOWER.encode(&digest)
}

/// True when the text looks like a version (64 lower-case hex digits).
pub fn is_version(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The pointer file name for a company.
pub fn pointer_name(company: &str) -> String {
    format!("fy-snapshot-{company}.current")
}

/// The immutable file name for one generation.
pub fn generation_name(company: &str, version: &str) -> String {
    format!("fy-snapshot-{company}.{version}.json")
}

/// The file name used before generations existed. Still read when no pointer exists.
pub fn legacy_name(company: &str) -> String {
    format!("fy-snapshot-{company}.json")
}

/// The version the pointer names, or None when there is no usable pointer.
/// A pointer that does not hold a version is treated as absent.
pub fn current(dir: &Path, company: &str) -> io::Result<Option<String>> {
    match std::fs::read_to_string(dir.join(pointer_name(company))) {
        Ok(text) => {
            let v = text.trim();
            Ok(is_version(v).then(|| v.to_string()))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Read one generation's bytes. The caller checks that the bytes hash to `version`.
pub fn read_generation(dir: &Path, company: &str, version: &str) -> io::Result<Vec<u8>> {
    std::fs::read(dir.join(generation_name(company, version)))
}

/// Write a generation file without changing the pointer. Returns its version.
/// Safe to call repeatedly: the same bytes always produce the same file.
pub fn stage(dir: &Path, company: &str, bytes: &[u8]) -> io::Result<String> {
    if !safe_company_id(company) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "BAD_COMPANY"));
    }
    std::fs::create_dir_all(dir)?;
    let version = version_of(bytes);
    let name = generation_name(company, &version);
    let tmp = dir.join(format!("{name}.tmp"));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, dir.join(&name))?;
    Ok(version)
}

/// Make a staged generation current. This rename is the commit point.
/// Older generation files are removed afterwards; a failure to remove one is harmless.
pub fn commit(dir: &Path, company: &str, version: &str) -> io::Result<()> {
    if !safe_company_id(company) || !is_version(version) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "BAD_VERSION"));
    }
    if !dir.join(generation_name(company, version)).is_file() {
        return Err(io::Error::new(io::ErrorKind::NotFound, "NOT_STAGED"));
    }
    let pointer = dir.join(pointer_name(company));
    let tmp = dir.join(format!("{}.tmp", pointer_name(company)));
    std::fs::write(&tmp, version.as_bytes())?;
    std::fs::rename(&tmp, &pointer)?;
    collect_old(dir, company, version);
    Ok(())
}

/// Stage and commit in one call.
pub fn publish(dir: &Path, company: &str, bytes: &[u8]) -> io::Result<String> {
    let version = stage(dir, company, bytes)?;
    commit(dir, company, &version)?;
    Ok(version)
}

/// Remove this company's old generation files and leftover temporary files, keeping `keep`.
///
/// Runs after every commit, so it also clears generations left behind by an earlier removal that
/// failed (for example, a file still open by a transfer on Windows). A failed removal is skipped:
/// it never blocks a publish, and the next commit tries again. Only files named for this company
/// are touched: never the legacy file, the pointer, or another company's files.
fn collect_old(dir: &Path, company: &str, keep: &str) {
    let prefix = format!("fy-snapshot-{company}.");
    let keep_name = generation_name(company, keep);
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(rest) = name.strip_prefix(&prefix) else { continue };
        let stale_generation = rest
            .strip_suffix(".json")
            .is_some_and(is_version)
            && name != keep_name;
        // Temporary files: a generation or pointer write that was interrupted.
        let temporary = rest.ends_with(".tmp");
        if stale_generation || temporary {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Name of the file the sync service writes when the generation the pointer names is missing.
/// The desktop app sees it, publishes again from the books, and removes it.
pub fn republish_request_name(company: &str) -> String {
    format!("fy-snapshot-{company}.republish")
}

/// Ask the desktop app to publish this company again. Safe to call repeatedly.
pub fn request_republish(dir: &Path, company: &str) -> io::Result<()> {
    if !safe_company_id(company) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "BAD_COMPANY"));
    }
    std::fs::create_dir_all(dir)?;
    std::fs::write(dir.join(republish_request_name(company)), b"missing generation")
}

/// True when a republish was requested; the request is removed as it is taken.
pub fn take_republish_request(dir: &Path, company: &str) -> io::Result<bool> {
    if !safe_company_id(company) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "BAD_COMPANY"));
    }
    match std::fs::remove_file(dir.join(republish_request_name(company))) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// True when the generation file the pointer names is present. Reads its metadata only.
pub fn generation_present(dir: &Path, company: &str, version: &str) -> bool {
    dir.join(generation_name(company, version)).is_file()
}
