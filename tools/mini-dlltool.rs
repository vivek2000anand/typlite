//! Pure-Rust GNU-compatible COFF import library generator (`dlltool` drop-in)
//! for `x86_64-pc-windows-gnu` `#[link(kind = "raw-dylib")]` builds when MinGW `as.exe` is absent.
//!
//! Emits the exact `h.o` / `sNNNNN.o` / `t.o` COFF `.idata$*` archive format produced by
//! GNU binutils `dlltool`, so GNU `ld` sorts `h < s < t` into valid PE import tables.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::process;

#[derive(Debug)]
struct ExportSym {
    internal_name: String,
    external_name: String,
    ordinal: Option<u16>,
    noname: bool,
    is_data: bool,
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut def_path: Option<String> = None;
    let mut dll_name: Option<String> = None;
    let mut out_lib: Option<String> = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "-d" | "--input-def" => {
                i += 1;
                if i < args.len() {
                    def_path = Some(args[i].clone());
                }
            }
            "-D" | "--dllname" => {
                i += 1;
                if i < args.len() {
                    dll_name = Some(args[i].clone());
                }
            }
            "-l" | "--output-lib" => {
                i += 1;
                if i < args.len() {
                    out_lib = Some(args[i].clone());
                }
            }
            "-m" | "--machine" | "-f" | "--as-flags" | "--temp-prefix" | "-S" | "--as" => {
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }

    let Some(def_path) = def_path else {
        eprintln!("mini-dlltool: missing -d <def>");
        process::exit(1);
    };
    let Some(out_lib) = out_lib else {
        eprintln!("mini-dlltool: missing -l <out.lib>");
        process::exit(1);
    };

    let def_text = match fs::read_to_string(&def_path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("mini-dlltool: failed to read {def_path}: {e}");
            process::exit(1);
        }
    };

    let (parsed_dll, exports) = parse_def(&def_text);
    let dll = dll_name
        .or(parsed_dll)
        .unwrap_or_else(|| "unknown.dll".to_string());

    let lib_bytes = build_gnu_import_lib(&dll, &out_lib, &exports);
    if let Err(e) = fs::write(&out_lib, lib_bytes) {
        eprintln!("mini-dlltool: failed to write {out_lib}: {e}");
        process::exit(1);
    }
}

fn parse_def(text: &str) -> (Option<String>, Vec<ExportSym>) {
    let mut dll: Option<String> = None;
    let mut exports = Vec::new();
    let mut in_exports = false;

    for raw_line in text.lines() {
        let line = raw_line.split(';').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let upper = line.to_ascii_uppercase();
        if upper.starts_with("LIBRARY") {
            let rest = line[7..].trim().trim_matches('"');
            if !rest.is_empty() {
                dll = Some(rest.to_string());
            }
            continue;
        }
        if upper == "EXPORTS" {
            in_exports = true;
            continue;
        }
        if !in_exports {
            continue;
        }

        let tokens: Vec<&str> = line.split_whitespace().collect();
        if tokens.is_empty() {
            continue;
        }

        let mut internal = tokens[0].trim_matches('"').to_string();
        let mut external = internal.clone();
        let mut idx = 1;

        if let Some((lhs, rhs)) = internal.clone().split_once('=') {
            internal = lhs.trim_matches('"').to_string();
            external = rhs.trim_matches('"').to_string();
        } else if idx + 1 < tokens.len() && tokens[idx] == "=" {
            external = tokens[idx + 1].trim_matches('"').to_string();
            idx += 2;
        }

        let mut ordinal = None;
        let mut noname = false;
        let mut is_data = false;

        while idx < tokens.len() {
            let tok = tokens[idx];
            if let Some(rest) = tok.strip_prefix('@') {
                if let Ok(ord) = rest.parse::<u16>() {
                    ordinal = Some(ord);
                }
            } else if tok.eq_ignore_ascii_case("NONAME") {
                noname = true;
            } else if tok.eq_ignore_ascii_case("DATA") {
                is_data = true;
            }
            idx += 1;
        }

        exports.push(ExportSym {
            internal_name: internal,
            external_name: external,
            ordinal,
            noname,
            is_data,
        });
    }

    (dll, exports)
}

fn fnv1a_32(bytes: &[u8]) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for &b in bytes {
        h ^= b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h
}

fn build_gnu_import_lib(dll_name: &str, out_lib: &str, exports: &[ExportSym]) -> Vec<u8> {
    // Unique short prefix per archive so multiple raw-dylib crates never collide on _head_* symbols
    let mut tag_input = Vec::new();
    tag_input.extend_from_slice(dll_name.as_bytes());
    tag_input.push(b'|');
    tag_input.extend_from_slice(out_lib.as_bytes());
    for e in exports {
        tag_input.push(b',');
        tag_input.extend_from_slice(e.internal_name.as_bytes());
    }
    let tag = format!("d{:08x}", fnv1a_32(&tag_input));

    // Member naming MUST sort alphabetically: `<tag>h.o` < `<tag>sNNNNN.o` < `<tag>t.o`
    // because GNU ld PE linker script sorts `.idata$4` and `.idata$5` by member filename!
    let head_sym = format!("_head_{tag}_a");
    let iname_sym = format!("__{tag}_a_iname");

    let mut members: Vec<(String, Vec<u8>, Vec<String>)> = Vec::new();

    // 1. Tail object (`<tag>t.o`)
    let tail_obj = build_tail_obj(dll_name, &iname_sym);
    members.push((format!("{tag}t.o"), tail_obj, vec![iname_sym.clone()]));

    // 2. Head object (`<tag>h.o`)
    let head_obj = build_head_obj(&head_sym, &iname_sym);
    members.push((format!("{tag}h.o"), head_obj, vec![head_sym.clone()]));

    // 3. Per-symbol thunk/import objects (`<tag>s00000.o`, ...)
    for (idx, exp) in exports.iter().enumerate() {
        let sym_obj = build_sym_obj(exp, &head_sym);
        let mut syms = Vec::new();
        if !exp.is_data {
            syms.push(exp.internal_name.clone());
        }
        syms.push(format!("__imp_{}", exp.internal_name));
        members.push((format!("{tag}s{idx:05}.o"), sym_obj, syms));
    }

    build_gnu_archive(&members)
}

struct CoffSection {
    name: [u8; 8],
    data: Vec<u8>,
    relocs: Vec<(u32, u32, u16)>, // (va, sym_idx, type)
    characteristics: u32,
}

struct CoffSym {
    name: String,
    value: u32,
    section: i16,
    storage_class: u8,
}

fn assemble_coff(sections: &[CoffSection], syms: &[CoffSym]) -> Vec<u8> {
    let mut symtab = Vec::with_capacity(syms.len() * 18);
    let mut strtab = 4u32.to_le_bytes().to_vec();

    for sym in syms {
        let bytes = sym.name.as_bytes();
        if bytes.len() <= 8 {
            let mut fixed = [0u8; 8];
            fixed[..bytes.len()].copy_from_slice(bytes);
            symtab.extend_from_slice(&fixed);
        } else {
            let off = strtab.len() as u32;
            strtab.extend_from_slice(bytes);
            strtab.push(0);
            symtab.extend_from_slice(&0u32.to_le_bytes());
            symtab.extend_from_slice(&off.to_le_bytes());
        }
        symtab.extend_from_slice(&sym.value.to_le_bytes());
        symtab.extend_from_slice(&sym.section.to_le_bytes());
        symtab.extend_from_slice(&0u16.to_le_bytes());
        symtab.push(sym.storage_class);
        symtab.push(0u8);
    }
    let strtab_len = strtab.len() as u32;
    strtab[0..4].copy_from_slice(&strtab_len.to_le_bytes());

    let mut cur = 20u32 + (sections.len() as u32) * 40;
    let mut sec_ptrs = Vec::with_capacity(sections.len());
    for s in sections {
        let data_ptr = if s.data.is_empty() { 0 } else { cur };
        cur += s.data.len() as u32;
        let rel_ptr = if s.relocs.is_empty() { 0 } else { cur };
        cur += (s.relocs.len() as u32) * 10;
        sec_ptrs.push((data_ptr, rel_ptr));
    }
    let ptr_symtab = cur;

    let mut obj = Vec::with_capacity(ptr_symtab as usize + symtab.len() + strtab.len());

    // IMAGE_FILE_HEADER
    obj.extend_from_slice(&0x8664u16.to_le_bytes());
    obj.extend_from_slice(&(sections.len() as u16).to_le_bytes());
    obj.extend_from_slice(&0u32.to_le_bytes());
    obj.extend_from_slice(&ptr_symtab.to_le_bytes());
    obj.extend_from_slice(&(syms.len() as u32).to_le_bytes());
    obj.extend_from_slice(&0u16.to_le_bytes());
    obj.extend_from_slice(&0u16.to_le_bytes());

    // IMAGE_SECTION_HEADERs
    for (s, &(data_ptr, rel_ptr)) in sections.iter().zip(sec_ptrs.iter()) {
        obj.extend_from_slice(&s.name);
        obj.extend_from_slice(&0u32.to_le_bytes());
        obj.extend_from_slice(&0u32.to_le_bytes());
        obj.extend_from_slice(&(s.data.len() as u32).to_le_bytes());
        obj.extend_from_slice(&data_ptr.to_le_bytes());
        obj.extend_from_slice(&rel_ptr.to_le_bytes());
        obj.extend_from_slice(&0u32.to_le_bytes());
        obj.extend_from_slice(&(s.relocs.len() as u16).to_le_bytes());
        obj.extend_from_slice(&0u16.to_le_bytes());
        obj.extend_from_slice(&s.characteristics.to_le_bytes());
    }

    // Section raw data + relocations
    for s in sections {
        obj.extend_from_slice(&s.data);
        for &(va, sym_idx, rtype) in &s.relocs {
            obj.extend_from_slice(&va.to_le_bytes());
            obj.extend_from_slice(&sym_idx.to_le_bytes());
            obj.extend_from_slice(&rtype.to_le_bytes());
        }
    }

    obj.extend_from_slice(&symtab);
    obj.extend_from_slice(&strtab);
    obj
}

fn build_tail_obj(dll_name: &str, iname_sym: &str) -> Vec<u8> {
    let mut dll_bytes = dll_name.as_bytes().to_vec();
    dll_bytes.push(0);
    while dll_bytes.len() % 4 != 0 {
        dll_bytes.push(0);
    }

    let sections = vec![
        CoffSection {
            name: *b".idata$4",
            data: vec![0u8; 8],
            relocs: Vec::new(),
            characteristics: 0xC030_0040,
        },
        CoffSection {
            name: *b".idata$5",
            data: vec![0u8; 8],
            relocs: Vec::new(),
            characteristics: 0xC030_0040,
        },
        CoffSection {
            name: *b".idata$7",
            data: dll_bytes,
            relocs: Vec::new(),
            characteristics: 0xC030_0040,
        },
    ];

    let syms = vec![CoffSym {
        name: iname_sym.to_string(),
        value: 0,
        section: 3, // .idata$7
        storage_class: 2, // EXTERNAL
    }];

    assemble_coff(&sections, &syms)
}

fn build_head_obj(head_sym: &str, iname_sym: &str) -> Vec<u8> {
    // Sections: 1=.idata$2, 2=.idata$5, 3=.idata$4
    // Symbols:
    //   0: .idata$4 (static, sec 3)
    //   1: .idata$5 (static, sec 2)
    //   2: _head_<tag>_a (external, sec 1)
    //   3: __<tag>_a_iname (external undefined, sec 0)
    let sections = vec![
        CoffSection {
            name: *b".idata$2",
            data: vec![0u8; 20],
            relocs: vec![
                (0x00, 0, 0x0003), // OriginalFirstThunk -> .idata$4 (ADDR32NB)
                (0x0C, 3, 0x0003), // Name -> __<tag>_a_iname (ADDR32NB)
                (0x10, 1, 0x0003), // FirstThunk -> .idata$5 (ADDR32NB)
            ],
            characteristics: 0xC030_0040,
        },
        CoffSection {
            name: *b".idata$5",
            data: Vec::new(),
            relocs: Vec::new(),
            characteristics: 0xC030_0040,
        },
        CoffSection {
            name: *b".idata$4",
            data: Vec::new(),
            relocs: Vec::new(),
            characteristics: 0xC030_0040,
        },
    ];

    let syms = vec![
        CoffSym {
            name: ".idata$4".to_string(),
            value: 0,
            section: 3,
            storage_class: 3,
        },
        CoffSym {
            name: ".idata$5".to_string(),
            value: 0,
            section: 2,
            storage_class: 3,
        },
        CoffSym {
            name: head_sym.to_string(),
            value: 0,
            section: 1,
            storage_class: 2,
        },
        CoffSym {
            name: iname_sym.to_string(),
            value: 0,
            section: 0,
            storage_class: 2,
        },
    ];

    assemble_coff(&sections, &syms)
}

fn build_sym_obj(exp: &ExportSym, head_sym: &str) -> Vec<u8> {
    let by_ordinal = exp.noname && exp.ordinal.is_some();

    let mut idata6 = Vec::new();
    if !by_ordinal {
        let hint = exp.ordinal.unwrap_or(0);
        idata6.extend_from_slice(&hint.to_le_bytes());
        idata6.extend_from_slice(exp.external_name.as_bytes());
        idata6.push(0);
        if idata6.len() % 2 != 0 {
            idata6.push(0);
        }
    }

    let thunk_entry_bytes = if by_ordinal {
        let ord = exp.ordinal.unwrap_or(0) as u64;
        (0x8000_0000_0000_0000u64 | ord).to_le_bytes().to_vec()
    } else {
        vec![0u8; 8]
    };

    // Sections:
    //   1: .text    (jmp [rip + __imp_sym])
    //   2: .idata$7 (4 bytes -> reloc to _head_<tag>_a)
    //   3: .idata$5 (8 bytes -> IAT entry)
    //   4: .idata$4 (8 bytes -> ILT entry)
    //   5: .idata$6 (hint + name)
    //
    // Symbols:
    //   0: .idata$6 (static, sec 5)
    //   1: __imp_<internal> (external, sec 3)
    //   2: _head_<tag>_a (external undefined, sec 0)
    //   3: <internal> (external, sec 1) -- only when !is_data
    let text_data = if exp.is_data {
        Vec::new()
    } else {
        vec![0xFF, 0x25, 0x00, 0x00, 0x00, 0x00, 0x90, 0x90]
    };
    let text_relocs = if exp.is_data {
        Vec::new()
    } else {
        vec![(0x02, 1, 0x0004)] // IMAGE_REL_AMD64_REL32 -> __imp_<internal>
    };
    let thunk_relocs = if by_ordinal {
        Vec::new()
    } else {
        vec![(0x00, 0, 0x0003)] // IMAGE_REL_AMD64_ADDR32NB -> .idata$6
    };

    let sections = vec![
        CoffSection {
            name: *b".text\0\0\0",
            data: text_data,
            relocs: text_relocs,
            characteristics: 0x6030_0020, // CODE | EXECUTE | READ | ALIGN_4BYTES
        },
        CoffSection {
            name: *b".idata$7",
            data: vec![0u8; 4],
            relocs: vec![(0x00, 2, 0x0003)], // ADDR32NB -> _head_<tag>_a
            characteristics: 0xC030_0040,
        },
        CoffSection {
            name: *b".idata$5",
            data: thunk_entry_bytes.clone(),
            relocs: thunk_relocs.clone(),
            characteristics: 0xC030_0040,
        },
        CoffSection {
            name: *b".idata$4",
            data: thunk_entry_bytes,
            relocs: thunk_relocs,
            characteristics: 0xC030_0040,
        },
        CoffSection {
            name: *b".idata$6",
            data: idata6,
            relocs: Vec::new(),
            characteristics: 0xC020_0040,
        },
    ];

    let mut syms = vec![
        CoffSym {
            name: ".idata$6".to_string(),
            value: 0,
            section: 5,
            storage_class: 3,
        },
        CoffSym {
            name: format!("__imp_{}", exp.internal_name),
            value: 0,
            section: 3,
            storage_class: 2,
        },
        CoffSym {
            name: head_sym.to_string(),
            value: 0,
            section: 0,
            storage_class: 2,
        },
    ];
    if !exp.is_data {
        syms.push(CoffSym {
            name: exp.internal_name.clone(),
            value: 0,
            section: 1,
            storage_class: 2,
        });
    }

    assemble_coff(&sections, &syms)
}

fn push_ar_header(out: &mut Vec<u8>, name: &str, size: usize) {
    let hdr = format!("{name:<16}0           0     0     0       {size:<10}`\n");
    debug_assert_eq!(hdr.len(), 60);
    out.extend_from_slice(hdr.as_bytes());
}

fn build_gnu_archive(members: &[(String, Vec<u8>, Vec<String>)]) -> Vec<u8> {
    let mut longnames = Vec::new();
    let mut member_hdr_names = Vec::with_capacity(members.len());
    for (name, _, _) in members {
        if name.len() <= 15 {
            member_hdr_names.push(format!("{name}/"));
        } else {
            let off = longnames.len();
            longnames.extend_from_slice(name.as_bytes());
            longnames.extend_from_slice(b"/\n");
            member_hdr_names.push(format!("/{off}"));
        }
    }

    let mut sym_map: BTreeMap<String, usize> = BTreeMap::new();
    for (m_idx, (_, _, syms)) in members.iter().enumerate() {
        for s in syms {
            sym_map.insert(s.clone(), m_idx);
        }
    }
    let sym_list: Vec<(String, usize)> = sym_map.into_iter().collect();

    let sym_strings_len: usize = sym_list.iter().map(|(s, _)| s.len() + 1).sum();
    let m1_size = 4 + sym_list.len() * 4 + sym_strings_len;
    let pad2 = |n: usize| (n + 1) & !1;

    let mut cur_offset = 8usize + 60 + pad2(m1_size);
    if !longnames.is_empty() {
        cur_offset += 60 + pad2(longnames.len());
    }

    let mut member_offsets = Vec::with_capacity(members.len());
    for (_, data, _) in members {
        member_offsets.push(cur_offset as u32);
        cur_offset += 60 + pad2(data.len());
    }

    let mut ar = Vec::with_capacity(cur_offset);
    ar.extend_from_slice(b"!<arch>\n");

    // GNU ar symbol table `/` (big-endian offsets)
    push_ar_header(&mut ar, "/", m1_size);
    ar.extend_from_slice(&(sym_list.len() as u32).to_be_bytes());
    for &(_, m_idx) in &sym_list {
        ar.extend_from_slice(&member_offsets[m_idx].to_be_bytes());
    }
    for (s, _) in &sym_list {
        ar.extend_from_slice(s.as_bytes());
        ar.push(0);
    }
    if ar.len() % 2 != 0 {
        ar.push(b'\n');
    }

    if !longnames.is_empty() {
        push_ar_header(&mut ar, "//", longnames.len());
        ar.extend_from_slice(&longnames);
        if ar.len() % 2 != 0 {
            ar.push(b'\n');
        }
    }

    for (idx, (_, data, _)) in members.iter().enumerate() {
        debug_assert_eq!(ar.len() as u32, member_offsets[idx]);
        push_ar_header(&mut ar, &member_hdr_names[idx], data.len());
        ar.extend_from_slice(data);
        if ar.len() % 2 != 0 {
            ar.push(b'\n');
        }
    }

    ar
}
