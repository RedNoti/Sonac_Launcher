use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};

fn benchmark_directory() -> Result<PathBuf, String> {
    std::env::var_os("SONAC_BENCHMARK_WORK")
        .map(PathBuf::from)
        .ok_or_else(|| "Benchmark mode is disabled".into())
}

#[tauri::command]
pub fn benchmark_list(folder: &str) -> Result<Vec<Value>, String> {
    benchmark_directory()?;
    if folder != "/Benchmark" {
        return Ok(Vec::new());
    }
    Ok((0..1500)
        .map(|index| {
            let name = format!("자료 {:04}.pdf", index + 1);
            json!({
                "name": name,
                "path": format!("/Benchmark/{name}"),
                "directory": false,
                "size": 1048576 + index
            })
        })
        .collect())
}

#[tauri::command]
pub fn benchmark_report(report: Value) -> Result<(), String> {
    benchmark_directory()?;
    println!("SONAC_BENCHMARK {report}");
    Ok(())
}

#[tauri::command]
pub async fn benchmark_copy() -> Result<Value, String> {
    let target = benchmark_directory()?.join("tauri-copy.part");
    tauri::async_runtime::spawn_blocking(move || {
        let start = Instant::now();
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)?;
        let chunk = vec![42u8; 256 * 1024];
        let copied = (|| -> io::Result<()> {
            for _ in 0..256 {
                file.write_all(&chunk)?;
                thread::sleep(Duration::from_millis(10));
            }
            Ok(())
        })();
        drop(file);
        let removed = fs::remove_file(target);
        copied?;
        removed?;
        Ok::<_, io::Error>(json!({
            "bytes": chunk.len() * 256,
            "elapsedMs": start.elapsed().as_millis()
        }))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}
