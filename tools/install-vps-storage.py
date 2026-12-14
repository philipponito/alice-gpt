"""Install a fresh, isolated Redis instance on the bridge VPS from an Upstash RDB.

Run as root on Debian with a private export path. Credentials stay in root-only
vercel.private.json for entry as ALICE_REDIS_VPS. Refuses to replace an installation.
"""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shutil
import socket
import subprocess
import tempfile
import time


CONF = Path("/etc/alice-storage")
DATA = Path("/var/lib/alice-storage")
UNIT = Path("/etc/systemd/system/alice-storage.service")
ACCOUNT = "alice-storage"
PORT = 9443


def run(*args, env=None, capture=False):
    p = subprocess.run(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if p.returncode:
        raise RuntimeError(f"{Path(args[0]).name} failed ({p.returncode})")
    return p.stdout if capture else None


def install(source, host):
    if os.getuid() != 0 or any(p.exists() for p in (CONF, DATA, UNIT)):
        raise RuntimeError("root and a fresh destination are required")
    with socket.socket() as check:
        check.bind(("0.0.0.0", PORT))
    os.umask(0o077)
    env = dict(os.environ, DEBIAN_FRONTEND="noninteractive")
    run("apt-get", "update", env=env)
    run("apt-get", "install", "-y", "openssl", "curl", "gpg", "ca-certificates", env=env)
    run("curl", "-fsSL", "https://packages.redis.io/gpg", "-o", "/root/redis-package-signing.key")
    run("gpg", "--dearmor", "--yes", "-o", "/usr/share/keyrings/redis-archive-keyring.gpg",
        "/root/redis-package-signing.key")
    Path("/usr/share/keyrings/redis-archive-keyring.gpg").chmod(0o644)
    Path("/etc/apt/sources.list.d/redis.list").write_text(
        "deb [signed-by=/usr/share/keyrings/redis-archive-keyring.gpg] https://packages.redis.io/deb bookworm main\n")
    run("apt-get", "update", env=env)
    run("apt-get", "install", "-y", "redis-server", "redis-tools", env=env)
    try:
        pwd.getpwnam(ACCOUNT)
    except KeyError:
        run("useradd", "--system", "--home-dir", str(DATA), "--shell", "/usr/sbin/nologin", ACCOUNT)
    CONF.mkdir(mode=0o750)
    CONF.chmod(0o750)
    DATA.mkdir(mode=0o700)
    shutil.chown(CONF, group=ACCOUNT)
    shutil.chown(DATA, user=ACCOUNT, group=ACCOUNT)
    dump = DATA / "dump.rdb"
    with source.open("rb") as stream:
        zipped = stream.read(2) == b"\x1f\x8b"
    with (gzip.open(source, "rb") if zipped else source.open("rb")) as stream, dump.open("xb") as out:
        shutil.copyfileobj(stream, out)
    shutil.chown(dump, user=ACCOUNT, group=ACCOUNT)
    run("runuser", "-u", ACCOUNT, "--", "redis-check-rdb", str(dump))

    def cli(*args):
        return run("redis-cli", "-s", str(DATA / "stage.sock"), "--raw", *args, capture=True).removesuffix(b"\n")

    # Redis will ignore dump.rdb on boot with appendonly yes and no AOF.
    # Load the RDB offline, then let Redis build its initial durable AOF.
    run("runuser", "-u", ACCOUNT, "--", "redis-server", "--port", "0", "--dir", str(DATA),
        "--unixsocket", str(DATA / "stage.sock"), "--unixsocketperm", "600",
        "--daemonize", "yes", "--pidfile", str(DATA / "stage.pid"), "--logfile", str(DATA / "stage.log"))
    try:
        for _ in range(100):
            if (DATA / "stage.sock").exists() and cli("PING") == b"PONG":
                break
            time.sleep(.1)
        keys = cli("KEYS", "*").decode().splitlines()
        for pattern in (r"alice:v1:.+:history", r"alice:v1:.+:facts", r"alice:google:v1:.+:tokens",
                        r"alice:voice:binding:.+", r"alice:voice:token:.+"):
            if not any(re.fullmatch(pattern, k) for k in keys):
                raise RuntimeError("required memory or connection missing from snapshot")
        # Current skill stores durable records as strings. Stop for inspection on
        # a different schema instead of claiming verification of unknown data.
        if any(not k.startswith("alice:") or cli("TYPE", k) != b"string" for k in keys):
            raise RuntimeError("unexpected snapshot schema")
        records = {k: (hashlib.sha256(cli("GET", k)).digest(), int(cli("PEXPIRETIME", k))) for k in keys}
        if cli("CONFIG", "SET", "appendonly", "yes") != b"OK":
            raise RuntimeError("could not enable durable writes")
        for _ in range(120):
            info = cli("INFO", "persistence").splitlines()
            if all(field in info for field in (b"aof_enabled:1", b"aof_rewrite_in_progress:0",
                                               b"aof_rewrite_scheduled:0", b"aof_last_bgrewrite_status:ok")):
                break
            time.sleep(.5)
        else:
            raise RuntimeError("AOF build incomplete")
    finally:
        cli("SHUTDOWN", "SAVE")

    with tempfile.TemporaryDirectory(dir=CONF) as tmp:
        tmp = Path(tmp)
        cakey = tmp / "ca.key"
        ca = CONF / "ca.crt"
        run("openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
            "-nodes", "-keyout", str(cakey), "-out", str(ca), "-days", "3650",
            "-addext", "basicConstraints=critical,CA:TRUE", "-subj", "/CN=Alice Redis CA")
        for name, usage in (("server", "serverAuth"), ("client", "clientAuth")):
            key = (CONF if name == "server" else tmp) / (name + ".key")
            req = tmp / (name + ".csr")
            ext = tmp / "extensions"
            ext.write_text("basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n"
                           + f"extendedKeyUsage={usage}\n"
                           + ("subjectAltName=DNS:alice-storage.internal\n" if name == "server" else ""))
            cert = key.with_suffix(".crt")
            run("openssl", "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                "-nodes", "-keyout", str(key), "-out", str(req), "-subj", f"/CN=alice-{name}")
            run("openssl", "x509", "-req", "-in", str(req), "-CA", str(ca), "-CAkey", str(cakey),
                "-set_serial", str(secrets.randbits(120) + 1), "-days", "1095",
                "-extfile", str(ext), "-out", str(cert))
        password = secrets.token_urlsafe(48)
        credential = dict(host=host, port=PORT, ca=ca.read_text(), cert=cert.read_text(),
                          key=key.read_text(), password=password)
        (CONF / "vercel.private.json").write_text(json.dumps(credential, separators=(",", ":")))
        (CONF / "redis.conf").write_text(f"""port 0
bind 0.0.0.0
tls-port {PORT}
tls-auth-clients yes
tls-protocols "TLSv1.2 TLSv1.3"
tls-cert-file {CONF}/server.crt
tls-key-file {CONF}/server.key
tls-ca-cert-file {ca}
user default off
user alice on #{hashlib.sha256(password.encode()).hexdigest()} ~alice:* -@all +ping +get +getdel +set +del +exists +ttl +pexpiretime +expire +incr +lpush +rpop +eval
dir {DATA}
appendonly yes
appendfsync always
maxmemory 96mb
maxmemory-policy noeviction
maxclients 256
slowlog-log-slower-than -1
acllog-max-len 0
""")
        for filename in ("ca.crt", "server.key", "server.crt", "redis.conf"):
            path = CONF / filename
            shutil.chown(path, group=ACCOUNT)
            path.chmod(0o640)
        UNIT.write_text(f"""[Unit]
Description=Alice skill storage
After=network.target
[Service]
User={ACCOUNT}
Group={ACCOUNT}
ExecStart=/usr/bin/redis-server {CONF}/redis.conf
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths={DATA}
[Install]
WantedBy=multi-user.target
""")
        UNIT.chmod(0o644)
        run("systemctl", "daemon-reload")
        run("systemctl", "start", "alice-storage")
        args = ["redis-cli", "--tls", "--cacert", str(ca), "--cert", str(cert), "--key", str(key),
                "-h", "127.0.0.1", "-p", str(PORT), "--user", "alice", "--raw"]
        private_env = dict(os.environ, REDISCLI_AUTH=password)
        def verify(*cmd):
            return run(*args, *cmd, env=private_env, capture=True).removesuffix(b"\n")
        for _ in range(100):
            try:
                if verify("PING") == b"PONG":
                    break
            except RuntimeError:
                pass
            time.sleep(.1)
        for k, (digest, expires) in records.items():
            if 0 < expires <= time.time() * 1000:
                continue
            if (int(verify("PEXPIRETIME", k)) != expires
                    or hashlib.sha256(verify("GET", k)).digest() != digest):
                raise RuntimeError("restored key verification failed")
        if verify("EVAL", "return redis.call('EXISTS',KEYS[1])", "1", keys[0]) != b"1":
            raise RuntimeError("application ACL check failed")
        run("systemctl", "enable", "alice-storage")
        print(f"Verified {len(records)} snapshot records and absolute expiry times. Service enabled.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("export", type=Path)
    parser.add_argument("host")
    args = parser.parse_args()
    install(args.export, args.host)
