import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tv-service"))
import optical_daemon


class TestOpticalDaemon(unittest.TestCase):
    def test_no_device_returns_no_device(self):
        res = optical_daemon.poll_once(
            path_exists=lambda p: False,
            unlock_sysfs_fn=lambda: None,
        )
        self.assertEqual(res, "no_device")

    def test_disc_inserted_mounts_unlocks_and_launches(self):
        cmds = []
        ioctls = []
        opened = []
        closed = []

        def fake_open(path, flags):
            opened.append(path)
            return 10 + len(opened)

        def fake_close(fd):
            closed.append(fd)

        def fake_ioctl(fd, req, arg):
            ioctls.append((fd, req))
            if req == optical_daemon.CDROM_DRIVE_STATUS:
                return optical_daemon.CDS_DISC_OK
            return 0

        def fake_call(cmd, shell=True):
            cmds.append(cmd)
            if "grep -qs" in cmd:
                return 1  # not mounted yet
            return 0  # mount & luna-send succeed

        res = optical_daemon.poll_once(
            path_exists=lambda p: True,
            open_fn=fake_open,
            close_fn=fake_close,
            ioctl_fn=fake_ioctl,
            call_fn=fake_call,
            unlock_sysfs_fn=lambda: None,
        )

        self.assertEqual(res, "mounted_and_launched")
        self.assertTrue(any("mount -t udf" in c for c in cmds))
        self.assertTrue(any("autoOpen" in c for c in cmds))
        self.assertEqual(len(opened), len(closed))
        self.assertTrue(any(req == optical_daemon.CDROM_LOCKDOOR for _, req in ioctls))

    def test_already_mounted_does_not_remount_or_relaunch(self):
        cmds = []

        def fake_ioctl(fd, req, arg):
            return optical_daemon.CDS_DISC_OK if req == optical_daemon.CDROM_DRIVE_STATUS else 0

        def fake_call(cmd, shell=True):
            cmds.append(cmd)
            if "grep -qs" in cmd:
                return 0  # already mounted
            raise AssertionError(f"Unexpected command when already mounted: {cmd}")

        res = optical_daemon.poll_once(
            path_exists=lambda p: True,
            open_fn=lambda p, f: 5,
            close_fn=lambda fd: None,
            ioctl_fn=fake_ioctl,
            call_fn=fake_call,
            unlock_sysfs_fn=lambda: None,
        )

        self.assertEqual(res, "already_mounted")
        self.assertEqual(len(cmds), 1)

    def test_disc_removed_unmounts(self):
        cmds = []

        def fake_ioctl(fd, req, arg):
            return 1 if req == optical_daemon.CDROM_DRIVE_STATUS else 0  # CDS_NO_DISC

        def fake_call(cmd, shell=True):
            cmds.append(cmd)
            if "grep -qs" in cmd:
                return 0  # currently mounted
            return 0

        res = optical_daemon.poll_once(
            path_exists=lambda p: True,
            open_fn=lambda p, f: 5,
            close_fn=lambda fd: None,
            ioctl_fn=fake_ioctl,
            call_fn=fake_call,
            unlock_sysfs_fn=lambda: None,
        )

        self.assertEqual(res, "unmounted")
        self.assertTrue(any("umount -l" in c for c in cmds))


if __name__ == "__main__":
    unittest.main()
