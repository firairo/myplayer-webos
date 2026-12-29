use crate::config::Config;
use crate::media::{
    build_plan, ext_lowercase, find_usb_mount_points, is_direct_ext, is_direct_playable,
    is_native_audio_codec, is_path_allowed, mime_for, probe_file, safe_readdir,
    FORCE_REENCODE_HIGH_BIT_DEPTH, TRANSCODE_MAX_WIDTH,
};
use crate::system::{
    cleanup_system_memory, cpu_count, ffmpeg_version, get_available_mem_mb, get_loadavg,
    get_total_mem_mb, nice_available,
};
use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::StreamExt;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::SeekFrom;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::process::{Child, Command};
use tokio_util::io::ReaderStream;

#[derive(Clone, Debug, Serialize)]
pub struct FfmpegDebugState {
    pub kind: String,
    pub path: Option<String>,
    pub cmd: String,
    pub pid: Option<u32>,
    pub nice: bool,
    #[serde(rename = "startedAt")]
    pub started_at_ms: u128,
    #[serde(rename = "bytesSent")]
    pub bytes_sent: u64,
    pub running: bool,
    #[serde(rename = "exitCode")]
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    #[serde(rename = "closedByClient")]
    pub closed_by_client: bool,
    pub error: Option<String>,
    #[serde(rename = "stderrTail")]
    pub stderr_tail: String,
    #[serde(rename = "currentSec")]
    pub current_sec: f64,
}

#[derive(Clone, Debug, Serialize)]
pub struct DirectDebugState {
    pub path: String,
    #[serde(rename = "contentType")]
    pub content_type: String,
    pub size: u64,
    #[serde(rename = "lastRange")]
    pub last_range: Option<String>,
    pub at: u128,
}

pub struct AppState {
    pub config: Config,
    pub started_at: Instant,
    pub nice: bool,
    pub ffmpeg_ver: String,
    pub active_pid: Mutex<Option<u32>>,
    pub ffmpeg_debug: Mutex<Option<FfmpegDebugState>>,
    pub direct_debug: Mutex<Option<DirectDebugState>>,
    pub ffmpeg_started_instant: Mutex<Option<Instant>>,
}

impl AppState {
    pub fn new(config: Config) -> Arc<Self> {
        let nice = nice_available();
        let ffmpeg_ver = ffmpeg_version(&config.ffmpeg_path);
        Arc::new(Self {
            config,
            started_at: Instant::now(),
            nice,
            ffmpeg_ver,
            active_pid: Mutex::new(None),
            ffmpeg_debug: Mutex::new(None),
            direct_debug: Mutex::new(None),
            ffmpeg_started_instant: Mutex::new(None),
        })
    }

    pub fn kill_active_ffmpeg(&self) {
        if let Ok(mut pid_guard) = self.active_pid.lock() {
            if let Some(pid) = pid_guard.take() {
                unsafe {
                    libc::kill(pid as libc::pid_t, libc::SIGKILL);
                }
            }
        }
        if let Ok(mut dbg) = self.ffmpeg_debug.lock() {
            if let Some(ref mut st) = *dbg {
                st.running = false;
            }
        }
        let _ = std::process::Command::new("killall")
            .args(["-9", "ffmpeg"])
            .output();
    }
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn ffmpeg_exists(path: &str) -> bool {
    Path::new(path).exists()
}

fn ffprobe_exists(path: &str) -> bool {
    Path::new(path).exists()
}

async fn cors_middleware(req: Request<Body>, next: Next) -> Response {
    let is_options = req.method() == Method::OPTIONS;
    let mut res = if is_options {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };

    let headers = res.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Range"),
    );
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("Content-Range, Accept-Ranges, Content-Length"),
    );
    res
}

fn json_resp(status: StatusCode, val: Value) -> Response {
    (
        status,
        [(header::CACHE_CONTROL, "no-store")],
        Json(val),
    )
        .into_response()
}

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/eject", get(handle_eject))
        .route("/listDir", get(handle_list_dir))
        .route("/kill", get(handle_kill))
        .route("/cleanup", get(handle_cleanup))
        .route("/position", get(handle_position))
        .route("/debug", get(handle_debug))
        .route("/probe", get(handle_probe))
        .route("/tracks", get(handle_tracks))
        .route("/subtitle", get(handle_subtitle))
        .route("/hls/playlist.m3u8", get(handle_hls_playlist))
        .route("/hls/segment.ts", get(handle_hls_segment))
        .route("/stream", get(handle_stream))
        .route("/teststream", get(handle_teststream))
        .fallback(handle_not_found)
        .layer(middleware::from_fn(cors_middleware))
        .with_state(state)
}

async fn handle_not_found() -> Response {
    (StatusCode::NOT_FOUND, "Not found").into_response()
}

async fn handle_eject(State(state): State<Arc<AppState>>) -> Response {
    let mount_dir = state.config.optical_mount_dir.clone();
    let dev = state.config.optical_dev.clone();
    tokio::spawn(async move {
        let cmd = format!("/bin/umount -l {} 2>/dev/null; /usr/bin/eject {}", mount_dir, dev);
        let _ = Command::new("sh").args(["-c", &cmd]).output().await;
    });
    json_resp(StatusCode::OK, json!({ "ok": true }))
}

async fn handle_list_dir(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(file_path) = q.get("path").filter(|s| !s.is_empty()) else {
        let mounts = find_usb_mount_points(&state.config.roots);
        let entries = if mounts.len() == 1 {
            safe_readdir(&mounts[0].path)
        } else {
            mounts
        };
        return json_resp(StatusCode::OK, json!({ "entries": entries }));
    };

    if !is_path_allowed(file_path, &state.config.roots) {
        return json_resp(StatusCode::FORBIDDEN, json!({ "error": "Path not allowed" }));
    }
    let entries = safe_readdir(file_path);
    json_resp(StatusCode::OK, json!({ "entries": entries }))
}

async fn handle_kill(State(state): State<Arc<AppState>>) -> Response {
    state.kill_active_ffmpeg();
    json_resp(StatusCode::OK, json!({ "ok": true }))
}

async fn handle_cleanup() -> Response {
    tokio::task::spawn_blocking(cleanup_system_memory).await.ok();
    json_resp(
        StatusCode::OK,
        json!({ "ok": true, "freeMB": get_available_mem_mb() }),
    )
}

async fn handle_position(State(state): State<Arc<AppState>>) -> Response {
    let (running, current_sec, bytes_sent) = {
        let dbg = state.ffmpeg_debug.lock().unwrap_or_else(|e| e.into_inner());
        match dbg.as_ref() {
            Some(f) => (f.running, f.current_sec, f.bytes_sent),
            None => (false, 0.0, 0),
        }
    };
    json_resp(
        StatusCode::OK,
        json!({
            "running": running,
            "currentSec": current_sec,
            "bytesSent": bytes_sent,
            "freeMB": get_available_mem_mb(),
        }),
    )
}

async fn handle_debug(State(state): State<Arc<AppState>>) -> Response {
    let ff_val = {
        let dbg = state.ffmpeg_debug.lock().unwrap_or_else(|e| e.into_inner());
        let elapsed = state
            .ffmpeg_started_instant
            .lock()
            .unwrap()
            .map(|inst| inst.elapsed().as_secs())
            .unwrap_or(0);
        dbg.as_ref().map(|f| {
            let mut v = serde_json::to_value(f).unwrap_or(json!(null));
            if let Some(obj) = v.as_object_mut() {
                obj.insert("elapsedSec".into(), json!(elapsed));
            }
            v
        })
    };
    let direct_val = state.direct_debug.lock().unwrap_or_else(|e| e.into_inner()).clone();

    json_resp(
        StatusCode::OK,
        json!({
            "service": {
                "node": "rust-myplayer",
                "arch": std::env::consts::ARCH,
                "uptimeSec": state.started_at.elapsed().as_secs(),
                "loadavg": get_loadavg(),
                "freeMemMB": get_available_mem_mb(),
                "totalMemMB": get_total_mem_mb(),
                "cpus": cpu_count(),
                "ffmpeg": ffmpeg_exists(&state.config.ffmpeg_path),
                "ffprobe": ffprobe_exists(&state.config.ffprobe_path),
                "ffmpegVersion": state.ffmpeg_ver,
                "nice": state.nice,
                "forceReencode10bit": FORCE_REENCODE_HIGH_BIT_DEPTH,
                "maxWidth": TRANSCODE_MAX_WIDTH,
            },
            "ffmpeg": ff_val,
            "direct": direct_val,
        }),
    )
}

async fn handle_probe(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(file_path) = q.get("path").filter(|s| !s.is_empty()) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "Missing path" }));
    };
    if !is_path_allowed(file_path, &state.config.roots) {
        return json_resp(StatusCode::FORBIDDEN, json!({ "error": "Path not allowed" }));
    }

    let ext = ext_lowercase(file_path);
    let ext_is_direct = is_direct_ext(&ext);

    if !ffprobe_exists(&state.config.ffprobe_path) {
        return json_resp(
            StatusCode::OK,
            json!({
                "duration": 0,
                "hasVideo": true,
                "hasAudio": true,
                "direct": ext_is_direct,
                "warning": if ext_is_direct { Value::Null } else { json!("ffprobe не найден на TV — для этого формата нужен ffmpeg") }
            }),
        );
    }

    match probe_file(&state.config.ffprobe_path, file_path).await {
        Ok(mut info) => {
            let direct = Path::new(file_path).exists() && is_direct_playable(file_path, &info);
            info.direct = Some(direct);
            if direct {
                info.plan = Some(crate::media::PlanInfo {
                    kind: "direct (файл отдаётся как есть, Range)".into(),
                    cmd: None,
                });
            } else if ffmpeg_exists(&state.config.ffmpeg_path) {
                let plan = build_plan(file_path, Some(&info), 0.0, None);
                info.plan = Some(crate::media::PlanInfo {
                    kind: plan.kind,
                    cmd: Some(format!("ffmpeg {}", plan.args.join(" "))),
                });
            } else {
                info.warning = Some("Нужен транскод, но ffmpeg не найден на TV".into());
            }
            json_resp(StatusCode::OK, serde_json::to_value(info).unwrap())
        }
        Err(err) => json_resp(
            StatusCode::OK,
            json!({
                "error": err,
                "duration": 0,
                "hasVideo": true,
                "hasAudio": true,
                "direct": ext_is_direct,
                "warning": if ext_is_direct { Value::Null } else { json!("ffprobe упал — не удалось определить кодеки") }
            }),
        ),
    }
}

async fn handle_tracks(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(file_path) = q.get("path").filter(|s| !s.is_empty()) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "Missing path" }));
    };
    if !is_path_allowed(file_path, &state.config.roots) {
        return json_resp(StatusCode::FORBIDDEN, json!({ "error": "Path not allowed" }));
    }
    if !ffprobe_exists(&state.config.ffprobe_path) {
        return json_resp(StatusCode::OK, json!({ "audio": [], "subs": [] }));
    }

    match probe_file(&state.config.ffprobe_path, file_path).await {
        Ok(info) => {
            let audio: Vec<Value> = info
                .streams
                .iter()
                .filter(|s| s.t == "audio")
                .map(|s| {
                    let label = [s.lang.as_deref(), s.c.as_deref(), s.layout.as_deref()]
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>()
                        .join(" ");
                    json!({
                        "index": s.i,
                        "codec": s.c,
                        "channels": s.ch,
                        "layout": s.layout,
                        "lang": s.lang,
                        "label": label,
                    })
                })
                .collect();

            let subs: Vec<Value> = info
                .streams
                .iter()
                .filter(|s| s.t == "subtitle")
                .map(|s| {
                    let label = [s.lang.as_deref(), s.c.as_deref()]
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>()
                        .join(" ");
                    json!({
                        "index": s.i,
                        "codec": s.c,
                        "lang": s.lang,
                        "label": label,
                    })
                })
                .collect();

            json_resp(StatusCode::OK, json!({ "audio": audio, "subs": subs }))
        }
        Err(e) => json_resp(
            StatusCode::OK,
            json!({ "audio": [], "subs": [], "error": e }),
        ),
    }
}

async fn handle_subtitle(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(file_path) = q.get("path").filter(|s| !s.is_empty()) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "Missing path" }));
    };
    if !is_path_allowed(file_path, &state.config.roots) {
        return json_resp(StatusCode::FORBIDDEN, json!({ "error": "Path not allowed" }));
    }
    let Some(sidx) = q.get("index").filter(|s| !s.is_empty()) else {
        return json_resp(StatusCode::BAD_REQUEST, json!({ "error": "Missing index" }));
    };
    if !ffmpeg_exists(&state.config.ffmpeg_path) {
        return (StatusCode::INTERNAL_SERVER_ERROR, "ffmpeg not found").into_response();
    }

    let tmp_vtt = format!("/tmp/vlcwebos_sub_{}.vtt", now_ms());
    let output = Command::new(&state.config.ffmpeg_path)
        .args([
            "-nostdin",
            "-hide_banner",
            "-y",
            "-i",
            file_path,
            "-map",
            &format!("0:{}", sidx),
            "-c:s",
            "webvtt",
            &tmp_vtt,
        ])
        .output()
        .await;

    let res = match output {
        Ok(out) if out.status.success() => match fs::read_to_string(&tmp_vtt) {
            Ok(vtt) => (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, "text/vtt; charset=utf-8"),
                    (header::CACHE_CONTROL, "no-store"),
                ],
                vtt,
            )
                .into_response(),
            Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        },
        Ok(out) => {
            let err = String::from_utf8_lossy(&out.stderr);
            let tail: String = err.chars().rev().take(300).collect::<String>().chars().rev().collect();
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Ошибка конвертации: {}", tail),
            )
                .into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };

    let _ = fs::remove_file(&tmp_vtt);
    res
}

async fn handle_hls_playlist(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(file_path) = q.get("path").filter(|s| !s.is_empty()) else {
        return (StatusCode::BAD_REQUEST, "Missing path").into_response();
    };
    if !is_path_allowed(file_path, &state.config.roots) {
        return (StatusCode::FORBIDDEN, "Path not allowed").into_response();
    }

    let info = match probe_file(&state.config.ffprobe_path, file_path).await {
        Ok(i) => i,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    };

    let duration = info.duration;
    let segment_dur = 6.0_f64;
    let total_segments = if duration > 0.0 {
        (duration / segment_dur).ceil() as usize
    } else {
        1
    }
    .max(1);

    let aid = q
        .get("aid")
        .map(|a| format!("&aid={}", a))
        .unwrap_or_default();
    let encoded_path = utf8_percent_encode(file_path, NON_ALPHANUMERIC).to_string();

    let mut m3u8 = format!(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:{}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n",
        segment_dur.ceil() as u64
    );
    for i in 0..total_segments {
        let seg_start = (i as f64) * segment_dur;
        let this_dur = if i == total_segments - 1 && duration > 0.0 {
            (duration - seg_start).max(0.1)
        } else {
            segment_dur
        };
        m3u8.push_str(&format!("#EXTINF:{:.2},\n", this_dur));
        m3u8.push_str(&format!(
            "http://127.0.0.1:{}/hls/segment.ts?path={}&start={:.2}&dur={}{}\n",
            state.config.port, encoded_path, seg_start, segment_dur, aid
        ));
    }
    m3u8.push_str("#EXT-X-ENDLIST\n");

    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/vnd.apple.mpegurl"),
            (header::CACHE_CONTROL, "no-cache, no-store, must-revalidate"),
        ],
        m3u8,
    )
        .into_response()
}

async fn handle_hls_segment(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(file_path) = q.get("path").filter(|s| !s.is_empty()) else {
        return (StatusCode::BAD_REQUEST, "Missing path").into_response();
    };
    if !is_path_allowed(file_path, &state.config.roots) {
        return (StatusCode::FORBIDDEN, "Path not allowed").into_response();
    }

    let start_sec = q
        .get("start")
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    let dur_sec = q
        .get("dur")
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(6.0);
    let audio_index = q.get("aid").and_then(|s| s.parse::<usize>().ok());

    let info = probe_file(&state.config.ffprobe_path, file_path).await.ok();

    let a_args: Vec<String> = match info.as_ref() {
        Some(i) if !i.has_audio => vec!["-an".into()],
        Some(i)
            if i.acodec
                .as_deref()
                .map(is_native_audio_codec)
                .unwrap_or(false) =>
        {
            vec!["-c:a".into(), "copy".into()]
        }
        _ => vec!["-c:a".into(), "aac".into(), "-b:a".into(), "256k".into()],
    };

    let mut args = vec![
        "-nostdin".to_string(),
        "-hide_banner".to_string(),
        "-ss".to_string(),
        start_sec.to_string(),
        "-i".to_string(),
        file_path.to_string(),
        "-t".to_string(),
        dur_sec.to_string(),
    ];
    if let Some(ref i) = info {
        if i.has_video {
            if let Some(vi) = i.v_index {
                args.push("-map".into());
                args.push(format!("0:{}", vi));
            }
        }
    }
    if let Some(aid) = audio_index {
        args.push("-map".into());
        args.push(format!("0:{}", aid));
    } else if let Some(ref i) = info {
        if i.has_audio {
            if let Some(ai) = i.a_index {
                args.push("-map".into());
                args.push(format!("0:{}", ai));
            }
        }
    }
    args.extend(["-sn".into(), "-c:v".into(), "copy".into()]);
    args.extend(a_args);
    args.extend([
        "-avoid_negative_ts".into(),
        "make_zero".into(),
        "-f".into(),
        "mpegts".into(),
        "pipe:1".into(),
    ]);

    let Ok(mut child) = Command::new(&state.config.ffmpeg_path)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "ffmpeg spawn failed").into_response();
    };

    let stdout = child.stdout.take().unwrap();
    let stream = ReaderStream::with_capacity(stdout, 64 * 1024);
    let body = Body::from_stream(KillOnDropStream {
        inner: stream,
        child: Some(child),
    });

    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "video/mp2t"),
            (header::CACHE_CONTROL, "public, max-age=3600"),
        ],
        body,
    )
        .into_response()
}

async fn handle_stream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(file_path) = q.get("path").filter(|s| !s.is_empty()) else {
        return (StatusCode::BAD_REQUEST, "Missing path").into_response();
    };
    if !is_path_allowed(file_path, &state.config.roots) {
        return (StatusCode::FORBIDDEN, "Path not allowed").into_response();
    }

    let start_sec = q
        .get("start")
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    let audio_index = q.get("aid").and_then(|s| s.parse::<usize>().ok());
    let has_start = q.contains_key("start") || q.contains_key("aid") || q.contains_key("sid");

    let local_file = Path::new(file_path).exists();
    let ext = ext_lowercase(file_path);
    let ext_is_direct = is_direct_ext(&ext);

    let mut direct = false;
    let mut info = None;

    if local_file && !has_start {
        if !ffprobe_exists(&state.config.ffprobe_path) {
            direct = ext_is_direct;
        } else {
            match probe_file(&state.config.ffprobe_path, file_path).await {
                Ok(i) => {
                    direct = is_direct_playable(file_path, &i);
                    info = Some(i);
                }
                Err(_) => {
                    direct = ext_is_direct;
                }
            }
        }
    }

    if direct {
        return serve_file_range(state, &headers, file_path, mime_for(&ext)).await;
    }

    if !ffmpeg_exists(&state.config.ffmpeg_path) {
        return (
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            format!(
                "Этот формат требует ffmpeg на TV, а он не найден: {}",
                state.config.ffmpeg_path
            ),
        )
            .into_response();
    }

    if info.is_none() {
        info = probe_file(&state.config.ffprobe_path, file_path).await.ok();
    }

    let plan = build_plan(file_path, info.as_ref(), start_sec, audio_index);
    run_ffmpeg_stream(state, plan.args, plan.kind, Some(file_path.to_string()), plan.content_type)
}

async fn handle_teststream(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let kind = q.get("kind").map(|s| s.as_str()).unwrap_or("");
    if !ffmpeg_exists(&state.config.ffmpeg_path) {
        return (
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            format!("ffmpeg не найден: {}", state.config.ffmpeg_path),
        )
            .into_response();
    }

    if kind == "h264-frag" {
        let args = vec![
            "-nostdin", "-hide_banner", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "60",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "48",
            "-c:a", "aac", "-b:a", "128k", "-f", "mpegts", "pipe:1",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        return run_ffmpeg_stream(
            state,
            args,
            "TEST h264-ts (тест-картинка 720p, MPEG-TS поток)".into(),
            None,
            "video/mp2t",
        );
    }

    if kind == "h264-file" {
        let test_file = state.config.test_file.clone();
        let ready = Path::new(&test_file)
            .metadata()
            .map(|m| m.len() > 10_000)
            .unwrap_or(false);
        if !ready {
            let status = Command::new(&state.config.ffmpeg_path)
                .args([
                    "-nostdin", "-hide_banner", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "20",
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "48",
                    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", &test_file,
                ])
                .status()
                .await;
            if !status.map(|s| s.success()).unwrap_or(false) {
                return (StatusCode::INTERNAL_SERVER_ERROR, "ffmpeg test file generation failed").into_response();
            }
        }
        return serve_file_range(state, &headers, &test_file, "video/mp4").await;
    }

    (StatusCode::BAD_REQUEST, "unknown kind").into_response()
}

pub async fn serve_file_range(
    state: Arc<AppState>,
    headers: &HeaderMap,
    file_path: &str,
    content_type: &'static str,
) -> Response {
    let Ok(meta) = tokio::fs::metadata(file_path).await else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let size = meta.len();
    let range_hdr = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    {
        let mut d = state.direct_debug.lock().unwrap_or_else(|e| e.into_inner());
        *d = Some(DirectDebugState {
            path: file_path.to_string(),
            content_type: content_type.to_string(),
            size,
            last_range: range_hdr.clone(),
            at: now_ms(),
        });
    }

    let Ok(mut file) = tokio::fs::File::open(file_path).await else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };

    if let Some(ref range) = range_hdr {
        if let Some(spec) = range.strip_prefix("bytes=") {
            let mut parts = spec.splitn(2, '-');
            let s_str = parts.next().unwrap_or("");
            let e_str = parts.next().unwrap_or("");
            let start = s_str.parse::<u64>().unwrap_or(0);
            let mut end = if e_str.is_empty() {
                size.saturating_sub(1)
            } else {
                e_str.parse::<u64>().unwrap_or(size.saturating_sub(1))
            };
            if size == 0 || start > end || start >= size {
                return (
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [(header::CONTENT_RANGE, format!("bytes */{}", size))],
                )
                    .into_response();
            }
            if end >= size {
                end = size - 1;
            }
            let len = end - start + 1;
            if file.seek(SeekFrom::Start(start)).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            let stream = ReaderStream::with_capacity(file.take(len), 64 * 1024);
            return (
                StatusCode::PARTIAL_CONTENT,
                [
                    (header::CONTENT_RANGE, format!("bytes {}-{}/{}", start, end, size)),
                    (header::ACCEPT_RANGES, "bytes".to_string()),
                    (header::CONTENT_LENGTH, len.to_string()),
                    (header::CONTENT_TYPE, content_type.to_string()),
                ],
                Body::from_stream(stream),
            )
                .into_response();
        }
    }

    let stream = ReaderStream::with_capacity(file, 64 * 1024);
    (
        StatusCode::OK,
        [
            (header::CONTENT_LENGTH, size.to_string()),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::CONTENT_TYPE, content_type.to_string()),
        ],
        Body::from_stream(stream),
    )
        .into_response()
}

fn parse_ffmpeg_time(txt: &str) -> Option<f64> {
    let idx = txt.rfind("time=")?;
    let rest = &txt[idx + 5..];
    let token = rest.split_whitespace().next()?;
    let mut sum = 0.0_f64;
    for part in token.split(':') {
        let v = part.parse::<f64>().ok()?;
        sum = sum * 60.0 + v;
    }
    Some(sum)
}

fn run_ffmpeg_stream(
    state: Arc<AppState>,
    args: Vec<String>,
    kind: String,
    path: Option<String>,
    content_type: &'static str,
) -> Response {
    state.kill_active_ffmpeg();

    let mut child = match Command::new(&state.config.ffmpeg_path)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("ffmpeg spawn error: {}", e),
            )
                .into_response();
        }
    };

    let pid = child.id();
    *state.active_pid.lock().unwrap_or_else(|e| e.into_inner()) = pid;
    *state.ffmpeg_started_instant.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
    *state.ffmpeg_debug.lock().unwrap_or_else(|e| e.into_inner()) = Some(FfmpegDebugState {
        kind,
        path,
        cmd: format!("ffmpeg {}", args.join(" ")),
        pid,
        nice: state.nice,
        started_at_ms: now_ms(),
        bytes_sent: 0,
        running: true,
        exit_code: None,
        signal: None,
        closed_by_client: false,
        error: None,
        stderr_tail: String::new(),
        current_sec: 0.0,
    });

    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();

    // Read stderr in background to track currentSec
    let st_err = state.clone();
    tokio::spawn(async move {
        let mut reader = tokio::io::BufReader::new(stderr);
        let mut buf = [0u8; 1024];
        loop {
            match tokio::io::AsyncReadExt::read(&mut reader, &mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let txt = String::from_utf8_lossy(&buf[..n]);
                    let mut dbg = st_err.ffmpeg_debug.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(ref mut f) = *dbg {
                        append_stderr_tail(&mut f.stderr_tail, &txt);
                        if let Some(sec) = parse_ffmpeg_time(&txt) {
                            f.current_sec = sec;
                        }
                    }
                }
            }
        }
    });

    let stream = ReaderStream::with_capacity(stdout, 64 * 1024);
    let body_stream = TrackedFfmpegStream {
        inner: stream,
        child: Some(child),
        state,
    };

    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(body_stream),
    )
        .into_response()
}

struct KillOnDropStream<S> {
    inner: S,
    child: Option<Child>,
}

impl<S: futures_util::Stream<Item = Result<Bytes, std::io::Error>> + Unpin> futures_util::Stream
    for KillOnDropStream<S>
{
    type Item = Result<Bytes, std::io::Error>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        self.inner.poll_next_unpin(cx)
    }
}

impl<S> Drop for KillOnDropStream<S> {
    fn drop(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.start_kill();
        }
    }
}

struct TrackedFfmpegStream<S> {
    inner: S,
    child: Option<Child>,
    state: Arc<AppState>,
}

impl<S: futures_util::Stream<Item = Result<Bytes, std::io::Error>> + Unpin> futures_util::Stream
    for TrackedFfmpegStream<S>
{
    type Item = Result<Bytes, std::io::Error>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        let res = self.inner.poll_next_unpin(cx);
        if let std::task::Poll::Ready(Some(Ok(ref chunk))) = res {
            if let Ok(mut dbg) = self.state.ffmpeg_debug.lock() {
                if let Some(ref mut f) = *dbg {
                    f.bytes_sent += chunk.len() as u64;
                }
            }
        }
        res
    }
}

impl<S> Drop for TrackedFfmpegStream<S> {
    fn drop(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.start_kill();
        }
        if let Ok(mut dbg) = self.state.ffmpeg_debug.lock() {
            if let Some(ref mut f) = *dbg {
                f.running = false;
            }
        }
        if let Ok(mut p) = self.state.active_pid.lock() {
            *p = None;
        }
    }
}


fn append_stderr_tail(tail: &mut String, chunk: &str) {
    tail.push_str(chunk);
    if tail.len() > 1500 {
        let mut start = tail.len() - 1500;
        while !tail.is_char_boundary(start) {
            start += 1;
        }
        *tail = tail[start..].to_string();
    }
}

#[cfg(test)]
mod tests {
    use super::append_stderr_tail;

    #[test]
    fn test_append_stderr_tail_utf8_cyrillic_boundary() {
        let mut tail = String::new();
        // Odd byte prefix + 1000 Cyrillic 2-byte chars to hit non-boundary offsets
        append_stderr_tail(&mut tail, "x");
        let cyr = "Дублированный ".repeat(120);
        append_stderr_tail(&mut tail, &cyr);
        assert!(tail.len() <= 1500);
        assert!(tail.is_char_boundary(0));
    }
}
