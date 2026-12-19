use std::process::Command;

fn main() {
    // Keep Node and mesh generation on the build machine.
    println!("cargo:rerun-if-changed=../../src/banana.ts");
    let status = Command::new("node")
        .args([
            "--input-type=module",
            "-e",
            r#"
        import {bananaMesh} from "../../src/banana.ts";
        import {writeFileSync} from "node:fs";
        const {vertices,indices,mass,low,high}=bananaMesh();
        const out=process.env.OUT_DIR;
        for (const [name,data] of Object.entries({vertices,indices,mass}))
            writeFileSync(out+"/"+name,data);
        writeFileSync(out+"/bounds",JSON.stringify([low,high]));
    "#,
        ])
        .status()
        .expect("Node.js 24 is required to build the scale reference");
    assert!(status.success());
}
