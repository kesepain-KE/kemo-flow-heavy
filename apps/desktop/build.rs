fn main() {
    println!("cargo:rerun-if-env-changed=KEMO_BUNDLED_GATEWAY_SHA256");
    tauri_build::build()
}
