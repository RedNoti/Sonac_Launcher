fn main() {
    println!("cargo:rerun-if-changed=resources/firebase-public.json");
    let input = std::fs::read("resources/firebase-public.json").unwrap_or_default();
    let mut public = serde_json::json!({});
    if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&input) {
        for key in ["apiKey", "authDomain", "projectId", "storageBucket", "messagingSenderId", "appId"] {
            if value[key].is_string() { public[key] = value[key].clone(); }
        }
    }
    println!("cargo:rustc-env=SONAC_FIREBASE_PUBLIC={}", public);
    println!("cargo:rerun-if-changed=../package.json");
    if let Ok(bytes) = std::fs::read("../package.json") {
        if let Ok(package) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            if let Some(version) = package["releaseVersion"].as_str() {
                println!("cargo:rustc-env=SONAC_RELEASE_VERSION={}", version);
            }
        }
    }
    tauri_build::build();
}
