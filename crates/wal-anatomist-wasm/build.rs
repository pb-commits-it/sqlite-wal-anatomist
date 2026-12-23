use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

const SQLITE_DEFINES: &[&str] = &[
    "-DSQLITE_OS_OTHER=1",
    "-DSQLITE_THREADSAFE=0",
    "-DSQLITE_OMIT_LOAD_EXTENSION=1",
    "-DSQLITE_ENABLE_DBSTAT_VTAB=1",
    "-DSQLITE_DQS=0",
    "-DSQLITE_MAX_ATTACHED=0",
    "-DSQLITE_OMIT_DEPRECATED=1",
    "-DSQLITE_OMIT_UTF16=1",
    "-DSQLITE_OMIT_SHARED_CACHE=1",
    "-DSQLITE_OMIT_DECLTYPE=1",
    "-DSQLITE_OMIT_COMPLETE=1",
    "-DSQLITE_OMIT_TCL_VARIABLE=1",
    "-DSQLITE_OMIT_TRACE=1",
    "-DSQLITE_DEFAULT_WAL_SYNCHRONOUS=2",
    "-DSQLITE_DEFAULT_MEMSTATUS=1",
];

fn run_cmd(cmd: &mut Command, label: &str) {
    let status = cmd
        .status()
        .unwrap_or_else(|e| panic!("failed to spawn {label}: {e}"));
    assert!(status.success(), "{label} failed with status {status}");
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let repo_root = manifest_dir.parent().unwrap().parent().unwrap();
    let csrc = repo_root.join("csrc");
    let sqlite_dir = env::var("ANATOMIST_SQLITE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| repo_root.join(".toolchain/sqlite3"));
    assert!(
        sqlite_dir.join("sqlite3.c").is_file() && sqlite_dir.join("sqlite3.h").is_file(),
        "SQLite 3.49.2 amalgamation missing in {}; run ./scripts/install_toolchain.sh sqlite",
        sqlite_dir.display()
    );
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap();

    for f in [
        "anatomist_vfs.h",
        "anatomist_arena.c",
        "anatomist_vfs.c",
        "anatomist_query.c",
        "anatomist_runtime.c",
    ] {
        println!("cargo:rerun-if-changed={}", csrc.join(f).display());
    }
    println!(
        "cargo:rerun-if-changed={}",
        sqlite_dir.join("sqlite3.c").display()
    );
    println!(
        "cargo:rerun-if-changed={}",
        sqlite_dir.join("sqlite3.h").display()
    );
    println!(
        "cargo:rerun-if-changed={}",
        csrc.join("SQLITE_SHA256.txt").display()
    );
    println!("cargo:rerun-if-env-changed=ANATOMIST_WASI_SDK");
    println!("cargo:rerun-if-env-changed=ANATOMIST_SQLITE_DIR");

    let manifest = csrc.join("SQLITE_SHA256.txt");
    let mut sha_cmd = Command::new("sha256sum");
    sha_cmd
        .current_dir(&sqlite_dir)
        .args(["--strict", "-c"])
        .arg(&manifest);
    match sha_cmd.status() {
        Ok(status) => assert!(
            status.success(),
            "verify SQLite SHA-256 manifest failed with status {status}"
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut shasum_cmd = Command::new("shasum");
            shasum_cmd
                .current_dir(&sqlite_dir)
                .args(["-a", "256", "-c"])
                .arg(&manifest);
            run_cmd(&mut shasum_cmd, "verify SQLite SHA-256 manifest (shasum)");
        }
        Err(e) => panic!("failed to spawn sha256sum: {e}"),
    }

    let (cc, ar, extra_flags): (PathBuf, PathBuf, Vec<String>) = if target_arch == "wasm32" {
        let sdk = env::var("ANATOMIST_WASI_SDK")
            .map(PathBuf::from)
            .unwrap_or_else(|_| repo_root.join(".toolchain/wasi-sdk"));
        let sysroot = sdk.join("share/wasi-sysroot");
        assert!(
            sdk.join("bin/clang").is_file(),
            "wasi-sdk not found at {}; run ./scripts/install_toolchain.sh wasm",
            sdk.display()
        );
        (
            sdk.join("bin/clang"),
            sdk.join("bin/llvm-ar"),
            vec![
                "--target=wasm32-wasip1".into(),
                format!("--sysroot={}", sysroot.display()),
                "-Oz".into(),
                "-ffunction-sections".into(),
                "-fdata-sections".into(),
            ],
        )
    } else {
        (
            PathBuf::from(env::var("CC").unwrap_or_else(|_| "cc".into())),
            PathBuf::from(env::var("AR").unwrap_or_else(|_| "ar".into())),
            vec!["-O2".into(), "-fPIC".into()],
        )
    };

    let sources = [
        (sqlite_dir.join("sqlite3.c"), "sqlite3.o", false),
        (csrc.join("anatomist_arena.c"), "anatomist_arena.o", true),
        (csrc.join("anatomist_vfs.c"), "anatomist_vfs.o", true),
        (csrc.join("anatomist_query.c"), "anatomist_query.o", true),
        (
            csrc.join("anatomist_runtime.c"),
            "anatomist_runtime.o",
            true,
        ),
    ];

    let mut objs = Vec::new();
    for (src_path, obj, strict) in sources {
        let obj_path = out_dir.join(obj);
        let mut cmd = Command::new(&cc);
        cmd.arg("-c")
            .arg(&src_path)
            .arg("-o")
            .arg(&obj_path)
            .arg(format!("-I{}", csrc.display()))
            .arg(format!("-I{}", sqlite_dir.display()))
            .args(&extra_flags)
            .args(SQLITE_DEFINES);
        if strict {
            cmd.args(["-Wall", "-Wextra", "-Werror"]);
        } else {
            cmd.arg("-w");
        }
        run_cmd(&mut cmd, obj);
        objs.push(obj_path);
    }

    let archive = out_dir.join("libsqlite3_anatomist.a");
    if Path::new(&archive).exists() {
        let _ = std::fs::remove_file(&archive);
    }
    let mut ar_cmd = Command::new(&ar);
    ar_cmd.arg("rcs").arg(&archive).args(&objs);
    run_cmd(&mut ar_cmd, "archive libsqlite3_anatomist.a");

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=sqlite3_anatomist");
}
