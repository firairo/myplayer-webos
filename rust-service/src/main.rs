mod config;
mod http;
mod media;
mod optical;
mod system;

use crate::config::Config;
use crate::http::{build_router, AppState};
use crate::optical::run_optical_daemon;
use crate::system::{cleanup_system_memory, get_available_mem_mb, stop_cbox};
use std::net::SocketAddr;
use std::time::Duration;
use tokio::net::TcpListener;

#[tokio::main]
async fn main() {
    let config = Config::from_env();
    let port = config.port;
    let enable_optical = config.enable_optical_daemon;
    let enable_mem = config.enable_mem_monitor;
    let enable_cleanup = config.enable_cleanup_on_start;
    let optical_dev = config.optical_dev.clone();
    let optical_mount = config.optical_mount_dir.clone();

    let state = AppState::new(config);

    if enable_optical {
        tokio::spawn(run_optical_daemon(optical_dev, optical_mount));
    }

    if enable_mem {
        let mem_state = state.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                stop_cbox();
                let avail = get_available_mem_mb();
                if avail > 0 && avail < 30 {
                    eprintln!("[mem] КРИТИЧНО: доступно {}МБ < 30МБ — останавливаем ffmpeg", avail);
                    mem_state.kill_active_ffmpeg();
                }
            }
        });
    }

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = TcpListener::bind(addr)
        .await
        .unwrap_or_else(|e| panic!("Failed to bind {}: {}", addr, e));

    println!("MyPlayer Rust service listening on http://{}", addr);
    if enable_cleanup {
        tokio::task::spawn_blocking(cleanup_system_memory);
    }

    let app = build_router(state.clone());
    let shutdown_state = state.clone();
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            shutdown_state.kill_active_ffmpeg();
        })
        .await
        .expect("server error");
}

#[cfg(test)]
mod tests {
    use super::media::*;

    #[test]
    fn test_is_path_allowed() {
        let roots = vec!["/tmp/usb".to_string()];
        assert!(!is_path_allowed("", &roots));
        assert!(is_path_allowed("http://example.com/a.m3u8", &roots));
        assert!(is_path_allowed("https://example.com/a.mp4", &roots));
        assert!(is_path_allowed("/tmp/usb/cdrom/disc/movie.mp4", &roots));
        assert!(is_path_allowed("/tmp/sub.vtt", &roots));
        assert!(!is_path_allowed("/tmp/usb/../../etc/passwd", &roots));
        assert!(!is_path_allowed("/etc/passwd", &roots));
    }

    #[test]
    fn test_mime_for() {
        assert_eq!(mime_for(".mp4"), "video/mp4");
        assert_eq!(mime_for(".m2ts"), "video/mp2t");
        assert_eq!(mime_for(".ts"), "video/mp2t");
        assert_eq!(mime_for(".mkv"), "video/x-matroska");
        assert_eq!(mime_for(".vtt"), "text/vtt; charset=utf-8");
        assert_eq!(mime_for(".avi"), "application/octet-stream");
    }

    #[test]
    fn test_build_plan_av1_and_hevc() {
        let av1 = ProbeResult {
            duration: 100.0,
            has_video: true,
            has_audio: true,
            v_index: Some(0),
            a_index: Some(1),
            vcodec: Some("av1".into()),
            acodec: Some("dts".into()),
            channels: 8,
            pix_fmt: Some("yuv420p10le".into()),
            color_transfer: Some("bt709".into()),
            width: Some(3840),
            container: ContainerInfo {
                format: Some("matroska".into()),
                size: None,
                bitrate: None,
            },
            streams: vec![],
            direct: None,
            plan: None,
            warning: None,
        };
        let plan = build_plan("/tmp/usb/movie.mkv", Some(&av1), 10.0, None);
        assert_eq!(plan.content_type, "video/mp4");
        assert!(plan.args.contains(&"-c:v".to_string()));
        assert!(plan.args.contains(&"copy".to_string()));
        assert!(!plan.args.contains(&"libx264".to_string()));
        assert!(plan.args.contains(&"frag_keyframe+empty_moov+default_base_moof".to_string()));
    }
}
