use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::fs;
use std::path::{Component, Path, PathBuf};
use tokio::process::Command;

pub const TRANSCODE_MAX_WIDTH: u32 = 99999;
pub const FORCE_REENCODE_HIGH_BIT_DEPTH: bool = false;

pub fn is_direct_ext(ext: &str) -> bool {
    matches!(
        ext,
        ".mp4" | ".m4v" | ".mov" | ".webm" | ".mkv" | ".m2ts" | ".ts" | ".vob"
    )
}

pub fn is_native_video_codec(codec: &str) -> bool {
    matches!(codec, "h264" | "hevc" | "av1")
}

pub fn is_native_audio_codec(codec: &str) -> bool {
    matches!(codec, "aac" | "mp3" | "ac3" | "eac3")
}

fn normalize_lexical(p: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in Path::new(p).components() {
        match comp {
            Component::RootDir => out.push("/"),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(s) => out.push(s),
            Component::Prefix(pref) => out.push(pref.as_os_str()),
        }
    }
    out
}

pub fn is_path_allowed(file_path: &str, roots: &[String]) -> bool {
    if file_path.is_empty() {
        return false;
    }
    let lower = file_path.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return true;
    }
    let resolved = normalize_lexical(file_path);
    for root in roots {
        let resolved_root = normalize_lexical(root);
        if resolved == resolved_root || resolved.starts_with(&resolved_root) {
            return true;
        }
    }
    resolved.starts_with(Path::new("/tmp"))
}

pub fn mime_for(ext: &str) -> &'static str {
    match ext {
        ".mp4" | ".m4v" => "video/mp4",
        ".webm" => "video/webm",
        ".mov" => "video/quicktime",
        ".m2ts" | ".ts" => "video/mp2t",
        ".mkv" => "video/x-matroska",
        ".srt" => "text/plain; charset=utf-8",
        ".vtt" => "text/vtt; charset=utf-8",
        _ => "application/octet-stream",
    }
}

pub fn ext_lowercase(file_path: &str) -> String {
    Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_ascii_lowercase()))
        .unwrap_or_default()
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct DirEntryItem {
    pub name: String,
    #[serde(rename = "isDir")]
    pub is_dir: bool,
    pub path: String,
}

pub fn safe_readdir(dir_path: &str) -> Vec<DirEntryItem> {
    let Ok(rd) = fs::read_dir(dir_path) else {
        return Vec::new();
    };
    let mut items: Vec<DirEntryItem> = rd
        .filter_map(|res| res.ok())
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                return None;
            }
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            let path = entry.path().to_string_lossy().into_owned();
            Some(DirEntryItem { name, is_dir, path })
        })
        .collect();

    items.sort_by(|a, b| match (b.is_dir, a.is_dir) {
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    items
}

pub fn find_usb_mount_points(roots: &[String]) -> Vec<DirEntryItem> {
    let mut found = Vec::new();
    for usb_root in roots {
        let Ok(disks) = fs::read_dir(usb_root) else {
            continue;
        };
        for disk in disks.flatten() {
            if !disk.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let Ok(parts) = fs::read_dir(disk.path()) else {
                continue;
            };
            for part in parts.flatten() {
                if !part.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    continue;
                }
                let name = format!("USB: {}", part.file_name().to_string_lossy());
                found.push(DirEntryItem {
                    name,
                    is_dir: true,
                    path: part.path().to_string_lossy().into_owned(),
                });
            }
        }
    }
    found
}

#[derive(Debug, Deserialize)]
struct FfprobeRaw {
    format: Option<FfprobeFormat>,
    streams: Option<Vec<FfprobeStream>>,
}

#[derive(Debug, Deserialize)]
struct FfprobeFormat {
    duration: Option<String>,
    format_name: Option<String>,
    size: Option<String>,
    bit_rate: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FfprobeDisposition {
    default: Option<i64>,
    attached_pic: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct FfprobeTags {
    language: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FfprobeSideData {
    side_data_type: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FfprobeStream {
    index: usize,
    codec_type: Option<String>,
    codec_name: Option<String>,
    profile: Option<String>,
    pix_fmt: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    r_frame_rate: Option<String>,
    channels: Option<u32>,
    channel_layout: Option<String>,
    bit_rate: Option<String>,
    duration: Option<String>,
    color_transfer: Option<String>,
    color_primaries: Option<String>,
    color_space: Option<String>,
    disposition: Option<FfprobeDisposition>,
    tags: Option<FfprobeTags>,
    side_data_list: Option<Vec<FfprobeSideData>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct StreamSummary {
    pub i: usize,
    pub t: String,
    pub c: Option<String>,
    pub profile: Option<String>,
    #[serde(rename = "pixFmt")]
    pub pix_fmt: Option<String>,
    pub w: Option<u32>,
    pub h: Option<u32>,
    pub fps: Option<String>,
    pub ch: Option<u32>,
    pub layout: Option<String>,
    pub lang: Option<String>,
    pub def: bool,
    pub cover: bool,
    pub br: Option<String>,
    pub transfer: Option<String>,
    pub primaries: Option<String>,
    pub space: Option<String>,
    pub side: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ContainerInfo {
    pub format: Option<String>,
    pub size: Option<String>,
    pub bitrate: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PlanInfo {
    pub kind: String,
    pub cmd: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ProbeResult {
    pub duration: f64,
    #[serde(rename = "hasVideo")]
    pub has_video: bool,
    #[serde(rename = "hasAudio")]
    pub has_audio: bool,
    #[serde(rename = "vIndex", skip_serializing_if = "Option::is_none")]
    pub v_index: Option<usize>,
    #[serde(rename = "aIndex", skip_serializing_if = "Option::is_none")]
    pub a_index: Option<usize>,
    pub vcodec: Option<String>,
    pub acodec: Option<String>,
    pub channels: u32,
    #[serde(rename = "pixFmt")]
    pub pix_fmt: Option<String>,
    #[serde(rename = "colorTransfer")]
    pub color_transfer: Option<String>,
    pub width: Option<u32>,
    pub container: ContainerInfo,
    pub streams: Vec<StreamSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direct: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<PlanInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

pub async fn probe_file(ffprobe_path: &str, file_path: &str) -> Result<ProbeResult, String> {
    let output = Command::new(ffprobe_path)
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            file_path,
        ])
        .output()
        .await
        .map_err(|e| format!("ffprobe spawn failed: {}", e))?;

    if !output.status.success() {
        return Err(format!("ffprobe exited with status {}", output.status));
    }

    let raw: FfprobeRaw = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("ffprobe JSON parse error: {}", e))?;

    let all_streams = raw.streams.unwrap_or_default();
    let is_cover = |s: &FfprobeStream| -> bool {
        s.disposition
            .as_ref()
            .and_then(|d| d.attached_pic)
            .unwrap_or(0)
            != 0
    };

    let v_stream = all_streams
        .iter()
        .find(|s| s.codec_type.as_deref() == Some("video") && !is_cover(s));

    let audio_streams: Vec<&FfprobeStream> = all_streams
        .iter()
        .filter(|s| s.codec_type.as_deref() == Some("audio"))
        .collect();
    let a_stream = audio_streams
        .iter()
        .copied()
        .find(|s| s.disposition.as_ref().and_then(|d| d.default).unwrap_or(0) != 0)
        .or_else(|| audio_streams.first().copied());

    let fmt = raw.format.unwrap_or(FfprobeFormat {
        duration: None,
        format_name: None,
        size: None,
        bit_rate: None,
    });

    let duration_str = fmt
        .duration
        .as_deref()
        .or_else(|| v_stream.and_then(|s| s.duration.as_deref()))
        .or_else(|| a_stream.and_then(|s| s.duration.as_deref()))
        .unwrap_or("0");
    let duration = duration_str
        .parse::<f64>()
        .ok()
        .filter(|d| d.is_finite())
        .unwrap_or(0.0);

    let streams = all_streams
        .iter()
        .map(|s| StreamSummary {
            i: s.index,
            t: s.codec_type.clone().unwrap_or_default(),
            c: s.codec_name.clone(),
            profile: s.profile.clone(),
            pix_fmt: s.pix_fmt.clone(),
            w: s.width,
            h: s.height,
            fps: s.r_frame_rate.clone(),
            ch: s.channels,
            layout: s.channel_layout.clone(),
            lang: s.tags.as_ref().and_then(|t| t.language.clone()),
            def: s.disposition.as_ref().and_then(|d| d.default).unwrap_or(0) != 0,
            cover: is_cover(s),
            br: s.bit_rate.clone(),
            transfer: s.color_transfer.clone(),
            primaries: s.color_primaries.clone(),
            space: s.color_space.clone(),
            side: s
                .side_data_list
                .as_ref()
                .map(|list| {
                    list.iter()
                        .filter_map(|x| x.side_data_type.clone())
                        .collect()
                })
                .unwrap_or_default(),
        })
        .collect();

    Ok(ProbeResult {
        duration,
        has_video: v_stream.is_some(),
        has_audio: a_stream.is_some(),
        v_index: v_stream.map(|s| s.index),
        a_index: a_stream.map(|s| s.index),
        vcodec: v_stream.and_then(|s| s.codec_name.clone()),
        acodec: a_stream.and_then(|s| s.codec_name.clone()),
        channels: a_stream.and_then(|s| s.channels).unwrap_or(2),
        pix_fmt: v_stream.and_then(|s| s.pix_fmt.clone()),
        color_transfer: v_stream.and_then(|s| s.color_transfer.clone()),
        width: v_stream.and_then(|s| s.width),
        container: ContainerInfo {
            format: fmt.format_name,
            size: fmt.size,
            bitrate: fmt.bit_rate,
        },
        streams,
        direct: None,
        plan: None,
        warning: None,
    })
}

pub fn is_high_bit_depth(info: &ProbeResult) -> bool {
    info.pix_fmt
        .as_deref()
        .map(|p| p.contains("10le") || p.contains("12le") || p.contains("p10") || p.contains("p12"))
        .unwrap_or(false)
}

pub fn is_hdr(info: &ProbeResult) -> bool {
    info.color_transfer
        .as_deref()
        .map(|t| t.contains("smpte2084") || t.contains("arib-std-b67"))
        .unwrap_or(false)
}

pub fn is_direct_playable(file_path: &str, info: &ProbeResult) -> bool {
    let ext = ext_lowercase(file_path);
    if !is_direct_ext(&ext) {
        return false;
    }
    if info.has_video {
        let vc = info.vcodec.as_deref().unwrap_or("");
        if !is_native_video_codec(vc) {
            return false;
        }
        if FORCE_REENCODE_HIGH_BIT_DEPTH && is_high_bit_depth(info) {
            return false;
        }
    }
    if info.has_audio {
        let ac = info.acodec.as_deref().unwrap_or("");
        if !is_native_audio_codec(ac) {
            return false;
        }
    }
    true
}

pub struct StreamPlan {
    pub kind: String,
    pub args: Vec<String>,
    pub content_type: &'static str,
}

pub fn build_plan(
    file_path: &str,
    info: Option<&ProbeResult>,
    start_sec: f64,
    audio_index: Option<usize>,
) -> StreamPlan {
    let needs_reencode = match info {
        None => false,
        Some(i) if !i.has_video => false,
        Some(i) => {
            let vc = i.vcodec.as_deref().unwrap_or("");
            !is_native_video_codec(vc) || (FORCE_REENCODE_HIGH_BIT_DEPTH && is_high_bit_depth(i))
        }
    };

    let mut is_remux = false;
    let mut format_args: Vec<String> = vec![
        "-avoid_negative_ts".into(),
        "make_zero".into(),
        "-mpegts_flags".into(),
        "resend_headers+initial_discontinuity".into(),
        "-f".into(),
        "mpegts".into(),
    ];
    let mut content_type: &'static str = "video/mp2t";
    let kind: String;
    let v_args: Vec<String>;

    match info {
        None => {
            kind = "blind (ffprobe не сработал)".into();
            v_args = vec!["-c:v".into(), "copy".into()];
            is_remux = true;
        }
        Some(i) if !i.has_video => {
            kind = "audio-only".into();
            v_args = vec!["-vn".into()];
            is_remux = true;
        }
        Some(i) if i.vcodec.as_deref() == Some("av1") => {
            kind = "remux AV1 (видео копируется, fMP4)".into();
            v_args = vec!["-c:v".into(), "copy".into()];
            is_remux = true;
            format_args = vec![
                "-avoid_negative_ts".into(),
                "make_zero".into(),
                "-movflags".into(),
                "frag_keyframe+empty_moov+default_base_moof".into(),
                "-f".into(),
                "mp4".into(),
            ];
            content_type = "video/mp4";
        }
        Some(i) if !needs_reencode => {
            kind = "remux (видео копируется)".into();
            let mut args = vec!["-c:v".to_string(), "copy".to_string()];
            if i.vcodec.as_deref() == Some("hevc") {
                args.push("-bsf:v".into());
                args.push("hevc_mp4toannexb".into());
            } else if i.vcodec.as_deref() == Some("h264") {
                args.push("-bsf:v".into());
                args.push("h264_mp4toannexb".into());
            }
            v_args = args;
            is_remux = true;
        }
        Some(i) if is_hdr(i) => {
            kind = "reencode HDR->SDR".into();
            v_args = vec![
                "-threads".into(),
                "2".into(),
                "-c:v".into(),
                "libx264".into(),
                "-preset".into(),
                "ultrafast".into(),
                "-crf".into(),
                "28".into(),
                "-vf".into(),
                format!(
                    "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,scale='min({},iw)':-2",
                    TRANSCODE_MAX_WIDTH
                ),
            ];
        }
        _ => {
            kind = "reencode -> h264 8bit".into();
            v_args = vec![
                "-threads".into(),
                "2".into(),
                "-c:v".into(),
                "libx264".into(),
                "-preset".into(),
                "veryfast".into(),
                "-crf".into(),
                "23".into(),
                "-vf".into(),
                format!(
                    "format=yuv420p,scale='min({},iw)':-2",
                    TRANSCODE_MAX_WIDTH
                ),
            ];
        }
    }

    let mut selected_acodec = info.and_then(|i| i.acodec.clone());
    let mut selected_channels = info.map(|i| i.channels).unwrap_or(2);
    if let (Some(aid), Some(i)) = (audio_index, info) {
        if let Some(s) = i.streams.iter().find(|x| x.i == aid) {
            selected_acodec = s.c.clone();
            selected_channels = s.ch.unwrap_or(2);
        }
    }

    let a_args: Vec<String> = if info.map(|i| i.has_audio).unwrap_or(true) {
        if selected_acodec
            .as_deref()
            .map(is_native_audio_codec)
            .unwrap_or(false)
        {
            vec!["-c:a".into(), "copy".into()]
        } else {
            vec![
                "-c:a".into(),
                "aac".into(),
                "-b:a".into(),
                "256k".into(),
                "-ac".into(),
                selected_channels.min(6).to_string(),
            ]
        }
    } else {
        vec!["-an".into()]
    };

    let readrate_args = if is_remux {
        ["-readrate", "1.05", "-readrate_initial_burst", "3.0"]
    } else {
        ["-readrate", "1.4", "-readrate_initial_burst", "2.0"]
    };

    let mut args = vec!["-nostdin".to_string(), "-hide_banner".to_string()];
    if start_sec > 0.0 {
        args.push("-ss".into());
        args.push(start_sec.to_string());
    }
    for r in readrate_args {
        args.push(r.into());
    }
    args.push("-i".into());
    args.push(file_path.to_string());

    if let Some(i) = info {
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
    } else if let Some(i) = info {
        if i.has_audio {
            if let Some(ai) = i.a_index {
                args.push("-map".into());
                args.push(format!("0:{}", ai));
            }
        }
    }

    args.push("-sn".into());
    args.extend(v_args);
    args.extend(a_args);
    args.extend(format_args);
    args.push("pipe:1".into());

    StreamPlan {
        kind,
        args,
        content_type,
    }
}
