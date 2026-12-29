import os, time, fcntl, subprocess

CDROM_LOCKDOOR = 0x5329
CDROM_DRIVE_STATUS = 0x5326
CDS_DISC_OK = 4

MOUNT_DIR = "/tmp/usb/cdrom/disc"
DEV = "/dev/sr0"


def _unlock_sysfs(lock_path="/proc/sys/dev/cdrom/lock"):
    try:
        with open(lock_path, "w") as f:
            f.write("0\n")
    except Exception:
        pass


def poll_once(
    dev=DEV,
    mount_dir=MOUNT_DIR,
    path_exists=os.path.exists,
    open_fn=os.open,
    close_fn=os.close,
    ioctl_fn=fcntl.ioctl,
    call_fn=subprocess.call,
    unlock_sysfs_fn=_unlock_sysfs,
):
    """Single polling iteration: detect disc insertion/removal, mount/umount, unlock door, launch MyPlayer."""
    unlock_sysfs_fn()

    if not path_exists(dev):
        return "no_device"

    fd = open_fn(dev, os.O_RDONLY | os.O_NONBLOCK)
    try:
        status = ioctl_fn(fd, CDROM_DRIVE_STATUS, 0)
        ioctl_fn(fd, CDROM_LOCKDOOR, 0)
    finally:
        close_fn(fd)

    is_mounted = (call_fn("grep -qs '%s' /proc/mounts" % mount_dir, shell=True) == 0)

    if status == CDS_DISC_OK:
        if not is_mounted:
            res = call_fn(
                "mount -t udf -o ro %s %s 2>/dev/null || mount -t iso9660 -o ro %s %s 2>/dev/null"
                % (dev, mount_dir, dev, mount_dir),
                shell=True,
            )
            if res == 0:
                try:
                    fd2 = open_fn(dev, os.O_RDONLY | os.O_NONBLOCK)
                    try:
                        ioctl_fn(fd2, CDROM_LOCKDOOR, 0)
                    finally:
                        close_fn(fd2)
                except Exception:
                    pass
                call_fn(
                    'luna-send -n 1 -f luna://com.webos.applicationManager/launch \'{"id":"com.example.vlcwebos","params":{"autoOpen":true}}\' 2>/dev/null',
                    shell=True,
                )
                return "mounted_and_launched"
            return "mount_failed"
        return "already_mounted"
    else:
        if is_mounted:
            call_fn("umount -l %s 2>/dev/null" % mount_dir, shell=True)
            return "unmounted"
        return "idle"


def main_loop():
    os.makedirs(MOUNT_DIR, exist_ok=True)
    subprocess.call("insmod /var/lib/webosbrew/modules/isofs.ko 2>/dev/null", shell=True)
    subprocess.call("insmod /var/lib/webosbrew/modules/udf.ko 2>/dev/null", shell=True)

    while True:
        try:
            poll_once()
        except Exception:
            pass
        time.sleep(2.0)


if __name__ == "__main__":
    main_loop()
