fn main() {
    let target = std::env::var("TARGET").unwrap_or_else(|_| "unknown".into());
    println!("cargo:rustc-env=GTEAM_TARGET_TRIPLE={target}");
    // bundle-cred-helper builds this package's gteam-cred bin. tauri_build would
    // require binaries/gteam-cred-<triple> to already exist, so skip it here.
    if std::env::var("GTEAM_SKIP_TAURI_BUILD").ok().as_deref() == Some("1") {
        return;
    }
    tauri_build::build()
}
