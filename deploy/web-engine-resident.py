import ctypes
import mmap
import os
import subprocess
import time

# Keep only the active Web engine's executable resident during disk-heavy replays.
def active_engine():
    container = 'nexus-quant-contract-trader'
    result = subprocess.run(['docker', 'top', container, '-eo', 'pid,comm'],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            universal_newlines=True, timeout=10)
    engines = [int(line.split()[0]) for line in result.stdout.splitlines()
               if len(line.split()) == 2 and line.split()[1] == 'workerd']
    return engines[0] if len(engines) == 1 else None


def hold(pid):
    path = '/proc/%d/exe' % pid
    if not os.readlink(path).endswith('/workerd'):
        return
    with open(path, 'rb') as binary:
        identity = os.fstat(binary.fileno())
        if not 0 < identity.st_size <= 160 * 1024 ** 2:
            raise ValueError('Unexpected Web engine size')
        with mmap.mmap(binary.fileno(), 0, access=mmap.ACCESS_COPY) as mapping:
            address = ctypes.addressof(ctypes.c_char.from_buffer(mapping))
            libc = ctypes.CDLL(None, use_errno=True)
            if libc.mlock(ctypes.c_void_p(address), ctypes.c_size_t(len(mapping))):
                raise OSError(ctypes.get_errno(), 'Web engine page lock failed')
            print('Web engine pid=%d resident bytes=%d' % (pid, len(mapping)), flush=True)
            while os.path.exists(path) and os.path.samestat(identity, os.stat(path)):
                time.sleep(5)


if __name__ == '__main__':
    while True:
        try:
            pid = active_engine()
            if pid:
                hold(pid)
        except FileNotFoundError:
            pass  # A release may replace the engine between discovery and open.
        time.sleep(5)
