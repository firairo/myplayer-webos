use std::env;

#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    pub ffmpeg_path: String,
    pub ffprobe_path: String,
    pub roots: Vec<String>,
    pub optical_mount_dir: String,
    pub optical_dev: String,
    pub test_file: String,
    pub enable_optical_daemon: bool,
    pub enable_mem_monitor: bool,
    pub enable_cleanup_on_start: bool,
}

impl Config {
    pub fn from_env() -> Self {
        let port = env::var("PORT")
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(7788);

        let ffmpeg_path = env::var("FFMPEG_PATH")
            .unwrap_or_else(|_| "/home/root/bin/ffmpeg".to_string());
        let ffprobe_path = env::var("FFPROBE_PATH")
            .unwrap_or_else(|_| "/home/root/bin/ffprobe".to_string());

        let roots = env::var("MYPLAYER_ROOTS")
            .ok()
            .map(|s| {
                s.split(':')
                    .filter(|x| !x.is_empty())
                    .map(|x| x.to_string())
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| vec!["/tmp/usb".to_string()]);

        let optical_mount_dir = env::var("OPTICAL_MOUNT_DIR")
            .unwrap_or_else(|_| "/tmp/usb/cdrom/disc".to_string());
        let optical_dev = env::var("OPTICAL_DEV")
            .unwrap_or_else(|_| "/dev/sr0".to_string());
        let test_file = env::var("TEST_FILE")
            .unwrap_or_else(|_| "/tmp/vlcwebos-test-h264.mp4".to_string());

        let enable_optical_daemon = env::var("OPTICAL_DAEMON")
            .map(|v| v != "0" && v.to_lowercase() != "false")
            .unwrap_or(true);
        let enable_mem_monitor = env::var("MEM_MONITOR")
            .map(|v| v != "0" && v.to_lowercase() != "false")
            .unwrap_or(true);
        let enable_cleanup_on_start = env::var("CLEANUP_ON_START")
            .map(|v| v != "0" && v.to_lowercase() != "false")
            .unwrap_or(true);

        Self {
            port,
            ffmpeg_path,
            ffprobe_path,
            roots,
            optical_mount_dir,
            optical_dev,
            test_file,
            enable_optical_daemon,
            enable_mem_monitor,
            enable_cleanup_on_start,
        }
    }
}
