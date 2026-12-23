fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let apply = std::env::args().nth(1).as_deref() == Some("--apply");
    impeller_ai_lib::run_d1_import(std::io::stdin().lock(), apply)
}
