fn main() {
    // Sin esto, cambiar el logo puede dejar el icono antiguo dentro del ejecutable.
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
