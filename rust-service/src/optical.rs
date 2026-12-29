use std::fs::{self, OpenOptions};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::io::AsRawFd;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

pub const CDROM_DRIVE_STATUS: libc::c_ulong = 0x5326;
pub const CDROM_LOCKDOOR: libc::c_ulong = 0x5329;
pub const CDS_DISC_OK: libc::c_int = 4;

fn unlock_sysfs_lock() {
    let _ = fs::write("/proc/sys/dev/cdrom/lock", "0\n");
}

fn is_mounted(mount_dir: &str) -> bool {
    let Ok(mounts) = fs::read_to_string("/proc/mounts") else {
        return false;
    };
    mounts.lines().any(|l| l.split_whitespace().nth(1) == Some(mount_dir))
}

#[cfg(target_os = "linux")]
fn query_drive_and_unlock(dev: &str) -> Option<libc::c_int> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(dev)
        .ok()?;
    let fd = file.as_raw_fd();
    unsafe {
        let status = libc::ioctl(fd, CDROM_DRIVE_STATUS as _, 0);
        libc::ioctl(fd, CDROM_LOCKDOOR as _, 0);
        Some(status)
    }
}

#[cfg(not(target_os = "linux"))]
fn query_drive_and_unlock(_dev: &str) -> Option<libc::c_int> {
    None
}

pub fn poll_once(dev: &str, mount_dir: &str) {
    unlock_sysfs_lock();
    if !Path::new(dev).exists() {
        return;
    }

    let Some(status) = query_drive_and_unlock(dev) else {
        return;
    };

    let mounted = is_mounted(mount_dir);
    if status == CDS_DISC_OK {
        if !mounted {
            let cmd = format!(
                "mount -t udf -o ro {} {} 2>/dev/null || mount -t iso9660 -o ro {} {} 2>/dev/null",
                dev, mount_dir, dev, mount_dir
            );
            let ok = Command::new("sh")
                .args(["-c", &cmd])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if ok {
                let _ = query_drive_and_unlock(dev);
                let _ = Command::new("luna-send")
                    .args([
                        "-n",
                        "1",
                        "-f",
                        "luna://com.webos.applicationManager/launch",
                        r#"{"id":"com.example.vlcwebos","params":{"autoOpen":true}}"#,
                    ])
                    .output();
            }
        }
    } else if mounted {
        let _ = Command::new("umount").args(["-l", mount_dir]).status();
    }
}

pub async fn run_optical_daemon(dev: String, mount_dir: String) {
    let _ = fs::create_dir_all(&mount_dir);
    let _ = Command::new("insmod")
        .arg("/var/lib/webosbrew/modules/isofs.ko")
        .output();
    let _ = Command::new("insmod")
        .arg("/var/lib/webosbrew/modules/udf.ko")
        .output();

    loop {
        let d = dev.clone();
        let m = mount_dir.clone();
        let _ = tokio::task::spawn_blocking(move || poll_once(&d, &m)).await;
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}
