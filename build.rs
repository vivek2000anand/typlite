//! Build script for `typlite`:
//! 1. On Windows, compiles `assets/icon.ico` directly into a minimal AMD64 COFF `.rsrc`
//!    object file in pure Rust (zero dependency on external `windres.exe` / `rc.exe`)
//!    so `typlite.exe` displays a crisp multi-resolution icon in Explorer and Taskbar.
//! 2. On `windows-gnu`, locates `WebView2Loader.dll` produced by `webview2-com-sys`
//!    and copies it alongside the final executable in `target/<profile>/` so `cargo run`
//!    and release runs work immediately with no missing-DLL errors.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=assets/icon.ico");
    println!("cargo:rerun-if-changed=assets/icon.png");
    println!("cargo:rerun-if-changed=assets/icon.svg");
    println!("cargo:rerun-if-changed=web/index.html");
    println!("cargo:rerun-if-changed=web/style.css");
    println!("cargo:rerun-if-changed=web/editor.js");
    println!("cargo:rerun-if-changed=web/markdown_editor.js");
    println!("cargo:rerun-if-changed=web/app.js");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    let has_desktop = env::var_os("CARGO_FEATURE_DESKTOP").is_some();

    if target_os == "windows" && target_arch == "x86_64" {
        if let Err(err) = embed_windows_icon() {
            println!("cargo:warning=Could not embed Windows icon resource: {err}");
        }
        if target_env == "gnu" && has_desktop {
            copy_webview2_loader_dll();
        }
    }
}

/// Parse a standard Windows `.ico` file and emit an AMD64 COFF `.o` containing
/// a `.rsrc` section with `RT_ICON` (3) and `RT_GROUP_ICON` (14).
fn embed_windows_icon() -> Result<(), Box<dyn std::error::Error>> {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR")?);
    let ico_path = manifest_dir.join("assets").join("icon.ico");
    let ico = fs::read(&ico_path)?;
    if ico.len() < 6 {
        return Err("icon.ico too small".into());
    }
    let reserved = u16::from_le_bytes([ico[0], ico[1]]);
    let ico_type = u16::from_le_bytes([ico[2], ico[3]]);
    let count = u16::from_le_bytes([ico[4], ico[5]]) as usize;
    if reserved != 0 || ico_type != 1 || count == 0 {
        return Err("invalid ICO header".into());
    }

    struct IconFrame {
        header12: [u8; 12],
        data: Vec<u8>,
    }

    let mut frames = Vec::with_capacity(count);
    for i in 0..count {
        let off = 6 + i * 16;
        if off + 16 > ico.len() {
            return Err("truncated ICO directory".into());
        }
        let mut header12 = [0u8; 12];
        header12.copy_from_slice(&ico[off..off + 12]);
        let size = u32::from_le_bytes([ico[off + 8], ico[off + 9], ico[off + 10], ico[off + 11]]) as usize;
        let img_off = u32::from_le_bytes([ico[off + 12], ico[off + 13], ico[off + 14], ico[off + 15]]) as usize;
        if img_off + size > ico.len() {
            return Err("truncated ICO image blob".into());
        }
        frames.push(IconFrame {
            header12,
            data: ico[img_off..img_off + size].to_vec(),
        });
    }

    // Build RT_GROUP_ICON payload: GRPICONDIR (6 bytes) + count * GRPICONDIRENTRY (14 bytes)
    let mut group_blob = Vec::with_capacity(6 + frames.len() * 14);
    group_blob.extend_from_slice(&0u16.to_le_bytes());
    group_blob.extend_from_slice(&1u16.to_le_bytes());
    group_blob.extend_from_slice(&(frames.len() as u16).to_le_bytes());
    for (idx, frame) in frames.iter().enumerate() {
        group_blob.extend_from_slice(&frame.header12);
        group_blob.extend_from_slice(&((idx + 1) as u16).to_le_bytes());
    }

    // Lay out `.rsrc` section:
    //   Root dir (RT_ICON=3, RT_GROUP_ICON=14)
    //   L2 dir for RT_ICON (IDs 1..=N)
    //   L2 dir for RT_GROUP_ICON (ID 1)
    //   N x L3 lang dirs for RT_ICON (lang 0x0409)
    //   1 x L3 lang dir for RT_GROUP_ICON (lang 0x0409)
    //   (N + 1) x IMAGE_RESOURCE_DATA_ENTRY (16 bytes each)
    //   4-byte aligned raw blobs
    let n = frames.len();
    let dir_size = |entries: usize| 16 + entries * 8;

    let off_root = 0usize;
    let off_l2_icon = off_root + dir_size(2);
    let off_l2_group = off_l2_icon + dir_size(n);
    let off_l3_icons = off_l2_group + dir_size(1);
    let off_l3_group = off_l3_icons + n * dir_size(1);
    let off_data_entries = off_l3_group + dir_size(1);
    let off_blobs_start = off_data_entries + (n + 1) * 16;

    let mut rsrc = Vec::new();

    let push_dir = |buf: &mut Vec<u8>, entries: &[(u32, u32)]| {
        // IMAGE_RESOURCE_DIRECTORY (16 bytes)
        buf.extend_from_slice(&0u32.to_le_bytes()); // Characteristics
        buf.extend_from_slice(&0u32.to_le_bytes()); // TimeDateStamp
        buf.extend_from_slice(&0u16.to_le_bytes()); // MajorVersion
        buf.extend_from_slice(&0u16.to_le_bytes()); // MinorVersion
        buf.extend_from_slice(&0u16.to_le_bytes()); // NumberOfNamedEntries
        buf.extend_from_slice(&(entries.len() as u16).to_le_bytes()); // NumberOfIdEntries
        for &(id, target) in entries {
            buf.extend_from_slice(&id.to_le_bytes());
            buf.extend_from_slice(&target.to_le_bytes());
        }
    };

    const SUBDIR_FLAG: u32 = 0x8000_0000;
    const LANG_EN_US: u32 = 0x0409;

    // Root directory (sorted ascending by ID: 3, then 14)
    push_dir(
        &mut rsrc,
        &[
            (3, SUBDIR_FLAG | off_l2_icon as u32),
            (14, SUBDIR_FLAG | off_l2_group as u32),
        ],
    );
    debug_assert_eq!(rsrc.len(), off_l2_icon);

    // L2 RT_ICON directory
    let l2_icon_entries: Vec<(u32, u32)> = (0..n)
        .map(|i| ((i + 1) as u32, SUBDIR_FLAG | (off_l3_icons + i * dir_size(1)) as u32))
        .collect();
    push_dir(&mut rsrc, &l2_icon_entries);
    debug_assert_eq!(rsrc.len(), off_l2_group);

    // L2 RT_GROUP_ICON directory
    push_dir(&mut rsrc, &[(1, SUBDIR_FLAG | off_l3_group as u32)]);
    debug_assert_eq!(rsrc.len(), off_l3_icons);

    // L3 directories for each RT_ICON
    for i in 0..n {
        let entry_off = (off_data_entries + i * 16) as u32;
        push_dir(&mut rsrc, &[(LANG_EN_US, entry_off)]);
    }
    debug_assert_eq!(rsrc.len(), off_l3_group);

    // L3 directory for RT_GROUP_ICON
    let group_entry_off = (off_data_entries + n * 16) as u32;
    push_dir(&mut rsrc, &[(LANG_EN_US, group_entry_off)]);
    debug_assert_eq!(rsrc.len(), off_data_entries);

    // Compute aligned offsets for each blob
    let mut blob_offsets = Vec::with_capacity(n + 1);
    let mut cur = off_blobs_start;
    for frame in &frames {
        cur = (cur + 3) & !3;
        blob_offsets.push((cur, frame.data.len()));
        cur += frame.data.len();
    }
    cur = (cur + 3) & !3;
    blob_offsets.push((cur, group_blob.len()));

    // Write IMAGE_RESOURCE_DATA_ENTRY records and record relocations for OffsetToData
    let mut reloc_offsets = Vec::with_capacity(n + 1);
    for &(blob_off, blob_len) in &blob_offsets {
        reloc_offsets.push(rsrc.len() as u32);
        rsrc.extend_from_slice(&(blob_off as u32).to_le_bytes()); // OffsetToData (relocated via ADDR32NB)
        rsrc.extend_from_slice(&(blob_len as u32).to_le_bytes()); // Size
        rsrc.extend_from_slice(&0u32.to_le_bytes()); // CodePage
        rsrc.extend_from_slice(&0u32.to_le_bytes()); // Reserved
    }
    debug_assert_eq!(rsrc.len(), off_blobs_start);

    // Write aligned data blobs
    for frame in &frames {
        while rsrc.len() % 4 != 0 {
            rsrc.push(0);
        }
        rsrc.extend_from_slice(&frame.data);
    }
    while rsrc.len() % 4 != 0 {
        rsrc.push(0);
    }
    rsrc.extend_from_slice(&group_blob);
    while rsrc.len() % 4 != 0 {
        rsrc.push(0);
    }

    // Wrap `.rsrc` in a minimal AMD64 COFF object file
    let ptr_raw_data = 20u32 + 40u32;
    let ptr_relocs = ptr_raw_data + rsrc.len() as u32;
    let num_relocs = reloc_offsets.len() as u16;
    let ptr_symtab = ptr_relocs + (reloc_offsets.len() as u32) * 10;

    let mut obj = Vec::with_capacity(ptr_symtab as usize + 18 + 4);

    // IMAGE_FILE_HEADER (20 bytes)
    obj.extend_from_slice(&0x8664u16.to_le_bytes()); // Machine = IMAGE_FILE_MACHINE_AMD64
    obj.extend_from_slice(&1u16.to_le_bytes()); // NumberOfSections
    obj.extend_from_slice(&0u32.to_le_bytes()); // TimeDateStamp
    obj.extend_from_slice(&ptr_symtab.to_le_bytes()); // PointerToSymbolTable
    obj.extend_from_slice(&1u32.to_le_bytes()); // NumberOfSymbols
    obj.extend_from_slice(&0u16.to_le_bytes()); // SizeOfOptionalHeader
    obj.extend_from_slice(&0u16.to_le_bytes()); // Characteristics

    // IMAGE_SECTION_HEADER (40 bytes)
    obj.extend_from_slice(b".rsrc\0\0\0");
    obj.extend_from_slice(&0u32.to_le_bytes()); // VirtualSize
    obj.extend_from_slice(&0u32.to_le_bytes()); // VirtualAddress
    obj.extend_from_slice(&(rsrc.len() as u32).to_le_bytes()); // SizeOfRawData
    obj.extend_from_slice(&ptr_raw_data.to_le_bytes()); // PointerToRawData
    obj.extend_from_slice(&ptr_relocs.to_le_bytes()); // PointerToRelocations
    obj.extend_from_slice(&0u32.to_le_bytes()); // PointerToLinenumbers
    obj.extend_from_slice(&num_relocs.to_le_bytes()); // NumberOfRelocations
    obj.extend_from_slice(&0u16.to_le_bytes()); // NumberOfLinenumbers
    obj.extend_from_slice(&0x4030_0040u32.to_le_bytes()); // INITIALIZED_DATA | MEM_READ | ALIGN_4BYTES

    // Section data
    obj.extend_from_slice(&rsrc);

    // Relocations (IMAGE_REL_AMD64_ADDR32NB = 0x0003 against symbol 0 `.rsrc`)
    for va in reloc_offsets {
        obj.extend_from_slice(&va.to_le_bytes());
        obj.extend_from_slice(&0u32.to_le_bytes()); // SymbolTableIndex = 0
        obj.extend_from_slice(&0x0003u16.to_le_bytes()); // IMAGE_REL_AMD64_ADDR32NB
    }

    // Symbol table: 1 static section symbol for `.rsrc` (18 bytes)
    obj.extend_from_slice(b".rsrc\0\0\0");
    obj.extend_from_slice(&0u32.to_le_bytes()); // Value
    obj.extend_from_slice(&1i16.to_le_bytes()); // SectionNumber (1-based)
    obj.extend_from_slice(&0u16.to_le_bytes()); // Type
    obj.push(3u8); // StorageClass = IMAGE_SYM_CLASS_STATIC
    obj.push(0u8); // NumberOfAuxSymbols

    // Empty string table (4 bytes)
    obj.extend_from_slice(&4u32.to_le_bytes());

    let out_dir = PathBuf::from(env::var("OUT_DIR")?);
    let obj_path = out_dir.join("typlite_icon.o");
    fs::write(&obj_path, obj)?;
    println!("cargo:rustc-link-arg={}", obj_path.display());
    Ok(())
}

/// On `windows-gnu`, `webview2-com-sys` dynamically links `WebView2Loader.dll`.
/// Copy the prebuilt x64 DLL next to the target binary so running the `.exe` works directly.
fn copy_webview2_loader_dll() {
    let Ok(out_dir) = env::var("OUT_DIR") else {
        return;
    };
    let out_path = PathBuf::from(&out_dir);
    // OUT_DIR is typically: target/<profile>/build/<crate>-<hash>/out
    let Some(build_dir) = out_path.parent().and_then(Path::parent) else {
        return;
    };
    let Some(profile_dir) = build_dir.parent() else {
        return;
    };

    let Ok(entries) = fs::read_dir(build_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with("webview2-com-sys-") {
            let candidate = entry.path().join("out").join("x64").join("WebView2Loader.dll");
            if candidate.is_file() {
                let dest = profile_dir.join("WebView2Loader.dll");
                let _ = fs::copy(&candidate, &dest);
                let deps_dir = profile_dir.join("deps");
                if deps_dir.is_dir() {
                    let _ = fs::copy(&candidate, deps_dir.join("WebView2Loader.dll"));
                }
                break;
            }
        }
    }
}
