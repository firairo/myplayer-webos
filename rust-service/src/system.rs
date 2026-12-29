use std::fs;
use std::process::Command;

pub fn get_available_mem_mb() -> u64 {
    if let Ok(meminfo) = fs::read_to_string("/proc/meminfo") {
        for line in meminfo.lines() {
            if let Some(rest) = line.strip_prefix("MemAvailable:") {
                if let Some(kb_str) = rest.split_whitespace().next() {
                    if let Ok(kb) = kb_str.parse::<u64>() {
                        return (kb + 512) / 1024;
                    }
                }
            }
        }
    }
    0
}

pub fn get_total_mem_mb() -> u64 {
    if let Ok(meminfo) = fs::read_to_string("/proc/meminfo") {
        for line in meminfo.lines() {
            if let Some(rest) = line.strip_prefix("MemTotal:") {
                if let Some(kb_str) = rest.split_whitespace().next() {
                    if let Ok(kb) = kb_str.parse::<u64>() {
                        return (kb + 512) / 1024;
                    }
                }
            }
        }
    }
    0
}

pub fn get_loadavg() -> Vec<String> {
    if let Ok(s) = fs::read_to_string("/proc/loadavg") {
        let parts: Vec<String> = s
            .split_whitespace()
            .take(3)
            .filter_map(|p| p.parse::<f64>().ok().map(|v| format!("{:.2}", v)))
            .collect();
        if parts.len() == 3 {
            return parts;
        }
    }
    vec!["0.00".into(), "0.00".into(), "0.00".into()]
}

pub fn cpu_count() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
}

pub fn nice_available() -> bool {
    Command::new("sh")
        .args(["-c", "command -v nice"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

pub fn ffmpeg_version(ffmpeg_path: &str) -> String {
    Command::new(ffmpeg_path)
        .arg("-version")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .next()
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| "n/a".to_string())
}

pub fn stop_cbox() {
    let _ = Command::new("killall").args(["-STOP", "cbox"]).output();
}

pub fn cleanup_system_memory() {
    let apps = [
        "youtube.leanback.v4",
        "com.webos.app.browser",
        "com.netflix.ninja",
        "amazon",
        "ivi",
    ];
    for app_id in apps {
        let payload = format!(r#"{{"id":"{}"}}"#, app_id);
        let _ = Command::new("luna-send")
            .args(["-n", "1", "luna://com.webos.applicationManager/closeByAppId", &payload])
            .spawn();
    }
    stop_cbox();
    let _ = fs::write("/proc/sys/vm/drop_caches", "3");
    println!("[cleanup] Память очищена, cbox приостановлен, фоновые приложения закрыты");
}
