//! Windows resource embedding (icon + version metadata) for the `gteam` binary.

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../desktop/src-tauri/icons/icon.ico");

    if cfg!(target_os = "windows") {
        #[cfg(windows)]
        {
            let mut resource = winresource::WindowsResource::new();
            resource.set_icon("../desktop/src-tauri/icons/icon.ico");
            resource.set("ProductName", "GTeam");
            resource.set("FileDescription", "GTeam Desktop Client");
            resource.set("OriginalFilename", "gteam.exe");
            if let Err(error) = resource.compile() {
                panic!("failed to embed Windows resources: {error}");
            }
        }
    }
}
