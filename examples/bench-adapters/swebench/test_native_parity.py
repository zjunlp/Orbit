"""Offline safety checks; these doubles do not establish native Docker parity."""

import argparse
import hashlib
import importlib.util
import io
import os
from pathlib import Path
import ssl
import tempfile
import unittest
from unittest.mock import Mock, patch


SPEC = importlib.util.spec_from_file_location("native_parity", Path(__file__).with_name("native_parity.py"))
PARITY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PARITY)


class NotFound(Exception):
    pass


class ParityTests(unittest.TestCase):
    def test_refuses_execution_outside_orbit_before_reading_inputs(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(ValueError, "Orbit process Run"):
                PARITY.inputs(argparse.Namespace())

    def test_container_creation_enforces_identity_and_resources(self):
        source = Mock()
        labels = {"orbit.parent": "run-1", "orbit.home": "/orbit-home"}
        owned = PARITY.OwnedContainers(source, ["official@sha256:123"], labels)
        container = owned.create(image="official@sha256:123", name="native", labels={"wrong": "value"},
                                 nano_cpus=999, mem_limit="100g", command="tail -f /dev/null")
        kwargs = source.create.call_args.kwargs
        self.assertEqual(kwargs["labels"], labels)
        self.assertEqual(kwargs["nano_cpus"], 2_000_000_000)
        self.assertEqual(kwargs["mem_limit"], "8g")
        self.assertNotIn("volumes", kwargs)
        self.assertEqual(owned.created, [container])
        with self.assertRaisesRegex(ValueError, "selected image"):
            owned.create(image="other-image:latest")
        source.create.assert_called_once()

    def test_never_pulls_missing_images(self):
        source = Mock()
        images = PARITY.PreparedImages(source, ["image@sha256:123"])
        self.assertIs(images.get("image@sha256:123"), source.get.return_value)
        with self.assertRaises(ValueError):
            images.get("other:latest")
        with self.assertRaisesRegex(RuntimeError, "Prepare"):
            images.pull("image@sha256:123")
        source.pull.assert_not_called()

    def test_native_cleanup_is_confirmed_without_touching_removed_container(self):
        source = Mock()
        container = source.create.return_value
        container.reload.side_effect = NotFound
        owned = PARITY.OwnedContainers(source, ["image"], {"orbit.parent": "run-1"})
        owned.create(image="image")
        owned.confirm_cleanup(NotFound)
        container.remove.assert_not_called()

    def test_removes_only_its_own_leaked_containers_and_confirms(self):
        source = Mock()
        container = source.create.return_value
        labels = {"orbit.parent": "run-1", "orbit.home": "/orbit-home"}
        container.attrs = {"Config": {"Labels": labels}}
        container.reload.side_effect = [None, NotFound()]
        owned = PARITY.OwnedContainers(source, ["image"], labels)
        owned.create(image="image")
        owned.confirm_cleanup(NotFound)
        container.remove.assert_called_once_with(force=True)
        self.assertEqual(container.reload.call_count, 2)

    def test_refuses_cleanup_after_ownership_changes(self):
        source = Mock()
        container = source.create.return_value
        container.attrs = {"Config": {"Labels": {"orbit.parent": "someone-else"}}}
        owned = PARITY.OwnedContainers(source, ["image"], {"orbit.parent": "run-1"})
        owned.create(image="image")
        with self.assertRaisesRegex(RuntimeError, "Ownership changed"):
            owned.confirm_cleanup(NotFound)
        container.remove.assert_not_called()

    def test_published_logs_exclude_private_eval_script_and_patch(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / "private"
            source.mkdir()
            for name in ("report.json", "test_output.txt", "run_instance.log", "eval.sh", "patch.diff"):
                (source / name).write_text(name)
            destination = Path(root) / "published"
            PARITY.publish_logs(source, destination)
            self.assertEqual({path.name for path in destination.iterdir()},
                             {"report.json", "test_output.txt", "run_instance.log"})

    def test_ca_bundle_options_are_paired_and_optional(self):
        self.assertIsNone(PARITY.read_ca_bundle(None, None, []))
        for path, digest in ((Path("/ca.pem"), None), (None, "a" * 64)):
            with self.subTest(path=path, digest=digest):
                with self.assertRaisesRegex(ValueError, "supplied together"):
                    PARITY.read_ca_bundle(path, digest, [])
        with self.assertRaisesRegex(ValueError, "lowercase SHA-256"):
            PARITY.read_ca_bundle(Path("/ca.pem"), "sha256:" + "a" * 64, [])
        with self.assertRaisesRegex(ValueError, "only for psf/requests"):
            PARITY.read_ca_bundle(Path("/ca.pem"), "a" * 64, [{"repo": "other/repo"}])
        with self.assertRaisesRegex(ValueError, "absolute path"):
            PARITY.read_ca_bundle(Path("relative.pem"), "a" * 64, [])

    def test_ca_overlay_refuses_official_ca_changes(self):
        patches = ["diff --git a/requests/cacert.pem b/requests/cacert.pem\n",
                   "--- a/requests/cacert.pem\n+++ b/other.pem\n",
                   "--- /dev/null\n+++ b/requests/cacert.pem\t2026-01-01\n"]
        for patch_text in patches:
            for field in ("patch", "test_patch"):
                with self.subTest(patch=patch_text, field=field):
                    with self.assertRaisesRegex(ValueError, "conflicts with an official patch"):
                        PARITY.read_ca_bundle(Path("/ca.pem"), "a" * 64,
                                              [{"repo": "psf/requests", field: patch_text}])
        self.assertFalse(PARITY.patch_touches_ca("diff --git a/requests/certs.py b/requests/certs.py\n"))

    def test_ca_bundle_hash_and_certificate_validation(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "ca.pem"
            path.write_bytes(b"not a certificate")
            with self.assertRaisesRegex(ValueError, "does not match"):
                PARITY.read_ca_bundle(path, "a" * 64, [{"repo": "psf/requests"}])
            with self.assertRaisesRegex(ValueError, "valid PEM certificates"):
                PARITY.read_ca_bundle(path, PARITY.digest(path), [{"repo": "psf/requests"}])
            for content in (b"-----BEGIN PRIVATE KEY-----", b"x" * (1024 * 1024 + 1)):
                path.write_bytes(content)
                with self.assertRaisesRegex(ValueError, "only public certificates"):
                    PARITY.read_ca_bundle(path, PARITY.digest(path), [{"repo": "psf/requests"}])

    def test_ca_bundle_rejects_symlinks_and_non_regular_files(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "real.pem"
            path.write_bytes(b"fixture")
            linked = Path(root) / "linked.pem"
            linked.symlink_to(path)
            for source in (linked, Path(root)):
                with self.subTest(source=source):
                    with self.assertRaisesRegex(ValueError, "regular, non-symlink"):
                        PARITY.read_ca_bundle(source, PARITY.digest(path), [{"repo": "psf/requests"}])

    def test_ca_bundle_bounds_input_reads_before_size_rejection(self):
        class BoundedOnly(io.BytesIO):
            def read(self, size=-1):
                if not 0 <= size <= 1024 * 1024 + 1:
                    raise AssertionError("CA input was read without its size bound")
                return super().read(size)
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "oversized.pem"
            path.touch()
            with patch.object(Path, "open", return_value=BoundedOnly(b"x" * (1024 * 1024 + 2))):
                with self.assertRaisesRegex(ValueError, "at most 1 MiB"):
                    PARITY.read_ca_bundle(path, "a" * 64, [{"repo": "psf/requests"}])

    def test_ca_bundle_freezes_verified_bytes_and_mounts_only_fixed_readonly_target(self):
        certificates = ssl.create_default_context().get_ca_certs(binary_form=True)
        system_bundle = Path("/etc/ssl/certs/ca-certificates.crt")
        if not certificates and system_bundle.is_file():
            certificates = ssl.create_default_context(cafile=str(system_bundle)).get_ca_certs(binary_form=True)
        if not certificates:
            self.skipTest("System CA certificates are unavailable")
        content = ssl.DER_cert_to_PEM_cert(certificates[0]).encode("ascii")
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / "source.pem"
            source.write_bytes(content)
            bundle = PARITY.read_ca_bundle(source, hashlib.sha256(content).hexdigest(), [{"repo": "psf/requests"}])
            source.write_bytes(b"changed after verification")
            private = Path(root) / "private"
            private.mkdir()
            frozen = PARITY.freeze_ca_bundle(bundle, private)
            self.assertEqual(frozen.read_bytes(), content)
            self.assertEqual(frozen.stat().st_mode & 0o777, 0o444)
            docker = Mock()
            owned = PARITY.OwnedContainers(docker, ["image"], {"orbit.parent": "run"})
            owned.ca_bundle = frozen
            owned.create(image="image")
            self.assertEqual(docker.create.call_args.kwargs["volumes"],
                             {str(frozen): {"bind": "/testbed/requests/cacert.pem", "mode": "ro"}})
            for field in ("volumes", "mounts", "volumes_from"):
                with self.subTest(field=field):
                    with self.assertRaisesRegex(ValueError, "caller-supplied container mounts"):
                        owned.create(image="image", **{field: ["unsafe"]})
            docker.create.assert_called_once()


if __name__ == "__main__":
    unittest.main()
