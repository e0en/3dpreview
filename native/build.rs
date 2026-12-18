fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    scene_layout();
    #[cfg(feature = "step")]
    if std::env::var("CARGO_CFG_TARGET_ARCH").unwrap() != "wasm32" {
        println!("cargo:rerun-if-changed=src/step.cpp");
        println!("cargo:rerun-if-env-changed=OCCT_INCLUDE");
        cc::Build::new()
            .cpp(true)
            .std("c++17")
            .include(
                std::env::var("OCCT_INCLUDE").unwrap_or_else(|_| "/usr/include/opencascade".into()),
            )
            .file("src/step.cpp")
            .compile("step");
        for lib in [
            "TKDESTEP",
            "TKXSBase",
            "TKMesh",
            "TKBRep",
            "TKTopAlgo",
            "TKMath",
            "TKernel",
        ] {
            println!("cargo:rustc-link-lib={lib}");
        }
    }
}

// Keep WGSL field names in the shared JSON. Offsets and strides count f32 slots.
fn scene_layout() {
    println!("cargo:rerun-if-changed=../src/sceneLayout.json");
    let layouts: std::collections::BTreeMap<String, std::collections::BTreeMap<String, usize>> =
        serde_json::from_str(include_str!("../src/sceneLayout.json")).unwrap();
    let mut code = String::new();
    for (name, fields) in layouts {
        code.push_str(&format!("pub mod {} {{\n", name.to_ascii_lowercase()));
        for (field, value) in fields {
            let mut key = String::new();
            let mut previous_lower = false;
            for c in field.chars() {
                if c.is_ascii_uppercase() && previous_lower {
                    key.push('_');
                }
                key.push(c.to_ascii_uppercase());
                previous_lower = c.is_ascii_lowercase();
            }
            code.push_str(&format!("pub const {key}: usize = {value};\n"));
        }
        code.push_str("}\n");
    }
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::write(out.join("scene_layout.rs"), code).unwrap();
}
