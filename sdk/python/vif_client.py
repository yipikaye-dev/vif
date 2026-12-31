"""Persistent VIF1 queries with raw bytes and CLI exit status."""
import os
import socket
import stat
import subprocess
from threading import Lock

_LIMIT = 2 << 20
_COMMANDS = ('read', 'search', 'pack', 'locate', 'agg', 'code_query', 'stats', 'blob')


def _request(argv, cwd):
    if '\0' in cwd or not all(isinstance(s, str) and '\0' not in s for s in argv):
        raise TypeError('Expected NUL-free string arguments')
    cmd = argv[0] if argv else None
    if (cmd not in _COMMANDS or (cmd == 'stats' and '--watch' in argv)
            or (cmd == 'blob' and '--gc' in argv)
            or (cmd == 'code_query' and not any(s.lstrip().startswith('{') for s in argv))):
        raise ValueError('Expected a read-only vif query with inline arguments')
    env = os.environ
    fields = [cwd, '0', env.get('HOME', ''), env.get('VIF_LOG', ''), env.get('VIF_REQUIRE_COMPLETE', ''),
              env.get('VIF_BLOB_DIR', ''), env.get('VIF_AB_LOG', ''), '1' if 'NO_COLOR' in env else '', *argv]
    body = '\n'.join(s.replace('%', '%25').replace('\n', '%0A').replace('\r', '%0D') for s in fields).encode()
    if len(body) > _LIMIT or len(argv) >= 8192:
        raise ValueError('VIF1 request too large')
    return b'VIF1%08d' % len(body) + body


def _receive(sock, n):
    data = bytearray()
    while len(data) < n:
        chunk = sock.recv(n - len(data))
        if not chunk:
            raise ConnectionError('Incomplete VIF1 response')
        data.extend(chunk)
    return bytes(data)


def _exchange(sock, frame):
    sock.sendall(frame)
    head = _receive(sock, 23)
    if head[:4] != b'VIF1' or not head[4:].isdigit():
        raise ConnectionError('Invalid VIF1 response')
    status, out, err = int(head[4:7]), int(head[7:15]), int(head[15:])
    if status > 255 or out + err > _LIMIT:
        raise ConnectionError('Invalid VIF1 response size or status')
    return dict(status=status, stdout=_receive(sock, out), stderr=_receive(sock, err))


class VifClient:
    """One sequential connection per client. Use as a context manager or call close()."""

    def __init__(self, bin=None):
        binary = os.fspath(bin or os.getenv('VIF_BIN') or 'vif')
        self._bin = os.path.abspath(binary) if '/' in binary else binary
        self._path = self._socket = None
        self._lock = Lock()

    def _run(self, args, **kwargs):
        return subprocess.run([self._bin, *args], stdin=subprocess.DEVNULL, capture_output=True,
                              timeout=60, **kwargs)

    def _connect(self):
        if not self._path:
            result = self._run(['daemon', 'start'])
            path = os.fsdecode(result.stdout.rstrip(b'\n'))
            if result.returncode or not os.path.isabs(path):
                raise ConnectionError('Cannot start vifd')
            self._path = path
        folder = os.lstat(os.path.dirname(self._path))
        target = os.lstat(self._path)
        if (not stat.S_ISDIR(folder.st_mode) or folder.st_mode & 0o077 or not stat.S_ISSOCK(target.st_mode)
                or folder.st_uid != os.geteuid() or target.st_uid != folder.st_uid):
            raise ConnectionError('Unsafe vifd endpoint')
        self._socket = socket.socket(socket.AF_UNIX)
        self._socket.settimeout(60)
        self._socket.connect(self._path)

    def exec(self, argv, *, cwd=None):
        args = tuple(argv)
        cwd = os.path.abspath(cwd or os.getcwd())
        frame = _request(args, cwd)
        with self._lock:
            if (os.getenv('VIF_NO_DAEMON') != '1' and 'CODEX_SANDBOX' not in os.environ
                    and os.getuid() == os.geteuid() and os.getgid() == os.getegid()):
                for _ in range(2):
                    try:
                        if not self._socket:
                            self._connect()
                        return _exchange(self._socket, frame)
                    except OSError:
                        self._disconnect()
                        self._path = None
            result = self._run(args, cwd=cwd, env=dict(os.environ, VIF_NO_DAEMON='1'))
            return dict(status=result.returncode, stdout=result.stdout, stderr=result.stderr)

    def read(self, *args, cwd=None):
        return self.exec(['read', *args], cwd=cwd)

    def search(self, *args, cwd=None):
        return self.exec(['search', *args], cwd=cwd)

    def pack(self, *args, cwd=None):
        return self.exec(['pack', *args], cwd=cwd)

    def _disconnect(self):
        if self._socket:
            self._socket.close()
            self._socket = None

    def close(self):
        with self._lock:
            self._disconnect()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
