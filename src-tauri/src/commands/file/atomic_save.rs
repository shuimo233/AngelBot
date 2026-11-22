use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;

pub(super) fn write(path: &Path, content: &[u8]) -> io::Result<()> {
    replace_with(path, |file| file.write_all(content))
}

fn replace_with(
    path: &Path,
    write_content: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    // Preserve the write check of opening the original file, without truncating it.
    let original = match OpenOptions::new().write(true).open(path) {
        Ok(file) => Some(file.metadata()?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    let mut builder = tempfile::Builder::new();
    builder.prefix(".angelbot-save-");
    #[cfg(unix)]
    if original.is_none() {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o666));
    }
    if original
        .as_ref()
        .is_some_and(|metadata| !metadata.is_file())
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut staged = builder.tempfile_in(parent)?;
    write_content(staged.as_file_mut())?;
    #[cfg(unix)]
    if let Some(metadata) = &original {
        staged.as_file().set_permissions(metadata.permissions())?;
    }
    staged.as_file().sync_all()?;
    if original.is_none() {
        staged.persist_noclobber(path)?;
    } else {
        replace_existing(path, staged)?;
    }
    Ok(())
}

#[cfg(windows)]
fn replace_existing(path: &Path, staged: tempfile::NamedTempFile) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        ReplaceFileW, SetFileAttributesW, FILE_ATTRIBUTE_NORMAL,
    };

    // ReplaceFile preserves the destination's Windows ACL and named streams.
    let staged = staged.into_temp_path();
    let wide = |value: &Path| {
        value
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>()
    };
    let destination = wide(path);
    let source = wide(&staged);
    // tempfile marks new files temporary; clear that attribute before publication.
    // SAFETY: both paths are live, zero-terminated UTF-16 buffers.
    if unsafe { SetFileAttributesW(source.as_ptr(), FILE_ATTRIBUTE_NORMAL) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let ok = unsafe {
        ReplaceFileW(
            destination.as_ptr(),
            source.as_ptr(),
            std::ptr::null(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn replace_existing(path: &Path, staged: tempfile::NamedTempFile) -> io::Result<()> {
    staged.persist(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn failed_save_keeps_original_bytes_and_success_replaces_them() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("notes.txt");
        write(&path, b"original").unwrap();
        let error = replace_with(&path, |file| {
            file.write_all(b"partial")?;
            Err(io::ErrorKind::WriteZero.into())
        })
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::WriteZero);
        assert_eq!(fs::read(&path).unwrap(), b"original");
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
        write(&path, b"complete").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"complete");
    }
}
