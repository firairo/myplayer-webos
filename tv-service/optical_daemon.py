import os, time, fcntl, subprocess

CDROM_LOCKDOOR = 0x5329
CDROM_DRIVE_STATUS = 0x5326
CDS_DISC_OK = 4

MOUNT_DIR = "/tmp/usb/cdrom/disc"
DEV = "/dev/sr0"

os.makedirs(MOUNT_DIR, exist_ok=True)

# Ensure modules loaded
subprocess.call("insmod /var/lib/webosbrew/modules/isofs.ko 2>/dev/null", shell=True)
subprocess.call("insmod /var/lib/webosbrew/modules/udf.ko 2>/dev/null", shell=True)

was_mounted = False

while True:
    try:
        try:
            with open("/proc/sys/dev/cdrom/lock", "w") as f:
                f.write("0\n")
        except:
            pass

        if os.path.exists(DEV):
            fd = os.open(DEV, os.O_RDONLY | os.O_NONBLOCK)
            try:
                status = fcntl.ioctl(fd, CDROM_DRIVE_STATUS, 0)
                fcntl.ioctl(fd, CDROM_LOCKDOOR, 0)
            finally:
                os.close(fd)

            is_mounted = (subprocess.call("grep -qs '%s' /proc/mounts" % MOUNT_DIR, shell=True) == 0)

            if status == CDS_DISC_OK:
                if not is_mounted:
                    # New disc inserted!
                    res = subprocess.call("mount -t udf -o ro %s %s 2>/dev/null || mount -t iso9660 -o ro %s %s 2>/dev/null" % (DEV, MOUNT_DIR, DEV, MOUNT_DIR), shell=True)
                    if res == 0:
                        try:
                            fd2 = os.open(DEV, os.O_RDONLY | os.O_NONBLOCK)
                            fcntl.ioctl(fd2, CDROM_LOCKDOOR, 0)
                            os.close(fd2)
                        except:
                            pass
                        subprocess.call("luna-send -n 1 -f luna://com.webos.applicationManager/launch '{\"id\":\"com.example.vlcwebos\",\"params\":{\"autoOpen\":true}}' 2>/dev/null", shell=True)
            else:
                if is_mounted:
                    # Disc was ejected or removed
                    subprocess.call("umount -l %s 2>/dev/null" % MOUNT_DIR, shell=True)
    except Exception as e:
        pass
    time.sleep(2.0)
