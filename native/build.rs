fn main() {
    println!("cargo:rerun-if-changed=build.rs");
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
